import { isDeepStrictEqual } from 'node:util';
import { verifyContactImportBatch } from './contact-messages.js';
import { createEmailContactAuthority } from './email-contact-authority.js';
import { createEmailMessageRepository, emailMessageCheckpoint, emailMessagePosition } from './email-messages.js';
import { corroborateEmailReplies } from './email-reply-evidence.js';
import { checkpointProjection, withEmailImportAudit } from './import-audit.js';
import { identityBatchId } from './import-memberships.js';
import { legacyContactBatchMetadata } from './legacy-contact-import.js';
import { prepareLegacyEmailImport, readPreparedEmailReplyCoordinates, withPreparedLegacyEmail } from './legacy-email.js';
import { inspectLegacyInboxPlan, readSelectedLegacyContacts } from './legacy-inbox-batches.js';
import { inspectAcceptedLegacyInbox } from './legacy-inventory.js';
import { hasOperationTable, legacyLeadCreationIssue } from './legacy-operations-source.js';
import { legacyId } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const envelopeColumns = "envelope_version, key_id, pg_catalog.encode(pg_catalog.sha256(nonce || tag || ciphertext),'hex')";
const archiveProjection = `jsonb_build_object(
  'messages', ARRAY(SELECT jsonb_build_array(ordinal, batch_id, identity_batch_id, pg_catalog.encode(email_plan_sha256,'hex'),
      ${envelopeColumns}, mailbox_ordinal, pg_catalog.encode(mailbox_archive_sha256,'hex'),
      direction, delivery, content, sent_copy, origin, author_state, lead_state, reply_state, remote_state, attachment_count,
      attachment_state, delivery_paused, mailbox_batch_id, mailbox_key_id, mailbox_envelope_version, mailbox_connection_kind)
    FROM crm.email_messages WHERE workspace_id=$1 AND source_manifest_sha256=$2 ORDER BY ordinal),
  'mailboxes', ARRAY(SELECT jsonb_build_array(ordinal, envelope_version, key_id, pg_catalog.encode(archive_sha256,'hex'),
      visibility, lifecycle, verification, owner_state, connection_kind, native_grant, synchronization_paused, send_paused, native_activation_paused)
    FROM crm.email_mailboxes WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND ordinal IN
      (SELECT mailbox_ordinal FROM crm.email_messages WHERE workspace_id=$1 AND source_manifest_sha256=$2) ORDER BY ordinal),
  'contacts', ARRAY(SELECT jsonb_build_array(id::text, ${envelopeColumns}) FROM crm.contacts WHERE workspace_id=$1 ORDER BY id),
  'checkpoints', ARRAY(SELECT jsonb_build_array(batch_id, domain, batch_number, transform_version,
      pg_catalog.encode(manifest_sha256,'hex'), record_count) FROM crm.import_batches WHERE workspace_id=$1 AND (
      (domain IN ('mensagens-email','caixas-email') AND manifest_sha256=$3) OR (domain='contatos' AND manifest_sha256=$4)
      OR batch_id=$5) ORDER BY batch_id),
  'actors', (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(COALESCE(jsonb_agg(
      jsonb_build_array(user_id, active, user_active) ORDER BY user_id COLLATE "C")::text, '[]'), 'UTF8')), 'hex')
    FROM crm.imported_memberships WHERE workspace_id=$1 AND batch_id=$5)
)`;
const knownFailures = new Set([
  'EMAIL_LEAD_SCOPE_INVALID', 'EMAIL_LEAD_DESTINATION_MISMATCH', 'EMAIL_LEAD_PORTS_REQUIRED',
  'EMAIL_IMPORT_AUDIT_REQUIRED', 'EMAIL_IMPORT_WRITER_REQUIRED', 'EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'EMAIL_IMPORT_AUDIT_SESSION_LOST', 'LEGACY_PATH_INVALID', 'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING',
  'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING', 'LEGACY_INBOX_INVALID',
  'LEGACY_INVENTORY_MISMATCH', 'LEGACY_EMAIL_INVALID', 'LEGACY_EMAIL_READ_FAILED',
  'IMPORT_EMAIL_MESSAGE_MISMATCH', 'IMPORT_EMAIL_MAILBOX_MISMATCH', 'IMPORT_EMAIL_MESSAGE_ARCHIVE_FAILED',
  'IMPORT_CONTACTS_MISMATCH', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE', 'EMAIL_CONTACT_AUTHORITY_INVALID', '42501'
]);
const provenanceIssues = new Set([
  'message_lead_recorded_at_invalid', 'message_lead_creation_unknown', 'message_lead_newer_than_record'
]);

