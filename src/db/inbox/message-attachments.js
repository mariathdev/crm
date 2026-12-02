import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, opendir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { openMessage } from '../contacts/messages.js';
import { applyImportBatch } from '../import/batches.js';
import { isPostgresWorkspaceId, postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

export const maximumAttachmentBytes = 24 * 1024 * 1024;
const maximumMetadataBytes = 4096;
const metadataLengthBytes = 4;
const maximumObjectBytes = maximumAttachmentBytes + maximumMetadataBytes + metadataLengthBytes;
const orphanGraceMs = 24 * 60 * 60 * 1000;
const uuidPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const attachmentKey = new RegExp('^' + uuidPattern + '$');
const objectFilename = new RegExp('^(' + uuidPattern + ')\\.(enc|pending)$');
const controlCharacter = /[\x00-\x1f\x7f]/;

function attachmentId(value) {
  if (typeof value !== 'string' || !attachmentKey.test(value)) {
    throw new TypeError('Informe um identificador de anexo válido.');
  }
  return value;
}

function objectPath(directory, { workspaceId, objectVersion }, extension) {
  if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe uma empresa válida.');
  return join(directory, `${workspaceId}.${attachmentId(objectVersion)}.${extension}`);
}

function invalidObject() {
  return Object.assign(new Error('O objeto cifrado do anexo é inválido.'), { code: 'ATTACHMENT_OBJECT_INVALID' });
}

function attachmentConflict() {
  return Object.assign(new Error('O identificador do anexo já está em uso.'), { code: 'ATTACHMENT_CONFLICT' });
}

function validMetadata(name, mime) {
  return typeof name === 'string' && Boolean(name.trim()) && name.length <= 240
    && name.isWellFormed() && !controlCharacter.test(name)
    && typeof mime === 'string' && Boolean(mime.trim()) && mime.length <= 120
    && mime.isWellFormed() && !controlCharacter.test(mime);
}

function encodeAttachment({ name, mime, bytes }) {
  if (!validMetadata(name, mime)) {
    throw new TypeError('Informe nome e tipo de arquivo válidos.');
  }
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maximumAttachmentBytes) {
    throw new TypeError('Informe um arquivo com conteúdo de até 24 MB.');
  }
  const metadata = Buffer.from(JSON.stringify({ name, mime }));
  const size = Buffer.alloc(metadataLengthBytes);
  size.writeUInt32BE(metadata.length);
  return Buffer.concat([size, metadata, bytes]);
}

function decodeAttachment(plaintext) {
  if (plaintext.length <= metadataLengthBytes) throw invalidObject();
  const metadataSize = plaintext.readUInt32BE();
  const end = metadataLengthBytes + metadataSize;
  const bytes = plaintext.subarray(end);
  if (!metadataSize || metadataSize > maximumMetadataBytes || !bytes.length || bytes.length > maximumAttachmentBytes) {
    throw invalidObject();
  }
  let metadata;
  try {
    metadata = JSON.parse(plaintext.toString('utf8', metadataLengthBytes, end));
  } catch {
    throw invalidObject();
  }
  const { name, mime } = metadata ?? {};
  if (!validMetadata(name, mime)) throw invalidObject();
  return { name, mime, bytes };
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest();
}

function samePlaintext(actual, expected) {
  try { return actual.equals(expected); }
  finally { actual.fill(0); }
}

