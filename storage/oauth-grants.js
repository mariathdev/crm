import { isDeepStrictEqual } from 'node:util';
import { normalizeEmail } from '../email-service.js';
import { grantedServices } from '../integration-oauth-providers.js';
import { archiveEnvelopeProof } from './import-audit.js';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { hasImportedActors, identityBatchId, isLegacyActorId, matchesImportedActivity } from './import-memberships.js';
import { legacyOAuthGrantMaxBytes, legacyOAuthPlanSha256, withLegacyOAuthGrant, withPreparedOAuthGrant } from './legacy-integration-oauth.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from './postgres.js';
import { withBatchRecordEncryption } from './record-encryption.js';

const domain = 'concessoes-oauth';
const version = 1;
const digest = /^[0-9a-f]{64}$/;
const headerBytes = 4;
const maxCoordinates = 8192;
const mailboxId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const failures = new Map([
  ['OAUTH_IMPORT_WRITER_REQUIRED', 'O papel PostgreSQL da carga de concessões diverge do papel auditado.'],
  ['OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A carga de concessões aponta para outra base PostgreSQL.'],
  ['OAUTH_IMPORT_AUDIT_SESSION_LOST', 'A sessão de auditoria da carga de concessões foi encerrada.'],
  ['RECORD_KEY_UNAVAILABLE', 'A chave do arquivo de concessões está indisponível.'],
  ['RECORD_ENVELOPE_INVALID', 'O envelope do arquivo de concessões não pôde ser autenticado.'],
  ['IMPORT_BATCH_CONFLICT', 'O checkpoint diverge da concessão aceita.'],
  ['IMPORT_BATCH_COUNT', 'A quantidade gravada diverge do checkpoint da concessão.'],
  ['OAUTH_INSTALLATION_CUSTODY_REQUIRED', 'A prova de configuração central exige a custódia da instalação.'],
  ['42501', 'O papel PostgreSQL informado não tem acesso ao arquivo de concessões.']
]);

function mismatch() {
  return Object.assign(new Error('A concessão OAuth diverge da origem, titularidade ou configuração verificada.'),
    { code: 'IMPORT_OAUTH_GRANT_MISMATCH' });
}

async function archiveOperation(operation) {
  try { return await operation(); }
  catch (error) {
    let code;
    try { code = error?.code; }
    catch { /* Dependency errors can carry private details. */ }
    if (['IMPORT_OAUTH_GRANT_MISMATCH', 'IMPORT_OAUTH_REGISTRATION_MISMATCH', '23503', '23505', '23514'].includes(code)) throw mismatch();
    const message = failures.get(code);
    if (message) throw Object.assign(new Error(message), { code });
    throw Object.assign(new Error('Não foi possível acessar o arquivo cifrado de concessões OAuth.'),
      { code: 'IMPORT_OAUTH_GRANT_ARCHIVE_FAILED' });
  }
}

export function oauthGrantPosition({ workspaceId, sourceManifestSha256, oauthPlanSha256, ordinal } = {}) {
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647
    || [sourceManifestSha256, oauthPlanSha256].some(value => typeof value !== 'string' || !digest.test(value))) {
    throw new TypeError('Informe a empresa, o plano aceito e o ordinal da concessão OAuth.');
  }
  if (legacyOAuthPlanSha256(sourceManifestSha256) !== oauthPlanSha256) throw mismatch();
  return { workspaceId, sourceManifestSha256, oauthPlanSha256, ordinal,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256),
    batchId: deterministicImportBatchId(['follow-leadz.crm.oauth-grant-batch', version, workspaceId, oauthPlanSha256, ordinal]) };
}

export function oauthGrantCheckpoint(scope) {
  return { batchId: scope.batchId, domain, batchNumber: scope.ordinal, transformVersion: version,
    manifestSha256: scope.oauthPlanSha256, expectedCount: 1 };
}

function metadata({ provider, sourceStatus, ownerState, createdAt, updatedAt, appOrigin, appRevision, appState, contentState,
  platformAppOrdinal, workspaceAppOrdinal, appKeyId, appEnvelopeVersion, appEnvelopeSha256, appBatchId, appUpdatedAt,
  renewalPaused, resourcesPaused }) {
  return { provider, sourceStatus, ownerState, createdAt, updatedAt, appOrigin, appRevision, appState, contentState,
    platformAppOrdinal, workspaceAppOrdinal, appKeyId, appEnvelopeVersion, appEnvelopeSha256, appBatchId, appUpdatedAt,
    renewalPaused, resourcesPaused };
}

