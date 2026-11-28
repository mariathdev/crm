import { createHash } from 'node:crypto';
import { readLegacyInboxContactBatch } from './legacy-inbox-batches.js';

function contactBatchId(workspaceId, planSha256, batchNumber) {
  const input = JSON.stringify(['follow-leadz.crm.import-contacts', 1, workspaceId, planSha256, batchNumber]);
  const digest = createHash('sha256').update(input).digest().subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return digest.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** Opera sobre a cópia congelada e registra somente a projeção pelo repositório cifrado. */
export async function importLegacyContactBatch(repository, directory, inventory, selection) {
  const selected = { ...selection };
  const contacts = await readLegacyInboxContactBatch(directory, inventory, selected);
  const { workspaceId, planSha256, batchNumber } = selected;
  return repository.applyContactImportBatch(workspaceId, {
    batch: {
      batchId: contactBatchId(workspaceId, planSha256, batchNumber), domain: 'contatos', transformVersion: 1,
      batchNumber, manifestSha256: planSha256, expectedCount: contacts.length
    },
    contacts
  });
}
