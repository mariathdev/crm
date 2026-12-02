import { isDeepStrictEqual } from 'node:util';
import { checkpointProjection, withOAuthImportAudit } from '../import/audit.js';
import { hasImportedActors } from '../import/memberships.js';
import { prepareLegacyOAuthImport, withPreparedOAuthGrant, withPreparedOAuthRegistration } from './integration-oauth.js';
import { createOAuthGrantRepository, oauthGrantCheckpoint, oauthGrantPosition } from '../oauth/grants.js';
import { createOAuthRegistrationRepository, oauthRegistrationCheckpoint, oauthRegistrationPosition } from '../oauth/registrations.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withPinnedImportKey } from '../core/record-encryption.js';

const archiveProjection = `jsonb_build_object(
  'records', COALESCE((SELECT jsonb_agg(record) FROM (
    SELECT jsonb_build_array(NULL, batch_id, 'registration', pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(oauth_plan_sha256,'hex'), NULL, ordinal, provider, revision::text, source_updated_at,
      configuration_paused) AS record FROM crm.oauth_installation_registrations
    UNION ALL SELECT jsonb_build_array(workspace_id, batch_id, 'registration', pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(oauth_plan_sha256,'hex'), identity_batch_id, ordinal, provider, revision::text, source_updated_at,
      configuration_paused) FROM crm.oauth_workspace_registrations
    UNION ALL SELECT jsonb_build_array(workspace_id, batch_id, 'grant', pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(oauth_plan_sha256,'hex'), identity_batch_id, ordinal, provider, source_status, owner_state,
      source_created_at, source_updated_at, app_origin, app_revision::text, app_state, content_state, platform_app_ordinal,
      workspace_app_ordinal, renewal_paused, resources_paused) FROM crm.oauth_grants
  ) AS archive), '[]'::jsonb),
  'checkpoints', COALESCE((SELECT jsonb_agg(checkpoint) FROM (
    SELECT jsonb_build_array(NULL, batch_id, 'aplicativos-oauth', ordinal,
      1, pg_catalog.encode(oauth_plan_sha256,'hex'), 1) AS checkpoint FROM crm.oauth_installation_registrations
    UNION ALL SELECT jsonb_build_array(workspace_id, batch_id, domain, batch_number,
      transform_version, pg_catalog.encode(manifest_sha256,'hex'), record_count)
      FROM crm.import_batches WHERE domain IN ('aplicativos-oauth', 'concessoes-oauth')
  ) AS batches), '[]'::jsonb)
)`;

const reasons = new Set([
  'LEGACY_OAUTH_INVALID', 'LEGACY_OAUTH_READ_FAILED', 'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING',
  'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH',
  'LEGACY_OAUTH_KEY_UNAVAILABLE', 'LEGACY_OAUTH_AUTHENTICATION_FAILED', 'OAUTH_IMPORT_PORTS_REQUIRED',
  'OAUTH_IMPORT_WRITER_REQUIRED', 'OAUTH_IMPORT_AUDIT_REQUIRED', 'OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH', 'OAUTH_IMPORT_AUDIT_SESSION_LOST',
  'OAUTH_IMPORT_DESTINATION_MISMATCH', 'OAUTH_INSTALLATION_CUSTODY_REQUIRED',
  'IMPORT_OAUTH_REGISTRATION_MISMATCH', 'IMPORT_OAUTH_ARCHIVE_FAILED',
  'IMPORT_OAUTH_GRANT_MISMATCH', 'IMPORT_OAUTH_GRANT_ARCHIVE_FAILED', 'IMPORT_BATCH_CONFLICT',
  'IMPORT_BATCH_COUNT', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE', '42501', '40001', '40P01'
]);

function failure(code) {
  return Object.assign(new Error('A carga offline de OAuth não pôde ser conciliada.'), { code });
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
      } catch { /* Ports can throw errors carrying private data. */ }
      const result = Object.freeze(Object.assign(failure('LEGACY_OAUTH_IMPORT_FAILED'), { position: Object.freeze(position), reason }));
      reported.add(result);
      throw result;
    }
  };
}

async function auditDestination(query, workspaceIds) {
  const { rows: [audit] } = await query(archiveProjection);
  const scopes = new Map([null, ...workspaceIds].map(id => [id, { records: new Map(), checkpoints: new Map() }]));
  for (const kind of ['records', 'checkpoints']) {
    for (const [workspaceId, ...entry] of audit.workspaces[kind]) {
      const found = scopes.get(workspaceId)?.[kind];
      if (!found || found.has(entry[0])) throw failure('OAUTH_IMPORT_DESTINATION_MISMATCH');
      found.set(entry[0], kind === 'records' ? entry.slice(1) : entry);
    }
  }
  return scopes;
}

