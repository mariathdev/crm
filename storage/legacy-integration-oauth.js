import { createDecipheriv, createHash } from 'node:crypto';
import { grantedServices, oauthProviderCatalog, providerSpec } from '../integration-oauth-providers.js';
import { publicBase } from '../integration-oauth.js';
import { isLegacyActorId } from './import-memberships.js';
import { inspectAcceptedLegacyOAuth } from './legacy-inventory.js';
import { hasOperationTable, legacyTextFitsSql, reconcileLegacyOperationScope } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const providers = oauthProviderCatalog.map(({ id }) => id);
const accountStatuses = ['connected', 'disconnected', 'reconnect_required'];
const statePhases = ['pending', 'staged', 'used'];
const databaseFile = 'integration-oauth.sqlite';
const preparedVaults = new WeakMap();
export const legacyOAuthRegistrationMaxBytes = 256 * 1024;
export const legacyOAuthGrantMaxBytes = 1024 * 1024;
const inventoryFailures = new Map([
  ['LEGACY_PATH_INVALID', 'A cópia OAuth exige diretórios e arquivos locais sem redirecionamentos.'],
  ['LEGACY_COPY_CHANGED', 'A cópia foi alterada durante o inventário OAuth.'],
  ['LEGACY_JOURNAL_PENDING', 'Consolide a cópia SQLite antes do inventário OAuth.'],
  ['LEGACY_DATABASE_INVALID', 'O manifesto contém uma base SQLite incompatível.'],
  ['LEGACY_IDENTITY_INVALID', 'A identidade da instalação diverge dos vínculos aceitos.'],
  ['LEGACY_IDENTITY_MISSING', 'A cópia precisa incluir a identidade da instalação.'],
  ['LEGACY_INBOX_INVALID', 'A base legada de caixa de entrada é incompatível.'],
  ['LEGACY_INVENTORY_MISMATCH', 'A cópia diverge do manifesto congelado.']
]);

function invalid() {
  return Object.assign(new Error('A cópia contém estrutura ou contagens incompatíveis com o inventário OAuth.'),
    { code: 'LEGACY_OAUTH_INVALID' });
}

function publicReadError(error) {
  let code;
  try { code = error?.code; }
  catch { /* Dependency errors can carry untrusted details. */ }
  if (code === 'LEGACY_OAUTH_INVALID') return invalid();
  const message = inventoryFailures.get(code);
  if (message) return Object.assign(new Error(message), { code });
  return Object.assign(new Error('Não foi possível ler a cópia para o inventário OAuth.'), { code: 'LEGACY_OAUTH_READ_FAILED' });
}

// Expressions are restricted to the columns and constant enumerations of this module.
const namedValue = (name, known) => `CASE WHEN ${name} COLLATE BINARY IN (${known.map(value => `'${value}'`).join(',')})
  THEN ${name} ELSE 'unknown' END`;
const boundedText = (name, maximum) => `typeof(${name}) = 'text' AND length(${name}) BETWEEN 1 AND ${maximum} AND instr(${name},char(0)) = 0`;
const limitedText = (name, maximum) => `CASE WHEN ${boundedText(name, maximum)} THEN ${name} END`;

function envelopeShapeSql() {
  const body = "rtrim(encrypted,'=')";
  const padding = `(length(encrypted) - length(${body}))`;
  // The GCM frame carries 12 nonce bytes, a JSON object and a 16-byte tag.
  return `CASE WHEN typeof(encrypted) = 'text' AND length(encrypted) % 4 = 0
    AND instr(encrypted,char(0)) = 0 AND ${body} NOT GLOB '*[^A-Za-z0-9+/]*'
    AND length(encrypted) / 4 * 3 - ${padding} >= 30
    AND (${padding} = 0 OR (${padding} = 1 AND substr(${body},-1) GLOB '[AEIMQUYcgkosw048]')
      OR (${padding} = 2 AND substr(${body},-1) GLOB '[AQgw]')) THEN 1 ELSE 0 END`;
}

