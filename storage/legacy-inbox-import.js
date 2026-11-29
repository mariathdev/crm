import { isDeepStrictEqual } from 'node:util';
import { createContactMessageRepository } from './contact-messages.js';
import { checkpointProjection, readImportAudit } from './import-audit.js';
import { createMessageAttachmentRepository } from './message-attachments.js';
import { identityBatchId, identityBatchMetadata, importLegacyMemberships } from './import-memberships.js';
import { attachmentCheckpoint, importLegacyAttachment } from './legacy-attachment-import.js';
import { importLegacyContactBatch, legacyContactBatchMetadata } from './legacy-contact-import.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectLegacyInboxPlan, legacyInboxPlanSha256, planLegacyInboxBatches } from './legacy-inbox-batches.js';
import { planLegacyMessageBatches, projectLegacyMessageBatches } from './legacy-message-batches.js';
import { importLegacyMessagePageWithReferences, legacyMessagePageCheckpoint } from './legacy-message-import.js';
import { withWorkspaceTransaction } from './postgres.js';

const importReasons = new Set([
  'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_MISSING',
  'LEGACY_IDENTITY_INVALID', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_INBOX_INVALID', 'LEGACY_INBOX_DESTINATION_MISMATCH',
  'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'IMPORT_MEMBERSHIPS_MISMATCH', 'IMPORT_CONTACTS_MISMATCH',
  'IMPORT_MESSAGES_MISMATCH', 'IMPORT_MESSAGE_CONTACT_MISMATCH', 'CONTACT_LOOKUP_INVALID', 'RECORD_ENVELOPE_INVALID',
  'RECORD_KEY_UNAVAILABLE', 'ATTACHMENT_SOURCE_MISMATCH', 'ATTACHMENT_CONFLICT', 'ATTACHMENT_OBJECT_INVALID',
  'ATTACHMENT_OBJECT_MISSING', 'LEGACY_INBOX_AUDIT_REQUIRED', 'LEGACY_INBOX_AUDIT_DESTINATION_MISMATCH',
  'EACCES', 'ENOSPC', 'ENOENT', 'EEXIST', '23503', '23505', '40001', '40P01', '42501', '57014'
]);
const inboxDomains = ['identidade', 'contatos', 'mensagens', 'anexos'];

async function atPosition(position, operation) {
  try {
    return await operation();
  } catch (error) {
    const reason = importReasons.has(error?.code) ? error.code : 'IMPORT_FAILED';
    throw Object.assign(new Error('A migração da caixa de entrada foi interrompida na posição registrada.'), {
      code: 'LEGACY_INBOX_IMPORT_FAILED', position, reason
    });
  }
}

function reconciliationMismatch() {
  return Object.assign(new Error('As referências do destino divergem da caixa de entrada planejada.'),
    { code: 'LEGACY_INBOX_DESTINATION_MISMATCH' });
}

