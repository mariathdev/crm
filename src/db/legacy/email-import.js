import { isDeepStrictEqual } from 'node:util';
import { createEmailAttachmentRepository, emailAttachmentCheckpoint, emailAttachmentPosition } from '../email/attachments.js';
import { createEmailCursorRepository, emailCursorCheckpoint, emailCursorPosition, emailCursorSourceIssue } from '../email/cursors.js';
import { createEmailMailboxRepository, emailMailboxCheckpoint, emailMailboxPosition } from '../email/mailboxes.js';
import { createEmailMessageRepository, emailMessageCheckpoint, emailMessagePosition,
  emailMessageSourceCoordinates, emailMessageSourceIssue } from '../email/messages.js';
import { checkpointProjection, withEmailImportAudit } from '../import/audit.js';
import { hasImportedActors, identityBatchId, matchesImportedActivity } from '../import/memberships.js';
import { prepareLegacyEmailImport, withPreparedLegacyEmail } from './email.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withPinnedImportKey } from '../core/record-encryption.js';

const domains = [
  {
    kind: 'mailbox', table: 'email_mailboxes', diagnostic: 'accounts', domain: 'caixas-email',
    position: emailMailboxPosition, checkpoint: emailMailboxCheckpoint, repository: createEmailMailboxRepository,
    fields: ['visibility', 'lifecycle', 'verification', 'ownerState', 'connectionKind', 'nativeGrant',
      'synchronizationPaused', 'sendPaused', 'nativeActivationPaused']
  },
  {
    kind: 'cursor', table: 'email_cursors', diagnostic: 'cursors', domain: 'cursores-email',
    position: emailCursorPosition, checkpoint: emailCursorCheckpoint, repository: createEmailCursorRepository,
    fields: ['mailboxOrdinal', 'kind', 'backfill', 'synchronizationPaused']
  },
  {
    kind: 'message', table: 'email_messages', diagnostic: 'messages', domain: 'mensagens-email',
    position: emailMessagePosition, checkpoint: emailMessageCheckpoint, repository: createEmailMessageRepository,
    fields: ['mailboxOrdinal', 'direction', 'delivery', 'content', 'sentCopy', 'origin', 'authorState', 'leadState',
      'replyState', 'remoteState', 'attachmentCount', 'attachmentState', 'deliveryPaused']
  },
  {
    kind: 'attachment', table: 'email_attachments', diagnostic: 'attachments', domain: 'anexos-email',
    position: emailAttachmentPosition, checkpoint: emailAttachmentCheckpoint, repository: createEmailAttachmentRepository,
    fields: ['messageOrdinal', 'partNumber', 'expectedCount', 'deliveryPaused', 'publicationPaused']
  }
];

const pauses = Object.freeze({ synchronizationPaused: true, sendPaused: true, nativeActivationPaused: true,
  deliveryPaused: true, publicationPaused: true });
const pageSize = 500;
const firstBatchId = '00000000-0000-0000-0000-000000000000';
const domainList = domains.map(({ domain }) => `'${domain}'`).join(', ');
const checkpointScope = `domain IN (${domainList})`;
const scopeProjection = `ARRAY(SELECT workspace_id FROM crm.import_batches WHERE ${checkpointScope}
  ${domains.map(({ table }) => `UNION SELECT workspace_id FROM crm.${table}`).join(' ')})`;
const checkpointColumns = "domain, batch_number, transform_version, pg_catalog.encode(manifest_sha256,'hex'), record_count";
const directories = new Map([
  ['mailbox', { table: 'email_mailbox_directory', column: 'mailbox_batch_id', purposes: ['email-mailbox-directory'] }],
  ['attachment', { table: 'email_attachment_directory', column: 'attachment_batch_id',
    purposes: ['email-attachment-directory', 'email-attachment-index'] }]
]);
const columnFor = field => field === 'expectedCount' ? 'message_attachment_count'
  : field.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

