import { isDeepStrictEqual } from 'node:util';
import { createEmailCursorRepository, emailCursorCheckpoint, emailCursorPosition } from './email-cursors.js';
import { corroborateEmailDelivery, emailDeliveryProof } from './email-delivery-evidence.js';
import { emailMailboxCheckpoint, emailMailboxPosition, proveEmailMailbox } from './email-mailboxes.js';
import { createEmailMessageRepository, emailMessageCheckpoint, emailMessagePosition } from './email-messages.js';
import { corroborateEmailRemoteCoordinates } from './email-remote-evidence.js';
import { checkpointProjection, withEmailImportAudit } from './import-audit.js';
import { identityBatchId } from './import-memberships.js';
import { nativeMailboxGrantAuditProjection, prepareNativeMailboxGrantScope, verifyNativeMailboxGrantSnapshot } from './legacy-email-grants.js';
import { prepareLegacyEmailImport, readPreparedEmailRemoteCoordinates, withPreparedLegacyEmail } from './legacy-email.js';

const archiveFields = "ordinal, batch_id, identity_batch_id, pg_catalog.encode(email_plan_sha256,'hex'), envelope_version, key_id, " +
  "pg_catalog.encode(pg_catalog.sha256(nonce || tag || ciphertext),'hex'), mailbox_ordinal, pg_catalog.encode(mailbox_archive_sha256,'hex'), " +
  'mailbox_batch_id, mailbox_key_id, mailbox_envelope_version, mailbox_connection_kind';
const projection = `jsonb_build_object(
  'messages', ARRAY(SELECT jsonb_build_array(${archiveFields}, direction, delivery, content, sent_copy, origin, author_state,
      lead_state, reply_state, remote_state, attachment_count, attachment_state, delivery_paused)
    FROM crm.email_messages WHERE workspace_id=$1 AND source_manifest_sha256=$2 ORDER BY ordinal),
  'cursors', ARRAY(SELECT jsonb_build_array(${archiveFields}, kind, backfill, synchronization_paused)
    FROM crm.email_cursors WHERE workspace_id=$1 AND source_manifest_sha256=$2 ORDER BY ordinal),
  'nativeMailboxes', ARRAY(SELECT DISTINCT mailbox_ordinal FROM crm.email_messages
    WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND origin='native' ORDER BY mailbox_ordinal),
  'checkpoints', ARRAY(SELECT jsonb_build_array(batch_id, domain, batch_number, transform_version,
      pg_catalog.encode(manifest_sha256,'hex'), record_count) FROM crm.import_batches
    WHERE workspace_id=$1 AND domain IN ('mensagens-email','cursores-email') AND manifest_sha256=$3 ORDER BY batch_id),
  'bindings', (${nativeMailboxGrantAuditProjection})
)`;
const reasons = new Set([
  'EMAIL_REMOTE_PORTS_REQUIRED', 'EMAIL_REMOTE_SOURCE_MISMATCH', 'EMAIL_REMOTE_ARCHIVE_MISMATCH',
  'EMAIL_IMPORT_WRITER_REQUIRED', 'EMAIL_IMPORT_AUDIT_REQUIRED', 'EMAIL_IMPORT_AUDIT_SESSION_LOST', 'EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'LEGACY_PATH_INVALID', 'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INBOX_INVALID', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_EMAIL_INVALID', 'LEGACY_EMAIL_READ_FAILED',
  'NATIVE_EMAIL_GRANT_SCOPE_INVALID', 'NATIVE_EMAIL_GRANT_ARCHIVE_MISMATCH', 'IMPORT_EMAIL_MAILBOX_MISMATCH',
  'IMPORT_EMAIL_MESSAGE_MISMATCH', 'IMPORT_EMAIL_CURSOR_MISMATCH', 'IMPORT_EMAIL_MAILBOX_ARCHIVE_FAILED',
  'IMPORT_EMAIL_MESSAGE_ARCHIVE_FAILED', 'IMPORT_EMAIL_CURSOR_ARCHIVE_FAILED', 'IMPORT_OAUTH_GRANT_MISMATCH',
  'IMPORT_OAUTH_GRANT_ARCHIVE_FAILED', 'OAUTH_INSTALLATION_CUSTODY_REQUIRED', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE', '42501'
]);

function failure(code = 'EMAIL_REMOTE_ARCHIVE_MISMATCH') {
  return Object.assign(new Error('As coordenadas remotas do e-mail não puderam ser conciliadas.'), { code });
}

function positions(delivery) {
  const sanitized = new WeakSet();
  return async (position, use) => {
    try { return await use(); }
    catch (error) {
      if (sanitized.has(error)) throw error;
      let reason = 'RECONCILIATION_FAILED';
      try {
        const code = error?.code;
        if (reasons.has(code)) reason = code;
      } catch { /* Dependencies may carry private data. */ }
      const safe = Object.freeze(Object.assign(
        delivery ? new Error('O envio histórico de e-mail não pôde ser conciliado.') : failure(),
        { code: delivery ? 'EMAIL_DELIVERY_RECONCILIATION_FAILED' : 'EMAIL_REMOTE_RECONCILIATION_FAILED', position: Object.freeze(position), reason }));
      sanitized.add(safe);
      throw safe;
    }
  };
}

