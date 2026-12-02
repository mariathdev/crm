import { createHash } from 'node:crypto';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'inbox-historico-agendamentos';
const batchIdFor = workspaceId => deterministicImportBatchId([domain, workspaceId, 1]);
const contextFor = (workspaceId, { batchId, sourceId, contactId, position }) => ({
  workspaceId, purpose: 'inbox-schedule-history', recordId: JSON.stringify([batchId, sourceId, contactId, position])
});
const mismatch = () => Object.assign(new Error('O histórico de agendamentos diverge da origem aceita.'), { code: 'INBOX_SCHEDULE_HISTORY_MISMATCH' });
const liveStates = new Set(['pending', 'waiting', 'sending', 'blocked', 'uncertain', 'sent', 'cancelled']);
const restoredStates = new Set(['sent', 'blocked', 'cancelled']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const textFields = ['run_id', 'automation_kind', 'channel_id', 'sender_user_id', 'blocked_reason'];
const numericFields = ['audio_id', 'step_no', 'delay_seconds', 'campaign_id'];
const recordFields = ['id', 'lead_id', 'due_at', 'body', 'audio_id', 'account', 'status', 'run_id', 'step_no',
  'delay_seconds', 'campaign_id', 'automation_kind', 'channel_id', 'sender_user_id', 'blocked_reason'];

function publicSchedule(record, contactId, sourceId) {
  const restored = typeof record?.id === 'string' && uuid.test(record.id) && restoredStates.has(record.status);
  if (!record || !Number.isSafeInteger(record.lead_id) || String(record.lead_id) !== contactId || !liveStates.has(record.status)
    || (!(Number.isSafeInteger(record.id) && String(record.id) === sourceId) && !restored)
    || typeof record.body !== 'string' || !record.body.isWellFormed() || record.body.length > 4000
    || typeof record.due_at !== 'string' || record.due_at.length > 64
    || typeof record.account !== 'string' || record.account.length > 128
    || textFields.some(field => record[field] !== null && (typeof record[field] !== 'string'
      || record[field].length > 128 || !record[field].isWellFormed()))
    || numericFields.some(field => record[field] !== null && !Number.isSafeInteger(record[field]))) throw mismatch();
  return Object.fromEntries(recordFields.map(field => [field, record[field]]));
}

export function createInboxScheduleHistory({ pool, keyProvider }) {
  async function verifySnapshot(tx, encryption, workspaceId, batch) {
    const digest = createHash('sha256');
    let after = { contactId: '0', position: 0 };
    for (;;) {
      const { rows } = await tx.query(`SELECT schedule_id::text AS "sourceId",batch_id::text AS "batchId",
        contact_id::text AS "contactId",position,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
        FROM crm.inbox_schedule_history WHERE workspace_id=$1 AND (contact_id,position)>($2::bigint,$3::integer)
        ORDER BY contact_id,position LIMIT 100`, [workspaceId, after.contactId, after.position]);
      for (const row of rows) {
        const { batchId, sourceId, contactId, position } = row;
        const record = publicSchedule(await encryption.open(contextFor(workspaceId, row), row), contactId, sourceId);
        digest.update(JSON.stringify({ batchId, sourceId, contactId, position, record }) + '\n');
      }
      if (rows.length < 100) break;
      after = rows.at(-1);
    }
    if (!digest.digest().equals(batch.manifest_sha256)) throw mismatch();
  }

  async function acceptedBatch(tx, workspaceId, batchId) {
    const { rows: [batch] } = await tx.query(`SELECT record_count,manifest_sha256 FROM crm.import_batches
      WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND transform_version=1 AND batch_number=1`,
    [workspaceId, batchId, domain]);
    const { rows: [inventory] } = await tx.query(`SELECT count(*)::integer AS total,
      count(*) FILTER (WHERE batch_id<>$2)::integer AS foreign_batch
      FROM crm.inbox_schedule_history WHERE workspace_id=$1`, [workspaceId, batchId]);
    if (!batch && !inventory.total) {
      const { rowCount } = await tx.query('SELECT 1 FROM crm.contacts WHERE workspace_id=$1 LIMIT 1', [workspaceId]);
      if (!rowCount) return null;
    }
    if (!batch || inventory.total !== batch.record_count || inventory.foreign_batch) throw mismatch();
    return batch;
  }

  return {
    assertImported(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, tx => acceptedBatch(tx, workspaceId, batchIdFor(workspaceId)));
    },
    async prepareForNewContact(tx, workspaceId, isNativeWorkspace) {
      const batchId = batchIdFor(workspaceId);
      if (await acceptedBatch(tx, workspaceId, batchId)) return;
      if (!isNativeWorkspace) throw mismatch();
      await applyImportBatchInTransaction(tx, workspaceId, { batchId, domain, batchNumber: 1, transformVersion: 1,
        manifestSha256: createHash('sha256').digest('hex'), expectedCount: 0 }, () => 0);
    },
    read(workspaceId, contact) {
      const contactId = postgresRecordId(contact);
      return withBatchRecordEncryption(keyProvider, encryption => withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows } = await tx.query(`SELECT schedule_id::text AS "sourceId",batch_id::text AS "batchId",position,
          envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext FROM crm.inbox_schedule_history
          WHERE workspace_id=$1 AND contact_id=$2 ORDER BY position LIMIT 100`, [workspaceId, contactId]);
        const records = [];
        for (const row of rows) {
          const record = await encryption.open(contextFor(workspaceId, { ...row, contactId }), row);
          records.push({ ...publicSchedule(record, contactId, row.sourceId), historical: true });
        }
        return records;
      }));
    },
    importSnapshot(workspaceId, iterateSource, verifyContact) {
      const batchId = batchIdFor(workspaceId);
      if (!iterateSource) return withBatchRecordEncryption(keyProvider, encryption => withWorkspaceTransaction(pool, workspaceId, async tx => {
        const saved = await acceptedBatch(tx, workspaceId, batchId);
        if (saved) await verifySnapshot(tx, encryption, workspaceId, saved);
      }));
      function* records() {
        let previous, position = 0;
        for (const { sourceId: source, sourceAddress, record } of iterateSource()) {
          const contactId = postgresRecordId(record.lead_id);
          const sourceId = postgresRecordId(source);
          if (previous !== contactId) position = 0;
          previous = contactId;
          yield { sourceAddress, row: { batchId, sourceId, contactId, position: ++position, record: publicSchedule(record, contactId, sourceId) } };
        }
      }
      const digest = createHash('sha256');
      let expectedCount = 0;
      for (const { row } of records()) {
        digest.update(JSON.stringify(row) + '\n');
        expectedCount += 1;
      }
      const batch = { batchId, domain, batchNumber: 1, transformVersion: 1, manifestSha256: digest.digest('hex'), expectedCount };
      return withBatchRecordEncryption(keyProvider, encryption => withWorkspaceTransaction(pool, workspaceId, async tx => {
        const result = await applyImportBatchInTransaction(tx, workspaceId, batch, async () => {
          let inserted = 0;
          for (const { sourceAddress, row } of records()) {
            if (row.position === 1 && !await verifyContact(tx, row.contactId, sourceAddress)) throw mismatch();
            const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(contextFor(workspaceId, row), row.record);
            const result = await tx.query(`INSERT INTO crm.inbox_schedule_history
              (workspace_id,schedule_id,contact_id,position,batch_id,envelope_version,key_id,nonce,tag,ciphertext)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [workspaceId, row.sourceId, row.contactId, row.position, batchId, version, keyId, nonce, tag, ciphertext]);
            inserted += result.rowCount;
          }
          return inserted;
        });
        const saved = await acceptedBatch(tx, workspaceId, batchId);
        if (result.replayed) {
          for (const { sourceAddress, row } of records()) {
            if (row.position === 1 && !await verifyContact(tx, row.contactId, sourceAddress)) throw mismatch();
          }
          await verifySnapshot(tx, encryption, workspaceId, saved);
        }
      }));
    }
  };
}