function failure(code = 'EMAIL_LEAD_DESTINATION_MISMATCH') {
  return Object.assign(new Error('O vínculo entre o e-mail e o contato não pôde ser conciliado.'), { code });
}

function positions(replies) {
  const sanitized = new WeakSet();
  return async (position, operation) => {
    try { return await operation(); }
    catch (error) {
      if (sanitized.has(error)) throw error;
      let reason = 'RECONCILIATION_FAILED';
      try {
        const code = error?.code;
        if (knownFailures.has(code)) reason = code;
      } catch { /* Dependency errors may contain customer data. */ }
      const summary = replies ? Object.assign(new Error('A referência de resposta do e-mail não pôde ser conciliada.'),
        { code: 'EMAIL_REPLY_RECONCILIATION_FAILED' }) : failure('EMAIL_LEAD_RECONCILIATION_FAILED');
      const outcome = Object.freeze(Object.assign(summary, { position: Object.freeze(position), reason }));
      sanitized.add(outcome);
      throw outcome;
    }
  };
}

export async function prepareLegacyEmailLeadScope(directory, inventory, options, preparedEmail) {
  const { workspaceId, batchSize = 100 } = options ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw failure('EMAIL_LEAD_SCOPE_INVALID');
  }
  const manifest = structuredClone(inventory);
  const inbox = await inspectLegacyInboxPlan(directory, manifest, batchSize);
  const prepared = preparedEmail ?? await prepareLegacyEmailImport(directory, manifest);
  const { manifestSha256: sourceManifestSha256, emailPlanSha256 } = prepared.plan;
  const mail = prepared.plan.workspaces.find(workspace => workspace.workspaceId === workspaceId);
  const company = inbox.workspaces.find(workspace => workspace.workspaceId === workspaceId);
  if (inbox.manifestSha256 !== sourceManifestSha256 || !mail || !company) throw failure('EMAIL_LEAD_SCOPE_INVALID');
  const source = manifest.workspaces.find(({ id }) => id === workspaceId).databases.find(database => database.file.endsWith('inbox.sqlite'));
  const selection = { workspaceId, sourceManifestSha256, emailPlanSha256 };
  const batches = company.batches.map(({ batchNumber, leadIds }) => ({
    leadIds, checkpoint: legacyContactBatchMetadata(workspaceId, inbox.planSha256, batchNumber, leadIds.length)
  }));
  return { selection, inboxPlanSha256: inbox.planSha256, batchSize, prepared, source, mail, batches };
}

function columns(database, table) {
  return new Set(database.prepare(`PRAGMA main.table_info(${table})`).all().map(row => row.name));
}

