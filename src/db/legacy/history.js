import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { legacyId, utcTimestamp } from './snapshot.js';
import { maximumAttachmentBytes } from '../inbox/message-attachments.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';

const historyPageSize = 80;
const inlineMedia = new Map([
  ['audio', new Set(['audio/ogg'])],
  ['image', new Set(['image/jpeg', 'image/png'])],
  ['video', new Set(['video/mp4'])]
]);
const mimeType = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;
const controlCharacter = /[\x00-\x1f\x7f]/;
const legacyAudio = { kind: 'audio', name: 'Áudio.ogg', mime: 'audio/ogg' };

export function isLegacyAttachmentMetadata({ kind, name, mime }) {
  return typeof name === 'string' && name.trim().length > 0 && name.length <= 240 && name.isWellFormed()
    && !controlCharacter.test(name) && typeof mime === 'string' && mime.length <= 120 && mimeType.test(mime)
    && (kind === 'document' || Boolean(inlineMedia.get(kind)?.has(mime.toLowerCase())));
}

const optionalFields = {
  account: 'NULL', channel_id: 'NULL', raw_external_id: 'm.external_id', sender_user_id: 'NULL', sender_user_name: 'NULL',
  sender_kind: "'unknown'", received_kind: "'legacy'", pipeline_id: "'default'", audio_id: 'NULL'
};

function messageSource(database) {
  const columns = new Set(database.prepare('PRAGMA main.table_info(messages)').all().map(row => row.name));
  const tables = new Set(database.prepare('PRAGMA main.table_list').all().filter(row => row.type === 'table').map(row => row.name));
  const hasMedia = columns.has('audio_id') && tables.has('audio_clips');
  const hasDetails = hasMedia && tables.has('attachment_details');
  const optional = Object.entries(optionalFields).map(([name, fallback]) => columns.has(name) ? `m.${name}` : `${fallback} AS ${name}`);
  const mediaFields = hasMedia ? 'a.id AS media_id, typeof(a.bytes) AS media_storage, length(a.bytes) AS media_length'
    : 'NULL AS media_id, NULL AS media_storage, NULL AS media_length';
  const detailsFields = hasDetails ? 'd.id AS media_details_id, d.kind AS media_kind, d.name AS media_name, d.mime AS media_mime'
    : 'NULL AS media_details_id, NULL AS media_kind, NULL AS media_name, NULL AS media_mime';
  const fields = ['m.id, m.external_id, m.direction, m.body, m.created_at', ...optional, mediaFields, detailsFields].join(', ');
  const from = ['main.messages m'];
  if (hasMedia) from.push('LEFT JOIN main.audio_clips a ON a.id = m.audio_id');
  if (hasDetails) from.push('LEFT JOIN main.attachment_details d ON d.id = m.audio_id');
  return { select: `SELECT ${fields} FROM ${from.join(' ')}`, hasMedia };
}

function bigintStatement(database, sql) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement;
}

export function targetAttachmentId(workspaceId, messageId, legacyAttachmentId) {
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
  if (row.media_storage !== 'blob' || row.media_length === 0n) {
    return { status: 'unsupported', ...reference, reason: 'invalid_bytes' };
  }
  if (row.media_length > BigInt(maximumAttachmentBytes)) {
    return { status: 'unsupported', ...reference, reason: 'size_limit' };
  }
  if (!isLegacyAttachmentMetadata(details)) {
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

/** Lê as mensagens já selecionadas no handle imutável do lote. */
export function readSelectedLegacyMessages(database, workspaceId, contactId, messageIds) {
  const keys = messageIds.map(legacyId);
  const { select } = messageSource(database);
  const query = bigintStatement(database, `${select}
    WHERE m.lead_id=? AND m.id IN (${keys.map(() => '?').join(', ')})`);
  const rows = query.all(BigInt(legacyId(contactId)), ...keys.map(id => BigInt(id)));
  const byId = new Map(rows.map(row => [legacyId(row.id), row]));
  if (rows.length !== keys.length || byId.size !== keys.length || keys.some(id => !byId.has(id))) {
    throw Object.assign(new Error('As mensagens encontradas divergem da página verificada.'), { code: 'LEGACY_INBOX_INVALID' });
  }
  return keys.map(id => describeMessage(workspaceId, byId.get(id)));
}

function attachmentBytesQuery(database) {
  return database.prepare(`SELECT a.bytes FROM main.messages m JOIN main.audio_clips a ON a.id=m.audio_id
    WHERE m.lead_id=? AND m.id=? AND typeof(a.bytes)='blob' AND length(a.bytes) BETWEEN 1 AND ?`);
}

function readAttachmentBytes(query, contactId, sourceMessage, attachment) {
  const stored = query.get(contactId, sourceMessage, maximumAttachmentBytes)?.bytes;
  if (!(stored instanceof Uint8Array) || stored.byteLength !== attachment.bytesLength) {
    throw new Error('O tamanho do anexo mudou durante a leitura do instantâneo legado.');
  }
  const bytes = Buffer.from(stored.buffer, stored.byteOffset, stored.byteLength);
  return { ...attachment, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Lê um único objeto depois de confirmar a mensagem na cópia imutável. */
export function readSelectedLegacyAttachment(database, workspaceId, contactId, messageId) {
  const [message] = readSelectedLegacyMessages(database, workspaceId, contactId, [messageId]);
  if (message.attachment.status !== 'ready') {
    throw Object.assign(new Error('A mídia selecionada não está disponível para importação.'), { code: 'LEGACY_INBOX_INVALID' });
  }
  return { message, attachment: readAttachmentBytes(attachmentBytesQuery(database), BigInt(contactId), BigInt(messageId), message.attachment) };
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
    const email = database.prepare('PRAGMA main.table_info(leads)').all().some(row => row.name === 'email') ? 'email' : 'NULL AS email';
    const lead = database.prepare(`SELECT name, channel, address, ${email} FROM main.leads WHERE id=?`).get(sourceId);
    if (!lead) return { status: 'missing_contact' };
    const contact = { id: contactKey, name: lead.name, channel: lead.channel, address: lead.address, email: lead.email };

    const { select, hasMedia } = messageSource(database);
    const lookup = bigintStatement(database, `${select} WHERE m.lead_id=? AND m.id=?`);
    const earliest = bigintStatement(database, `${select}
      WHERE m.lead_id=? ORDER BY m.created_at, m.id LIMIT ${historyPageSize + 1}`);
    const later = bigintStatement(database, `${select}
      JOIN main.messages anchor ON anchor.lead_id=m.lead_id AND anchor.id=?
      WHERE m.lead_id=? AND (m.created_at, m.id)>(anchor.created_at, anchor.id)
      ORDER BY m.created_at, m.id LIMIT ${historyPageSize + 1}`);
    const loadBytes = hasMedia ? attachmentBytesQuery(database) : null;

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
        return readAttachmentBytes(loadBytes, sourceId, sourceMessage, attachment);
      }
    });
    return { status: 'ready', result };
  } finally {
    database.close();
  }
}