function columns(database, table) {
  return new Set(database.prepare(`PRAGMA main.table_info(${table})`).all().map(({ name }) => name));
}

function rows(database, sql, parameters = []) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.iterate(...parameters);
}

function timestamp(value, diagnose, issue) {
  try { return new Date(legacyUtcMillis(value)).toISOString(); }
  catch { diagnose(issue); return null; }
}

function readApps(database, diagnose) {
  const available = columns(database, 'integration_apps');
  const revision = available.has('revision') ? "CASE WHEN typeof(revision) = 'integer' THEN revision END" : 'NULL';
  const updatedAt = available.has('updated_at') ? limitedText('updated_at', 64) : 'NULL';
  return Array.from(rows(database, `SELECT ${namedValue('provider', providers)} AS provider, ${revision} AS revision,
    ${updatedAt} AS updated_at, ${envelopeShapeSql()} AS shaped,
    count(*) OVER (PARTITION BY provider COLLATE BINARY) AS duplicates
    FROM main.integration_apps ORDER BY integration_apps.provider COLLATE BINARY`), (row, index) => {
    if (row.duplicates !== 1n) throw invalid();
    const ordinal = index + 1;
    const issues = [];
    const note = code => { issues.push(code); diagnose(code, 'apps', ordinal); };
    if (row.provider === 'unknown') note('app_provider_unknown');
    const appRevision = typeof row.revision === 'bigint' && row.revision > 0n && row.revision <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(row.revision) : null;
    if (appRevision === null) note('app_revision_invalid');
    const updated = timestamp(row.updated_at, note, 'app_update_invalid');
    if (row.shaped !== 1n) note('app_envelope_invalid');
    return { ordinal, provider: row.provider, revision: appRevision, updatedAt: updated, envelope: row.shaped === 1n ? 'shaped' : 'invalid',
      recovery: issues.length ? 'requires_review' : 'requires_custody' };
  });
}

function registration(provider, central, local) {
  if (provider === 'unknown') return 'unknown';
  const installation = central.find(app => app.provider === provider);
  const workspace = local.find(app => app.provider === provider);
  if (installation && workspace) return 'multiple_candidates';
  const found = installation ?? workspace;
  if (!found) return 'missing';
  if (found.recovery === 'requires_review') return 'candidate_requires_review';
  return installation ? 'central_candidate' : 'local_candidate';
}