function context(scope, row) {
  return { workspaceId: scope.workspaceId, purpose: 'oauth-grant',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.oauthPlanSha256, scope.identityBatchId, scope.ordinal,
      scope.batchId, ...Object.values(metadata(row))]) };
}

function privateId(value) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed() && !value.includes('\0');
}

function encode({ id, providerId, ownerId, bytes }) {
  if (!privateId(id) || !privateId(providerId) || !ownerId || !isLegacyActorId(ownerId)
    || !bytes.length || bytes.length > legacyOAuthGrantMaxBytes) throw mismatch();
  const encoded = Buffer.from(JSON.stringify({ id, providerId, ownerId }));
  try {
    if (encoded.length > maxCoordinates) throw mismatch();
    const header = Buffer.alloc(headerBytes);
    header.writeUInt32BE(encoded.length);
    return Buffer.concat([header, encoded, bytes]);
  } finally { encoded.fill(0); }
}

function decode(plaintext) {
  if (plaintext.length <= headerBytes) throw mismatch();
  const size = plaintext.readUInt32BE();
  const end = headerBytes + size;
  const bytes = plaintext.subarray(end);
  if (!size || size > maxCoordinates || !bytes.length || bytes.length > legacyOAuthGrantMaxBytes) throw mismatch();
  let coordinates;
  try { coordinates = JSON.parse(plaintext.toString('utf8', headerBytes, end)); }
  catch { throw mismatch(); }
  if (!privateId(coordinates?.id) || !privateId(coordinates.providerId) || !coordinates.ownerId
    || !isLegacyActorId(coordinates.ownerId)) throw mismatch();
  return { ...coordinates, bytes };
}

function emailAddress(value) {
  try { return normalizeEmail(value); }
  catch { return null; }
}

