import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openMessage } from '../contacts/messages.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { targetAttachmentId } from '../legacy/history.js';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const pageSize = 80;
const mismatch = () => Object.assign(new Error('A referência de mídia diverge da mensagem autenticada.'), { code: 'INBOX_MEDIA_REF_MISMATCH' });
const reservationDomain = 'inbox-midias-legadas';
const reservationId = workspaceId => deterministicImportBatchId([reservationDomain, workspaceId, 1]);
const reservationMismatch = () => Object.assign(new Error('Confira o inventário de mídia legada antes de iniciar o CRM.'),
  { code: 'INBOX_MEDIA_INVENTORY_MISMATCH' });
export const legacyMediaCollisionFloor = 2 ** 52;

export function readLegacyMediaReservationIds(filename) {
  const source = new DatabaseSync(filename, { readOnly:true });
  try {
    return source.prepare(`WITH limits(floor, ceiling) AS (VALUES (?,?))
      SELECT id FROM audio_clips, limits WHERE id>floor AND id<=ceiling
      UNION SELECT id FROM attachment_details, limits WHERE id>floor AND id<=ceiling ORDER BY id`)
      .all(legacyMediaCollisionFloor, Number.MAX_SAFE_INTEGER).map(row => row.id);
  } finally { source.close(); }
}

function reservationManifest(ids) {
  const digest = createHash('sha256');
  for (const id of ids) digest.update(id + '\n');
  return digest.digest('hex');
}

function publicId(value) {
  const id = postgresRecordId(value);
  if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) throw mismatch();
  return id;
}