function readAccounts(database, members, central, local, diagnose, { only = null, includeRegistration = true } = {}) {
  const available = columns(database, 'integration_accounts');
  const timestampSql = name => available.has(name) ? limitedText(name, 64) : 'NULL';
  return Array.from(rows(database, `SELECT ${namedValue('provider', providers)} AS provider, ${namedValue('status', accountStatuses)} AS status,
    ${boundedText('id', 1024)} AS id_valid, ${boundedText('provider_id', 300)} AND ${legacyTextFitsSql('provider_id', 300)} AS external_valid,
    ${limitedText('owner_id', 100)} AS owner_id, ${envelopeShapeSql()} AS shaped,
    ${timestampSql('created_at')} AS created_at, ${timestampSql('updated_at')} AS updated_at,
    count(*) OVER (PARTITION BY id COLLATE BINARY) AS ids,
    count(*) OVER (PARTITION BY provider COLLATE BINARY, provider_id COLLATE BINARY, owner_id COLLATE BINARY) AS grants
    FROM main.integration_accounts ORDER BY id COLLATE BINARY${only === null ? '' : ' LIMIT 1 OFFSET ?'}`, only === null ? [] : [only - 1]), (row, index) => {
    if (row.ids !== 1n) throw invalid();
    const ordinal = only ?? index + 1;
    const issues = [];
    const note = code => { issues.push(code); diagnose(code, 'accounts', ordinal); };
    if (row.provider === 'unknown') note('account_provider_unknown');
    if (row.status === 'unknown') note('account_status_unknown');
    if (row.id_valid !== 1n) note('account_id_invalid');
    if (row.external_valid !== 1n) note('account_external_reference_invalid');
    if (row.grants !== 1n) note('account_grant_duplicate');
    let owner = 'invalid';
    if (row.owner_id && isLegacyActorId(row.owner_id)) owner = members.has(row.owner_id) ? (members.get(row.owner_id) ? 'active' : 'inactive') : 'outside_scope';
    if (owner !== 'active') note(`account_owner_${owner}`);
    if (row.shaped !== 1n) note('account_envelope_invalid');
    const createdAt = timestamp(row.created_at, note, 'account_creation_invalid');
    const updatedAt = timestamp(row.updated_at, note, 'account_update_invalid');
    if (createdAt && updatedAt && Date.parse(updatedAt) < Date.parse(createdAt)) note('account_chronology_invalid');
    const app = includeRegistration ? registration(row.provider, central, local) : null;
    if (includeRegistration && row.status !== 'disconnected') {
      if (app === 'missing') note('account_app_missing');
      if (app === 'candidate_requires_review') note('account_app_requires_review');
    }
    const recovery = issues.length ? 'requires_review' : row.status === 'connected' ? 'requires_custody' : row.status;
    return { ordinal, provider: row.provider, status: row.status, owner, createdAt, updatedAt, envelope: row.shaped === 1n ? 'shaped' : 'invalid',
      app, recovery };
  });
}

function readStates(database, count, diagnose) {
  const result = { disposition: 'discard_at_cutover', total: Number(count), pending: 0, staged: 0, used: 0, unknown: 0 };
  if (!result.total) return result;
  const phase = columns(database, 'integration_states').has('phase') ? namedValue('phase', statePhases) : "'unknown'";
  let observed = 0;
  for (const row of rows(database, `SELECT ${phase} AS classified, count(*) AS total FROM main.integration_states GROUP BY 1`)) {
    result[row.classified] = Number(row.total);
    observed += result[row.classified];
  }
  if (observed !== result.total) throw invalid();
  if (result.unknown) diagnose('transient_phase_unknown', 'states');
  return result;
}

function projectVault(database, accepted, members, centralApps) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  const tables = new Set(counts.keys());
  const diagnostics = [];
  const diagnose = (code, domain, ordinal) => diagnostics.push(ordinal ? { code, domain, ordinal } : { code, domain });
  const apps = readApps(database, diagnose);
  if (counts.get('integration_apps') !== String(apps.length)) throw invalid();
  const hasAccounts = hasOperationTable(database, tables, 'integration_accounts', invalid);
  const hasStates = hasOperationTable(database, tables, 'integration_states', invalid);
  const accountCount = counts.get('integration_accounts') ?? '0';
  const workspaceVault = members !== null;
  const accounts = workspaceVault && hasAccounts ? readAccounts(database, members, centralApps, apps, diagnose) : [];
  if (workspaceVault && String(accounts.length) !== accountCount) throw invalid();
  const states = readStates(database, hasStates ? counts.get('integration_states') : '0', diagnose);
  if (!workspaceVault && accountCount !== '0') diagnose('central_personal_accounts_present', 'accounts');
  if (!workspaceVault && states.total) diagnose('central_transient_states_present', 'states');
  return { status: 'ready', apps, accounts, states, totals: { apps: apps.length, accounts: Number(accountCount), states: states.total }, diagnostics };
}

function view(directory, workspaceId, accepted, members, centralApps) {
  return inspectAcceptedLegacyOAuth(directory, workspaceId, accepted, database => {
    try { return projectVault(database, accepted, members, centralApps); }
    catch { throw invalid(); }
  });
}

export function legacyOAuthPlanSha256(sourceManifestSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.integration-oauth', 1, sourceManifestSha256])).digest('hex');
}