function contactEvidence(database, { source, batches }) {
  const counts = new Map(source.tables.map(({ name, rows }) => [name, rows]));
  const leadColumns = columns(database, 'leads');
  const eventColumns = hasOperationTable(database, counts, 'lead_events', () => failure('LEGACY_INBOX_INVALID'))
    ? columns(database, 'lead_events') : new Set();
  const hasCreatedEvents = ['lead_id', 'type', 'created_at'].every(column => eventColumns.has(column));
  const created = leadColumns.has('created_at') ? 'l.created_at' : 'NULL';
  const createdSource = leadColumns.has('created_source') ? 'l.created_source' : 'NULL';
  const email = leadColumns.has('email') ? "CASE WHEN typeof(l.email)='text' THEN lower(trim(l.email)) END" : 'NULL';
  const eventJoin = hasCreatedEvents ? `LEFT JOIN (SELECT lead_id, count(*) AS events, min(created_at) AS at
    FROM main.lead_events WHERE type COLLATE BINARY='created' GROUP BY lead_id) e ON e.lead_id=l.id` : '';
  const select = database.prepare(`SELECT l.id, ${email} AS email, CASE WHEN l.channel COLLATE BINARY='email'
      AND typeof(l.address)='text' THEN lower(trim(l.address)) END AS address, ${created} AS created_at,
      ${createdSource} AS origin, ${hasCreatedEvents ? 'e.events, e.at' : 'NULL AS events, NULL AS at'}
    FROM main.leads l ${eventJoin} ORDER BY l.id`);
  select.setReadBigInts(true);
  const locations = new Map();
  for (const batch of batches) {
    for (const id of batch.leadIds) locations.set(id, batch);
  }
  const identities = new Map(), byAddress = new Map();
  for (const row of select.iterate()) {
    const id = legacyId(row.id);
    if (!locations.has(id) || identities.has(id)) throw failure('LEGACY_INBOX_INVALID');
    identities.set(id, { batch: locations.get(id), issue: legacyLeadCreationIssue(row.events, row.origin, row.created_at, row.at) });
    for (const address of new Set([row.email, row.address])) {
      if (!address) continue;
      if (!byAddress.has(address)) byAddress.set(address, new Set());
      byAddress.get(address).add(id);
    }
  }
  if (identities.size !== locations.size) throw failure('LEGACY_INBOX_INVALID');
  return { identities, byAddress };
}

function scopedArchive(scope, snapshot) {
  const { workspaceId, sourceManifestSha256, emailPlanSha256 } = scope.selection;
  const expectedIdentity = identityBatchId(workspaceId, sourceManifestSha256);
  const messages = new Map(), checkpoints = new Map(snapshot.checkpoints.map(row => [row[0], row]));
  if (checkpoints.size !== snapshot.checkpoints.length) throw failure();
  let previous = 0;
  for (const [ordinal, batchId, identity, plan, version, keyId, digest, mailboxOrdinal, mailboxHash] of snapshot.messages) {
    if (!Number.isInteger(ordinal) || ordinal <= previous || ordinal > scope.mail.totals.message) throw failure();
    const position = emailMessagePosition({ ...scope.selection, ordinal });
    if (identity !== expectedIdentity || plan !== emailPlanSha256 || batchId !== position.batchId
      || !isDeepStrictEqual(checkpoints.get(batchId), checkpointProjection(emailMessageCheckpoint(position)))) throw failure();
    messages.set(ordinal, { envelope: [version, keyId, digest], mailboxOrdinal, mailboxHash });
    checkpoints.delete(batchId);
    previous = ordinal;
  }
  if ([...checkpoints.values()].some(row => row[1] === 'mensagens-email')) throw failure();
  const contacts = new Map(snapshot.contacts.map(([id, ...envelope]) => [id, envelope]));
  const mailboxes = new Map(snapshot.mailboxes.map(row => [row[0], row.slice(0, 4)]));
  if (contacts.size !== snapshot.contacts.length || mailboxes.size !== snapshot.mailboxes.length) throw failure();
  const expectedBatches = new Map(scope.batches.map(({ checkpoint }) => [checkpoint.batchId, checkpointProjection(checkpoint)]));
  for (const [id, row] of checkpoints) {
    if (row[1] === 'contatos' && !isDeepStrictEqual(row, expectedBatches.get(id))) throw failure();
  }
  return { messages, checkpoints, contacts, mailboxes };
}