export function createInboxMediaRefs({ pool, keyProvider }) {
  async function verifyReservations(tx, workspaceId, batchId) {
    const { rows: [batch] } = await tx.query(`SELECT record_count,encode(manifest_sha256,'hex') AS digest
      FROM crm.import_batches WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND batch_number=1 AND transform_version=1`,
    [workspaceId, batchId, reservationDomain]);
    const { rows } = await tx.query(`SELECT media_id::text AS id,batch_id::text FROM crm.inbox_legacy_media_ids
      WHERE workspace_id=$1 ORDER BY media_id`, [workspaceId]);
    if (!batch && !rows.length) {
      const contacts = await tx.query('SELECT 1 FROM crm.contacts WHERE workspace_id=$1 LIMIT 1', [workspaceId]);
      if (!contacts.rowCount) return null;
    }
    if (!batch || batch.record_count !== rows.length || rows.some(row => row.batch_id !== batchId)
      || reservationManifest(rows.map(row => row.id)) !== batch.digest) throw reservationMismatch();
    return batch;
  }

  async function reserveIds(tx, workspaceId, batchId, values) {
    const batch = { batchId, domain: reservationDomain, batchNumber: 1, transformVersion: 1,
      manifestSha256: reservationManifest(values), expectedCount: values.length };
    await applyImportBatchInTransaction(tx, workspaceId, batch, async () => {
      const { rowCount } = await tx.query(`INSERT INTO crm.inbox_legacy_media_ids (workspace_id,media_id,batch_id)
        SELECT $1,id,$2 FROM pg_catalog.unnest($3::bigint[]) AS id`, [workspaceId, batchId, values]);
      return rowCount;
    });
    await verifyReservations(tx, workspaceId, batchId);
  }

  async function bindInTransaction(tx, workspaceId, { id, messageId, mediaId }) {
    if (targetAttachmentId(workspaceId, messageId, mediaId) !== id) throw mismatch();
    const result = await tx.query(`INSERT INTO crm.inbox_media_refs(workspace_id,attachment_id,media_id)
      SELECT workspace_id,id,$4 FROM crm.message_attachments WHERE workspace_id=$1 AND id=$2 AND message_id=$3
      ON CONFLICT(workspace_id,attachment_id) DO NOTHING`, [workspaceId, id, messageId, publicId(mediaId)]);
    if (result.rowCount) return true;
    const { rows: [stored] } = await tx.query(`SELECT r.media_id::text FROM crm.inbox_media_refs r
      JOIN crm.message_attachments a ON a.workspace_id=r.workspace_id AND a.id=r.attachment_id
      WHERE r.workspace_id=$1 AND r.attachment_id=$2 AND a.message_id=$3`, [workspaceId, id, messageId]);
    if (stored?.media_id !== mediaId) throw mismatch();
    return false;
  }

  return {
    bindInTransaction,
    assertLegacyReservations(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, tx => verifyReservations(tx, workspaceId, reservationId(workspaceId)));
    },
    async prepareForNewContact(tx, workspaceId, isNativeWorkspace) {
      const batchId = reservationId(workspaceId);
      if (await verifyReservations(tx, workspaceId, batchId)) return;
      if (!isNativeWorkspace) throw reservationMismatch();
      await reserveIds(tx, workspaceId, batchId, []);
    },
    async importLegacyReservations(workspaceId, sourceIds) {
      const batchId = reservationId(workspaceId);
      const ids = sourceIds?.map(publicId);
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        if (ids) await reserveIds(tx, workspaceId, batchId, ids);
        else await verifyReservations(tx, workspaceId, batchId);
      });
    },
    async legacyIdReserved(tx, workspaceId, id) {
      const { rowCount } = await tx.query('SELECT 1 FROM crm.inbox_legacy_media_ids WHERE workspace_id=$1 AND media_id=$2',
        [workspaceId, publicId(id)]);
      return rowCount === 1;
    },
    async hasInTransaction(tx, workspaceId, mediaId) {
      const { rowCount } = await tx.query('SELECT 1 FROM crm.inbox_media_refs WHERE workspace_id=$1 AND media_id=$2 LIMIT 1',
        [workspaceId, publicId(mediaId)]);
      return rowCount === 1;
    },
    async assertIndexed(workspaceId) {
      const { rowCount } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`SELECT 1
        FROM crm.message_attachments a
        JOIN crm.messages m ON m.workspace_id=a.workspace_id AND m.id=a.message_id
        JOIN crm.inbox_contact_authority c ON c.workspace_id=m.workspace_id AND c.contact_id=m.contact_id
        LEFT JOIN crm.inbox_media_refs r ON r.workspace_id=a.workspace_id AND r.attachment_id=a.id
        WHERE a.workspace_id=$1 AND r.attachment_id IS NULL LIMIT 1`, [workspaceId]));
      if (rowCount) throw Object.assign(new Error('Execute a indexação das referências de mídia do inbox.'), { code: 'INBOX_MEDIA_INDEX_REQUIRED' });
    },
    async indexExisting(workspaceId) {
      const report = { indexed: 0, replayed: 0, unindexed: 0 };
      await withBatchRecordEncryption(keyProvider, async encryption => {
        let after = null;
        for (;;) {
          const next = await withWorkspaceTransaction(pool, workspaceId, async tx => {
            const { rows } = await tx.query(`SELECT a.id,m.id::text AS message_id,m.contact_id::text,m.direction,m.created_at,
                m.envelope_version AS message_version,m.key_id AS message_key_id,m.nonce AS message_nonce,
                m.tag AS message_tag,m.ciphertext AS message_ciphertext,m.workflow_run_command_id
              FROM crm.message_attachments a JOIN crm.messages m ON m.workspace_id=a.workspace_id AND m.id=a.message_id
              WHERE a.workspace_id=$1 AND ($2::uuid IS NULL OR a.id>$2) ORDER BY a.id LIMIT $3`, [workspaceId, after, pageSize]);
            for (const row of rows) {
              const message = await openMessage(encryption, workspaceId, row.contact_id, row.message_id, row);
              const mediaId = message.metadata?.legacyAttachmentId;
              if (mediaId === undefined && message.metadata?.attachmentId === undefined) {
                report.unindexed += 1;
                continue;
              }
              if (message.metadata?.attachmentId !== row.id || typeof mediaId !== 'string') throw mismatch();
              const added = await bindInTransaction(tx, workspaceId, { id: row.id, messageId: row.message_id, mediaId });
              if (added) report.indexed += 1;
              else report.replayed += 1;
            }
            return rows.length === pageSize ? rows.at(-1).id : null;
          });
          if (!next) break;
          after = next;
        }
      });
      return report;
    },
    async *references(workspaceId, mediaId) {
      let after = null;
      for (;;) {
        const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`SELECT r.attachment_id AS id,
            m.id::text AS "messageId",m.contact_id::text AS "leadId"
          FROM crm.inbox_media_refs r
          JOIN crm.message_attachments a ON a.workspace_id=r.workspace_id AND a.id=r.attachment_id
          JOIN crm.messages m ON m.workspace_id=a.workspace_id AND m.id=a.message_id
          WHERE r.workspace_id=$1 AND r.media_id=$2 AND ($3::uuid IS NULL OR r.attachment_id>$3)
          ORDER BY r.attachment_id LIMIT $4`, [workspaceId, publicId(mediaId), after, pageSize]));
        yield* rows;
        if (rows.length < pageSize) return;
        after = rows.at(-1).id;
      }
    }
  };
}