export async function prepareLegacyEmailRemoteScope(directory, inventory, options) {
  const manifest = structuredClone(inventory);
  const native = await prepareNativeMailboxGrantScope(directory, manifest, options);
  const { selection: { workspaceId, sourceManifestSha256, emailPlanSha256 } } = native;
  const prepared = await prepareLegacyEmailImport(directory, manifest);
  const mail = prepared.plan.workspaces.find(workspace => workspace.workspaceId === workspaceId);
  if (!mail || prepared.plan.manifestSha256 !== sourceManifestSha256 || prepared.plan.emailPlanSha256 !== emailPlanSha256
    || mail.totals.mailbox !== native.mailboxCount) throw failure('EMAIL_REMOTE_SOURCE_MISMATCH');
  return { native, selection: native.selection, prepared, mail };
}

function archiveRows(selection, rows, checkpoints, maximum, locate, describe) {
  const expectedIdentity = identityBatchId(selection.workspaceId, selection.sourceManifestSha256);
  const records = new Map();
  const byBatch = new Map(checkpoints.map(row => [row[0], row]));
  let previous = 0;
  if (rows.length !== checkpoints.length || byBatch.size !== checkpoints.length) throw failure();
  for (const row of rows) {
    const [ordinal, batchId, identity, plan, version, keyId, digest, mailboxOrdinal, mailboxHash] = row;
    if (!Number.isInteger(ordinal) || ordinal <= previous || ordinal > maximum) throw failure();
    previous = ordinal;
    const position = locate({ ...selection, ordinal });
    if (position.batchId !== batchId || identity !== expectedIdentity || plan !== selection.emailPlanSha256
      || !isDeepStrictEqual(byBatch.get(batchId), checkpointProjection(describe(position)))) throw failure();
    records.set(ordinal, { envelope: [version, keyId, digest], mailboxOrdinal, mailboxHash });
  }
  return records;
}

function archiveScope({ selection, mail }, initial) {
  const messages = archiveRows(selection, initial.messages, initial.checkpoints.filter(row => row[1] === 'mensagens-email'),
    mail.totals.message, emailMessagePosition, emailMessageCheckpoint);
  const cursors = archiveRows(selection, initial.cursors, initial.checkpoints.filter(row => row[1] === 'cursores-email'),
    mail.totals.cursor, emailCursorPosition, emailCursorCheckpoint);
  const rows = initial.bindings.mailboxes.map(([ordinal, batchId, identity, version, keyId, digest, plan]) =>
    [ordinal, batchId, identity, plan, version, keyId, digest]);
  const mailboxes = archiveRows(selection, rows, initial.bindings.checkpoints.filter(row => row[1] === 'caixas-email'),
    mail.totals.mailbox, emailMailboxPosition, emailMailboxCheckpoint);
  for (const row of initial.bindings.mailboxes) {
    const [ordinal, , , version, keyId] = row;
    mailboxes.get(ordinal).proof = [ordinal, version, keyId, row.at(-1)];
  }
  return { messages, cursors, mailboxes };
}

async function verifyMailboxes(dependencies, selection, archives, at, includeAddress) {
  const mailboxes = new Map();
  for (const [ordinal, audited] of archives.mailboxes) {
    await at({ workspaceId: selection.workspaceId, stage: 'mailbox', ordinal }, async () => {
      const proof = await proveEmailMailbox(dependencies.pool, dependencies.keyProvider, { ...selection, ordinal },
        { includeSourceUpdatedAt: true, includeAddress });
      if (!proof || !isDeepStrictEqual(audited.proof, [proof.ordinal, proof.envelopeVersion, proof.keyId, proof.archiveSha256])) throw failure();
      mailboxes.set(ordinal, { provider: proof.provider, connectionKind: proof.connectionKind, lifecycle: proof.lifecycle,
        sourceUpdatedAt: proof.sourceUpdatedAt, ...(includeAddress ? { address: proof.address } : {}) });
    });
  }
  return mailboxes;
}

async function verifyArchives(selection, token, archives, dependencies, at, verifyMessage) {
  const cases = [
    ['message', archives.messages, createEmailMessageRepository(dependencies)],
    ['cursor', archives.cursors, createEmailCursorRepository(dependencies)]
  ];
  for (const [kind, entries, repository] of cases) {
    for (const [ordinal, expected] of entries) {
      const chosen = { ...selection, ordinal };
      await at({ workspaceId: selection.workspaceId, stage: kind, ordinal }, () =>
        withPreparedLegacyEmail(token, kind, chosen, async record => {
          const proof = await repository.verifyArchivedRemoteSource(chosen, record[kind]);
          const mailbox = archives.mailboxes.get(expected.mailboxOrdinal);
          if (!isDeepStrictEqual(expected.envelope, proof.envelope) || !isDeepStrictEqual(mailbox?.proof, proof.mailboxProof)
            || expected.mailboxHash !== proof.mailboxProof[3]) throw failure();
          if (kind === 'message') verifyMessage?.(ordinal, record.message);
        }));
    }
  }
}

