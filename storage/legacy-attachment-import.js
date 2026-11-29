import { createHash } from 'node:crypto';
import { prepareLegacyMessage } from './legacy-history-import.js';
import { readLegacyMessageAttachment } from './legacy-message-batches.js';
import { legacyMessagePageCheckpoint } from './legacy-message-import.js';

export function attachmentCheckpoint(page, attachment) {
  const manifestSha256 = createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.import-attachments', 1, page.batchId, attachment.messageId, attachment.id
  ])).digest('hex');
  const digest = Buffer.from(manifestSha256, 'hex').subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const batchId = digest.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return { batchId, domain: 'anexos', transformVersion: 1, batchNumber: 1, manifestSha256, expectedCount: 1 };
}

/** Importa e reconcilia os bytes de uma única referência já presente na página de mensagens. */
export async function importLegacyAttachment(repository, directory, inventory, selection, position, messageId) {
  const { scope, contactId, pageNumber, pageCount, message, attachment } =
    await readLegacyMessageAttachment(directory, inventory, selection, position, messageId);
  try {
    const sourcePage = legacyMessagePageCheckpoint(scope, contactId, pageNumber, pageCount);
    return await repository.applyAttachmentImport(scope.workspaceId, {
      attachment, message: prepareLegacyMessage(message), contactId, sourcePage, batch: attachmentCheckpoint(sourcePage, attachment)
    });
  } finally {
    attachment.bytes.fill(0);
  }
}
