import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { identityBatchId } from '../import/memberships.js';
import { legacyOAuthPlanSha256, withLegacyOAuthRegistration, withPreparedOAuthRegistration } from '../legacy/integration-oauth.js';
import { isPostgresWorkspaceId, withPostgresTransaction, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const version = 1;
const domain = 'aplicativos-oauth';
const digest = /^[0-9a-f]{64}$/;
const archiveFailures = new Map([
  ['OAUTH_IMPORT_WRITER_REQUIRED', 'O papel PostgreSQL da carga de aplicativos diverge do papel auditado.'],
  ['OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A carga de aplicativos aponta para outra base PostgreSQL.'],
  ['OAUTH_IMPORT_AUDIT_SESSION_LOST', 'A sessão de auditoria da carga de aplicativos foi encerrada.'],
  ['OAUTH_INSTALLATION_CUSTODY_REQUIRED', 'O aplicativo central exige portas exclusivas da custódia da instalação.'],
  ['RECORD_KEY_UNAVAILABLE', 'A chave do arquivo OAuth está indisponível.'],
  ['RECORD_ENVELOPE_INVALID', 'O envelope do arquivo OAuth não pôde ser autenticado.'],
  ['IMPORT_BATCH_CONFLICT', 'O checkpoint diverge do aplicativo OAuth aceito.'],
  ['IMPORT_BATCH_COUNT', 'A quantidade gravada diverge do checkpoint OAuth.'],
  ['42501', 'O papel PostgreSQL informado não tem acesso ao arquivo OAuth.']
]);

function mismatch() {
  return Object.assign(new Error('O aplicativo OAuth diverge da origem, do ordinal ou da revisão verificada.'),
    { code: 'IMPORT_OAUTH_REGISTRATION_MISMATCH' });
}

async function archiveOperation(operation) {
  try { return await operation(); }
  catch (error) {
    let code;
    try { code = error?.code; }
    catch { /* Archive ports can carry private details. */ }
    if (['IMPORT_OAUTH_REGISTRATION_MISMATCH', '23503', '23505', '23514'].includes(code)) throw mismatch();
    const message = archiveFailures.get(code);
    if (message) throw Object.assign(new Error(message), { code });
    throw Object.assign(new Error('Não foi possível acessar o arquivo cifrado de aplicativos OAuth.'), { code: 'IMPORT_OAUTH_ARCHIVE_FAILED' });
  }
}

export function oauthRegistrationPosition({ workspaceId, sourceManifestSha256, oauthPlanSha256, ordinal } = {}) {
  if ((workspaceId !== null && !isPostgresWorkspaceId(workspaceId)) || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647
    || [sourceManifestSha256, oauthPlanSha256].some(value => typeof value !== 'string' || !digest.test(value))) {
    throw new TypeError('Informe a origem, o plano aceito e o ordinal do aplicativo OAuth.');
  }
  if (legacyOAuthPlanSha256(sourceManifestSha256) !== oauthPlanSha256) throw mismatch();
  return { workspaceId, sourceManifestSha256, oauthPlanSha256, ordinal,
    identityBatchId: workspaceId === null ? null : identityBatchId(workspaceId, sourceManifestSha256),
    batchId: deterministicImportBatchId(['follow-leadz.crm.oauth-registration-batch', version, workspaceId, oauthPlanSha256, ordinal]) };
}

export function oauthRegistrationCheckpoint(scope) {
  return { batchId: scope.batchId, domain, batchNumber: scope.ordinal, transformVersion: version,
    manifestSha256: scope.oauthPlanSha256, expectedCount: 1 };
}

const scopeFields = ({ sourceManifestSha256, oauthPlanSha256, ordinal, batchId }) =>
  [Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(oauthPlanSha256, 'hex'), ordinal, batchId];

function registrationMetadata({ provider, revision, updatedAt, configurationPaused }) {
  return { provider, revision: String(revision), updatedAt, configurationPaused };
}

function context(scope, row) {
  const { provider, revision, updatedAt, configurationPaused } = registrationMetadata(row);
  return { workspaceId: scope.workspaceId ?? 'platform', purpose: 'oauth-registration',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.oauthPlanSha256, scope.identityBatchId, scope.ordinal,
      scope.batchId, provider, revision, updatedAt, configurationPaused]) };
}