async function examineSource({ selection, prepared, mail }, archives, dependencies, at, mailboxes, grants, delivery, token) {
  if (mail.status !== 'ready') return { remote: [], deliveries: [] };
  const examine = async sourceToken => {
    const coordinates = readPreparedEmailRemoteCoordinates(sourceToken, selection, { includeDelivery: delivery });
    const proofs = new Map();
    await verifyArchives(selection, sourceToken, archives, dependencies, at, delivery
      ? (ordinal, message) => proofs.set(ordinal, emailDeliveryProof(message, mailboxes.get(message.mailboxOrdinal))) : undefined);
    const remote = corroborateEmailRemoteCoordinates(coordinates, archives, mailboxes, grants);
    return { remote, deliveries: delivery ? corroborateEmailDelivery(coordinates.messages, remote, proofs) : [] };
  };
  return token ? examine(token) : prepared.authorize(null, open => open(selection.workspaceId, examine));
}

function report(scope, messages, archived, delivery) {
  const totals = { source: messages.length, archived: archived.message, cursors: scope.mail.totals.cursor,
    cursorsArchived: archived.cursor, corroborated: 0, pending: 0, not_applicable: 0 };
  if (delivery) totals.recorded = 0;
  for (const { status } of messages) totals[status] += 1;
  return { ...scope.selection, asOf: scope.native.asOf, totals, messages, synchronizationPaused: true,
    sendPaused: true, nativeActivationPaused: true, ...(delivery ? { publicationPaused: true } : {}) };
}

/** Reuse remote and delivery evidence in an existing attested archive snapshot. */
export async function verifyLegacyEmailRemoteSnapshot(scope, dependencies, audit, at, { delivery, token, recovery = false }) {
  const { workspaceId, sourceManifestSha256, emailPlanSha256, oauthPlanSha256 } = scope.selection;
  const params = [workspaceId, ...[sourceManifestSha256, emailPlanSha256, oauthPlanSha256].map(sha => Buffer.from(sha, 'hex')),
    identityBatchId(workspaceId, sourceManifestSha256)];
  const read = async () => (await audit(projection, params)).rows[0].workspaces;
  const initial = await read();
  const archives = archiveScope(scope, initial);
  const mailboxes = await verifyMailboxes(dependencies, scope.selection, archives, at, delivery);
  const needsGrants = recovery || initial.nativeMailboxes.some(ordinal => mailboxes.get(ordinal)?.lifecycle === 'active');
  const binding = needsGrants ? await verifyNativeMailboxGrantSnapshot(scope.native, initial.bindings, dependencies, at) : null;
  const grants = new Map(binding?.mailboxes.map(row => [row.ordinal, row]));
  const evidence = await at({ workspaceId, stage: 'source' }, () =>
    examineSource(scope, archives, dependencies, at, mailboxes, grants, delivery, token));
  if (!recovery && !isDeepStrictEqual(initial, await read())) throw failure();
  return { ...evidence, archived: { message: archives.messages.size, cursor: archives.cursors.size }, native: binding };
}

async function reconcile(ports, directory, inventory, options, delivery) {
  const at = positions(delivery);
  const scope = await at({ stage: 'source' }, () => prepareLegacyEmailRemoteScope(directory, inventory, options));
  const { workspaceId } = scope.selection;
  return at({ workspaceId, stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider, platformPool, platformKeyProvider } = ports ?? {};
    const databases = [pool, auditPool, ...(platformPool ? [platformPool] : [])];
    if (!pool || !auditPool || !keyProvider || new Set(databases).size !== databases.length
      || (platformPool && (!platformKeyProvider || platformKeyProvider === keyProvider))) throw failure('EMAIL_REMOTE_PORTS_REQUIRED');
    return withEmailImportAudit({ pool, auditPool, platformPool }, async ({ pool: runtime, platformPool: central, audit }) => {
      const dependencies = { pool: runtime, keyProvider, platformPool: central, platformKeyProvider };
      const { remote, deliveries, archived } = await verifyLegacyEmailRemoteSnapshot(scope, dependencies, audit, at, { delivery });
      return report(scope, delivery ? deliveries : remote, archived, delivery);
    });
  });
}

/** Check historical remote positions with all transport effects paused. */
export function reconcileLegacyEmailRemoteCoordinates(ports, directory, inventory, options) {
  return reconcile(ports, directory, inventory, options, false);
}

/** Check historical send and copy evidence against the same pinned mailbox audit and frozen source. */
export function reconcileLegacyEmailDelivery(ports, directory, inventory, options) {
  return reconcile(ports, directory, inventory, options, true);
}
