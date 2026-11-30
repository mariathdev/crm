import { randomUUID } from 'node:crypto';
import { postgresRecordId } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

export function firstSaleScope(workspaceId, contactId, pipelineOrdinal, stageRevision, saleId) {
  return { workspaceId, purpose: 'inbox-contact-first-sale',
    recordId: JSON.stringify([postgresRecordId(contactId), pipelineOrdinal, String(stageRevision), saleId]) };
}

export function createInboxContactFirstSales(keyProvider, attribution) {
  const encryption = createRecordEncryption(keyProvider);
  return async function record(tx, workspaceId, contactId, { ordinal, revision, pipelineId, stageId, value, at }) {
    const saleId = randomUUID();
    const { firstTouch, lastTouch } = await attribution.read(tx, workspaceId, contactId);
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(
      firstSaleScope(workspaceId, contactId, ordinal, revision, saleId),
      { pipelineId, stageId, value: value ?? null, occurredAt: new Date(at).toISOString(), firstTouch, lastTouch });
    await tx.query(`INSERT INTO crm.inbox_contact_first_sales
      (workspace_id,contact_id,pipeline_ordinal,stage_revision,sale_id,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [workspaceId, postgresRecordId(contactId), ordinal, revision, saleId, version, keyId, nonce, tag, ciphertext]);
    return saleId;
  };
}