const reasons = new Set([
  'LEGACY_EMAIL_INVALID', 'LEGACY_EMAIL_READ_FAILED', 'LEGACY_EMAIL_AUTHENTICATION_FAILED', 'LEGACY_COPY_CHANGED',
  'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INBOX_INVALID', 'LEGACY_INVENTORY_MISMATCH', 'EMAIL_IMPORT_PORTS_REQUIRED',
  'EMAIL_IMPORT_AUDIT_REQUIRED', 'EMAIL_IMPORT_WRITER_REQUIRED', 'EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'EMAIL_IMPORT_AUDIT_SESSION_LOST', 'EMAIL_IMPORT_DESTINATION_MISMATCH', 'EMAIL_IMPORT_IDENTITY_MISMATCH',
  'EMAIL_ATTACHMENT_DIRECTORY_INVALID',
  ...domains.flatMap(({ kind }) => [`IMPORT_EMAIL_${kind.toUpperCase()}_MISMATCH`, `IMPORT_EMAIL_${kind.toUpperCase()}_ARCHIVE_FAILED`]),
  'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE', '42501', '40001', '40P01'
]);

function failure(code = 'EMAIL_IMPORT_DESTINATION_MISMATCH') {
  return Object.assign(new Error('A carga offline de e-mail não pôde ser conciliada.'), { code });
}

function positions() {
  const reported = new WeakSet();
  return async function at(position, operation) {
    try { return await operation(); }
    catch (error) {
      if (reported.has(error)) throw error;
      let reason = 'IMPORT_FAILED';
      try {
        const code = error?.code;
        if (reasons.has(code)) reason = code;
      }
      catch { /* Dependency errors may carry private data. */ }
      const result = Object.freeze(Object.assign(failure('LEGACY_EMAIL_IMPORT_FAILED'), { position: Object.freeze(position), reason }));
      reported.add(result);
      throw result;
    }
  };
}

async function auditRows(audit, workspaceId, table, columns, predicate = 'TRUE') {
  const rows = new Map();
  const projection = `ARRAY(SELECT jsonb_build_array(batch_id, ${columns}) FROM crm.${table}
    WHERE workspace_id=$1 AND batch_id >= $2::uuid AND ${predicate} AND ($3::boolean OR batch_id > $2::uuid)
    ORDER BY batch_id LIMIT $4)`;
  let after = firstBatchId, first = true;
  for (;;) {
    const { rows: [{ workspaces: page }] } = await audit(projection, [workspaceId, after, first, pageSize]);
    for (const [id, ...values] of page) {
      if (rows.has(id)) throw failure();
      rows.set(id, values);
    }
    if (page.length < pageSize) return rows;
    after = page.at(-1)[0];
    first = false;
  }
}

async function auditWorkspace(audit, workspaceId) {
  const checkpoints = await auditRows(audit, workspaceId, 'import_batches', checkpointColumns, checkpointScope);
  const records = new Map();
  for (const { table, fields } of domains) {
    const columns = `domain, pg_catalog.encode(source_manifest_sha256,'hex'), pg_catalog.encode(email_plan_sha256,'hex'),
      identity_batch_id, ordinal, ${fields.map(columnFor).join(', ')}`;
    for (const [id, row] of await auditRows(audit, workspaceId, table, columns)) {
      if (records.has(id)) throw failure();
      records.set(id, row);
    }
  }
  return { checkpoints, records };
}

function verifyAudit(actual, expected, complete) {
  if (actual.records.size !== actual.checkpoints.size || (complete && actual.records.size !== expected.size)) throw failure();
  for (const [id, checkpoint] of actual.checkpoints) {
    const record = expected.get(id);
    if (!record || !isDeepStrictEqual(checkpoint, record.checkpoint.slice(1))
      || !isDeepStrictEqual(actual.records.get(id), record.row)) throw failure();
  }
}

function addActor(actors, id, state) {
  if (actors.has(id) && actors.get(id) !== (state === 'active')) throw failure('EMAIL_IMPORT_IDENTITY_MISMATCH');
  actors.set(id, state === 'active');
}