function emailEvidence(bytes, provider) {
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { /* An unreadable grant cannot prove the set of mailbox claims. */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { claimsKnown: false };
  const { email, links, services, scopes, expiresAt, refreshToken } = value;
  const link = links?.email;
  const reverseMailboxId = typeof link?.id === 'string' && mailboxId.test(link.id) ? link.id : null;
  const claimsKnown = (links === undefined || (links !== null && typeof links === 'object' && !Array.isArray(links)))
    && (link === undefined || (link !== null && typeof link === 'object' && !Array.isArray(link) && reverseMailboxId !== null));
  const emailAuthorized = ['google', 'microsoft'].includes(provider) && Array.isArray(services) && services.includes('email')
    && Array.isArray(scopes) && scopes.every(scope => typeof scope === 'string') && grantedServices(provider, ['email'], scopes).length === 1;
  return { email: emailAddress(email), reverseMailboxId, linkEmail: emailAddress(link?.remoteId), claimsKnown, emailAuthorized,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null, renewable: typeof refreshToken === 'string' && refreshToken.length > 0 };
}

const scopeFields = scope => [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'), Buffer.from(scope.oauthPlanSha256, 'hex'),
  scope.ordinal, scope.identityBatchId, scope.batchId];

async function snapshot(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT g.provider, g.source_status AS "sourceStatus", g.owner_state AS "ownerState",
    g.source_created_at AS "createdAt", g.source_updated_at AS "updatedAt", g.app_origin AS "appOrigin", g.app_revision::text AS "appRevision",
    g.app_state AS "appState", g.content_state AS "contentState", g.platform_app_ordinal AS "platformAppOrdinal",
    g.workspace_app_ordinal AS "workspaceAppOrdinal", g.app_key_id AS "appKeyId", g.app_envelope_version AS "appEnvelopeVersion",
    pg_catalog.encode(g.app_envelope_sha256,'hex') AS "appEnvelopeSha256", g.app_batch_id AS "appBatchId", g.app_updated_at AS "appUpdatedAt",
    g.renewal_paused AS "renewalPaused", g.resources_paused AS "resourcesPaused", g.envelope_version AS version,
    g.key_id AS "keyId", g.nonce, g.tag, g.ciphertext
    FROM crm.oauth_grants g JOIN crm.import_batches b ON b.workspace_id=g.workspace_id AND b.batch_id=g.batch_id
      AND b.domain=g.domain AND b.manifest_sha256=g.oauth_plan_sha256 AND b.batch_number=g.ordinal AND b.transform_version=g.transform_version
    WHERE g.workspace_id=$1 AND g.source_manifest_sha256=$2 AND g.oauth_plan_sha256=$3 AND g.ordinal=$4
      AND g.identity_batch_id=$5 AND g.batch_id=$6 AND b.record_count=1`, scopeFields(scope));
  if (!row) throw mismatch();
  return row;
}

async function verifyOwner(tx, scope, ownerId, ownerState) {
  if (!await hasImportedActors(tx, scope, [ownerId])
    || !await matchesImportedActivity(tx, scope, [[ownerId, ownerState === 'active']])) throw mismatch();
}

async function writeGrant(tx, scope, ownerId, sealed) {
  await verifyOwner(tx, scope, ownerId, sealed.ownerState);
  const { version: envelopeVersion, keyId, nonce, tag, ciphertext } = sealed;
  const { rowCount } = await tx.query(`INSERT INTO crm.oauth_grants (workspace_id, source_manifest_sha256, oauth_plan_sha256,
    ordinal, identity_batch_id, batch_id, provider, source_status, owner_state, source_created_at, source_updated_at, app_origin, app_revision,
    app_state, content_state, platform_app_ordinal, workspace_app_ordinal, app_key_id, app_envelope_version, app_envelope_sha256, app_batch_id, app_updated_at,
    renewal_paused, resources_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,pg_catalog.decode($20,'hex'),
      $21,$22,$23,$24,$25,$26,$27,$28,$29)`,
  [...scopeFields(scope), ...Object.values(metadata(sealed)), envelopeVersion, keyId, nonce, tag, ciphertext]);
  if (!isDeepStrictEqual(await snapshot(tx, scope), sealed)) throw mismatch();
  return rowCount;
}

function coordinates(grant, appState, proof) {
  const { provider, status, owner, createdAt, updatedAt } = grant.account;
  const { origin, revision, selection } = grant.app;
  return metadata({ provider, sourceStatus: status, ownerState: owner, createdAt, updatedAt, appOrigin: origin,
    appRevision: revision === null ? null : String(revision), appState, contentState: grant.contentState,
    platformAppOrdinal: appState === 'verified' && origin === 'platform' ? selection.ordinal : null,
    workspaceAppOrdinal: appState === 'verified' && origin === 'legacy' ? selection.ordinal : null,
    appKeyId: proof?.keyId ?? null, appEnvelopeVersion: proof?.envelopeVersion ?? null, appEnvelopeSha256: proof?.envelopeSha256 ?? null,
    appBatchId: proof?.batchId ?? null, appUpdatedAt: proof?.updatedAt ?? null,
    renewalPaused: true, resourcesPaused: true });
}

/** Offline archive. The registration port verifies the configured archive without releasing its plaintext. */
export function createOAuthGrantRepository({ pool, keyProvider, registrations } = {}) {
  async function verifyApplication(selection, provider, revision) {
    const verified = await registrations.verifyRegistration(selection);
    if (!verified) return null;
    if (verified.provider !== provider || verified.revision !== revision || verified.ordinal !== selection.ordinal
      || verified.configurationPaused !== true) throw mismatch();
    return verified;
  }

  async function readAuthenticated(scope, use) {
    const transact = operation => withWorkspaceTransaction(pool, scope.workspaceId, operation);
    const row = await transact(tx => snapshot(tx, scope));
    const plaintext = await withBatchRecordEncryption(keyProvider, encryption => encryption.openBytes(context(scope, row), row));
    try {
      if (row.renewalPaused !== true || row.resourcesPaused !== true) throw mismatch();
      const grant = decode(plaintext);
      await transact(async tx => {
        if (!isDeepStrictEqual(await snapshot(tx, scope), row)) throw mismatch();
        await verifyOwner(tx, scope, grant.ownerId, row.ownerState);
      });
      if (row.appState === 'verified') {
        const platform = row.appOrigin === 'platform';
        const selection = { ...scope, workspaceId: platform ? null : scope.workspaceId,
          ordinal: platform ? row.platformAppOrdinal : row.workspaceAppOrdinal };
        const proof = await verifyApplication(selection, row.provider, Number(row.appRevision));
        if (!proof || proof.keyId !== row.appKeyId || proof.envelopeVersion !== row.appEnvelopeVersion
          || proof.envelopeSha256 !== row.appEnvelopeSha256 || proof.batchId !== row.appBatchId || proof.updatedAt !== row.appUpdatedAt) throw mismatch();
      }
      return await use(metadata(row), grant, plaintext, row);
    } finally { plaintext.fill(0); }
  }

  async function save(scope, grant, row) {
    const plaintext = encode(grant);
    try {
      const aad = context(scope, row);
      const envelope = await withBatchRecordEncryption(keyProvider, async encryption => {
        const sealed = await encryption.sealBytes(aad, plaintext);
        const opened = await encryption.openBytes(aad, sealed);
        try { if (!opened.equals(plaintext)) throw mismatch(); }
        finally { opened.fill(0); }
        return sealed;
      });
      const saved = await applyImportBatch(pool, scope.workspaceId, oauthGrantCheckpoint(scope),
        tx => writeGrant(tx, scope, grant.ownerId, { ...row, ...envelope }));
      if (saved.replayed) await readAuthenticated(scope, (stored, _grant, bytes) => {
        if (!isDeepStrictEqual(stored, row) || !bytes.equals(plaintext)) throw mismatch();
      });
      return saved;
    } finally { plaintext.fill(0); }
  }

  async function resolveCoordinates(grant) {
    if (grant.app.state !== 'candidate') return coordinates(grant, grant.app.state, null);
    const proof = await verifyApplication(grant.app.selection, grant.account.provider, grant.app.revision);
    return proof ? coordinates(grant, 'verified', proof) : null;
  }

  async function importSelected(scope, { status, ordinal, diagnostics, grant }) {
    if (!grant) return { status, ordinal, diagnostics, checkpoint: null };
    return archiveOperation(async () => {
      const row = await resolveCoordinates(grant);
      if (!row) return { status: 'awaiting_app_archive', ordinal, checkpoint: null,
        diagnostics: [...diagnostics, { code: 'account_app_archive_missing', domain: 'accounts', ordinal }] };
      const { appState, sourceStatus, ownerState, contentState } = row;
      if (!['not_required', 'verified'].includes(appState)) {
        diagnostics = [...diagnostics, { code: `account_app_${appState}`, domain: 'accounts', ordinal }];
      }
      const checkpoint = await save(scope, grant, row);
      return { status: diagnostics.length ? 'requires_review' : 'ready', ordinal, diagnostics, checkpoint,
        sourceStatus, ownerState, appState, contentState, renewalPaused: true, resourcesPaused: true };
    });
  }

  return {
    async importGrant(directory, inventory, selection, custody) {
      const scope = oauthGrantPosition(selection);
      return withLegacyOAuthGrant(directory, inventory, scope, custody, record => importSelected(scope, record));
    },
    async importPreparedGrant(token, selection) {
      const scope = oauthGrantPosition(selection);
      return withPreparedOAuthGrant(token, scope, record => importSelected(scope, record));
    },
    async verifyGrantOwner(selection, grant) {
      const scope = oauthGrantPosition(selection);
      return archiveOperation(() => withWorkspaceTransaction(pool, scope.workspaceId,
        tx => verifyOwner(tx, scope, grant.ownerId, grant.account.owner)));
    },
    async verifyGrantSource(selection, grant) {
      const scope = oauthGrantPosition(selection);
      return archiveOperation(async () => {
        const expected = await resolveCoordinates(grant);
        if (!expected) throw mismatch();
        const bytes = encode(grant);
        try {
          return await readAuthenticated(scope, (stored, _grant, plaintext) => {
            if (!isDeepStrictEqual(stored, expected) || !plaintext.equals(bytes)) throw mismatch();
          });
        } finally { bytes.fill(0); }
      });
    },
    async readGrant(selection) {
      const scope = oauthGrantPosition(selection);
      return archiveOperation(() => readAuthenticated(scope, (row, grant) => ({ ...row, ...grant, bytes: Buffer.from(grant.bytes),
        appRevision: row.appRevision === null ? null : Number(row.appRevision) })));
    },
    async readEmailBindingEvidence(selection) {
      const scope = oauthGrantPosition(selection);
      return archiveOperation(() => readAuthenticated(scope, ({ provider, sourceStatus, ownerState, appState, contentState },
        { id, ownerId, bytes }, _plaintext, row) => ({
        grantId: id, ownerId, provider, sourceStatus, ownerState, appState, contentState,
        envelope: archiveEnvelopeProof(row), ...emailEvidence(bytes, provider)
      })));
    }
  };
}