/** O diretório absoluto é um volume privado, provisionado para a identidade do CRM. */
export async function createFilesystemAttachmentStore(directory) {
  if (typeof directory !== 'string' || !isAbsolute(directory)) {
    throw new TypeError('Informe o caminho absoluto do volume privado de anexos.');
  }
  const folder = await lstat(directory);
  if (!folder.isDirectory() || (process.platform !== 'win32'
    && (folder.uid !== process.getuid() || (folder.mode & 0o077) !== 0))) {
    throw new Error('O volume de anexos requer um diretório privado do processo.');
  }

  return {
    async publish(scope, ciphertext) {
      if (!Buffer.isBuffer(ciphertext) || !ciphertext.length || ciphertext.length > maximumObjectBytes) throw invalidObject();
      const pending = objectPath(directory, scope, 'pending');
      const published = objectPath(directory, scope, 'enc');
      const file = await open(pending, 'wx', 0o600);
      try {
        try {
          await file.writeFile(ciphertext);
          await file.sync();
        } finally {
          await file.close();
        }
        // Um link exclusivo publica o arquivo inteiro e rejeita a substituição de uma versão.
        await link(pending, published);
      } catch (error) {
        await unlink(pending).catch(() => {});
        throw error;
      }
      await unlink(pending);
      if (process.platform !== 'win32') {
        const volume = await open(directory, 'r');
        try {
          await volume.sync();
        } finally {
          await volume.close();
        }
      }
    },

    async read(scope) {
      const path = objectPath(directory, scope, 'enc');
      let file;
      try {
        if (!(await lstat(path)).isFile()) throw invalidObject();
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
        file = await open(path, flags);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw Object.assign(new Error('O objeto cifrado do anexo está indisponível.'), { code: 'ATTACHMENT_OBJECT_MISSING' });
      }
      try {
        const info = await file.stat();
        if (!info.isFile() || !info.size || info.size > maximumObjectBytes) throw invalidObject();
        // Reserva um byte extra para detectar crescimento do objeto durante a leitura.
        const bytes = Buffer.allocUnsafe(info.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== info.size) throw invalidObject();
        return bytes.subarray(0, offset);
      } finally {
        await file.close();
      }
    },

    async list(workspaceId) {
      if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe uma empresa válida.');
      const prefix = workspaceId + '.';
      const objects = [];
      for await (const entry of await opendir(directory)) {
        if (!entry.isFile() || !entry.name.startsWith(prefix)) continue;
        const match = objectFilename.exec(entry.name.slice(prefix.length));
        if (!match) continue;
        const [, objectVersion, extension] = match;
        const info = await lstat(join(directory, entry.name));
        if (info.isFile()) objects.push({ objectVersion, state: extension === 'enc' ? 'published' : 'pending', modifiedAt: info.mtime });
      }
      return objects;
    }
  };
}

function attachmentContext(workspaceId, id, messageId, objectVersion) {
  return { workspaceId, purpose: 'message-attachment', recordId: id, messageId, objectVersion };
}

function lockAttachmentVolume(tx, workspaceId) {
  return tx.query('SELECT pg_catalog.pg_advisory_xact_lock(251129, pg_catalog.hashtext($1))', [workspaceId]);
}

function selectReference(tx, workspaceId, id, messageId = null) {
  return tx.query(`
    SELECT message_id, object_version, envelope_version, key_id, nonce, tag, object_digest
      FROM crm.message_attachments
     WHERE workspace_id = $1 AND id = $2 AND ($3::bigint IS NULL OR message_id = $3)
  `, [workspaceId, id, messageId]);
}

function insertReference(tx, workspaceId, id, messageId, objectVersion, envelope, objectDigest) {
  const { version, keyId, nonce, tag } = envelope;
  return tx.query(`
    INSERT INTO crm.message_attachments (
      workspace_id, id, message_id, object_version, envelope_version, key_id, nonce, tag, object_digest
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `, [workspaceId, id, messageId, objectVersion, version, keyId, nonce, tag, objectDigest]);
}

function attachmentSourceMismatch() {
  return Object.assign(new Error('A mídia diverge da mensagem ou do checkpoint confirmado.'), { code: 'ATTACHMENT_SOURCE_MISMATCH' });
}

async function readImportMessage(tx, workspaceId, { contactId, messageId, page }, lock = false) {
  const { rows: [row] } = await tx.query(`
    SELECT m.direction, m.created_at, m.envelope_version AS message_version, m.key_id AS message_key_id,
           m.nonce AS message_nonce, m.tag AS message_tag, m.ciphertext AS message_ciphertext,m.workflow_run_command_id
      FROM crm.messages m WHERE m.workspace_id = $1 AND m.contact_id = $2 AND m.id = $3 AND EXISTS (
        SELECT 1 FROM crm.import_batches b WHERE b.workspace_id = m.workspace_id AND b.batch_id = $4
          AND b.domain = 'mensagens' AND b.manifest_sha256 = $5 AND b.batch_number = $6
          AND b.transform_version = 1 AND b.record_count = $7
      ) ${lock ? 'FOR SHARE OF m' : ''}
  `, [workspaceId, contactId, messageId, page.batchId, Buffer.from(page.manifestSha256, 'hex'), page.batchNumber, page.expectedCount]);
  if (!row) throw attachmentSourceMismatch();
  return row;
}