function classify(scope, kind, record, note) {
  if (kind === 'mailbox') {
    const { id, connectionKind, provider, ownerId, ownerState, nativeGrant } = record;
    addActor(scope.actors, ownerId, ownerState);
    if (nativeGrant === 'awaiting_verification') note('account_native_grant_unverified');
    return { parent: { mailboxId: id, connectionKind, provider } };
  }
  if (kind === 'attachment') {
    const parent = scope.messages.get(record.messageOrdinal);
    if (!parent) return note('attachment_message_archive_missing', 'awaiting_message_archive');
    if (parent.messageId !== record.messageId || parent.attachmentCount !== record.expectedCount
      || record.partNumber < 1 || record.partNumber > record.expectedCount) throw failure();
    if (parent.attachmentState === 'requires_review') note('attachment_message_count_requires_review');
    return {};
  }
  const mailbox = scope.mailboxes.get(record.mailboxOrdinal);
  if (!mailbox) return note(`${kind}_mailbox_archive_missing`, 'awaiting_mailbox_archive');
  if (kind === 'cursor') {
    const issue = emailCursorSourceIssue(record, mailbox);
    return issue ? note(issue, 'requires_review') : {};
  }
  const coordinates = emailMessageSourceCoordinates(record);
  const issue = emailMessageSourceIssue(record, coordinates, mailbox);
  if (issue) return note(issue, 'requires_review');
  const { authorId, messageId, reportedAttachmentCount } = coordinates;
  if (authorId !== null) addActor(scope.actors, authorId, record.authorState);
  const { attachmentCount, attachmentState } = record;
  return { parent: { messageId, reportedAttachmentCount, attachmentCount, attachmentState, archived: 0 } };
}

function planRecord(scope, config, selection, { status, ordinal, diagnostics, ...source }) {
  const { kind, diagnostic, domain, position, checkpoint, fields } = config;
  const note = (code, pendingStatus) => {
    scope.diagnostics.push({ code, domain: diagnostic, ordinal });
    if (pendingStatus) status = pendingStatus;
    return null;
  };
  scope.diagnostics.push(...diagnostics);
  const raw = source[kind];
  const classified = raw && classify(scope, kind, raw, note);
  if (!classified) {
    scope.pending.push({ kind, ordinal, status });
    return null;
  }
  if (kind === 'mailbox') scope.mailboxes.set(ordinal, classified.parent);
  if (kind === 'message') scope.messages.set(ordinal, classified.parent);
  const values = fields.map(field => pauses[field] ?? raw[field]);
  const scopePosition = position(selection);
  const row = [domain, selection.sourceManifestSha256, selection.emailPlanSha256, scope.identity.identityBatchId, ordinal, ...values];
  const planned = { selection, config, row, messageOrdinal: raw.messageOrdinal,
    checkpoint: checkpointProjection(checkpoint(scopePosition)) };
  scope.expected.set(scopePosition.batchId, planned);
  scope.totals[kind] += 1;
  return planned;
}

async function archiveRecord(repositories, token, record, existingOnly) {
  const { config: { kind, fields }, selection, checkpoint, row } = record;
  const result = await repositories[kind].importPrepared(token, selection, { existingOnly });
  if (!result.checkpoint || (existingOnly && !result.checkpoint.replayed)
    || !isDeepStrictEqual(checkpointProjection(result.checkpoint), checkpoint)
    || !isDeepStrictEqual(fields.map(field => result[field]), row.slice(5))) throw failure();
  return result.checkpoint.replayed;
}

async function preflightVault(scope, previous, token, repositories, at, verifyOnly = false) {
  for (const config of domains) {
    const { kind } = config;
    for (let ordinal = 1; ordinal <= scope.sourceTotals[kind]; ordinal += 1) {
      const selection = { ...scope.selection, ordinal };
      await at({ workspaceId: scope.workspaceId, stage: kind, ordinal }, async () => {
        const record = await withPreparedLegacyEmail(token, kind, selection, result => planRecord(scope, config, selection, result));
        if (!record) {
          if (verifyOnly && previous.checkpoints.has(config.position(selection).batchId)) {
            throw failure('EMAIL_RECOVERY_ARCHIVE_SOURCE_UNVERIFIED');
          }
          return;
        }
        const exists = previous.checkpoints.has(record.checkpoint[0]);
        if (kind === 'attachment' && (!verifyOnly || exists)) scope.messages.get(record.messageOrdinal).archived += 1;
        if (exists) {
          await archiveRecord(repositories, token, record, true);
        } else if (verifyOnly) {
          scope.pending.push({ kind, ordinal, status: 'archive_missing' });
        }
      });
    }
  }
}

