import { createHash } from 'node:crypto';
import { RequestError } from '../server-utils.js';
import { postgresRecordId } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const supportedClicks = ['ctwa_clid', 'gclid', 'gbraid', 'wbraid'];
const allowedReasons = new Set(['missing-click', 'ambiguous-click', 'invalid-click', 'missing-value']);
const validClick = value => typeof value === 'string' && value.isWellFormed() && /^[^\s\u0000-\u001f\u007f]{1,500}$/.test(value);
const eventKey = (workspaceId, saleId) => 'flcrm_' + createHash('sha256')
  .update(JSON.stringify(['follow-leadz.crm.ad-conversion', workspaceId, saleId]), 'utf8').digest('hex').slice(0, 48);
const stateFor = reason => reason ? 'blocked' : 'queued';
const invalid = () => Object.assign(new Error('A intenção de conversão diverge do primeiro ganho.'), { code: 'AD_CONVERSION_INTENT_INVALID' });
const scope = (workspaceId, { saleId, contactId, pipelineOrdinal, stageRevision, provider, state }) => ({
  workspaceId, purpose: 'ad-conversion-intent',
  recordId: JSON.stringify([saleId, String(contactId), pipelineOrdinal, String(stageRevision), provider, state])
});

export function createAdConversionIntents(keyProvider, currency) {
  const encryption = createRecordEncryption(keyProvider);
  return {
    async record(tx, workspaceId, { saleId, contactId, ordinal, revision, sale }) {
      const clicks = Object.fromEntries(supportedClicks.filter(key => sale.lastTouch?.[key] != null)
        .map(key => [key, sale.lastTouch[key]]));
      const selected = Object.keys(clicks);
      const eligible = selected.length === 1 && validClick(clicks[selected[0]]);
      const reason = !selected.length ? 'missing-click' : selected.length > 1 ? 'ambiguous-click'
        : !eligible ? 'invalid-click' : sale.value === null ? 'missing-value' : null;
      const provider = eligible ? (selected[0] === 'ctwa_clid' ? 'meta' : 'google') : null;
      const state = stateFor(reason);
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
          SELECT sale_id AS "saleId",contact_id AS "contactId",pipeline_ordinal AS "pipelineOrdinal",
            stage_revision AS "stageRevision",provider,state,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
          FROM crm.ad_conversion_intents WHERE workspace_id=$1 AND contact_id=$2 ORDER BY stage_revision LIMIT 101
        ) SELECT "saleId","contactId","pipelineOrdinal","stageRevision",provider,state,version,"keyId",nonce,tag,
          CASE WHEN sum(pg_catalog.octet_length(ciphertext)) OVER () <= 524288 THEN ciphertext END AS ciphertext
        FROM page ORDER BY "stageRevision"`,
      [workspaceId, postgresRecordId(id)]);
      if (rows.length > 100 || rows.some(row => row.ciphertext === null)) {
        throw new RequestError(422, 'Escolha um contato com menos conversões para consultar.');
      }
      const result = [];
      for (const row of rows) {
        const { id: key, value, currency: recordedCurrency, pipelineId, occurredAt, reason } =
          await encryption.open(scope(workspaceId, row), row) ?? {};
        if (key !== eventKey(workspaceId, row.saleId) || (reason !== null && !allowedReasons.has(reason))
          || row.state !== stateFor(reason) || !/^[A-Z]{3}$/.test(recordedCurrency)
          || (value !== null && (!Number.isFinite(value) || value < 0 || value > 1e12))
          || typeof pipelineId !== 'string' || !pipelineId.length || pipelineId.length > 100
          || typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))) throw invalid();
        result.push({ value, currency: recordedCurrency, pipelineId, occurredAt,
          ...(showAttribution ? { provider: row.provider, reason, state: row.state } : { state: 'recorded' }) });
      }
      return result;
    }
  };
}
