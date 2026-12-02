import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

export function legacyId(value) {
  if ((typeof value === 'number' && Number.isSafeInteger(value)) || typeof value === 'bigint') {
    value = String(value);
  }
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value) || BigInt(value) > 9223372036854775807n) {
    throw new TypeError('Informe um identificador positivo do SQLite legado.');
  }
  return value;
}

export function utcTimestamp(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(value)) {
    throw new Error('A mensagem legada não possui um horário com fuso reconhecido.');
  }
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime())) throw new Error('A mensagem legada tem data inválida.');
  return timestamp.toISOString();
}

const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Reject calendar dates that JavaScript would otherwise normalize to a different day. */
export function legacyUtcMillis(value) {
  const calendar = typeof value === 'string' && /^([+-][0-9]{6}|[0-9]{4})-([0-9]{2})-([0-9]{2})[Tt ]/.exec(value);
  if (!calendar) throw new TypeError('Informe a data legada com fuso horário.');
  const [year, month, day] = calendar.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = month === 2 && leap ? 29 : monthLengths[month - 1];
  if (!lastDay || day < 1 || day > lastDay) throw new TypeError('O calendário legado é inválido.');
  return Date.parse(utcTimestamp(value));
}

/** Leitura de uma cópia consistente do banco de uma empresa, sem executar migrações SQLite. */
export function readLegacyContactPair({ filename, contactId, messageId }) {
  const contactKey = legacyId(contactId);
  const messageKey = messageId === undefined ? undefined : legacyId(messageId);
  const database = new DatabaseSync(filename, { readOnly: true });
  try {
    database.exec('BEGIN');
    const leadQuery = database.prepare('SELECT * FROM leads WHERE id=?');
    leadQuery.setReadBigInts(true);
    const lead = leadQuery.get(BigInt(contactKey));
    if (!lead) return { status: 'missing_contact' };

    const messageQuery = messageKey === undefined
      ? database.prepare('SELECT * FROM messages WHERE lead_id=? ORDER BY created_at, id LIMIT 1')
      : database.prepare('SELECT * FROM messages WHERE lead_id=? AND id=?');
    messageQuery.setReadBigInts(true);
    const message = messageKey === undefined
      ? messageQuery.get(lead.id)
      : messageQuery.get(lead.id, BigInt(messageKey));
    if (!message) return { status: 'missing_message', contactId: contactKey };
    const resolvedMessage = legacyId(message.id);
    if (message.audio_id != null) {
      return { status: 'requires_attachment', contactId: contactKey, messageId: resolvedMessage };
    }
    return {
      status: 'ready',
      contact: { id: contactKey, name: lead.name, channel: lead.channel, address: lead.address, email: lead.email ?? null },
      message: {
        id: resolvedMessage, direction: message.direction, createdAt: utcTimestamp(message.created_at),
        body: message.body, externalId: message.external_id
      }
    };
  } finally {
    database.close();
  }
}

/** Ensaio unitário de carga idempotente. Um conflito com conteúdo diferente requer reconciliação. */
export async function importLegacyContactPair(repository, workspaceId, source) {
  const { status, contact, message, ...blocked } = readLegacyContactPair(source);
  if (status !== 'ready') return { status, ...blocked };

  const ids = { contactId: contact.id, messageId: message.id };
  try {
    await repository.createContactWithMessage(workspaceId, { contact, message });
    return { status: 'imported', ...ids };
  } catch (error) {
    if (error.code !== '23505') throw error;
    const stored = await repository.getContactWithMessage(workspaceId, ids);
    const comparison = { contact, message: { ...message, contactId: contact.id } };
    if (!isDeepStrictEqual(stored, comparison)) {
      throw new Error('O registro de destino difere da cópia legada. Reconcilie antes de repetir.', { cause: error });
    }
    return { status: 'already_imported', ...ids };
  }
}