/** O chamador obteve a empresa pela sessão e autorizou o acesso à mensagem. */
export function createMessageAttachmentRepository({ pool, keyProvider, store }) {
  const encryption = createRecordEncryption(keyProvider);

  async function openObject(context, envelope, objectDigest) {
    const ciphertext = await store.read(context);
    if (!digest(ciphertext).equals(objectDigest)) throw invalidObject();
    return encryption.openBytes(context, { ...envelope, ciphertext });
  }

  function openReference(workspaceId, id, row) {
    const { message_id, object_version, envelope_version, key_id, nonce, tag, object_digest } = row;
    return openObject(attachmentContext(workspaceId, id, message_id, object_version),
      { version: envelope_version, keyId: key_id, nonce, tag }, object_digest);
  }

  async function createInTransaction(tx, workspaceId, attachment) {
    const id = attachmentId(attachment.id);
    const messageId = postgresRecordId(attachment.messageId);
    const plaintext = encodeAttachment(attachment);
    try {
      await lockAttachmentVolume(tx, workspaceId);
      const { rows: [existing] } = await selectReference(tx, workspaceId, id);
      if (existing) {
        if (existing.message_id !== messageId) throw attachmentConflict();
        const opened = await openReference(workspaceId, id, existing);
        try { if (!opened.equals(plaintext)) throw attachmentConflict(); }
        finally { opened.fill(0); }
        return { id, messageId, objectVersion: existing.object_version };
      }
      const message = await tx.query('SELECT id FROM crm.messages WHERE workspace_id = $1 AND id = $2', [workspaceId, messageId]);
      if (!message.rowCount) {
        throw Object.assign(new Error('A mensagem do anexo está indisponível.'), { code: 'ATTACHMENT_MESSAGE_MISSING' });
      }

      const objectVersion = randomUUID();
      const context = attachmentContext(workspaceId, id, messageId, objectVersion);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.sealBytes(context, plaintext);
      const objectDigest = digest(ciphertext);
      await store.publish(context, ciphertext);
      const verified = await openObject(context, { version, keyId, nonce, tag }, objectDigest);
      try { if (!verified.equals(plaintext)) throw invalidObject(); }
      finally { verified.fill(0); }
      await insertReference(tx, workspaceId, id, messageId, objectVersion, { version, keyId, nonce, tag }, objectDigest);
      return { id, messageId, objectVersion };
    } finally { plaintext.fill(0); }
  }

  return {
    create(workspaceId, attachment) {
      return withWorkspaceTransaction(pool, workspaceId, tx => createInTransaction(tx, workspaceId, attachment));
    },
    createInTransaction,

    async applyAttachmentImport(workspaceId, { attachment, message, contactId, sourcePage, batch }) {
      if (!isPostgresWorkspaceId(workspaceId) || batch?.domain !== 'anexos' || batch.expectedCount !== 1
        || typeof sourcePage?.batchId !== 'string' || !attachmentKey.test(sourcePage.batchId)
        || typeof sourcePage.manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sourcePage.manifestSha256)
        || !Number.isInteger(sourcePage.batchNumber) || sourcePage.batchNumber < 1 || sourcePage.batchNumber > 2_147_483_647
        || !Number.isInteger(sourcePage.expectedCount) || sourcePage.expectedCount < 1 || sourcePage.expectedCount > 80) {
        throw new TypeError('Informe a mídia e o checkpoint da página de mensagens.');
      }
      const id = attachmentId(attachment.id);
      const messageId = postgresRecordId(attachment.messageId);
      const source = { contactId: postgresRecordId(contactId), messageId, page: { ...sourcePage } };
      const expected = { ...structuredClone(message), contactId: source.contactId };
      const metadata = expected.metadata;
      if (expected.id !== messageId || metadata?.attachmentId !== id || metadata.attachmentName !== attachment.name
        || metadata.attachmentKind !== attachment.kind || metadata.attachmentMime !== attachment.mime
        || metadata.legacyAttachmentId !== attachment.legacyAttachmentId
        || !Buffer.isBuffer(attachment.bytes) || attachment.bytes.length !== attachment.bytesLength
        || digest(attachment.bytes).toString('hex') !== attachment.sha256) throw attachmentSourceMismatch();
      const plaintext = encodeAttachment(attachment);
      const checkpointMetadata = { ...batch };

      async function loadReference(tx) {
        const { rows: [reference] } = await selectReference(tx, workspaceId, id);
        if (reference && reference.message_id !== messageId) throw attachmentConflict();
        return reference;
      }
      async function verifyReference(reference) {
        if (!reference || !samePlaintext(await openReference(workspaceId, id, reference), plaintext)) throw attachmentConflict();
      }
      try {
        const { origin, existing } = await withWorkspaceTransaction(pool, workspaceId, async tx => ({
          origin: await readImportMessage(tx, workspaceId, source), existing: await loadReference(tx)
        }));
        if (!isDeepStrictEqual(await openMessage(encryption, workspaceId, source.contactId, messageId, origin), expected)) {
          throw attachmentSourceMismatch();
        }
        let objectVersion = existing?.object_version;
        let context;
        let envelope;
        let objectDigest;
        if (existing) {
          await verifyReference(existing);
        } else {
          objectVersion = randomUUID();
          context = attachmentContext(workspaceId, id, messageId, objectVersion);
          envelope = await encryption.sealBytes(context, plaintext);
          objectDigest = digest(envelope.ciphertext);
          if (!samePlaintext(await encryption.openBytes(context, envelope), plaintext)) throw invalidObject();
        }

        const checkpoint = await applyImportBatch(pool, workspaceId, checkpointMetadata, async tx => {
          await lockAttachmentVolume(tx, workspaceId);
          const locked = await readImportMessage(tx, workspaceId, source, true);
          if (!isDeepStrictEqual(locked, origin)) throw attachmentSourceMismatch();
          if (!isDeepStrictEqual(await loadReference(tx), existing)) throw attachmentConflict();
          if (existing) {
            const bytes = await store.read(attachmentContext(workspaceId, id, messageId, objectVersion));
            if (!digest(bytes).equals(existing.object_digest)) throw invalidObject();
            return 1;
          }
          await store.publish(context, envelope.ciphertext);
          if (!digest(await store.read(context)).equals(objectDigest)) throw invalidObject();
          return (await insertReference(tx, workspaceId, id, messageId, objectVersion, envelope, objectDigest)).rowCount;
        });
        if (checkpoint.replayed) {
          const replay = await withWorkspaceTransaction(pool, workspaceId, async tx => {
            const current = await readImportMessage(tx, workspaceId, source);
            if (!isDeepStrictEqual(current, origin)) throw attachmentSourceMismatch();
            return loadReference(tx);
          });
          await verifyReference(replay);
          objectVersion = replay.object_version;
        }
        return { id, messageId, objectVersion, checkpoint };
      } finally {
        plaintext.fill(0);
      }
    },

    async get(workspaceId, ids, { canOpen = () => true } = {}) {
      const id = attachmentId(ids.id);
      const messageId = postgresRecordId(ids.messageId);
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx =>
        selectReference(tx, workspaceId, id, messageId));
      if (!row || !await canOpen()) return null;
      const contents = decodeAttachment(await openReference(workspaceId, id, row));
      return { id, messageId, objectVersion: row.object_version, ...contents };
    },

    async countForContact(workspaceId, contactId) {
      const id = postgresRecordId(contactId);
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        SELECT count(*) AS total FROM crm.message_attachments a
        JOIN crm.messages m ON m.workspace_id = a.workspace_id AND m.id = a.message_id
        WHERE m.workspace_id = $1 AND m.contact_id = $2
      `, [workspaceId, id]));
      return Number(row.total);
    },

    async listOrphanCandidates(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        await lockAttachmentVolume(tx, workspaceId);
        const cutoff = Date.now() - orphanGraceMs;
        const oldObjects = (await store.list(workspaceId)).filter(object => object.modifiedAt.getTime() < cutoff);
        if (!oldObjects.length) return [];
        const { rows } = await tx.query(`
          SELECT object_version FROM crm.message_attachments WHERE workspace_id = $1 AND object_version = ANY($2)
        `, [workspaceId, oldObjects.map(object => object.objectVersion)]);
        const referenced = new Set(rows.map(row => row.object_version));
        return oldObjects.filter(object => !referenced.has(object.objectVersion));
      });
    }
  };
}