function contactProofs(database, scope, archive, dependencies) {
  const recent = new Map();
  return async (batch, id) => {
    const { checkpoint, leadIds } = batch;
    if (!archive.checkpoints.has(checkpoint.batchId)) {
      return archive.contacts.has(id) ? 'contact_checkpoint_missing' : 'contact_archive_missing';
    }
    let proof = recent.get(checkpoint.batchId);
    if (!proof) {
      const sourceContacts = readSelectedLegacyContacts(database, leadIds);
      proof = await verifyContactImportBatch(dependencies, scope.selection.workspaceId, checkpoint, leadIds, sourceContacts);
      if (recent.size === 8) recent.delete(recent.keys().next().value);
    }
    recent.delete(checkpoint.batchId);
    recent.set(checkpoint.batchId, proof);
    if (!isDeepStrictEqual(proof.envelopeFor(id), archive.contacts.get(id))) throw failure();
    return null;
  };
}

function participantIssue({ byAddress }, leadId, peers) {
  if (!peers?.length) return 'message_lead_email_evidence_missing';
  const matches = new Set();
  for (const address of peers) {
    for (const id of byAddress.get(address) ?? []) {
      matches.add(id);
      if (matches.size > 1) return 'message_lead_email_ambiguous';
    }
  }
  return matches.has(leadId) ? null : 'message_lead_email_mismatch';
}

async function verifyLink(selection, source, { archives, repository, contacts, proveContact, captureBinding }) {
  const { ordinal } = selection;
  const pending = code => ({ ordinal, status: 'pending', code });
  const archived = archives.messages.get(ordinal);
  if (!archived) return pending('message_archive_missing');
  const evidence = await repository.verifyArchivedLeadSource(selection, source.message);
  const mailbox = archives.mailboxes.get(archived.mailboxOrdinal);
  if (!isDeepStrictEqual(evidence.envelope, archived.envelope) || !isDeepStrictEqual(evidence.mailboxProof, mailbox)
    || evidence.mailboxProof[3] !== archived.mailboxHash) throw failure();
  const { leadId, leadState, peers } = evidence;
  if (leadState === 'none') return { ordinal, status: 'unlinked' };
  if (leadState === 'missing') return pending('message_lead_missing');
  if (leadState === 'requires_review') {
    return pending(source.diagnostics.find(({ code }) => provenanceIssues.has(code))?.code ?? 'message_lead_requires_review');
  }
  const lead = contacts.identities.get(leadId);
  if (!lead) throw failure('LEGACY_INBOX_INVALID');
  const issue = lead.issue ?? participantIssue(contacts, leadId, peers);
  if (issue) return pending(issue);
  const contactIssue = await proveContact(lead.batch, leadId);
  if (contactIssue) return pending(contactIssue);
  captureBinding?.({ ordinal, messageBatchId: emailMessagePosition(selection).batchId, messageProof: archived.envelope,
    contactId: leadId, contactProof: archives.contacts.get(leadId), contactCheckpoint: checkpointProjection(lead.batch.checkpoint) });
  return { ordinal, status: 'corroborated', historicalBinding: 'unrecorded',
    contactBatchNumber: lead.batch.checkpoint.batchNumber };
}

async function compareLinks(directory, scope, archives, dependencies, at, includeReplies, token, captureBinding) {
  const { selection, source, prepared, mail } = scope;
  const { workspaceId } = selection;
  if (!mail.totals.message) return { messages: [], replies: [] };
  const repository = createEmailMessageRepository(dependencies);
  return inspectAcceptedLegacyInbox(directory, workspaceId, source, async database => {
    const contacts = contactEvidence(database, scope);
    const proveContact = contactProofs(database, scope, archives, dependencies);
    const verification = { archives, repository, contacts, proveContact, captureBinding };
    const examine = async sourceToken => {
      const coordinates = includeReplies ? readPreparedEmailReplyCoordinates(sourceToken, selection) : null;
      const messages = [];
      for (let ordinal = 1; ordinal <= mail.totals.message; ordinal += 1) {
        const chosen = { ...selection, ordinal };
        const result = await at({ workspaceId, stage: 'message', ordinal }, () =>
          withPreparedLegacyEmail(sourceToken, 'message', chosen, sourceMessage =>
            verifyLink(chosen, sourceMessage, verification),
          { includeMailboxAddress: true }));
        messages.push(result);
      }
      return { messages, replies: coordinates ? corroborateEmailReplies(coordinates, messages, archives.messages) : [] };
    };
    return token ? examine(token) : prepared.authorize(null, open => open(workspaceId, examine));
  });
}

