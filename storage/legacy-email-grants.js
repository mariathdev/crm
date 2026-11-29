import { isDeepStrictEqual } from 'node:util';
import { createEmailMailboxRepository, emailMailboxCheckpoint, emailMailboxPosition } from './email-mailboxes.js';
import { checkpointProjection, withOAuthImportAudit } from './import-audit.js';
import { identityBatchId } from './import-memberships.js';
import { legacyEmailPlanSha256 } from './legacy-email.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { legacyOAuthPlanSha256 } from './legacy-integration-oauth.js';
import { createOAuthGrantRepository, oauthGrantCheckpoint, oauthGrantPosition } from './oauth-grants.js';
import { createOAuthRegistrationRepository } from './oauth-registrations.js';
import { isPostgresWorkspaceId } from './postgres.js';

const archiveColumns = 'ordinal, batch_id, identity_batch_id, envelope_version, key_id, ' +
  "pg_catalog.encode(pg_catalog.sha256(nonce || tag || ciphertext),'hex')";
const applicationColumns = "ordinal, batch_id, provider, revision::text, source_updated_at, configuration_paused, envelope_version, key_id, " +
  "pg_catalog.encode(pg_catalog.sha256(nonce || tag || ciphertext),'hex'), pg_catalog.encode(oauth_plan_sha256,'hex')";
const linkedApplications = `SELECT g.app_batch_id FROM crm.oauth_grants g
  WHERE g.workspace_id=$1 AND g.source_manifest_sha256=$2 AND g.app_state='verified'`;
const checkpointColumns = "batch_id, domain, batch_number, transform_version, pg_catalog.encode(manifest_sha256,'hex'), record_count";
export const nativeMailboxGrantAuditProjection = `jsonb_build_object(
  'mailboxes', ARRAY(SELECT jsonb_build_array(${archiveColumns}, pg_catalog.encode(email_plan_sha256,'hex'),
      visibility, lifecycle, verification, owner_state, connection_kind, native_grant, synchronization_paused, send_paused, native_activation_paused,
      pg_catalog.encode(archive_sha256,'hex'))
    FROM crm.email_mailboxes WHERE workspace_id=$1 AND source_manifest_sha256=$2 ORDER BY ordinal),
  'grants', ARRAY(SELECT jsonb_build_array(${archiveColumns}, pg_catalog.encode(oauth_plan_sha256,'hex'), provider, source_status,
      owner_state, source_created_at, source_updated_at, app_origin, app_revision::text, app_state, content_state, platform_app_ordinal,
      workspace_app_ordinal, app_key_id, app_envelope_version, pg_catalog.encode(app_envelope_sha256,'hex'), app_batch_id, app_updated_at,
      renewal_paused, resources_paused)
    FROM crm.oauth_grants WHERE workspace_id=$1 AND source_manifest_sha256=$2 ORDER BY ordinal),
  'checkpoints', ARRAY(SELECT jsonb_build_array(${checkpointColumns})
    FROM crm.import_batches WHERE workspace_id=$1 AND (
      (domain='caixas-email' AND manifest_sha256=$3) OR (domain='concessoes-oauth' AND manifest_sha256=$4))
    ORDER BY batch_id),
  'installationApplications', ARRAY(SELECT jsonb_build_array(${applicationColumns}, recorded_at)
    FROM crm.oauth_installation_registrations WHERE source_manifest_sha256=$2 AND batch_id IN (${linkedApplications}) ORDER BY ordinal),
  'workspaceApplications', ARRAY(SELECT jsonb_build_array(${applicationColumns}, identity_batch_id)
    FROM crm.oauth_workspace_registrations
    WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND batch_id IN (${linkedApplications}) ORDER BY ordinal),
  'dependencyCheckpoints', ARRAY(SELECT jsonb_build_array(${checkpointColumns})
    FROM crm.import_batches WHERE workspace_id=$1 AND (batch_id=$5 OR
      (domain='aplicativos-oauth' AND batch_id IN (${linkedApplications}))) ORDER BY batch_id),
  'actorActivity', (SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(COALESCE(jsonb_agg(
      jsonb_build_array(user_id, active, user_active) ORDER BY user_id COLLATE "C")::text, '[]'), 'UTF8')), 'hex')
    FROM crm.imported_memberships WHERE workspace_id=$1 AND batch_id=$5)
)`;
const runtimeRenewalWindowMs = 60_000;
const validReasons = new Set([
  'NATIVE_EMAIL_GRANT_PORTS_REQUIRED', 'NATIVE_EMAIL_GRANT_SCOPE_INVALID', 'NATIVE_EMAIL_GRANT_ARCHIVE_MISMATCH',
  'LEGACY_INVENTORY_MISMATCH', 'LEGACY_COPY_CHANGED', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'OAUTH_IMPORT_AUDIT_REQUIRED',
  'OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH', 'OAUTH_IMPORT_AUDIT_SESSION_LOST', 'OAUTH_IMPORT_WRITER_REQUIRED',
  'IMPORT_EMAIL_MAILBOX_MISMATCH', 'IMPORT_EMAIL_MAILBOX_ARCHIVE_FAILED', 'IMPORT_OAUTH_GRANT_MISMATCH',
  'IMPORT_OAUTH_GRANT_ARCHIVE_FAILED', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE', '42501'
]);

