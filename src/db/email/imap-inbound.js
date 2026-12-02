import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { emailImapCursorContext, readEmailImapCursorProof } from './imap-receipt-proof.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption, withBatchRecordEncryption } from '../core/record-encryption.js';

const accountPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const maxImapUid = 4_294_967_295;
export const maxImapMessageBytes = 1024 * 1024;
const envelopeColumns = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const validUid = (value, minimum = 1) => Number.isInteger(value) && value >= minimum && value <= maxImapUid;
const validAccount = accountId => typeof accountId === 'string' && accountPattern.test(accountId);
const invalid = () => Object.assign(new Error('Os dados da sincronização IMAP divergem do cursor.'), { code: 'IMAP_INBOUND_INVALID' });

function messageContext(workspaceId, accountId, uidValidity, uid, projectionId, receiptKind) {
  return { workspaceId, purpose: 'email-imap-message', recordId: accountId,
    messageId: JSON.stringify(['INBOX', uidValidity, uid, ...(projectionId ? [projectionId] : []), ...(receiptKind==='oversized' ? ['oversized'] : [])]), objectVersion: 1 };
}

function validateBatch(expected, { uidValidity, throughUid, messages }) {
  if (!validUid(uidValidity) || !validUid(throughUid, 0) || !Array.isArray(messages) || messages.length > 16
    || (expected !== null && (!validUid(expected?.uidValidity) || !validUid(expected?.lastUid, 0)))) throw invalid();
  const previous = uidValidity === expected?.uidValidity ? expected.lastUid : 0;
  if (throughUid < previous || (expected !== null && uidValidity < expected.uidValidity)) throw invalid();
  let lastUid = previous, size = 0;
  for (const { uid, internalDate, source, receiptKind = 'mime' } of messages) {
    if (!validUid(uid) || uid <= lastUid || uid > throughUid || !(internalDate instanceof Date)
      || !Number.isSafeInteger(Number(internalDate))
      || !['mime','oversized'].includes(receiptKind) || !Buffer.isBuffer(source) || !source.length || source.length > maxImapMessageBytes) throw invalid();
    lastUid = uid;
    size += source.length;
  }
  if (size > 4 * maxImapMessageBytes) throw invalid();
}