/** Reuse the lead and reply proofs in an existing attested destination snapshot. */
export async function verifyLegacyEmailLeadSnapshot(directory, scope, dependencies, audit, at, includeReplies, token, captureBinding) {
  const { selection, inboxPlanSha256 } = scope;
  const { workspaceId, sourceManifestSha256, emailPlanSha256 } = selection;
  const params = [workspaceId, ...[sourceManifestSha256, emailPlanSha256, inboxPlanSha256].map(sha => Buffer.from(sha, 'hex')),
    identityBatchId(workspaceId, sourceManifestSha256)];
  const read = async () => (await audit(archiveProjection, params)).rows[0].workspaces;
  const initial = await read();
  const archived = scopedArchive(scope, initial);
  const evidence = await compareLinks(directory, scope, archived, dependencies, at, includeReplies, token, captureBinding);
  if (!token && !isDeepStrictEqual(initial, await read())) throw failure();
  return { ...evidence, archived: archived.messages.size };
}

/** Reconcile the frozen lead references of a workspace's paused email archive. */
async function reconcileEmailEvidence(ports, directory, inventory, options, replies, persist = false) {
  const at = positions(replies);
  const scope = await at({ stage: 'source' }, () => prepareLegacyEmailLeadScope(directory, inventory, options));
  const { selection, inboxPlanSha256, batchSize } = scope;
  const { workspaceId } = selection;
  return at({ workspaceId, stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider } = ports ?? {};
    if (!pool || !auditPool || pool === auditPool || !keyProvider) throw failure('EMAIL_LEAD_PORTS_REQUIRED');
    return withEmailImportAudit({ pool, auditPool }, async ({ pool: runtime, audit }) => {
      const accepted = [];
      const keep = persist ? value => accepted.push(value) : undefined;
      const evidence = await verifyLegacyEmailLeadSnapshot(directory, scope, { pool: runtime, keyProvider }, audit, at, replies, undefined, keep);
      let bindings;
      if (persist) {
        const authority = createEmailContactAuthority(keyProvider);
        bindings = { written: 0, replayed: 0 };
        for (const { ordinal, ...proof } of accepted) {
          const { replayed } = await at({ workspaceId, stage: 'contact-binding', ordinal }, () => authority.record(runtime, workspaceId, proof));
          bindings[replayed ? 'replayed' : 'written'] += 1;
        }
      }
      const results = replies ? evidence.replies : evidence.messages;
      const totals = { source: scope.mail.totals.message, archived: evidence.archived, corroborated: 0, pending: 0, unlinked: 0 };
      for (const { status } of results) totals[status] += 1;
      return { ...selection, inboxPlanSha256, batchSize, totals, [replies ? 'replies' : 'messages']: results, deliveryPaused: true,
        ...(persist && { bindings }) };
    });
  });
}

export function reconcileLegacyEmailLeads(ports, directory, inventory, options) {
  return reconcileEmailEvidence(ports, directory, inventory, options, false);
}

/** Persist only bindings corroborated against the exact offline source and both restored envelopes. */
export function importLegacyEmailContactAuthority(ports, directory, inventory, options) {
  return reconcileEmailEvidence(ports, directory, inventory, options, false, true);
}

/** Reconcile reply references under the same snapshot and private lead proofs. */
export function reconcileLegacyEmailReplies(ports, directory, inventory, options) {
  return reconcileEmailEvidence(ports, directory, inventory, options, true);
}
