import { createHash, createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { legacyEmailAttachmentMaxBytes, validLegacyEmailAttachmentMetadata } from '../legacy/email.js';
import { createRecordEncryption, withPinnedImportKey } from '../core/record-encryption.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256 = /^[0-9a-f]{64}$/;
const indexPurpose = 'email-attachment-index';
const invalid = () => Object.assign(new Error('O cadastro cifrado do anexo diverge do arquivo de e-mail.'),
  { code: 'EMAIL_ATTACHMENT_DIRECTORY_INVALID' });

const projection = `d.attachment_batch_id AS "batchId",d.lookup_key_id AS "lookupKeyId",d.lookup_digest AS "lookupDigest",
  d.envelope_version AS version,d.key_id AS "keyId",d.nonce,d.tag,d.ciphertext`;
const parent = `a.message_batch_id AS "messageBatchId",a.part_number AS "partNumber",a.message_attachment_count AS "expectedCount",
  a.message_attachment_state AS "attachmentState"`;

function context(workspaceId, { batchId, messageBatchId, partNumber, lookupKeyId, lookupDigest }) {
  return { workspaceId, purpose: 'email-attachment-directory', recordId: JSON.stringify(
    [batchId, messageBatchId, partNumber, lookupKeyId, lookupDigest.toString('hex')]) };
}

function validate({ id, messageId, name, mime, partOrder, size, contentSha256 } = {}) {
  if (typeof id !== 'string' || !uuid.test(id) || typeof messageId !== 'string' || !uuid.test(messageId)
    || !validLegacyEmailAttachmentMetadata(name, mime) || !['recorded', 'unverified'].includes(partOrder)
    || !Number.isInteger(size) || size < 1 || size > legacyEmailAttachmentMaxBytes
    || typeof contentSha256 !== 'string' || !sha256.test(contentSha256)) throw invalid();
  return { id, messageId, name, mime, partOrder, size, contentSha256 };
}

export function emailAttachmentDescription({ id, messageId, name, mime, partOrder, bytes }) {
  return validate({ id, messageId, name, mime, partOrder, size: bytes.length,
    contentSha256: createHash('sha256').update(bytes).digest('hex') });
}

export function createEmailAttachmentDirectory(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);
  const coordinate = (workspaceId, id) => [workspaceId, id];
  const open = async (workspaceId, row) => validate(await encryption.open(context(workspaceId, row), row));

  async function lookup(workspaceId, keyId, id) {
    const provided = await keyProvider.getKey({ workspaceId, purpose: indexPurpose, keyId });
    if (!Buffer.isBuffer(provided) || provided.length !== 32) throw invalid();
    const key = Buffer.from(provided);
    try { return createHmac('sha256', key).update(JSON.stringify(coordinate(workspaceId, id))).digest(); }
    finally { key.fill(0); }
  }

  async function verify(workspaceId, row, description) {
    if (!isDeepStrictEqual(await open(workspaceId, row), description)
      || !row.lookupDigest.equals(await lookup(workspaceId, row.lookupKeyId, description.id))) throw invalid();
  }

  return {
    verify,
    async readInTransaction(tx, workspaceId, batchId) {
      const { rows: [row] } = await tx.query(`SELECT ${projection},${parent} FROM crm.email_attachment_directory d
        JOIN crm.email_attachments a ON a.workspace_id=d.workspace_id AND a.batch_id=d.attachment_batch_id
        WHERE d.workspace_id=$1 AND d.attachment_batch_id=$2`, [workspaceId, batchId]);
      return row;
    },
    async seal(workspaceId, { batchId, messageBatchId, partNumber }, description) {
      const indexed = await withPinnedImportKey(keyProvider, { workspaceId, purpose: indexPurpose }, null, ['attachment-index'],
        ({ pin, digest }) => ({ lookupKeyId: pin.id, lookupDigest: Buffer.from(digest(coordinate(workspaceId, description.id)), 'hex') }));
      const row = { batchId, messageBatchId, partNumber, ...indexed };
      const sealed = { ...row, ...await encryption.seal(context(workspaceId, row), description) };
      await verify(workspaceId, sealed, description);
      return sealed;
    },
    async recordInTransaction(tx, workspaceId, row) {
      const { batchId, lookupKeyId, lookupDigest, version, keyId, nonce, tag, ciphertext } = row;
      const { rowCount } = await tx.query(`INSERT INTO crm.email_attachment_directory
        (workspace_id,attachment_batch_id,lookup_key_id,lookup_digest,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (workspace_id,attachment_batch_id) DO NOTHING`,
      [workspaceId, batchId, lookupKeyId, lookupDigest, version, keyId, nonce, tag, ciphertext]);
      return rowCount === 1;
    },
    async forMessage(tx, workspaceId, messageBatchId, messageId, expectedCount) {
      if (!Number.isInteger(expectedCount) || expectedCount < 0 || expectedCount > 100) throw invalid();
      const { rows } = await tx.query(`SELECT ${projection},${parent}
        FROM crm.email_attachments a LEFT JOIN crm.email_attachment_directory d
          ON d.workspace_id=a.workspace_id AND d.attachment_batch_id=a.batch_id
        WHERE a.workspace_id=$1 AND a.message_batch_id=$2 AND a.message_attachment_state='matched'
        ORDER BY a.part_number LIMIT 101`, [workspaceId, messageBatchId]);
      if (rows.length !== expectedCount || rows.some((row, index) => row.batchId === null || row.partNumber !== index + 1)) return null;
      const files = [];
      const ids = new Set();
      for (const row of rows) {
        const file = await open(workspaceId, row);
        if (file.messageId !== messageId || ids.has(file.id) || row.expectedCount !== expectedCount) throw invalid();
        ids.add(file.id);
        files.push(file);
      }
      return files;
    },
    async findById(tx, workspaceId, id) {
      if (typeof id !== 'string' || !uuid.test(id)) return null;
      let after = '', match;
      for (;;) {
        const { rows: keys } = await tx.query(`SELECT DISTINCT lookup_key_id AS id FROM crm.email_attachment_directory
          WHERE workspace_id=$1 AND lookup_key_id>$2 ORDER BY lookup_key_id LIMIT 8`, [workspaceId, after]);
        for (const { id: keyId } of keys) {
          const digest = await lookup(workspaceId, keyId, id);
          const { rows } = await tx.query(`SELECT ${projection},${parent},a.ordinal,
            pg_catalog.encode(a.source_manifest_sha256,'hex') AS "sourceManifestSha256",
            pg_catalog.encode(a.email_plan_sha256,'hex') AS "emailPlanSha256"
          FROM crm.email_attachment_directory d JOIN crm.email_attachments a
            ON a.workspace_id=d.workspace_id AND a.batch_id=d.attachment_batch_id
          WHERE d.workspace_id=$1 AND d.lookup_key_id=$2 AND d.lookup_digest=$3 LIMIT 2`, [workspaceId, keyId, digest]);
          if (rows.length > 1 || (rows.length && match)) return null;
          if (rows.length) match = rows[0];
        }
        if (keys.length < 8) break;
        after = keys.at(-1).id;
      }
      if (!match) return null;
      const file = await open(workspaceId, match);
      if (file.id !== id) throw invalid();
      return { row: match, file };
    }
  };
}