export function createEmailImapInbound({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  const transact = (workspaceId, operation) => withWorkspaceTransaction(pool, workspaceId, operation);

  async function current(tx, workspaceId, accountId) {
    const { rows: [row] } = await tx.query(`SELECT account_id AS "accountId",uid_validity AS "uidValidity",last_uid AS "lastUid",active,${envelopeColumns}
      FROM crm.email_imap_cursors WHERE workspace_id=$1 AND account_id=$2 AND active`, [workspaceId, accountId]);
    return row ? readEmailImapCursorProof(encryption, workspaceId, row) : null;
  }

  async function sealCursor(workspaceId, accountId, cursor, active) {
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(
      emailImapCursorContext(workspaceId, accountId, cursor.uidValidity), { ...cursor, active });
    return [workspaceId, accountId, cursor.uidValidity, cursor.lastUid, active, version, keyId, nonce, tag, ciphertext];
  }

  async function updateCursor(tx, workspaceId, accountId, cursor, active) {
    const result = await tx.query(`UPDATE crm.email_imap_cursors SET last_uid=$4,active=$5,
      envelope_version=$6,key_id=$7,nonce=$8,tag=$9,ciphertext=$10
      WHERE workspace_id=$1 AND account_id=$2 AND uid_validity=$3 AND active`,
    await sealCursor(workspaceId, accountId, cursor, active));
    if (result.rowCount !== 1) throw invalid();
  }

  return {
    readCursor(workspaceId, accountId) {
      if (!validAccount(accountId)) throw invalid();
      return transact(workspaceId, async tx => {
        const proof = await current(tx, workspaceId, accountId);
        return proof && { uidValidity: proof.uidValidity, lastUid: proof.lastUid };
      });
    },
    async commitBatch(workspaceId, accountId, expected, batch, { authorize, project } = {}) {
      if (!validAccount(accountId)) throw invalid();
      validateBatch(expected, batch);
      const { uidValidity, throughUid } = batch;
      const checkpoint = expected && { uidValidity: expected.uidValidity, lastUid: expected.lastUid };
      const messages = batch.messages.map(({ uid, internalDate, source, receiptKind = 'mime' }) =>
        ({ uid, internalDateMs: Number(internalDate), receiptKind, source: Buffer.from(source) }));
      const cursor = { uidValidity, lastUid: throughUid };
      try { return await transact(workspaceId, async tx => {
        await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
          [JSON.stringify(['crm.email-imap', workspaceId, accountId])]);
        const previous = await current(tx, workspaceId, accountId);
        const currentPosition = previous && { uidValidity: previous.uidValidity, lastUid: previous.lastUid };
        if (!isDeepStrictEqual(currentPosition, checkpoint)) return { status: 'stale', imported: 0 };
        await authorize?.(tx);
        if (previous?.uidValidity === uidValidity) {
          if (throughUid === previous.lastUid) return { status: 'unchanged', imported: 0 };
          const prior = previous.evidence ?? { afterUid: previous.lastUid, received: 0 };
          cursor.evidence = { afterUid: prior.afterUid, received: prior.received + messages.length };
          await updateCursor(tx, workspaceId, accountId, cursor, true);
        } else {
          cursor.evidence = { afterUid: 0, received: messages.length };
          if (previous) await updateCursor(tx, workspaceId, accountId, previous, false);
          await tx.query(`INSERT INTO crm.email_imap_cursors
            (workspace_id,account_id,uid_validity,last_uid,active,envelope_version,key_id,nonce,tag,ciphertext)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, await sealCursor(workspaceId, accountId, cursor, true));
        }
        await withBatchRecordEncryption(keyProvider, async scopedEncryption => {
          for (const { uid, internalDateMs, source, receiptKind } of messages) {
            const projectionId = project ? randomUUID() : null;
            const payload = Buffer.allocUnsafe(8 + source.length);
            payload.writeBigInt64BE(BigInt(internalDateMs));
            source.copy(payload, 8);
            try {
              const { version, keyId, nonce, tag, ciphertext } = await scopedEncryption.sealBytes(
                messageContext(workspaceId, accountId, uidValidity, uid, projectionId, receiptKind), payload);
              await tx.query(`INSERT INTO crm.email_imap_received
                (workspace_id,account_id,uid_validity,uid,projection_id,receipt_kind,envelope_version,key_id,nonce,tag,ciphertext)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
              [workspaceId, accountId, uidValidity, uid, projectionId, receiptKind, version, keyId, nonce, tag, ciphertext]);
              await project?.(tx, uidValidity, { id: projectionId, uid, internalDateMs, source, receiptKind });
            } finally { payload.fill(0); }
          }
        });
        return { status: 'committed', imported: messages.length };
      }); } finally { for (const { source } of messages) source.fill(0); }
    },
    withMessage(workspaceId, accountId, uidValidity, uid, use) {
      return transact(workspaceId, tx => this.withMessageInTransaction(tx, workspaceId, accountId, uidValidity, uid, use));
    },
    async withMessageInTransaction(tx, workspaceId, accountId, uidValidity, uid, use) {
      if (!validAccount(accountId) || !validUid(uidValidity) || !validUid(uid) || typeof use !== 'function') throw invalid();
      const { rows: [row] } = await tx.query(`SELECT projection_id AS "projectionId",receipt_kind AS "receiptKind",${envelopeColumns} FROM crm.email_imap_received
        WHERE workspace_id=$1 AND account_id=$2 AND uid_validity=$3 AND uid=$4`, [workspaceId, accountId, uidValidity, uid]);
      if (!row) return null;
      const payload = await encryption.openBytes(messageContext(workspaceId, accountId, uidValidity, uid, row.projectionId, row.receiptKind), row);
      try {
        if (payload.length < 9) throw invalid();
        const internalDate = new Date(Number(payload.readBigInt64BE()));
        if (!Number.isSafeInteger(Number(internalDate))) throw invalid();
        return await use({ internalDate, source: payload.subarray(8), receiptKind: row.receiptKind });
      } finally { payload.fill(0); }
    }
  };
}