function verifyAudit(actual, scope, complete) {
  const expectedRows = new Map();
  for (const [id, checkpoint] of actual.checkpoints) {
    const record = scope.expected.get(id);
    if (!record || !isDeepStrictEqual(checkpoint, record.checkpoint)) throw failure('OAUTH_IMPORT_DESTINATION_MISMATCH');
    expectedRows.set(id, record.row);
  }
  if ((complete && expectedRows.size !== scope.expected.size) || !isDeepStrictEqual(expectedRows, actual.records)) {
    throw failure('OAUTH_IMPORT_DESTINATION_MISMATCH');
  }
}

function makeRecord(selection, kind, fields) {
  const registration = kind === 'registration';
  const scope = registration ? oauthRegistrationPosition(selection) : oauthGrantPosition(selection);
  const { workspaceId, sourceManifestSha256, oauthPlanSha256, identityBatchId, ordinal } = scope;
  return {
    selection, position: { workspaceId, stage: kind, ordinal },
    checkpoint: checkpointProjection(registration ? oauthRegistrationCheckpoint(scope) : oauthGrantCheckpoint(scope)),
    row: [kind, sourceManifestSha256, oauthPlanSha256, identityBatchId, ordinal, ...fields]
  };
}

function saveIssue(scope, issue) {
  if (!scope.diagnostics.some(saved => isDeepStrictEqual(saved, issue))) scope.diagnostics.push(issue);
}

async function classifySource(scope, kind, ordinal, read) {
  try { return await read(); }
  catch (error) {
    if (error?.code !== 'LEGACY_OAUTH_KEY_UNAVAILABLE') throw error;
    saveIssue(scope, { code: 'oauth_source_key_unavailable', domain: kind === 'registration' ? 'apps' : 'accounts', ordinal });
    return { status: 'awaiting_custody', diagnostics: [] };
  }
}

async function preflightVault(ports, { registrations, grants }, scope, scopes, existing, source, at) {
  const { workspaceId, vault, selection } = scope;
  const cases = [
    { kind: 'registration', planned: vault.apps, read: withPreparedOAuthRegistration },
    { kind: 'grant', planned: vault.accounts, read: withPreparedOAuthGrant }
  ];
  for (const { kind, planned, read } of cases) {
    for (const { ordinal } of planned) {
      const chosen = { ...selection, ordinal };
      await at({ workspaceId, stage: kind, ordinal }, async () => {
        const result = await classifySource(scope, kind, ordinal, () => read(source, chosen, async result => {
          const { registration, grant } = result;
          if (!registration && !grant) return result;
          let record;
          if (registration) {
            record = makeRecord(chosen, kind, [registration.provider, String(registration.revision), registration.updatedAt, true]);
            if (workspaceId !== null && !scope.identityVerified) {
              const identity = oauthRegistrationPosition(chosen);
              scope.identityVerified = await withWorkspaceTransaction(ports.pool, workspaceId, tx => hasImportedActors(tx, identity, []));
              if (!scope.identityVerified) throw failure('OAUTH_IMPORT_DESTINATION_MISMATCH');
            }
            if (existing.checkpoints.has(record.checkpoint[0])) await registrations.verifyRegistrationSource(chosen, registration);
            scope.apps.add(ordinal);
          } else {
            await grants.verifyGrantOwner(chosen, grant);
            const { state, origin, revision, selection: app } = grant.app;
            if (state === 'candidate' && !scopes.get(app.workspaceId)?.apps.has(app.ordinal)) {
              return { status: 'awaiting_app_archive', diagnostics: [...result.diagnostics,
                { code: 'account_app_archive_missing', domain: 'accounts', ordinal }] };
            }
            const appState = state === 'candidate' ? 'verified' : state;
            const { provider, status, owner, createdAt, updatedAt } = grant.account;
            record = makeRecord(chosen, kind, [provider, status, owner, createdAt, updatedAt, origin,
              revision === null ? null : String(revision), appState, grant.contentState,
              origin === 'platform' ? app?.ordinal ?? null : null, origin === 'legacy' ? app?.ordinal ?? null : null, true, true]);
            if (existing.checkpoints.has(record.checkpoint[0])) await grants.verifyGrantSource(chosen, grant);
            scope.grants.push({ ordinal, provider, sourceStatus: status, ownerState: owner, appState, contentState: grant.contentState });
            if (!['verified', 'not_required'].includes(appState)) saveIssue(scope, { code: `account_app_${appState}`, domain: 'accounts', ordinal });
          }
          scope.expected.set(record.checkpoint[0], record);
          return { status: result.status, diagnostics: result.diagnostics, archived: true };
        }));
        if (!result.archived) scope.pending.push({ kind, ordinal, status: result.status });
        for (const issue of result.diagnostics) saveIssue(scope, issue);
      });
    }
  }
}

async function preflightKeys({ keyProvider, platformKeyProvider }, scope, existing, at) {
  const kinds = new Set();
  for (const [id, record] of scope.expected) {
    if (!existing.checkpoints.has(id)) kinds.add(record.position.stage);
  }
  const { workspaceId } = scope;
  const provider = workspaceId === null ? platformKeyProvider : keyProvider;
  for (const kind of kinds) {
    const coordinate = { workspaceId: workspaceId ?? 'platform', purpose: `oauth-${kind}` };
    await at({ workspaceId, stage: 'encryption', kind }, () => withPinnedImportKey(provider, coordinate, null, [], () => {}));
  }
}

