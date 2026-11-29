import { createHash } from 'node:crypto';
import { inspectLegacyInboxBatch, readSelectedLegacyContacts } from './legacy-inbox-batches.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { readSelectedLegacyAttachment, readSelectedLegacyMessages, targetAttachmentId } from './legacy-history.js';

const maximumPageSize = 80;
const formatVersion = 1;

function invalidHistory(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_INBOX_INVALID' });
}

function utcMillis(value) {
  try {
    return legacyUtcMillis(value);
  } catch {
    throw invalidHistory('O histórico contém um horário legado inválido.');
  }
}

function readMessagePages(database, batch, pageSize, recordAttachment) {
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
      recordAttachment?.(contact.contactId, page.pageNumber, legacyId(row.id), legacyId(row.audio_id));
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

/** Projeta as referências necessárias à conciliação sem ler o corpo nem os bytes da mídia. */
export function projectLegacyMessageBatches(database, workspaceId, batches, planSha256, pageSize) {
  return batches.map(batch => {
    const scope = messagePlanScope({ workspaceId, batchNumber: batch.batchNumber, planSha256 }, pageSize);
    const byPage = new Map();
    const { contacts } = readMessagePages(database, batch, pageSize, (contactId, pageNumber, messageId, audioId) => {
      const key = `${contactId}:${pageNumber}`;
      const references = byPage.get(key) ?? [];
      references.push({ id: targetAttachmentId(workspaceId, messageId, audioId), messageId });
      byPage.set(key, references);
    });
    return { scope, contacts: contacts.map(({ contactId, pages }) => ({ contactId,
      pages: pages.map(page => ({ ...page, attachments: byPage.get(`${contactId}:${page.pageNumber}`) ?? [] })) })) };
  });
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