function failure(code = 'NATIVE_EMAIL_GRANT_ARCHIVE_MISMATCH') {
  return Object.assign(new Error('A prova da concessão de e-mail não pôde ser reconciliada.'), { code });
}

function positions() {
  const errors = new WeakSet();
  return async (position, use) => {
    try { return await use(); }
    catch (error) {
      if (errors.has(error)) throw error;
      let reason = 'RECONCILIATION_FAILED';
      try {
        const code = error?.code;
        if (validReasons.has(code)) reason = code;
      } catch { /* Keep private details from dependency errors outside the report. */ }
      const safe = Object.freeze(Object.assign(failure('NATIVE_EMAIL_GRANT_RECONCILIATION_FAILED'),
        { position: Object.freeze(position), reason }));
      errors.add(safe);
      throw safe;
    }
  };
}

function sourceTotal(workspace, file, table) {
  const source = workspace.databases.find(database => database.file === file || database.file.endsWith(`/${file}`));
  const count = Number(source?.tables?.find(({ name }) => name === table)?.rows ?? '0');
  if (!Number.isInteger(count) || count < 0 || count > 2_147_483_647) throw failure('NATIVE_EMAIL_GRANT_SCOPE_INVALID');
  return count;
}

export async function prepareNativeMailboxGrantScope(directory, inventory, options) {
  const { workspaceId, asOf = Date.now() } = options ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isSafeInteger(asOf) || asOf <= 0 || asOf > 8.64e15) {
    throw failure('NATIVE_EMAIL_GRANT_SCOPE_INVALID');
  }
  const manifest = structuredClone(inventory);
  if (manifest?.formatVersion !== 1) throw failure('NATIVE_EMAIL_GRANT_SCOPE_INVALID');
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const workspace = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!workspace || !identity.workspaceIds.includes(workspaceId)) throw failure('NATIVE_EMAIL_GRANT_SCOPE_INVALID');
  const users = new Map(identity.users.map(({ id, active }) => [id, active]));
  const members = new Map(identity.memberships.filter(member => member.workspaceId === workspaceId)
    .map(({ userId, active }) => [userId, active && users.get(userId)]));
  const { manifestSha256: sourceManifestSha256 } = identity;
  const selection = { workspaceId, sourceManifestSha256, emailPlanSha256: legacyEmailPlanSha256(sourceManifestSha256),
    oauthPlanSha256: legacyOAuthPlanSha256(sourceManifestSha256) };
  return { selection, members, asOf, mailboxCount: sourceTotal(workspace, 'email.sqlite', 'email_accounts'),
    grantCount: sourceTotal(workspace, 'integration-oauth.sqlite', 'integration_accounts') };
}

