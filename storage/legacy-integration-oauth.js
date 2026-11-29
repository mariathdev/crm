import { createHash } from 'node:crypto';
import { oauthProviderCatalog } from '../integration-oauth-providers.js';
import { isLegacyActorId } from './import-memberships.js';
import { inspectAcceptedLegacyOAuth } from './legacy-inventory.js';
import { hasOperationTable, legacyTextFitsSql, reconcileLegacyOperationScope } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';

const providers = oauthProviderCatalog.map(({ id }) => id);
const accountStatuses = ['connected', 'disconnected', 'reconnect_required'];
const statePhases = ['pending', 'staged', 'used'];
const databaseFile = 'integration-oauth.sqlite';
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

function rows(database, sql) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.iterate();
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

function readAccounts(database, members, central, local, diagnose) {
  const available = columns(database, 'integration_accounts');
  const timestampSql = name => available.has(name) ? limitedText(name, 64) : 'NULL';
  return Array.from(rows(database, `SELECT ${namedValue('provider', providers)} AS provider, ${namedValue('status', accountStatuses)} AS status,
    ${boundedText('id', 1024)} AS id_valid, ${boundedText('provider_id', 300)} AND ${legacyTextFitsSql('provider_id', 300)} AS external_valid,
    ${limitedText('owner_id', 100)} AS owner_id, ${envelopeShapeSql()} AS shaped,
    ${timestampSql('created_at')} AS created_at, ${timestampSql('updated_at')} AS updated_at,
    count(*) OVER (PARTITION BY id COLLATE BINARY) AS ids,
    count(*) OVER (PARTITION BY provider COLLATE BINARY, provider_id COLLATE BINARY, owner_id COLLATE BINARY) AS grants
    FROM main.integration_accounts ORDER BY id COLLATE BINARY`), (row, index) => {
    if (row.ids !== 1n) throw invalid();
    const ordinal = index + 1;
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
    const app = registration(row.provider, central, local);
    if (row.status !== 'disconnected') {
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
  return { formatVersion: 1, manifestSha256, planSha256: legacyOAuthPlanSha256(manifestSha256), grantsPaused: true, platform, workspaces };
}

/** Inventory registration and grant coordinates without opening any encrypted OAuth data. */
export async function planLegacyIntegrationOAuth(directory, acceptedInventory) {
  let manifest;
  try { manifest = structuredClone(acceptedInventory); }
  catch { /* Malformed input is rejected without caller-provided details. */ }
  if (manifest?.formatVersion !== 1) throw new TypeError('Informe o manifesto congelado para o inventário OAuth.');
  try { return await buildPlan(directory, manifest); }
  catch (error) {
    let code;
    try { code = error?.code; }
    catch { /* Dependency errors can carry untrusted details. */ }
    if (code === 'LEGACY_OAUTH_INVALID') throw invalid();
    const message = inventoryFailures.get(code);
    if (message) throw Object.assign(new Error(message), { code });
    throw Object.assign(new Error('Não foi possível ler a cópia para o inventário OAuth.'), { code: 'LEGACY_OAUTH_READ_FAILED' });
  }
}
