import { isDeepStrictEqual } from 'node:util';
import { withLegacyHistorySnapshot } from './legacy-history.js';

async function visitMessages(snapshot, visit) {
  let after;
  let page;
  do {
    page = snapshot.listMessages({ after });
    for (const message of page.messages) await visit(message);
    after = page.messages.at(-1)?.id;
  } while (page.hasMore);
}

function checkSnapshotOrder(previous, message) {
  if (previous && (previous.createdAt > message.createdAt
    || (previous.createdAt === message.createdAt && BigInt(previous.id) >= BigInt(message.id)))) {
    throw new Error('A ordenação do horário legado difere do UTC. Reconcilie a conversa antes de migrar.');
  }
}

export function prepareLegacyMessage({ attachment, metadata, ...message }) {
  if (attachment.status !== 'ready' && attachment.status !== 'none') {
    throw new Error('A conversa possui mídia que exige reconciliação antes da importação.');
  }
  if (attachment.status !== 'ready') return { ...message, metadata };
  return { ...message, metadata: {
    ...metadata,
    legacyAttachmentId: attachment.legacyAttachmentId,
    attachmentId: attachment.id,
    attachmentKind: attachment.kind,
    attachmentName: attachment.name,
    attachmentMime: attachment.mime
  } };
}

/** A carga fica no armazenamento de ensaio até uma comparação externa autorizar o uso. */
export async function importLegacyHistory({ repository, attachments }, source) {
  const { workspaceId } = source;
  const snapshot = await withLegacyHistorySnapshot(source, async legacy => {
    const { contact } = legacy;
    let previous;
    await visitMessages(legacy, message => {
      checkSnapshotOrder(previous, message);
      if (message.attachment.status !== 'ready' && message.attachment.status !== 'none') {
        throw new Error('A conversa possui mídia que exige reconciliação antes da importação.');
      }
      previous = message;
    });
    if (!previous) return { status: 'missing_message', contactId: contact.id };

    let messages = 0;
    let media = 0;
    await visitMessages(legacy, async sourceMessage => {
      const message = prepareLegacyMessage(sourceMessage);
      try {
        if (!messages) await repository.createContactWithMessage(workspaceId, { contact, message });
        else await repository.addMessage(workspaceId, contact.id, message);
      } catch (error) {
        if (error.code !== '23505') throw error;
        const existing = await repository.getContactWithMessage(workspaceId, {
          contactId: contact.id, messageId: message.id
        });
        if (!isDeepStrictEqual(existing, { contact, message: { ...message, contactId: contact.id } })) {
          throw new Error('A mensagem de destino diverge da cópia legada. Reconcilie antes de repetir.', { cause: error });
        }
      }
      if (sourceMessage.attachment.status === 'ready') {
        const item = legacy.readAttachment(message.id);
        await attachments.create(workspaceId, {
          id: item.id, messageId: item.messageId, name: item.name, mime: item.mime, bytes: item.bytes
        });
        media += 1;
      }
      messages += 1;
    });
    const [recordCount, mediaCount] = await Promise.all([
      repository.countMessages(workspaceId, contact.id), attachments.countForContact(workspaceId, contact.id)
    ]);
    if (recordCount !== messages || mediaCount !== media) {
      throw new Error('O destino contém mensagens ou anexos ausentes da cópia legada. Reconcilie a conversa.');
    }
    return { status: 'imported', contactId: contact.id, messages, media };
  });
  return snapshot.status === 'ready' ? snapshot.result : snapshot;
}