async function buildPlan(directory, manifest) {
  const { manifestSha256, members } = await reconcileLegacyOperationScope(directory, manifest, invalid, { includeLeads: false });
  const acceptedPlatform = manifest.installation.find(({ file }) => file === `platform-oauth/${databaseFile}`);
  const platform = acceptedPlatform?.status === 'present'
    ? await view(directory, null, acceptedPlatform, null, []) : { status: 'absent' };
  const workspaces = [];
  for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
    const accepted = databases.find(({ file }) => file === databaseFile || file.endsWith(`/${databaseFile}`));
    const projection = !provisioned ? { status: 'unprovisioned' } : accepted?.status === 'present'
      ? await view(directory, workspaceId, accepted, members.get(workspaceId), platform.apps ?? []) : { status: 'absent' };
    workspaces.push({ workspaceId, ...projection });
  }
  return { members, plan: { formatVersion: 1, manifestSha256, planSha256: legacyOAuthPlanSha256(manifestSha256),
    grantsPaused: true, platform, workspaces } };
}

function copyManifest(acceptedInventory) {
  let manifest;
  try { manifest = structuredClone(acceptedInventory); }
  catch { /* Malformed input is rejected without caller-provided details. */ }
  if (manifest?.formatVersion !== 1) throw new TypeError('Informe o manifesto congelado para o inventário OAuth.');
  return manifest;
}

/** Inventory registration and grant coordinates without opening any encrypted OAuth data. */
export async function planLegacyIntegrationOAuth(directory, acceptedInventory) {
  const manifest = copyManifest(acceptedInventory);
  try { return (await buildPlan(directory, manifest)).plan; }
  catch (error) { throw publicReadError(error); }
}

function registrationConfigurationValid(bytes, provider) {
  const text = (value, maximum) => typeof value === 'string' && value.length > 0 && value.length <= maximum
    && value === value.trim() && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
  try {
    const config = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!config || Array.isArray(config) || !text(config.clientId, 500) || !text(config.clientSecret, 8192)
      || typeof config.publicBaseUrl !== 'string'
      || (config.developerToken !== undefined && config.developerToken !== '' && !text(config.developerToken, 8192))) return false;
    publicBase(config.publicBaseUrl);
    providerSpec(provider, config);
    return true;
  } catch { return false; }
}

async function openLegacyOAuthEnvelope(encrypted, scope, custody, active = () => true) {
  let provided;
  try { provided = await custody?.getLegacyOAuthKey?.({ workspaceId: scope.workspaceId, sourceManifestSha256: scope.sourceManifestSha256 }); }
  catch { /* Custody details belong to the key provider. */ }
  if (!active()) throw invalid();
  if (!Buffer.isBuffer(provided) || provided.length !== 32) {
    throw Object.assign(new Error('A chave do cofre OAuth está indisponível para a origem informada.'), { code: 'LEGACY_OAUTH_KEY_UNAVAILABLE' });
  }
  const key = Buffer.from(provided);
  const frame = Buffer.from(encrypted, 'base64');
  let part, final;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, frame.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from('follow-leadz-oauth:' + (scope.workspaceId ?? 'platform')));
    decipher.setAuthTag(frame.subarray(-16));
    part = decipher.update(frame.subarray(12, -16));
    final = decipher.final();
    return Buffer.concat([part, final]);
  } catch {
    throw Object.assign(new Error('O envelope não pôde ser autenticado no escopo do cofre OAuth.'), { code: 'LEGACY_OAUTH_AUTHENTICATION_FAILED' });
  } finally {
    key.fill(0);
    frame.fill(0);
    part?.fill(0);
    final?.fill(0);
  }
}