const projection = `r.provider, r.revision::text AS revision, r.source_updated_at AS "updatedAt",
  r.configuration_paused AS "configurationPaused", r.envelope_version AS version, r.key_id AS "keyId", r.nonce, r.tag, r.ciphertext`;

async function snapshot(tx, scope) {
  const keys = scopeFields(scope);
  const { rows: [row] } = scope.workspaceId === null ? await tx.query(`SELECT ${projection}
    FROM crm.oauth_installation_registrations r
    WHERE r.source_manifest_sha256=$1 AND r.oauth_plan_sha256=$2 AND r.ordinal=$3 AND r.batch_id=$4`, keys)
    : await tx.query(`SELECT ${projection} FROM crm.oauth_workspace_registrations r JOIN crm.import_batches b
      ON b.workspace_id=r.workspace_id AND b.batch_id=r.batch_id AND b.domain=r.domain AND b.manifest_sha256=r.oauth_plan_sha256
      AND b.batch_number=r.ordinal AND b.transform_version=r.transform_version
    WHERE r.source_manifest_sha256=$1 AND r.oauth_plan_sha256=$2 AND r.ordinal=$3 AND r.batch_id=$4
      AND r.workspace_id=$5 AND r.identity_batch_id=$6 AND b.record_count=1`, [...keys, scope.workspaceId, scope.identityBatchId]);
  if (!row) throw mismatch();
  return row;
}

function envelopeFields({ provider, revision, updatedAt, configurationPaused, version: envelopeVersion, keyId, nonce, tag, ciphertext }) {
  return [provider, revision, updatedAt, configurationPaused, envelopeVersion, keyId, nonce, tag, ciphertext];
}

async function hasRegistration(tx, scope) {
  const root = Buffer.from(scope.sourceManifestSha256, 'hex');
  const { rows } = scope.workspaceId === null ? await tx.query(`SELECT 1 FROM crm.oauth_installation_registrations
    WHERE source_manifest_sha256=$1 AND ordinal=$2`, [root, scope.ordinal])
    : await tx.query(`SELECT 1 FROM crm.oauth_workspace_registrations WHERE source_manifest_sha256=$1 AND ordinal=$2 AND workspace_id=$3`,
      [root, scope.ordinal, scope.workspaceId]);
  return rows.length === 1;
}