async function writeVault({ registrations, grants }, scope, existing, source, at) {
  for (const [id, record] of scope.expected) {
    if (existing.checkpoints.has(id)) continue;
    await at(record.position, async () => {
      const registration = record.position.stage === 'registration';
      const result = registration ? await registrations.importPreparedRegistration(source, record.selection)
        : await grants.importPreparedGrant(source, record.selection);
      if (!result.checkpoint || !isDeepStrictEqual(record.checkpoint, checkpointProjection(result.checkpoint))
        || (registration ? result.configurationPaused !== true : result.renewalPaused !== true || result.resourcesPaused !== true)) {
        throw failure('OAUTH_IMPORT_DESTINATION_MISMATCH');
      }
      if (result.checkpoint.replayed) scope.replayed += 1;
    });
  }
}

function planScope(workspaceId, vault, base) {
  return { workspaceId, vault, selection: { ...base, workspaceId }, apps: new Set(), grants: [], pending: [], expected: new Map(),
    diagnostics: [...vault.diagnostics ?? []], identityVerified: false, replayed: 0 };
}

function reportScope({ workspaceId, vault, apps, grants, pending, diagnostics, replayed, expected }) {
  const { status, states, totals } = vault;
  return { workspaceId, status, sourceTotals: totals ?? { apps: 0, accounts: 0, states: 0 }, states,
    totals: { apps: apps.size, grants: grants.length, checkpoints: expected.size }, grants, pending, diagnostics, replayed };
}

async function reconcileImport(prepared, dependencies, query, at) {
  const { manifestSha256, planSha256: oauthPlanSha256, platform, workspaces } = prepared.plan;
  const base = { sourceManifestSha256: manifestSha256, oauthPlanSha256 };
  const ordered = [planScope(null, platform, base), ...workspaces.map(vault => planScope(vault.workspaceId, vault, base))];
  const scopes = new Map(ordered.map(scope => [scope.workspaceId, scope]));
  const registrations = createOAuthRegistrationRepository(dependencies);
  const repositories = { registrations, grants: createOAuthGrantRepository({ ...dependencies, registrations }) };
  const audit = () => at({ stage: 'destination' }, () => auditDestination(query, workspaces.map(vault => vault.workspaceId)));
  const initial = await audit();
  await at({ stage: 'origin' }, () => prepared.authorize(dependencies.legacyCustody, async open => {
    for (const scope of ordered) {
      const { workspaceId, vault } = scope;
      const existing = initial.get(workspaceId);
      if (vault.status === 'ready' && (vault.apps.length || vault.accounts.length)) {
        await at({ workspaceId, stage: 'source' }, () => open(workspaceId,
          source => preflightVault(dependencies, repositories, scope, scopes, existing, source, at)));
      }
      await at({ workspaceId, stage: 'preflight' }, () => verifyAudit(existing, scope, false));
      await preflightKeys(dependencies, scope, existing, at);
      scope.replayed = existing.checkpoints.size;
    }
    for (const scope of ordered) {
      const { workspaceId, expected } = scope;
      const existing = initial.get(workspaceId);
      if (existing.checkpoints.size === expected.size) continue;
      await at({ workspaceId, stage: 'source' }, () => open(workspaceId, source => writeVault(repositories, scope, existing, source, at)));
    }
  }));
  const final = await audit();
  for (const scope of ordered) {
    await at({ workspaceId: scope.workspaceId, stage: 'reconcile' },
      () => verifyAudit(final.get(scope.workspaceId), scope, true));
  }
  return { manifestSha256, oauthPlanSha256, configurationPaused: true, renewalPaused: true, resourcesPaused: true,
    platform: reportScope(ordered[0]), workspaces: ordered.slice(1).map(reportScope) };
}

/** Prepare, resume and reconcile the paused OAuth archive for a frozen SQLite installation. */
export async function importLegacyOAuth(ports, directory, acceptedInventory) {
  const at = positions();
  const prepared = await at({ stage: 'source' }, () => prepareLegacyOAuthImport(directory, acceptedInventory));
  return at({ stage: 'destination' }, () => {
    const { pool, auditPool, platformPool, keyProvider, platformKeyProvider, legacyCustody } = ports;
    if (!pool || !platformPool || !auditPool || new Set([pool, platformPool, auditPool]).size !== 3
      || !keyProvider || !platformKeyProvider || keyProvider === platformKeyProvider) throw failure('OAUTH_IMPORT_PORTS_REQUIRED');
    const dependencies = Object.freeze({ pool, auditPool, platformPool, keyProvider, platformKeyProvider, legacyCustody });
    return withOAuthImportAudit(dependencies, ({ pool, platformPool, audit }) =>
      reconcileImport(prepared, { ...dependencies, pool, platformPool }, audit, at));
  });
}