function selectedRegistration(database, accepted, ordinal) {
  const diagnostics = [];
  const diagnose = (code, domain, position) => diagnostics.push({ code, domain, ordinal: position });
  const apps = readApps(database, diagnose);
  if (String(apps.length) !== accepted.tables.find(({ name }) => name === 'integration_apps')?.rows) throw invalid();
  const app = apps[ordinal - 1];
  if (!app) {
    if (!apps.length) return { status: 'absent', diagnostics: [] };
    throw invalid();
  }
  const issues = diagnostics.filter(item => item.ordinal === ordinal);
  const pending = { status: 'requires_review', diagnostics: issues };
  if (app.recovery !== 'requires_custody') return pending;
  const maxEnvelope = 4 * Math.ceil((legacyOAuthRegistrationMaxBytes + 28) / 3);
  const { encrypted } = database.prepare(`SELECT CASE WHEN length(encrypted) <= ? THEN encrypted END AS encrypted
    FROM main.integration_apps WHERE provider COLLATE BINARY=?`).get(maxEnvelope, app.provider);
  if (typeof encrypted !== 'string') {
    issues.push({ code: 'app_envelope_size_exceeds_limit', domain: 'apps', ordinal });
    return pending;
  }
  return { status: 'ready', diagnostics: [], app, encrypted };
}

function checkedSelection(selection, use, allowPlatform) {
  const { workspaceId, sourceManifestSha256, oauthPlanSha256, ordinal } = selection ?? {};
  if ((workspaceId !== null || !allowPlatform) && !isPostgresWorkspaceId(workspaceId)
    || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647 || typeof use !== 'function') {
    throw new TypeError('Informe a origem e o ordinal do registro OAuth.');
  }
  return { workspaceId, sourceManifestSha256, oauthPlanSha256, ordinal };
}

function acceptedVault(manifest, source) {
  return source === null ? manifest.installation.find(({ file }) => file === `platform-oauth/${databaseFile}`)
    : source.databases.find(({ file }) => file === databaseFile || file.endsWith(`/${databaseFile}`));
}

async function inspectOAuthSelection(directory, inventory, scope, read) {
  const { workspaceId, sourceManifestSha256, oauthPlanSha256 } = scope;
  const manifest = copyManifest(inventory);
  try {
    const { manifestSha256, members } = await reconcileLegacyOperationScope(directory, manifest, invalid, { includeLeads: false });
    if (sourceManifestSha256 !== manifestSha256 || oauthPlanSha256 !== legacyOAuthPlanSha256(manifestSha256)) throw invalid();
    const source = workspaceId === null ? null : manifest.workspaces.find(({ id }) => id === workspaceId);
    if (workspaceId !== null && !source) throw invalid();
    const accepted = acceptedVault(manifest, source);
    let selected;
    if (source && !source.provisioned) selected = { status: 'unprovisioned', diagnostics: [] };
    else if (accepted?.status !== 'present') selected = { status: 'absent', diagnostics: [] };
    else selected = await inspectAcceptedLegacyOAuth(directory, workspaceId, accepted, database => {
      try { return read(database, accepted, members.get(workspaceId)); }
      catch { throw invalid(); }
    });
    return { selected, manifest };
  } catch (error) { throw publicReadError(error); }
}

/** Authorize one registration for an offline callback. The supplied plaintext is cleared when the callback ends. */
export async function withLegacyOAuthRegistration(directory, inventory, selection, custody, use) {
  const scope = checkedSelection(selection, use, true);
  const { selected } = await inspectOAuthSelection(directory, inventory, scope,
    (database, accepted) => selectedRegistration(database, accepted, scope.ordinal));
  return useRegistration(selected, scope, custody, use);
}

async function useRegistration(selected, scope, custody, use, active) {
  const { ordinal } = scope;
  const { status, diagnostics, app, encrypted } = selected;
  if (!app) return use({ status, ordinal, diagnostics, registration: null });
  const bytes = await openLegacyOAuthEnvelope(encrypted, scope, custody, active);
  try {
    if (bytes.length > legacyOAuthRegistrationMaxBytes || !registrationConfigurationValid(bytes, app.provider)) {
      return await use({ status: 'requires_review', ordinal,
        diagnostics: [{ code: 'app_configuration_invalid', domain: 'apps', ordinal }], registration: null });
    }
    const { provider, revision, updatedAt } = app;
    return await use({ status, ordinal, diagnostics, registration: { provider, revision, updatedAt, bytes } });
  } finally { bytes.fill(0); }
}