async function writeWorkspace(tx, scope, sealed) {
  const { rowCount } = await tx.query(`INSERT INTO crm.oauth_workspace_registrations (source_manifest_sha256, oauth_plan_sha256, ordinal, batch_id,
    workspace_id, identity_batch_id, provider, revision, source_updated_at, configuration_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
  [...scopeFields(scope), scope.workspaceId, scope.identityBatchId, ...envelopeFields(sealed)]);
  if (!isDeepStrictEqual(await snapshot(tx, scope), sealed)) throw mismatch();
  return rowCount;
}

async function writeInstallation(tx, scope, sealed) {
  const { rows: [inserted] } = await tx.query(`INSERT INTO crm.oauth_installation_registrations (source_manifest_sha256, oauth_plan_sha256,
    ordinal, batch_id, provider, revision, source_updated_at, configuration_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING recorded_at`,
  [...scopeFields(scope), ...envelopeFields(sealed)]);
  const checkpoint = oauthRegistrationCheckpoint(scope);
  if (inserted) {
    if (!isDeepStrictEqual(await snapshot(tx, scope), sealed)) throw mismatch();
    return { ...checkpoint, recordedAt: inserted.recorded_at.toISOString(), replayed: false };
  }
  const { rows: [saved] } = await tx.query(`SELECT recorded_at FROM crm.oauth_installation_registrations
    WHERE source_manifest_sha256=$1 AND oauth_plan_sha256=$2 AND ordinal=$3 AND batch_id=$4`, scopeFields(scope));
  if (!saved) throw mismatch();
  return { ...checkpoint, recordedAt: saved.recorded_at.toISOString(), replayed: true };
}

/** Offline repository. The installation archive requires its own database and key-provider ports. */
export function createOAuthRegistrationRepository({ pool, keyProvider, platformPool, platformKeyProvider } = {}) {
  function destination(scope) {
    if (scope.workspaceId !== null) return { keys: keyProvider, transact: operation => withWorkspaceTransaction(pool, scope.workspaceId, operation) };
    if (!platformPool || platformPool === pool || !platformKeyProvider || platformKeyProvider === keyProvider) {
      throw Object.assign(new Error('O aplicativo central exige portas exclusivas da custódia da instalação.'), {
        code: 'OAUTH_INSTALLATION_CUSTODY_REQUIRED'
      });
    }
    return { keys: platformKeyProvider, transact: operation => withPostgresTransaction(platformPool, operation) };
  }

  async function readAuthenticated(scope, { keys, transact }, use) {
    const row = await transact(tx => snapshot(tx, scope));
    const bytes = await withBatchRecordEncryption(keys, encryption => encryption.openBytes(context(scope, row), row));
    try {
      if (row.configurationPaused !== true || !isDeepStrictEqual(await transact(tx => snapshot(tx, scope)), row)) throw mismatch();
      return use(registrationMetadata(row), bytes, row);
    } finally { bytes.fill(0); }
  }

  async function save(scope, registration) {
    const target = destination(scope);
    const metadata = registrationMetadata({ ...registration, configurationPaused: true });
    const aad = context(scope, metadata);
    const envelope = await withBatchRecordEncryption(target.keys, async encryption => {
      const sealed = await encryption.sealBytes(aad, registration.bytes);
      const opened = await encryption.openBytes(aad, sealed);
      try { if (!opened.equals(registration.bytes)) throw mismatch(); }
      finally { opened.fill(0); }
      return sealed;
    });
    const sealed = { ...metadata, ...envelope };
    const saved = scope.workspaceId === null ? await target.transact(tx => writeInstallation(tx, scope, sealed))
      : await applyImportBatch(pool, scope.workspaceId, oauthRegistrationCheckpoint(scope), tx => writeWorkspace(tx, scope, sealed));
    if (saved.replayed) await readAuthenticated(scope, target, (stored, bytes) => {
      if (!isDeepStrictEqual(stored, metadata) || !bytes.equals(registration.bytes)) throw mismatch();
    });
    return saved;
  }

  async function importSelected(scope, { status, ordinal, diagnostics, registration }) {
    if (!registration) return { status, ordinal, diagnostics, checkpoint: null };
    const saved = await archiveOperation(() => save(scope, registration));
    return { status, ordinal, diagnostics, configurationPaused: true, checkpoint: saved };
  }

  return {
    async importRegistration(directory, inventory, selection, custody) {
      const scope = oauthRegistrationPosition(selection);
      return withLegacyOAuthRegistration(directory, inventory, scope, custody, record => importSelected(scope, record));
    },
    async importPreparedRegistration(token, selection) {
      const scope = oauthRegistrationPosition(selection);
      return withPreparedOAuthRegistration(token, scope, record => importSelected(scope, record));
    },
    async verifyRegistrationSource(selection, registration) {
      const scope = oauthRegistrationPosition(selection);
      return archiveOperation(() => readAuthenticated(scope, destination(scope), (stored, bytes) => {
        const expected = registrationMetadata({ ...registration, configurationPaused: true });
        if (!isDeepStrictEqual(stored, expected) || !bytes.equals(registration.bytes)) throw mismatch();
      }));
    },
    async readRegistration(selection) {
      const scope = oauthRegistrationPosition(selection);
      return archiveOperation(() => readAuthenticated(scope, destination(scope), (metadata, bytes) => ({
        workspaceId: scope.workspaceId, ordinal: scope.ordinal, ...metadata, revision: Number(metadata.revision), bytes: Buffer.from(bytes)
      })));
    },
    async verifyRegistration(selection) {
      const scope = oauthRegistrationPosition(selection);
      return archiveOperation(async () => {
        const target = destination(scope);
        if (!await target.transact(tx => hasRegistration(tx, scope))) return null;
        return readAuthenticated(scope, target, (metadata, _bytes, row) => ({
          ...metadata, revision: Number(metadata.revision), ordinal: scope.ordinal, keyId: row.keyId, envelopeVersion: row.version,
          envelopeSha256: createHash('sha256').update(row.nonce).update(row.tag).update(row.ciphertext).digest('hex'), batchId: scope.batchId
        }));
      });
    }
  };
}
