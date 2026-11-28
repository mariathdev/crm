import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { legacyId, utcTimestamp } from './legacy-snapshot.js';
import { maximumAttachmentBytes } from './message-attachments.js';
import { isPostgresWorkspaceId } from './postgres.js';

const historyPageSize = 80;
const inlineMedia = new Map([
  ['audio', new Set(['audio/ogg'])],
  ['image', new Set(['image/jpeg', 'image/png'])],
  ['video', new Set(['video/mp4'])]
]);
const mimeType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const controlCharacter = /[\x00-\x1f\x7f]/;
const legacyAudio = { kind: 'audio', name: 'Áudio.ogg', mime: 'audio/ogg' };

const messageFields = `m.id, m.external_id, m.direction, m.body, m.created_at, m.account, m.channel_id,
  m.raw_external_id, m.sender_user_id, m.sender_user_name, m.sender_kind, m.received_kind, m.pipeline_id,
  m.audio_id, a.id AS media_id, typeof(a.bytes) AS media_storage, length(a.bytes) AS media_length,
  d.id AS media_details_id, d.kind AS media_kind, d.name AS media_name, d.mime AS media_mime`;
const messageTables = `messages m LEFT JOIN audio_clips a ON a.id = m.audio_id
  LEFT JOIN attachment_details d ON d.id = m.audio_id`;

function bigintStatement(database, sql) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement;
}

function targetAttachmentId(workspaceId, messageId, legacyAttachmentId) {
  const context = JSON.stringify(['follow-leadz.crm.legacy-attachment', 1, workspaceId, messageId, legacyAttachmentId]);
  const uuid = createHash('sha256').update(context).digest().subarray(0, 16);
  uuid[6] = (uuid[6] & 0x0f) | 0x80;
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  const hex = uuid.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function describeAttachment(workspaceId, messageId, row) {
  if (row.audio_id === null) return { status: 'none' };
  const legacyAttachmentId = legacyId(row.audio_id);
  const id = targetAttachmentId(workspaceId, messageId, legacyAttachmentId);
  const reference = { id, legacyAttachmentId, messageId };
  if (row.media_id === null) return { status: 'missing', ...reference };

  const details = row.media_details_id === null ? legacyAudio : {
    kind: row.media_kind, name: row.media_name, mime: row.media_mime
  };
  const { kind, name, mime } = details;
  if (row.media_storage !== 'blob' || row.media_length === 0n) {
    return { status: 'unsupported', ...reference, reason: 'invalid_bytes' };
  }
  if (row.media_length > BigInt(maximumAttachmentBytes)) {
    return { status: 'unsupported', ...reference, reason: 'size_limit' };
  }
  if (typeof name !== 'string' || !name.trim() || name.length > 240
    || !name.isWellFormed() || controlCharacter.test(name) || typeof mime !== 'string'
    || mime.length > 120 || !mimeType.test(mime)
    || (kind !== 'document' && !inlineMedia.get(kind)?.has(mime.toLowerCase()))) {
    return { status: 'unsupported', ...reference, reason: 'invalid_metadata' };
  }
  return { status: 'ready', ...reference, ...details, bytesLength: Number(row.media_length) };
}

function describeMessage(workspaceId, row) {
  const id = legacyId(row.id);
  if (row.direction !== 'in' && row.direction !== 'out') {
    throw new Error('A mensagem legada possui uma direção inválida.');
  }
  return {
    id, direction: row.direction, createdAt: utcTimestamp(row.created_at), body: row.body, externalId: row.external_id,
    metadata: {
      sourceCreatedAt: row.created_at, account: row.account, channelId: row.channel_id,
      rawExternalId: row.raw_external_id, senderUserId: row.sender_user_id, senderUserName: row.sender_user_name,
      senderKind: row.sender_kind, receivedKind: row.received_kind, pipelineId: row.pipeline_id
    },
    attachment: describeAttachment(workspaceId, id, row)
  };
}

/** Lê uma conversa de uma cópia SQLite previamente congelada, com uma transação durante o consumo. */
export async function withLegacyHistorySnapshot({ filename, workspaceId, contactId }, consume) {
  if (!isPostgresWorkspaceId(workspaceId) || typeof consume !== 'function') {
    throw new TypeError('Informe a empresa e a operação de leitura do instantâneo legado.');
  }
  const contactKey = legacyId(contactId);
  const sourceId = BigInt(contactKey);
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    database.exec('PRAGMA query_only=ON; BEGIN');
    const lead = database.prepare('SELECT name, channel, address, email FROM leads WHERE id=?').get(sourceId);
    if (!lead) return { status: 'missing_contact' };
    const contact = { id: contactKey, name: lead.name, channel: lead.channel, address: lead.address, email: lead.email };

    const lookup = bigintStatement(database, `SELECT ${messageFields} FROM ${messageTables} WHERE m.lead_id=? AND m.id=?`);
    const earliest = bigintStatement(database, `SELECT ${messageFields} FROM ${messageTables}
      WHERE m.lead_id=? ORDER BY m.created_at, m.id LIMIT ${historyPageSize + 1}`);
    const later = bigintStatement(database, `SELECT ${messageFields} FROM ${messageTables}
      JOIN messages anchor ON anchor.lead_id=m.lead_id AND anchor.id=?
      WHERE m.lead_id=? AND (m.created_at, m.id)>(anchor.created_at, anchor.id)
      ORDER BY m.created_at, m.id LIMIT ${historyPageSize + 1}`);
    const loadBytes = database.prepare(`SELECT a.bytes FROM messages m JOIN audio_clips a ON a.id=m.audio_id
      WHERE m.lead_id=? AND m.id=? AND typeof(a.bytes)='blob' AND length(a.bytes) BETWEEN 1 AND ?`);

    const result = await consume({
      contact,
      listMessages({ after } = {}) {
        const rows = after === undefined ? earliest.all(sourceId) : later.all(BigInt(legacyId(after)), sourceId);
        return {
          messages: rows.slice(0, historyPageSize).map(row => describeMessage(workspaceId, row)),
          hasMore: rows.length > historyPageSize
        };
      },
      readAttachment(messageId) {
        const messageKey = legacyId(messageId);
        const sourceMessage = BigInt(messageKey);
        const row = lookup.get(sourceId, sourceMessage);
        if (!row) return { status: 'missing_message' };
        const attachment = describeAttachment(workspaceId, messageKey, row);
        if (attachment.status !== 'ready') return attachment;
        const stored = loadBytes.get(sourceId, sourceMessage, maximumAttachmentBytes)?.bytes;
        if (!(stored instanceof Uint8Array) || stored.byteLength !== attachment.bytesLength) {
          throw new Error('O tamanho do anexo mudou durante a leitura do instantâneo legado.');
        }
        const bytes = Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength);
        return { ...attachment, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
      }
    });
    return { status: 'ready', result };
  } finally {
    database.close();
  }
}
