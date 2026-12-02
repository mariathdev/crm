import { randomUUID } from 'node:crypto';
import { RequestError } from '../../http/utils.js';
import { postgresRecordId } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const positionId = value => typeof value === 'string' && value.length > 0 && value.length <= 100
  && value.isWellFormed() && !value.includes('\0');
const invalid = () => Object.assign(new Error('O registro da primeira venda é inválido.'), { code:'INBOX_FIRST_SALE_INVALID' });

export function firstSaleScope(workspaceId, contactId, pipelineOrdinal, stageRevision, saleId, conversionSaleId = null) {
  return { workspaceId, purpose: 'inbox-contact-first-sale',
    recordId: JSON.stringify([postgresRecordId(contactId), pipelineOrdinal, String(stageRevision), saleId,
      ...(conversionSaleId ? [conversionSaleId] : [])]) };
}

export function createInboxContactFirstSales(keyProvider, attribution, { recordConversion } = {}) {
  const encryption = createRecordEncryption(keyProvider);
  async function record(tx, workspaceId, contactId, { ordinal, revision, pipelineId, stageId, value, at }) {
    const saleId = randomUUID();
    const { firstTouch, lastTouch } = await attribution.read(tx, workspaceId, contactId);
    const sale = { pipelineId, stageId, value: value ?? null, occurredAt: new Date(at).toISOString(), firstTouch, lastTouch };
    const conversionSaleId = recordConversion ? saleId : null;
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(
      firstSaleScope(workspaceId, contactId, ordinal, revision, saleId, conversionSaleId), sale);
    await tx.query(`INSERT INTO crm.inbox_contact_first_sales
      (workspace_id,contact_id,pipeline_ordinal,stage_revision,sale_id,conversion_sale_id,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [workspaceId, postgresRecordId(contactId), ordinal, revision, saleId, conversionSaleId,
      version, keyId, nonce, tag, ciphertext]);
    await recordConversion?.(tx, workspaceId, { saleId, contactId, ordinal, revision, sale });
    return saleId;
  }

  async function list(tx, workspaceId, id, { showAttribution }) {
    const contactId = postgresRecordId(id);
    const maximumRows = 100;
    const { rows } = await tx.query(`WITH sale_page AS (
      SELECT pipeline_ordinal,stage_revision,sale_id,conversion_sale_id,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_first_sales WHERE workspace_id=$1 AND contact_id=$2 ORDER BY pipeline_ordinal LIMIT $3
    ) SELECT pipeline_ordinal,stage_revision,sale_id,conversion_sale_id,version,"keyId",nonce,tag,
      CASE WHEN sum(pg_catalog.octet_length(ciphertext)) OVER () <= $4 THEN ciphertext END AS ciphertext
    FROM sale_page ORDER BY stage_revision`, [workspaceId, contactId, maximumRows + 1, 2 * 1024 * 1024]);
    if (rows.length > maximumRows || rows.some(row => row.ciphertext === null)) {
      throw new RequestError(422, 'Os ganhos deste contato excedem o limite da consulta.');
    }
    const sales = [];
    for (const row of rows) {
      const scope = firstSaleScope(workspaceId, contactId, row.pipeline_ordinal, row.stage_revision, row.sale_id, row.conversion_sale_id);
      const { pipelineId, stageId, value, occurredAt, lastTouch } = await encryption.open(scope, row) ?? {};
      if (!positionId(pipelineId) || !positionId(stageId)
        || (value !== null && (!Number.isFinite(value) || value < 0 || value > 1e12))
        || typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt)) || new Date(occurredAt).toISOString() !== occurredAt
        || (lastTouch !== null && (!lastTouch || typeof lastTouch !== 'object' || Array.isArray(lastTouch)))) throw invalid();
      sales.push({ pipelineId, stageId, value, occurredAt, ...(showAttribution && { hasAttribution: Boolean(lastTouch) }) });
    }
    return sales;
  }
  return { record, list };
}
