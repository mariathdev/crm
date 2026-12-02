import { createHash } from 'node:crypto';
import { RequestError } from '../../http/utils.js';
import { postgresRecordId } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const supportedClicks = ['ctwa_clid', 'gclid', 'gbraid', 'wbraid'];
const validClick = value => typeof value === 'string' && value.isWellFormed() && /^[^\s\u0000-\u001f\u007f]{1,500}$/.test(value);
const eventKey = (workspaceId, saleId) => 'flcrm_' + createHash('sha256')
  .update(JSON.stringify(['follow-leadz.crm.ad-conversion', workspaceId, saleId]), 'utf8').digest('hex').slice(0, 48);
const stateFor = reason => reason ? 'blocked' : 'queued';
const invalid = () => Object.assign(new Error('A intenção de conversão diverge do primeiro ganho.'), { code: 'AD_CONVERSION_INTENT_INVALID' });
const scope = (workspaceId, { saleId, contactId, pipelineOrdinal, stageRevision, provider, state }) => ({
  workspaceId, purpose: 'ad-conversion-intent',
  recordId: JSON.stringify([saleId, String(contactId), pipelineOrdinal, String(stageRevision), provider, state])
});

function classify(clicks, value) {
  const selected = Object.keys(clicks);
  const eligible = selected.length === 1 && validClick(clicks[selected[0]]);
  const reason = !selected.length ? 'missing-click' : selected.length > 1 ? 'ambiguous-click'
    : !eligible ? 'invalid-click' : value === null ? 'missing-value' : null;
  return { reason, provider: eligible ? (selected[0] === 'ctwa_clid' ? 'meta' : 'google') : null, state: stateFor(reason) };
}

export function createAdConversionIntents(keyProvider, currency) {
  const encryption = createRecordEncryption(keyProvider);
  async function openIntent(workspaceId, row) {
    const record = await encryption.open(scope(workspaceId, row), row) ?? {};
    const { id, value, currency: recordedCurrency, pipelineId, occurredAt, reason, clicks } = record;
    if (!clicks || typeof clicks !== 'object' || Array.isArray(clicks)
      || Object.keys(clicks).some(key => !supportedClicks.includes(key))) throw invalid();
    const expected = classify(clicks, value);
    if (id !== eventKey(workspaceId, row.saleId) || reason !== expected.reason
      || row.provider !== expected.provider || row.state !== expected.state
      || !/^[A-Z]{3}$/.test(recordedCurrency)
      || (value !== null && (!Number.isFinite(value) || value < 0 || value > 1e12))
      || typeof pipelineId !== 'string' || !pipelineId.length || pipelineId.length > 100
      || typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) throw invalid();
    return record;
  }
  return {
    openForDispatch: openIntent,
    async record(tx, workspaceId, { saleId, contactId, ordinal, revision, sale }) {
      const clicks = Object.fromEntries(supportedClicks.filter(key => sale.lastTouch?.[key] != null)
        .map(key => [key, sale.lastTouch[key]]));
      const { provider, state, reason } = classify(clicks, sale.value);
      const record = { id: eventKey(workspaceId, saleId), currency, value: sale.value, pipelineId: sale.pipelineId,
        occurredAt: sale.occurredAt, clicks, reason };
      const context = scope(workspaceId, { saleId, contactId, pipelineOrdinal: ordinal, stageRevision: revision, provider, state });
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(context, record);
      await tx.query(`INSERT INTO crm.ad_conversion_intents
        (workspace_id,sale_id,contact_id,pipeline_ordinal,stage_revision,provider,state,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [workspaceId, saleId, postgresRecordId(contactId), ordinal, revision, provider, state, version, keyId, nonce, tag, ciphertext]);
    },
    async list(tx, workspaceId, id, { showAttribution }) {
      const { rows } = await tx.query(`WITH page AS MATERIALIZED (
          SELECT intent.sale_id AS "saleId",contact_id AS "contactId",pipeline_ordinal AS "pipelineOrdinal",
            stage_revision AS "stageRevision",provider,intent.state,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext,
            attempt.state AS "deliveryState",attempt.accepted_reference_sha256 AS "receipt",attempt.started_at AS "attemptedAt"
          FROM crm.ad_conversion_intents intent LEFT JOIN crm.ad_conversion_relay_attempts attempt USING (workspace_id,sale_id)
          WHERE workspace_id=$1 AND contact_id=$2 ORDER BY stage_revision LIMIT 101
        ) SELECT "saleId","contactId","pipelineOrdinal","stageRevision",provider,state,version,"keyId",nonce,tag,"deliveryState",receipt,"attemptedAt",
          CASE WHEN sum(pg_catalog.octet_length(ciphertext)) OVER () <= 524288 THEN ciphertext END AS ciphertext
        FROM page ORDER BY "stageRevision"`,
      [workspaceId, postgresRecordId(id)]);
      if (rows.length > 100 || rows.some(row => row.ciphertext === null)) {
        throw new RequestError(422, 'Escolha um contato com menos conversões para consultar.');
      }
      const result = [];
      for (const row of rows) {
        if (row.deliveryState === 'invalid') {
          result.push({ value: null, occurredAt: row.attemptedAt.toISOString(), state: showAttribution ? 'invalid' : 'recorded' });
          continue;
        }
        const { id: key, value, currency: recordedCurrency, pipelineId, occurredAt, reason } = await openIntent(workspaceId, row);
        if (row.deliveryState === 'accepted' && !row.receipt?.equals(createHash('sha256').update(key).digest())) throw invalid();
        const displayReason = row.deliveryState === 'blocked' ? 'authorization-changed' : reason;
        result.push({ value, currency: recordedCurrency, pipelineId, occurredAt,
          ...(showAttribution ? { provider: row.provider, reason: displayReason, state: row.deliveryState ?? row.state } : { state: 'recorded' }) });
      }
      return result;
    }
  };
}