function archiveScope({ mailboxCount, grantCount, selection }, proof) {
  const checkpoints = new Map(proof.checkpoints.map(row => [row[0], row]));
  if (checkpoints.size !== proof.checkpoints.length || checkpoints.size !== proof.mailboxes.length + proof.grants.length) throw failure();
  for (const [rows, maximum, plan, position, checkpoint] of [
    [proof.mailboxes, mailboxCount, selection.emailPlanSha256, emailMailboxPosition, emailMailboxCheckpoint],
    [proof.grants, grantCount, selection.oauthPlanSha256, oauthGrantPosition, oauthGrantCheckpoint]
  ]) {
    let previous = 0;
    for (const [ordinal, batchId, identityBatchId, , , , planSha256] of rows) {
      if (!Number.isInteger(ordinal) || ordinal <= previous || ordinal > maximum) throw failure();
      previous = ordinal;
      const scope = position({ ...selection, ordinal });
      if (scope.batchId !== batchId || scope.identityBatchId !== identityBatchId || plan !== planSha256
        || !isDeepStrictEqual(checkpoints.get(batchId), checkpointProjection(checkpoint(scope)))) throw failure();
      checkpoints.delete(batchId);
    }
  }
}

async function readEvidence(rows, scope, stage, read, at) {
  const { selection, members } = scope;
  const values = new Map();
  for (const [ordinal, , , version, keyId, digest] of rows) {
    await at({ workspaceId: selection.workspaceId, stage, ordinal }, async () => {
      const record = await read({ ...selection, ordinal });
      if (!isDeepStrictEqual(record.envelope, [version, keyId, digest])
        || !members.has(record.ownerId) || members.get(record.ownerId) !== (record.ownerState === 'active')) throw failure();
      values.set(ordinal, record);
    });
  }
  return values;
}

function indexBy(values, field) {
  const index = new Map();
  for (const [ordinal, record] of values) {
    const value = record[field];
    if (!value) continue;
    if (!index.has(value)) index.set(value, []);
    index.get(value).push(ordinal);
  }
  return index;
}

function classifyMailbox(ordinal, mailbox, grants, indexes, complete, asOf) {
  const result = (status, code, extra) => ({ ordinal, status, ...(code && { code }), ...extra });
  if (!mailbox) return result('pending', 'mailbox_archive_missing');
  if (mailbox.connectionKind !== 'native') return result('not_applicable');
  if (indexes.mailboxIds.get(mailbox.mailboxId).length > 1) return result('ambiguous', 'mailbox_identity_duplicate');
  if (mailbox.lifecycle === 'archived') return result('removed', 'mailbox_archived');

  const direct = indexes.grantIds.get(mailbox.grantId) ?? [];
  const reverse = indexes.reverseLinks.get(mailbox.mailboxId) ?? [];
  if (direct.length > 1 || reverse.length > 1 || indexes.mailboxReferences.get(mailbox.grantId).length > 1) {
    return result('ambiguous', 'grant_binding_multiple_candidates');
  }
  const [grantOrdinal] = direct;
  if (reverse.length === 1 && reverse[0] !== grantOrdinal && (grantOrdinal || complete)) {
    return result('divergent', 'grant_reverse_binding_mismatch', { grantOrdinal: reverse[0] });
  }
  if (!grantOrdinal) return result('pending', complete ? 'grant_reference_missing' : 'grant_archive_incomplete');
  const grant = grants.get(grantOrdinal);
  const binding = { grantOrdinal };
  if (grant.provider !== mailbox.provider) return result('divergent', 'grant_provider_mismatch', binding);
  if (grant.ownerId !== mailbox.ownerId) return result('divergent', 'grant_owner_mismatch', binding);
  if (grant.sourceStatus === 'disconnected' && grant.contentState === 'consistent') return result('removed', 'grant_disconnected', binding);
  if (mailbox.ownerState !== 'active') return result('pending', 'grant_owner_inactive', binding);
  if (grant.sourceStatus !== 'connected') return result('pending', 'grant_reconnection_required', binding);
  if (grant.contentState !== 'consistent' || !grant.claimsKnown) return result('pending', 'grant_content_requires_review', binding);
  if (grant.appState !== 'verified') return result('pending', 'grant_application_unverified', binding);
  if (!grant.emailAuthorized) return result('pending', 'grant_email_scope_missing', binding);
  if (!grant.reverseMailboxId) return result('pending', 'grant_reverse_binding_missing', binding);
  if (grant.reverseMailboxId !== mailbox.mailboxId) return result('divergent', 'grant_reverse_binding_mismatch', binding);
  if (grant.email !== mailbox.email || grant.linkEmail !== mailbox.email) return result('divergent', 'grant_mailbox_address_mismatch', binding);
  if (!complete) return result('pending', 'grant_uniqueness_unverified', binding);
  const renewalRequired = grant.expiresAt === null || grant.expiresAt - asOf <= runtimeRenewalWindowMs;
  if (renewalRequired && !grant.renewable) return result('pending', 'grant_expired_without_renewal', binding);
  return result('available', null, { grantOrdinal, renewalRequired });
}

