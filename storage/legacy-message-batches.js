import { createHash } from 'node:crypto';
import { inspectLegacyInboxBatch, readSelectedLegacyContacts } from './legacy-inbox-batches.js';
import { legacyId, utcTimestamp } from './legacy-snapshot.js';
import { readSelectedLegacyAttachment, readSelectedLegacyMessages } from './legacy-history.js';

const maximumPageSize = 80;
const formatVersion = 1;
const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function invalidHistory(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_INBOX_INVALID' });
}

function utcMillis(value) {
  const calendar = typeof value === 'string' && /^([+-][0-9]{6}|[0-9]{4})-([0-9]{2})-([0-9]{2})[Tt ]/.exec(value);
  if (!calendar) throw invalidHistory('O histórico contém um horário legado inválido.');
  const [year, month, day] = calendar.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lastDay = month === 2 && leap ? 29 : monthLengths[month - 1];
  if (!lastDay || day < 1 || day > lastDay) throw invalidHistory('O histórico contém um horário legado inválido.');
  try {
    return Date.parse(utcTimestamp(value));
  } catch {
    throw invalidHistory('O histórico contém um horário legado inválido.');
  }
}

function readMessagePages(database, batch, pageSize) {
  const byContact = new Map(batch.leadIds.map(contactId => [contactId, {
    contactId, messages: 0n, attachments: 0n, pages: [], previous: undefined
  }]));
  const attachment = database.prepare('PRAGMA main.table_info(messages)').all().some(column => column.name === 'audio_id')
    ? 'audio_id' : 'NULL AS audio_id';
  const query = database.prepare(`SELECT lead_id, id, created_at, ${attachment} FROM main.messages
    WHERE lead_id IN (${batch.leadIds.map(() => '?').join(', ')}) ORDER BY lead_id, created_at, id`);
  query.setReadBigInts(true);

  let messages = 0n;
  let attachments = 0n;
  for (const row of query.iterate(...batch.leadIds.map(id => BigInt(id)))) {
    const contact = byContact.get(legacyId(row.lead_id));
    if (!contact) throw invalidHistory('Uma mensagem saiu do escopo do lote de contatos.');
    const time = utcMillis(row.created_at);
    const previous = contact.previous;
    if (previous && (time < previous.time || (time === previous.time && row.id <= previous.id))) {
      throw invalidHistory('A ordem do histórico legado diverge da cronologia UTC.');
    }
    const hasAttachment = row.audio_id !== null;
    if (hasAttachment && (typeof row.audio_id !== 'bigint' || row.audio_id < 1n)) {
      throw invalidHistory('O histórico contém uma referência de mídia inválida.');
    }

    let page = contact.pages.at(-1);
    if (!page || page.messageIds.length === pageSize) {
      page = { pageNumber: contact.pages.length + 1, messageIds: [], attachmentCount: 0 };
      contact.pages.push(page);
    }
    page.messageIds.push(legacyId(row.id));
    contact.previous = { time, id: row.id };
    contact.messages += 1n;
    messages += 1n;
    if (hasAttachment) {
      page.attachmentCount += 1;
      contact.attachments += 1n;
      attachments += 1n;
    }
  }

  if (messages !== BigInt(batch.messageCount)) {
    throw invalidHistory('As páginas divergem da contagem de mensagens do lote.');
  }
  const contacts = [...byContact.values()].map(contact => ({
    contactId: contact.contactId, messageCount: contact.messages.toString(),
    attachmentCount: contact.attachments.toString(), pages: contact.pages
  }));
  return { messageCount: messages.toString(), attachmentCount: attachments.toString(), contacts };
}

function messagePlanScope(selection, pageSize) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > maximumPageSize) {
    throw new TypeError('Informe um tamanho de página entre 1 e 80.');
  }
  const { workspaceId, batchNumber, planSha256: inboxPlanSha256 } = selection;
  const planSha256 = createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.message-batches', formatVersion, inboxPlanSha256, workspaceId, batchNumber, pageSize
  ])).digest('hex');
  return { formatVersion, workspaceId, batchNumber, inboxPlanSha256, planSha256, pageSize };
}

/** Planeja páginas da conversa a partir de um lote conferido, sem ler conteúdo ou bytes da mídia. */
export async function planLegacyMessageBatches(directory, inventory, selection, { pageSize = maximumPageSize } = {}) {
  const selected = { ...selection };
  const scope = messagePlanScope(selected, pageSize);
  const result = await inspectLegacyInboxBatch(directory, inventory, selected,
    (database, batch) => readMessagePages(database, batch, pageSize));
  return { ...scope, ...result };
}

function inspectLegacyMessagePage(directory, inventory, selection, {
  contactId, pageNumber, historyPlanSha256, pageSize = maximumPageSize
} = {}, inspect) {
  const selected = { ...selection };
  const id = legacyId(contactId);
  const scope = messagePlanScope(selected, pageSize);
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || historyPlanSha256 !== scope.planSha256) {
    throw invalidHistory('A posição da página diverge do plano aceito do histórico.');
  }
  return inspectLegacyInboxBatch(directory, inventory, selected, (database, batch) => {
    const { contacts } = readMessagePages(database, batch, pageSize);
    const page = contacts.find(item => item.contactId === id)?.pages[pageNumber - 1];
    if (!page) throw invalidHistory('A página do contato não consta no plano verificado do histórico.');
    return inspect(database, scope, id, page);
  });
}

/** Seleciona uma página aceita e projeta seu conteúdo na mesma leitura imutável. */
export function readLegacyMessagePage(directory, inventory, selection, position) {
  return inspectLegacyMessagePage(directory, inventory, selection, position, (database, scope, id, page) => {
    const [contact] = readSelectedLegacyContacts(database, [id]);
    const messages = readSelectedLegacyMessages(database, scope.workspaceId, id, page.messageIds);
    if (messages.filter(message => message.attachment.status !== 'none').length !== page.attachmentCount) {
      throw invalidHistory('As referências de mídia da página divergem do plano do histórico.');
    }
    return { scope, contact, pageNumber: page.pageNumber, messages };
  });
}

/** Seleciona somente o objeto da mensagem que consta na página aceita. */
export function readLegacyMessageAttachment(directory, inventory, selection, position, messageId) {
  const selectedMessage = legacyId(messageId);
  return inspectLegacyMessagePage(directory, inventory, selection, position, (database, scope, id, page) => {
    if (!page.messageIds.includes(selectedMessage)) throw invalidHistory('A mensagem não consta na página verificada do histórico.');
    const { message, attachment } = readSelectedLegacyAttachment(database, scope.workspaceId, id, selectedMessage);
    return { scope, contactId: id, pageNumber: page.pageNumber, pageCount: page.messageIds.length, message, attachment };
  });
}
