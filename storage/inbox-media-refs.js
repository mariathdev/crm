import { openMessage } from './contact-messages.js';
import { targetAttachmentId } from './legacy-history.js';
import { postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { withBatchRecordEncryption } from './record-encryption.js';

const pageSize = 80;
const mismatch = () => Object.assign(new Error('A referência de mídia diverge da mensagem autenticada.'), { code: 'INBOX_MEDIA_REF_MISMATCH' });

function publicId(value) {
  const id = postgresRecordId(value);
  if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) throw mismatch();
  return id;
}

export function createInboxMediaRefs({ pool, keyProvider }) {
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
                m.tag AS message_tag,m.ciphertext AS message_ciphertext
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