function report(scope, mailboxes, grants, audited, asOf) {
  const indexes = { mailboxIds: indexBy(mailboxes, 'mailboxId'), mailboxReferences: indexBy(mailboxes, 'grantId'),
    grantIds: indexBy(grants, 'grantId'), reverseLinks: indexBy(grants, 'reverseMailboxId') };
  const complete = mailboxes.size === scope.mailboxCount && grants.size === scope.grantCount
    && [...grants.values()].every(grant => grant.claimsKnown);
  const results = [];
  for (let ordinal = 1; ordinal <= scope.mailboxCount; ordinal += 1) {
    results.push(classifyMailbox(ordinal, mailboxes.get(ordinal), grants, indexes, complete, asOf));
  }
  return { ...scope.selection, asOf, mailboxes: results,
    totals: { mailboxes: scope.mailboxCount, mailboxesArchived: mailboxes.size, grants: scope.grantCount, grantsArchived: audited.grants.length },
    synchronizationPaused: true, sendPaused: true, nativeActivationPaused: true, renewalPaused: true, resourcesPaused: true };
}

/** Check native grant evidence within an existing attested archive snapshot. */
export async function verifyNativeMailboxGrantSnapshot(scope, observed, dependencies, at) {
  const { asOf } = scope;
  const mail = createEmailMailboxRepository(dependencies);
  const registrations = createOAuthRegistrationRepository(dependencies);
  const oauth = createOAuthGrantRepository({ ...dependencies, registrations });
  archiveScope(scope, observed);
  const mailboxes = await readEvidence(observed.mailboxes, scope, 'mailbox', mail.readNativeGrantEvidence, at);
  const hasActiveNative = [...mailboxes.values()].some(row => row.connectionKind === 'native' && row.lifecycle === 'active');
  const grants = hasActiveNative ? await readEvidence(observed.grants, scope, 'grant', oauth.readEmailBindingEvidence, at) : new Map();
  return report(scope, mailboxes, grants, observed, asOf);
}

/** Reconcile a workspace's native email bindings from its authenticated, paused archives. */
export async function reconcileLegacyNativeMailboxGrants(ports, directory, inventory, options) {
  const at = positions();
  const scope = await at({ stage: 'source' }, () => prepareNativeMailboxGrantScope(directory, inventory, options));
  const { selection: { workspaceId } } = scope;
  return at({ workspaceId, stage: 'destination' }, () => {
    const { pool, auditPool, platformPool, keyProvider, platformKeyProvider } = ports ?? {};
    if (!pool || !auditPool || !platformPool || new Set([pool, auditPool, platformPool]).size !== 3
      || !keyProvider || !platformKeyProvider || keyProvider === platformKeyProvider) throw failure('NATIVE_EMAIL_GRANT_PORTS_REQUIRED');
    return withOAuthImportAudit({ pool, auditPool, platformPool }, async ({ pool: writer, platformPool: central, audit }) => {
      const dependencies = { pool: writer, platformPool: central, keyProvider, platformKeyProvider };
      const { sourceManifestSha256, emailPlanSha256, oauthPlanSha256 } = scope.selection;
      const params = [workspaceId, ...[sourceManifestSha256, emailPlanSha256, oauthPlanSha256].map(sha => Buffer.from(sha, 'hex')),
        identityBatchId(workspaceId, sourceManifestSha256)];
      const snapshot = async () => (await audit(nativeMailboxGrantAuditProjection, params)).rows[0].workspaces;
      const observed = await snapshot();
      const result = await verifyNativeMailboxGrantSnapshot(scope, observed, dependencies, at);
      if (!isDeepStrictEqual(observed, await snapshot())) throw failure();
      return result;
    });
  });
}
