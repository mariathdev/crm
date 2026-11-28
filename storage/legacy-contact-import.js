import { deterministicImportBatchId } from './import-batches.js';
import { readLegacyInboxContactBatch } from './legacy-inbox-batches.js';

export function legacyContactBatchMetadata(workspaceId, planSha256, batchNumber, expectedCount) {
  return {
    batchId: deterministicImportBatchId(['follow-leadz.crm.import-contacts', 1, workspaceId, planSha256, batchNumber]),
    domain: 'contatos', transformVersion: 1, batchNumber, manifestSha256: planSha256, expectedCount
  };
}

/** Opera sobre a cópia congelada e registra somente a projeção pelo repositório cifrado. */
export async function importLegacyContactBatch(repository, directory, inventory, selection) {
  const selected = { ...selection };
  const contacts = await readLegacyInboxContactBatch(directory, inventory, selected);
  const { workspaceId, planSha256, batchNumber } = selected;
  return repository.applyContactImportBatch(workspaceId, {
    batch: legacyContactBatchMetadata(workspaceId, planSha256, batchNumber, contacts.length),
    contacts
  });
}
