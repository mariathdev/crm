import { createHash } from 'node:crypto';
import { prepareLegacyMessage } from './legacy-history-import.js';
import { readLegacyMessagePage } from './legacy-message-batches.js';

export function legacyMessagePageCheckpoint(scope, contactId, pageNumber, expectedCount) {
  const manifestSha256 = createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.message-import-contact', 1, scope.planSha256, contactId
  ])).digest('hex');
  const digest = createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.import-messages', 1, manifestSha256, pageNumber
  ])).digest().subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const batchId = digest.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return { batchId, domain: 'mensagens', transformVersion: 1, batchNumber: pageNumber, manifestSha256, expectedCount };
}

/** Importa os envelopes e referências da página. A carga dos bytes de mídia é independente. */
export async function importLegacyMessagePage(repository, directory, inventory, selection, position) {
  const { scope, contact, pageNumber, messages } = await readLegacyMessagePage(directory, inventory, selection, position);
  const prepared = messages.map(prepareLegacyMessage);
  return repository.applyMessageImportBatch(scope.workspaceId, {
    contact, contactSource: { planSha256: scope.inboxPlanSha256, batchNumber: scope.batchNumber },
    batch: legacyMessagePageCheckpoint(scope, contact.id, pageNumber, prepared.length), messages: prepared
  });
}