function selectedGrant(database, accepted, members, ordinal) {
  const tables = new Set(accepted.tables.map(({ name }) => name));
  const diagnostics = [];
  if (!hasOperationTable(database, tables, 'integration_accounts', invalid)) return { status: 'absent', diagnostics };
  const count = accepted.tables.find(({ name }) => name === 'integration_accounts').rows;
  if (count === '0') return { status: 'absent', diagnostics };
  if (database.prepare('SELECT 1 FROM main.integration_accounts GROUP BY id COLLATE BINARY HAVING count(*) > 1 LIMIT 1').get()) throw invalid();
  const note = (code, domain, position) => diagnostics.push({ code, domain, ordinal: position });
  const [account] = readAccounts(database, members, [], [], note, { only: ordinal, includeRegistration: false });
  if (!account) throw invalid();
  const pending = { status: 'requires_review', diagnostics };
  if (diagnostics.some(issue => issue.code !== 'account_owner_inactive')) return pending;
  const maxEnvelope = 4 * Math.ceil((legacyOAuthGrantMaxBytes + 28) / 3);
  const row = database.prepare(`SELECT CAST(id AS BLOB) AS id, CAST(provider_id AS BLOB) AS provider_id, owner_id,
    CASE WHEN length(encrypted) <= ? THEN encrypted END AS encrypted
    FROM main.integration_accounts ORDER BY id COLLATE BINARY LIMIT 1 OFFSET ?`).get(maxEnvelope, ordinal - 1);
  try {
    if (typeof row.encrypted !== 'string') {
      note('account_envelope_size_exceeds_limit', 'accounts', ordinal);
      return pending;
    }
    const { encoding } = database.prepare('PRAGMA main.encoding').get();
    const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
    return { status: 'ready', diagnostics, account, id: decoder.decode(row.id), providerId: decoder.decode(row.provider_id),
      ownerId: row.owner_id, encrypted: row.encrypted };
  } catch {
    note('account_reference_encoding_invalid', 'accounts', ordinal);
    return pending;
  } finally {
    row.id.fill(0);
    row.provider_id.fill(0);
  }
}

function grantConfiguration(bytes, { status, provider }) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!value || typeof value !== 'object' || Array.isArray(value) || bytes.length > legacyOAuthGrantMaxBytes) return null;
    const containsToken = value.accessToken != null || value.refreshToken != null;
    if (status === 'disconnected' && containsToken) return null;
    const source = value.appSource == null || value.appSource === '' ? 'legacy' : value.appSource;
    const services = oauthProviderCatalog.find(item => item.id === provider).services;
    const compatibleServices = Array.isArray(value.services) && value.services.every(service => services.includes(service));
    const scopes = Array.isArray(value.scopes) && value.scopes.every(scope => typeof scope === 'string' && scope.trim() && !scope.includes('\0'));
    const resources = value.links === undefined || (value.links !== null && typeof value.links === 'object' && !Array.isArray(value.links));
    const token = typeof value.accessToken === 'string' && value.accessToken.length > 0 && !/[\x00-\x1f\x7f]/.test(value.accessToken);
    const refresh = value.refreshToken == null || (typeof value.refreshToken === 'string' && !/[\x00-\x1f\x7f]/.test(value.refreshToken));
    const expiration = Number.isFinite(value.expiresAt) && value.expiresAt > 0 && value.expiresAt <= 8.64e15;
    const usable = compatibleServices && scopes && (status === 'reconnect_required'
      || (value.services.length > 0 && grantedServices(provider, value.services, value.scopes).length === value.services.length));
    const consistent = status === 'disconnected'
      ? resources && !Object.keys(value.links ?? {}).length && (!value.services || (compatibleServices && !value.services.length))
      : token && refresh && expiration && resources && usable;
    return {
      origin: ['legacy', 'platform'].includes(source) ? source : 'unknown',
      revision: Number.isSafeInteger(value.appRevision) && value.appRevision > 0 ? value.appRevision : null,
      contentState: consistent ? 'consistent' : 'requires_review'
    };
  } catch { return null; }
}