const byNumericId = (a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
const byText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

async function reconcileWorkspace(pool, workspaceId, expected) {
  // Uma instrução dá a todas as contagens a mesma visão MVCC da empresa.
  const { rows: [actual] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
    SELECT COALESCE((SELECT jsonb_agg(jsonb_build_array(user_id, batch_id::text) ORDER BY user_id COLLATE "C", batch_id)
      FROM crm.imported_memberships WHERE workspace_id = $1), '[]'::jsonb) AS memberships,
      ARRAY(SELECT c.id::text FROM crm.contacts c WHERE c.workspace_id = $1 ORDER BY c.id) AS contacts,
      COALESCE((SELECT jsonb_agg(jsonb_build_array(contact_id::text, id::text) ORDER BY id)
        FROM crm.messages WHERE workspace_id = $1), '[]'::jsonb) AS messages,
      COALESCE((SELECT jsonb_agg(jsonb_build_array(id::text, message_id::text) ORDER BY id)
        FROM crm.message_attachments WHERE workspace_id = $1), '[]'::jsonb) AS attachments,
      COALESCE((SELECT jsonb_agg(jsonb_build_array(batch_id::text, domain, batch_number, transform_version,
        encode(manifest_sha256, 'hex'), record_count) ORDER BY batch_id) FROM crm.import_batches
        WHERE workspace_id = $1 AND domain = ANY($2::text[])), '[]'::jsonb) AS checkpoints
  `, [workspaceId, inboxDomains]));
  expected.messages.sort((a, b) => byNumericId(a[1], b[1]));
  expected.attachments.sort((a, b) => byText(a[0], b[0]));
  expected.checkpoints.sort((a, b) => byText(a[0], b[0]));
  if (!isDeepStrictEqual(actual, expected)) throw reconciliationMismatch();
  return Object.fromEntries(Object.entries(expected).map(([domain, records]) => [domain, records.length]));
}

function membershipReferences(identity, workspaceId) {
  const batchId = identityBatchId(workspaceId, identity.manifestSha256);
  return identity.memberships.filter(member => member.workspaceId === workspaceId).map(member => member.userId)
    .sort(byText).map(id => [id, batchId]);
}

async function auditWorkspaces(pool, auditPool, workspaceIds, complete) {
  const audit = await readImportAudit(pool, auditPool, workspaceIds[0], `ARRAY(SELECT workspace_id FROM (
    SELECT workspace_id FROM crm.imported_memberships UNION SELECT workspace_id FROM crm.contacts
    UNION SELECT workspace_id FROM crm.messages UNION SELECT workspace_id FROM crm.message_attachments
    UNION SELECT workspace_id FROM crm.import_batches WHERE domain = ANY($2::text[])
  ) AS workspaces ORDER BY workspace_id COLLATE "C")`, [inboxDomains]);
  if (!audit?.backup) throw Object.assign(new Error('A auditoria requer o papel de backup.'), { code: 'LEGACY_INBOX_AUDIT_REQUIRED' });
  if (!audit.same_database) {
    throw Object.assign(new Error('A auditoria e a carga não apontam para a mesma base.'), { code: 'LEGACY_INBOX_AUDIT_DESTINATION_MISMATCH' });
  }
  const allowed = new Set(workspaceIds);
  if (audit.workspaces.some(id => !allowed.has(id)) || (complete && audit.workspaces.length !== allowed.size)) {
    throw reconciliationMismatch();
  }
}

/** Conciliação de metadados da caixa antes da carga de domínios que dependem dela. */
export async function planLegacyInboxPrerequisites(directory, manifest, { batchSize, pageSize }) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 80) throw new TypeError('Informe um tamanho de página entre 1 e 80.');
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const planSha256 = legacyInboxPlanSha256(identity.manifestSha256, batchSize);
  const byWorkspace = new Map();
  const plan = await inspectLegacyInboxPlan(directory, manifest, batchSize, (database, workspaceId, batches) => {
    byWorkspace.set(workspaceId, projectLegacyMessageBatches(database, workspaceId, batches, planSha256, pageSize));
  });
  if (plan.planSha256 !== planSha256) throw reconciliationMismatch();

  const expected = new Map();
  for (const { workspaceId, batches } of plan.workspaces) {
    const memberships = membershipReferences(identity, workspaceId);
    const contacts = batches.flatMap(({ leadIds }) => leadIds);
    const messages = [];
    const attachments = [];
    const checkpoints = [checkpointProjection(identityBatchMetadata(workspaceId, plan.manifestSha256, memberships.length))];
    for (const { batchNumber, leadIds } of batches) {
      checkpoints.push(checkpointProjection(legacyContactBatchMetadata(workspaceId, planSha256, batchNumber, leadIds.length)));
    }
    for (const { scope, contacts: history } of byWorkspace.get(workspaceId) ?? []) {
      for (const { contactId, pages } of history) {
        for (const { pageNumber, messageIds, attachments: references } of pages) {
          const page = legacyMessagePageCheckpoint(scope, contactId, pageNumber, messageIds.length);
          checkpoints.push(checkpointProjection(page));
          for (const id of messageIds) messages.push([contactId, id]);
          for (const reference of references) {
            attachments.push([reference.id, reference.messageId]);
            checkpoints.push(checkpointProjection(attachmentCheckpoint(page, reference)));
          }
        }
      }
    }
    expected.set(workspaceId, { memberships, contacts, messages, attachments, checkpoints });
  }
  return { plan, expected };
}

export async function verifyLegacyInboxPrerequisites(pool, auditPool, { plan, expected }) {
  await auditWorkspaces(pool, auditPool, plan.workspaces.map(({ workspaceId }) => workspaceId), true);
  for (const [workspaceId, rows] of expected) {
    await atPosition({ workspaceId, stage: 'inbox' }, () => reconcileWorkspace(pool, workspaceId, rows));
  }
}

/** Migração offline. O chamador fornece o manifesto aceito e um destino de ensaio isolado. */
export async function importLegacyInbox({ pool, auditPool, keyProvider, readLookupKeyIds, store }, directory, acceptedInventory, {
  batchSize = 100, pageSize = 80
} = {}) {
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 80) {
    throw new TypeError('Informe um tamanho de página entre 1 e 80.');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new TypeError('Informe um tamanho de lote entre 1 e 100.');
  }
  const { manifest, identity, plan } = await atPosition({ stage: 'source' }, async () => {
    const manifest = structuredClone(acceptedInventory);
    const identity = await reconcileLegacyIdentity(directory, manifest);
    const plan = await planLegacyInboxBatches(directory, manifest, { batchSize });
    return { manifest, identity, plan };
  });
  const repository = createContactMessageRepository({ pool, keyProvider, readLookupKeyIds });
  const media = createMessageAttachmentRepository({ pool, keyProvider, store });
  const workspaceIds = plan.workspaces.map(workspace => workspace.workspaceId);
  await atPosition({ stage: 'destination' }, () => auditWorkspaces(pool, auditPool, workspaceIds, false));
  const report = [];
  for (const workspace of plan.workspaces) {
    const { workspaceId, status, batches } = workspace;
    const memberships = membershipReferences(identity, workspaceId);
    const expected = { memberships, contacts: [], messages: [], attachments: [], checkpoints: [] };
    let replayed = 0;
    function confirm(checkpoint) {
      expected.checkpoints.push(checkpointProjection(checkpoint));
      if (checkpoint.replayed) replayed += 1;
    }

    confirm(await atPosition({ workspaceId, stage: 'identity' }, () => importLegacyMemberships(pool, identity, workspaceId)));
    for (const { batchNumber, leadIds } of batches) {
      const scope = { workspaceId, batchNumber };
      const selection = { ...scope, planSha256: plan.planSha256, batchSize };
      confirm(await atPosition({ ...scope, stage: 'contacts' }, () => importLegacyContactBatch(repository, directory, manifest, selection)));
      expected.contacts.push(...leadIds);
      const history = await atPosition({ ...scope, stage: 'history' }, () =>
        planLegacyMessageBatches(directory, manifest, selection, { pageSize }));
      for (const { contactId, pages } of history.contacts) {
        for (const { pageNumber, messageIds, attachmentCount } of pages) {
          const coordinates = { ...scope, contactId, pageNumber };
          const position = { contactId, pageNumber, historyPlanSha256: history.planSha256, pageSize };
          const loaded = await atPosition({ ...coordinates, stage: 'messages' }, async () => {
            const result = await importLegacyMessagePageWithReferences(repository, directory, manifest, selection, position);
            if (result.references.length !== attachmentCount) throw reconciliationMismatch();
            return result;
          });
          confirm(loaded.checkpoint);
          expected.messages.push(...messageIds.map(messageId => [contactId, messageId]));
          for (const { id, messageId } of loaded.references) {
            const attachment = await atPosition({ ...coordinates, messageId, stage: 'attachment' }, async () => {
              const result = await importLegacyAttachment(media, directory, manifest, selection, position, messageId);
              if (result.id !== id || result.messageId !== messageId) throw reconciliationMismatch();
              return result;
            });
            confirm(attachment.checkpoint);
            expected.attachments.push([id, messageId]);
          }
        }
      }
    }
    const totals = await atPosition({ workspaceId, stage: 'reconcile' }, () => reconcileWorkspace(pool, workspaceId, expected));
    report.push({ workspaceId, status, totals, replayed });
  }
  await atPosition({ stage: 'destination' }, () => auditWorkspaces(pool, auditPool, workspaceIds, true));
  return { manifestSha256: plan.manifestSha256, planSha256: plan.planSha256, batchSize, pageSize, workspaces: report };
}