/** Authenticate existing batches against the source without acquiring a key for new writes. */
export async function verifyLegacyEmailArchiveSnapshot(prepared, selection, token, dependencies, audit, at) {
  const { workspaceId, sourceManifestSha256, emailPlanSha256 } = selection;
  const mail = prepared.plan.workspaces.find(workspace => workspace.workspaceId === workspaceId);
  if (!mail || prepared.plan.manifestSha256 !== sourceManifestSha256 || prepared.plan.emailPlanSha256 !== emailPlanSha256) throw failure();
  const scope = planScope(mail, sourceManifestSha256, emailPlanSha256);
  const repositories = Object.fromEntries(domains.map(({ kind, repository }) => [kind, repository(dependencies)]));
  const previous = await auditWorkspace(audit, workspaceId);
  const archived = Object.fromEntries(domains.map(({ kind }) => [kind, []]));
  if (mail.status === 'ready') await preflightVault(scope, previous, token, repositories, at, true);
  verifyAudit(previous, scope.expected, false);
  for (const [batchId, record] of scope.expected) {
    if (previous.checkpoints.has(batchId)) archived[record.config.kind].push(record.selection.ordinal);
  }
  const { diagnostics, pending, attachmentGaps, sourceTotals, status } = reportScope(scope);
  return { status, sourceTotals, archived, diagnostics, pending, attachmentGaps };
}

async function preflightDestination(scope, previous, dependencies, at) {
  const { workspaceId, expected, identity, actors } = scope;
  await at({ workspaceId, stage: 'preflight' }, () => verifyAudit(previous, expected, false));
  if (expected.size) {
    await at({ workspaceId, stage: 'identity' }, () => withWorkspaceTransaction(dependencies.pool, workspaceId, async tx => {
      if (!await hasImportedActors(tx, identity, [...actors.keys()]) || !await matchesImportedActivity(tx, identity, actors)) {
        throw failure('EMAIL_IMPORT_IDENTITY_MISMATCH');
      }
    }));
  }
  const missingKinds = new Set([...expected].filter(([id]) => !previous.checkpoints.has(id)).map(([, record]) => record.config.kind));
  for (const kind of missingKinds) {
    await at({ workspaceId, stage: 'encryption', kind }, () =>
      withPinnedImportKey(dependencies.keyProvider, { workspaceId, purpose: `email-${kind}` }, null, [], () => {}));
  }
  for (const [kind, { table, column, purposes }] of directories) {
    const batches = [...expected].filter(([, record]) => record.config.kind === kind).map(([id]) => id);
    if (!batches.length) continue;
    await at({ workspaceId, stage: 'encryption', kind }, async () => {
      const missingDirectory = await withWorkspaceTransaction(dependencies.pool, workspaceId, async tx =>
        (await tx.query(`SELECT 1 FROM pg_catalog.unnest($2::uuid[]) AS requested(batch_id)
          WHERE NOT EXISTS (SELECT 1 FROM crm.${table} directory
            WHERE directory.workspace_id=$1 AND directory.${column}=requested.batch_id) LIMIT 1`,
        [workspaceId, batches])).rowCount === 1);
      if (!missingDirectory) return;
      for (const purpose of purposes) await withPinnedImportKey(dependencies.keyProvider, { workspaceId, purpose }, null, [], () => {});
      scope.missingDirectory = true;
    });
  }
  scope.replayed = previous.checkpoints.size;
}

async function writeVault(scope, previous, token, repositories, at) {
  for (const [id, record] of scope.expected) {
    const exists = previous.checkpoints.has(id);
    const { ordinal } = record.selection;
    const { kind } = record.config;
    if (exists && !directories.has(kind)) continue;
    await at({ workspaceId: scope.workspaceId, stage: kind, ordinal }, async () => {
      if (await archiveRecord(repositories, token, record, false) && !exists) scope.replayed += 1;
    });
  }
}