async function readRegistrationSource(directory, manifest, workspaceId, provider) {
  const accepted = acceptedVault(manifest, workspaceId === null ? null : manifest.workspaces.find(({ id }) => id === workspaceId));
  if (accepted?.status !== 'present') return null;
  try {
    return await inspectAcceptedLegacyOAuth(directory, workspaceId, accepted, database => {
      try {
        const apps = readApps(database, () => {});
        if (String(apps.length) !== accepted.tables.find(({ name }) => name === 'integration_apps')?.rows) throw invalid();
        return apps.find(app => app.provider === provider);
      } catch { throw invalid(); }
    });
  } catch (error) { throw publicReadError(error); }
}

async function grantRegistration(scope, account, { origin, revision }, findRegistration) {
  if (account.status === 'disconnected') return { state: 'not_required', origin, revision };
  if (origin === 'unknown' || revision === null) return { state: 'unverified', origin, revision };
  const workspaceId = origin === 'platform' ? null : scope.workspaceId;
  const source = await findRegistration(workspaceId, account.provider);
  if (!source) return { state: 'missing', origin, revision };
  if (source.revision !== null && source.revision !== revision) return { state: 'revision_mismatch', origin, revision };
  if (source.recovery !== 'requires_custody') return { state: 'unverified', origin, revision };
  return { state: 'candidate', origin, revision, selection: { ...scope, workspaceId, ordinal: source.ordinal } };
}

/** Read one personal grant under its workspace custody. The callback borrows the plaintext buffer. */
export async function withLegacyOAuthGrant(directory, inventory, selection, custody, use) {
  const scope = checkedSelection(selection, use, false);
  const { selected, manifest } = await inspectOAuthSelection(directory, inventory, scope,
    (database, accepted, members) => selectedGrant(database, accepted, members, scope.ordinal));
  return useGrant(selected, scope, custody, (id, provider) => readRegistrationSource(directory, manifest, id, provider), use);
}

async function useGrant(selected, scope, custody, findRegistration, use, active) {
  const { ordinal } = scope;
  const { status, diagnostics, account, id, providerId, ownerId, encrypted } = selected;
  if (!account) return use({ status, ordinal, diagnostics, grant: null });
  const bytes = await openLegacyOAuthEnvelope(encrypted, scope, custody, active);
  try {
    const configuration = grantConfiguration(bytes, account);
    if (!configuration) return await use({ status: 'requires_review', ordinal, grant: null,
      diagnostics: [...diagnostics, { code: 'account_configuration_invalid', domain: 'accounts', ordinal }] });
    const app = await grantRegistration(scope, account, configuration, findRegistration);
    const { contentState } = configuration;
    const issues = contentState === 'consistent' ? diagnostics : [...diagnostics,
      { code: 'account_configuration_requires_review', domain: 'accounts', ordinal }];
    return await use({ status: contentState === 'consistent' ? status : 'requires_review', ordinal, diagnostics: issues,
      grant: { id, providerId, ownerId, account, app, contentState, bytes } });
  } finally { bytes.fill(0); }
}

