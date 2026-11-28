import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, opendir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isPostgresWorkspaceId, postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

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

  return {
    async create(workspaceId, attachment) {
      const id = attachmentId(attachment.id);
      const messageId = postgresRecordId(attachment.messageId);
      const plaintext = encodeAttachment(attachment);
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        await lockAttachmentVolume(tx, workspaceId);
        const { rows: [existing] } = await selectReference(tx, workspaceId, id);
        if (existing) {
          if (existing.message_id !== messageId) throw attachmentConflict();
          if (!(await openReference(workspaceId, id, existing)).equals(plaintext)) throw attachmentConflict();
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
        if (!verified.equals(plaintext)) throw invalidObject();
        await tx.query(`
          INSERT INTO crm.message_attachments (
            workspace_id, id, message_id, object_version, envelope_version, key_id, nonce, tag, object_digest
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `, [workspaceId, id, messageId, objectVersion, version, keyId, nonce, tag, objectDigest]);
        return { id, messageId, objectVersion };
      });
    },

    async get(workspaceId, ids) {
      const id = attachmentId(ids.id);
      const messageId = postgresRecordId(ids.messageId);
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx =>
        selectReference(tx, workspaceId, id, messageId));
      if (!row) return null;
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