function planScope({ workspaceId, status, totals: sourceTotals }, sourceManifestSha256, emailPlanSha256) {
  const selection = { workspaceId, sourceManifestSha256, emailPlanSha256 };
  const identity = { ...selection, identityBatchId: identityBatchId(workspaceId, sourceManifestSha256) };
  return { workspaceId, status, sourceTotals, identity, selection, actors: new Map(), mailboxes: new Map(), messages: new Map(),
    expected: new Map(), diagnostics: [], pending: [], totals: { mailbox: 0, cursor: 0, message: 0, attachment: 0 }, replayed: 0 };
}

function reportScope({ workspaceId, status, sourceTotals, expected, diagnostics, pending, totals, messages, replayed }) {
  const attachmentGaps = [];
  for (const [messageOrdinal, { reportedAttachmentCount: declared, attachmentCount: observed, attachmentState, archived }] of messages) {
    if (attachmentState !== 'matched' || archived !== observed) {
      attachmentGaps.push({ messageOrdinal, declared, observed, archived, countState: attachmentState });
    }
  }
  return { workspaceId, status, sourceTotals, totals: { ...totals, checkpoints: expected.size }, replayed, pending, diagnostics, attachmentGaps };
}

async function reconcile(prepared, dependencies, audit, at) {
  const { manifestSha256, emailPlanSha256, workspaces } = prepared.plan;
  const scopes = workspaces.map(workspace => planScope(workspace, manifestSha256, emailPlanSha256));
  const known = new Set(scopes.map(scope => scope.workspaceId));
  const repositories = Object.fromEntries(domains.map(({ kind, repository }) => [kind, repository(dependencies)]));
  const checkScopes = stage => at({ stage }, async () => {
    const { rows: [{ workspaces: actual }] } = await audit(scopeProjection);
    if (actual.some(id => !known.has(id))) throw failure();
  });
  await checkScopes('destination');
  const existing = new Map();
  await at({ stage: 'source' }, () => prepared.authorize(dependencies.legacyCustody, async open => {
    for (const scope of scopes) {
      const { workspaceId, status } = scope;
      const previous = await at({ workspaceId, stage: 'destination' }, () => auditWorkspace(audit, workspaceId));
      existing.set(workspaceId, previous);
      if (status === 'ready') {
        await at({ workspaceId, stage: 'source' }, () =>
          open(workspaceId, token => preflightVault(scope, previous, token, repositories, at)));
      }
      await preflightDestination(scope, previous, dependencies, at);
    }
    for (const scope of scopes) {
      const { workspaceId, expected } = scope;
      const previous = existing.get(workspaceId);
      if (expected.size === previous.checkpoints.size && !scope.missingDirectory) continue;
      await at({ workspaceId, stage: 'source' }, () =>
        open(workspaceId, token => writeVault(scope, previous, token, repositories, at)));
    }
  }));
  await checkScopes('reconcile');
  for (const { workspaceId, expected } of scopes) {
    await at({ workspaceId, stage: 'reconcile' }, async () => verifyAudit(await auditWorkspace(audit, workspaceId), expected, true));
  }
  return { manifestSha256, emailPlanSha256, ...pauses, workspaces: scopes.map(reportScope) };
}

/** Reconcile a synthetic, offline email archive against one accepted SQLite manifest. */
export async function importLegacyEmail(ports, directory, acceptedInventory) {
  const at = positions();
  const prepared = await at({ stage: 'source' }, () => prepareLegacyEmailImport(directory, acceptedInventory));
  return at({ stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider, legacyCustody } = ports ?? {};
    if (!pool || !auditPool || pool === auditPool || !keyProvider) throw failure('EMAIL_IMPORT_PORTS_REQUIRED');
    return withEmailImportAudit({ pool, auditPool }, ({ pool: bound, audit }) =>
      reconcile(prepared, { pool: bound, keyProvider, legacyCustody }, audit, at));
  });
}