async function withPreparedRecord(token, selection, kind, use) {
  const scope = checkedSelection(selection, use, kind === 'registration');
  const vault = preparedVaults.get(token);
  if (!vault?.active() || vault.busy || vault.workspaceId !== scope.workspaceId || vault.plan.manifestSha256 !== scope.sourceManifestSha256
    || vault.plan.planSha256 !== scope.oauthPlanSha256) throw invalid();
  vault.busy = true;
  try {
    let selected;
    try {
      selected = kind === 'registration' ? selectedRegistration(vault.database, vault.accepted, scope.ordinal)
        : selectedGrant(vault.database, vault.accepted, vault.members, scope.ordinal);
    } catch { throw invalid(); }
    const guarded = result => {
      if (!vault.active()) throw invalid();
      const bytes = (result.registration ?? result.grant)?.bytes;
      vault.clear = () => bytes?.fill(0);
      return use(result);
    };
    return kind === 'registration' ? await useRegistration(selected, scope, vault.custody, guarded, vault.active)
      : await useGrant(selected, scope, vault.custody, vault.findRegistration, guarded, vault.active);
  } finally {
    vault.clear?.();
    vault.clear = null;
    vault.busy = false;
  }
}

export function withPreparedOAuthRegistration(token, selection, use) {
  return withPreparedRecord(token, selection, 'registration', use);
}

export function withPreparedOAuthGrant(token, selection, use) {
  return withPreparedRecord(token, selection, 'grant', use);
}

/** Scope one immutable copy per vault and pass, with custody keys retained only during authorization. */
export async function prepareLegacyOAuthImport(directory, inventory) {
  const manifest = copyManifest(inventory);
  let prepared;
  try { prepared = await buildPlan(directory, manifest); }
  catch (error) { throw publicReadError(error); }
  const { plan, members } = prepared;
  const sourcePlans = new Map([[null, plan.platform], ...plan.workspaces.map(workspace => [workspace.workspaceId, workspace])]);
  return {
    plan: structuredClone(plan),
    async authorize(custody, run) {
      const keys = new Map();
      let active = true;
      let opened = false;
      let current;
      const localCustody = vaultActive => ({
        async getLegacyOAuthKey(coordinate) {
          const { workspaceId } = coordinate;
          if (!vaultActive() || coordinate.sourceManifestSha256 !== plan.manifestSha256) return null;
          if (!keys.has(workspaceId)) {
            let provided;
            try { provided = await custody?.getLegacyOAuthKey?.({ ...coordinate }); }
            catch { /* Hold only the key and the technical outcome. */ }
            if (!vaultActive()) return null;
            if (!keys.has(workspaceId)) keys.set(workspaceId, Buffer.isBuffer(provided) && provided.length === 32 ? Buffer.from(provided) : null);
          }
          return keys.get(workspaceId);
        }
      });
      try {
        return await run(async (workspaceId, use) => {
          if (!active || opened || sourcePlans.get(workspaceId)?.status !== 'ready') throw invalid();
          const source = workspaceId === null ? null : manifest.workspaces.find(({ id }) => id === workspaceId);
          const accepted = acceptedVault(manifest, source);
          let callbackFailed = false, callbackError;
          opened = true;
          try {
            return await inspectAcceptedLegacyOAuth(directory, workspaceId, accepted, async database => {
              if (!active) throw invalid();
              const token = Object.freeze({});
              let alive = true;
              const vaultActive = () => active && alive;
              current = { workspaceId, database, accepted, members: members.get(workspaceId), plan, custody: localCustody(vaultActive),
                active: vaultActive, busy: false, clear: null,
                findRegistration: (id, provider) => sourcePlans.get(id)?.apps?.find(app => app.provider === provider) };
              preparedVaults.set(token, current);
              try { return await use(token); }
              catch (error) { callbackFailed = true; callbackError = error; throw error; }
              finally {
                alive = false;
                current.clear?.();
                current = null;
                preparedVaults.delete(token);
              }
            });
          } catch (error) { throw callbackFailed && error === callbackError ? error : publicReadError(error); }
          finally { opened = false; }
        });
      } finally {
        active = false;
        current?.clear?.();
        for (const key of keys.values()) key?.fill(0);
        keys.clear();
      }
    }
  };
}
