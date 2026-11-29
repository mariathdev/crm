import { isLegacyChannelId, isLegacyWhatsAppAccount, readLegacyChannelRows } from './legacy-channel-source.js';
import { createHash } from 'node:crypto';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { legacyAiAgentArchiveMetadata, legacyAiModel as modelPattern, legacyAiProviderIds as providerIds,
  legacyAiRecordId as idPattern, maxAiAgentArchiveBytes } from './legacy-ai-agent-config.js';
import { inspectAcceptedLegacyAiConfiguration, inspectAcceptedLegacyAiSources } from './legacy-inventory.js';
import { legacyUtcMillis } from './legacy-snapshot.js';
import { readLegacyWorkflowAgentReferences } from './legacy-workflows.js';

const responseStates = new Set(['pending', 'processing', 'interrupted']);
export const isLegacyAiActionRunState = value => ['succeeded', 'failed', 'processing', 'uncertain', 'confirmation_required', 'cancelled'].includes(value);
const maxRuntimeInteger = BigInt(Number.MAX_SAFE_INTEGER);
export const maxAiActionArchiveBytes = 24 * 1024 * 1024;
const maxAiActionEnvelopeText = 4 * Math.ceil((maxAiActionArchiveBytes + 28) / 3);
const bounded = (field, maximum = 480) => `CASE WHEN typeof(${field})='text' AND length(CAST(${field} AS BLOB))<=${maximum} THEN ${field} END`;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && idPattern.test(value);
const epoch = value => typeof value === 'bigint' && value >= 0n && value <= 8_640_000_000_000_000n;
const paused = { generationPaused: true, actionsPaused: true, workersPaused: true, effectsPaused: true };
const sourceErrors = new Set(['LEGACY_PATH_INVALID', 'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID',
  'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH']);
const privateText = (field, maximum, configurations) => configurations ? `CAST(${bounded(field, maximum)} AS BLOB)` : bounded(field, maximum);
const boundedInteger = field => `CASE WHEN typeof(${field})='integer' THEN ${field} END`;

function decodeFields(row, fields, decoder) {
  for (const key of fields) {
    const bytes = row[key];
    if (!bytes) continue;
    try { row[key] = decoder.decode(bytes); }
    catch { row[key] = null; }
    finally { bytes.fill(0); }
  }
}

const sourceDecoder = (database, schema) =>
  new TextDecoder(database.prepare(`PRAGMA ${schema}.encoding`).get().encoding, { fatal: true, ignoreBOM: true });

function table(database, schema, name, required) {
  const [entry] = database.prepare('SELECT type FROM pragma_table_list WHERE schema=? AND name COLLATE BINARY=?').all(schema, name);
  if (entry?.type !== 'table') return null;
  const columns = new Set(database.prepare('SELECT name FROM pragma_table_info(?,?)').all(name, schema).map(row => row.name));
  return required.every(column => columns.has(column)) ? columns : null;
}

function query(database, sql, ...args) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.iterate(...args);
}

function add(index, key, value) {
  const entries = index.get(key) ?? [];
  if (!entries.length) index.set(key, entries);
  entries.push(value);
}

function readObject(text) {
  try {
    const value = JSON.parse(text);
    return record(value) ? value : null;
  } catch { return null; }
}

function period(row) {
  try { return legacyUtcMillis(row.created_at) <= legacyUtcMillis(row.updated_at); }
  catch { return false; }
}

// The encoded envelope is only checked for framing. No vault is opened and no secret is authenticated here.
export function validLegacyBase64(value, minimum, exact) {
  if (typeof value !== 'string' || !value || value.length % 4 || /[^A-Za-z0-9+/=]/.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  try { return (exact ? bytes.length === minimum : bytes.length >= minimum) && bytes.toString('base64') === value; }
  finally { bytes.fill(0); }
}

function parseLegacyAiProviderEnvelope(value) {
  const fields = readObject(value);
  if (!fields || !validLegacyBase64(fields.iv, 12, true) || !validLegacyBase64(fields.tag, 16, true)
    || !validLegacyBase64(fields.data, 1)) return null;
  return { iv: fields.iv, tag: fields.tag, data: fields.data };
}

/** Stream action definitions in inventory order from the verified action database. */
export function readLegacyAiActionRows(database, { configuration = false } = {}) {
  const fields = ['id', 'encrypted', 'created_at', 'updated_at', ...(configuration ? ['name'] : [])];
  if (!table(database, 'ai_actions', 'ai_actions', fields)) return null;
  const text = (field, maximum) => privateText(field, maximum, configuration);
  return query(database, `SELECT ${text('a.id', 144)} AS id, ${bounded('a.encrypted', maxAiActionEnvelopeText)} AS encrypted,
    ${text('a.created_at', 160)} AS created_at, ${text('a.updated_at', 160)} AS updated_at${configuration
      ? `, ${text('a.name', 256)} AS name, count(*) OVER(PARTITION BY a.id COLLATE BINARY) AS id_matches,
        count(*) OVER(PARTITION BY a.name COLLATE BINARY) AS name_matches` : ''}
    FROM ai_actions.ai_actions a ORDER BY a.id COLLATE BINARY`);
}

export function legacyAiActionRowIssues(row) {
  const codes = [];
  if (!id(row.id)) codes.push('action_id_invalid');
  if (!period(row)) codes.push('action_time_invalid');
  if (!validLegacyBase64(row.encrypted, 29)) codes.push('action_envelope_invalid');
  return codes;
}

export function decodeLegacyAiActionRow(database) {
  const decoder = sourceDecoder(database, 'ai_actions');
  return row => decodeFields(row, ['id', 'name', 'created_at', 'updated_at'], decoder);
}

/** Collect positive provider coordinates in the fixed legacy catalog order. */
export function readLegacyAiProviderRows(database) {
  const saved = table(database, 'main', 'credentials', ['provider', 'encrypted']);
  const disabled = table(database, 'main', 'disabled_providers', ['provider']);
  const flags = new Map();
  const decoder = sourceDecoder(database, 'main');
  let unknown = 0;
  for (const [name, statement] of [['credentials', saved], ['disabled_providers', disabled]]) {
    if (!statement) continue;
    const credential = name === 'credentials';
    for (const row of query(database, `SELECT ${privateText('provider', 96, true)} AS key,
      ${credential ? privateText('encrypted', 262144, true) : 'NULL'} AS encrypted FROM main.${name}`)) {
      decodeFields(row, ['key', 'encrypted'], decoder);
      if (!providerIds.includes(row.key)) {
        unknown += 1;
        continue;
      }
      const entry = flags.get(row.key) ?? { stored: 0, disabled: 0, invalid: false, envelope: null };
      if (credential) {
        const envelope = parseLegacyAiProviderEnvelope(row.encrypted);
        entry.stored += 1;
        entry.invalid ||= !envelope;
        entry.envelope = entry.stored === 1 ? envelope : null;
      } else entry.disabled += 1;
      flags.set(row.key, entry);
    }
  }
  const source = saved && disabled ? 'present' : 'unrecorded';
  return { source, unknown, rows: providerIds.map((key, index) => {
    const entry = flags.get(key) ?? { stored: 0, disabled: 0, envelope: null };
    const codes = [];
    if (entry.stored > 1 || entry.disabled > 1) codes.push('provider_configuration_ambiguous');
    if (entry.invalid) codes.push('provider_envelope_invalid');
    if (source === 'unrecorded') codes.push('provider_schema_incomplete');
    return { key, ordinal: index + 1, ...entry, codes };
  }) };
}

export function lookupLegacyAiProviderEnvelopeConflicts(database) {
  const envelope = `CASE WHEN ${bounded('encrypted', 262144)} IS NOT NULL THEN CASE WHEN json_valid(encrypted)=1 THEN encrypted END END`;
  const where = `json_extract(${envelope}, '$.iv')=? AND json_extract(${envelope}, '$.tag')=? AND json_extract(${envelope}, '$.data')=?`;
  const otherProvider = table(database, 'main', 'credentials', ['provider', 'encrypted'])
    && database.prepare(`SELECT 1 FROM main.credentials WHERE provider COLLATE BINARY IS NOT ? AND ${where} LIMIT 1`);
  const conversation = table(database, 'main', 'agent_test_conversations', ['encrypted'])
    && database.prepare(`SELECT 1 FROM main.agent_test_conversations WHERE ${where} LIMIT 1`);
  return (provider, { iv, tag, data }) => {
    const codes = [];
    if (otherProvider?.get(provider, iv, tag, data)) codes.push('provider_envelope_reused');
    if (conversation?.get(iv, tag, data)) codes.push('provider_envelope_other_purpose');
    return codes;
  };
}

function readProviders(database, filePresent, workspaceId) {
  if (!filePresent) return { source: 'absent', byId: new Map(), rows: [] };
  const catalog = readLegacyAiProviderRows(database);
  const byId = new Map(), rows = [];
  for (const { key, ordinal, stored, disabled, codes } of catalog.rows) {
    const state = disabled > 0 ? 'disabled' : codes.length ? 'requires_review'
      : stored ? 'protected_unverified' : workspaceId === 'default' ? 'environment_unverified' : 'unconfigured';
    const report = { ordinal, state, codes };
    byId.set(key, report);
    rows.push(report);
  }
  for (let index = 0; index < catalog.unknown; index += 1) {
    rows.push({ ordinal: rows.length + 1, state: 'requires_review', codes: ['provider_id_unrecognized'] });
  }
  return { source: catalog.source, byId, rows };
}

function actionCatalog(database, filePresent) {
  const byId = new Map(), rows = [];
  if (!filePresent) return { source: 'absent', byId, rows };
  const source = readLegacyAiActionRows(database);
  if (!source) return { source: 'unrecorded', byId, rows };
  for (const row of source) {
    const codes = legacyAiActionRowIssues(row);
    const report = { ordinal: rows.length + 1, state: codes.length ? 'requires_review' : 'protected_unverified', codes };
    rows.push(report);
    if (id(row.id)) add(byId, row.id, report);
  }
  for (const entries of byId.values()) if (entries.length > 1) for (const row of entries) {
    row.state = 'requires_review';
    row.codes.push('action_id_ambiguous');
  }
  return { source: 'present', byId, rows };
}

function actionReferences(value, catalog) {
  if (value === undefined) return { source: 'unrecorded', links: [] };
  if (!Array.isArray(value) || value.length > 20 || !value.every(id) || new Set(value).size !== value.length) {
    return { source: 'requires_review', links: [] };
  }
  const links = value.map((key, index) => {
    const candidates = catalog.byId.get(key) ?? [];
    const [action] = candidates;
    const state = candidates.length > 1 ? 'ambiguous' : !action ? catalog.source === 'present' ? 'missing' : 'unrecorded' : action.state;
    return { position: index + 1, state, ...(candidates.length === 1 && { actionOrdinal: action.ordinal }) };
  });
  return { source: 'present', links };
}

function agentCatalog(database, filePresent, providers, actions, configurations) {
  const byId = new Map(), rows = [];
  if (!filePresent) return { source: 'absent', byId, rows };
  if (!table(database, 'main', 'agents', ['id', 'config', 'created_at', 'updated_at'])) return { source: 'unrecorded', byId, rows };
  const text = (field, maximum) => privateText(field, maximum, configurations);
  const decoder = configurations && sourceDecoder(database, 'main');
  const name = configurations && table(database, 'main', 'agents', ['name']) ? text('a.name', 320) : 'NULL';
  for (const row of query(database, `SELECT ${text('a.id', 144)} AS id, ${text('a.config', 262144)} AS config,
    ${text('a.created_at', 160)} AS created_at, ${text('a.updated_at', 160)} AS updated_at, ${name} AS name
    FROM main.agents a ORDER BY a.id COLLATE BINARY`)) {
    if (decoder) decodeFields(row, ['id', 'name', 'config', 'created_at', 'updated_at'], decoder);
    const config = readObject(row.config), codes = [];
    if (!id(row.id)) codes.push('agent_id_invalid');
    if (!period(row)) codes.push('agent_time_invalid');
    if (typeof config?.enabled !== 'boolean' || typeof config?.isDefault !== 'boolean') codes.push('agent_state_unverified');
    if (config && ['id', 'name'].some(field => Object.hasOwn(config, field))) codes.push('agent_row_coordinate_shadowed');
    const provider = providers.byId.get(config?.provider);
    if (!provider) codes.push('agent_provider_invalid');
    if (config?.model !== undefined && (typeof config.model !== 'string' || !modelPattern.test(config.model))) codes.push('agent_model_invalid');
    const actionLinks = actionReferences(config?.actionIds, actions);
    if (actionLinks.source === 'requires_review') codes.push('agent_action_list_invalid');
    const report = { ordinal: rows.length + 1, state: codes.length ? 'requires_review' : config.enabled ? 'enabled' : 'disabled',
      default: config?.isDefault === true, provider: provider ? { ordinal: provider.ordinal, state: provider.state } : { state: 'unverified' },
      actions: actionLinks, codes };
    rows.push(report);
    configurations?.push({ row, config, report });
    if (id(row.id)) add(byId, row.id, report);
  }
  for (const entries of byId.values()) if (entries.length > 1) for (const row of entries) {
    row.state = 'requires_review';
    row.codes.push('agent_id_ambiguous');
  }
  const selected = rows.filter(row => row.default);
  if (selected.length > 1) for (const row of selected) {
    row.state = 'requires_review';
    row.codes.push('agent_default_ambiguous');
  }
  return { source: 'present', byId, rows };
}

function agentReference(agents, key) {
  if (!id(key)) return { state: 'invalid' };
  const candidates = agents.byId.get(key) ?? [];
  const [agent] = candidates;
  if (candidates.length > 1) return { state: 'ambiguous' };
  if (!agent) return { state: agents.source === 'present' ? 'missing' : 'unrecorded' };
  return { state: agent.state === 'enabled' ? 'recorded' : agent.state, agentOrdinal: agent.ordinal };
}

function workflowLinks(database, present, agents) {
  if (!present) return { source: 'absent', rows: [] };
  if (!table(database, 'workflows', 'workflows', ['id', 'graph_json', 'enabled', 'created_at', 'updated_at'])) {
    return { source: 'unrecorded', rows: [] };
  }
  const rows = [];
  for (const { references, ...report } of readLegacyWorkflowAgentReferences(database)) {
    rows.push({ ...report, links: references.map(({ nodeOrdinal, agentId }) => ({ nodeOrdinal,
      ...(report.state === 'requires_review' ? { state: 'workflow_unverified' } : agentReference(agents, agentId)) })) });
  }
  return { source: 'present', rows };
}

function legacyConfigurations(database, agents, configurations) {
  if (!table(database, 'inbox', 'auto_configs', ['account', 'config'])) return { source: 'unrecorded', rows: [] };
  const mappings = new Map(), origins = new Map();
  const text = (field, maximum) => privateText(field, maximum, true);
  if (table(database, 'main', 'migrations', ['source', 'agent_id'])) {
    const decoder = sourceDecoder(database, 'main');
    for (const row of query(database, `SELECT ${text('source', 480)} AS source, ${text('agent_id', 144)} AS agent_id FROM main.migrations`)) {
      decodeFields(row, ['source', 'agent_id'], decoder);
      if (row.source) {
        add(mappings, row.source, row.agent_id);
        if (id(row.agent_id)) add(origins, row.agent_id, row.source);
      }
    }
  }
  const rows = [];
  let ordinal = 0;
  const decoder = sourceDecoder(database, 'inbox');
  for (const row of query(database, `SELECT ${text('c.account', 480)} AS account, ${text('c.config', 1048576)} AS config,
    count(*) OVER(PARTITION BY c.account COLLATE BINARY) AS matches FROM inbox.auto_configs c ORDER BY c.account COLLATE BINARY`)) {
    ordinal += 1;
    decodeFields(row, ['account', 'config'], decoder);
    const config = readObject(row.config);
    if (config && !Object.hasOwn(config, 'ai')) continue;
    const candidates = mappings.get(row.account) ?? [];
    const link = candidates.length === 1 ? agentReference(agents, candidates[0]) : null;
    const codes = [];
    if (!record(config?.ai)) codes.push('legacy_ai_config_unverified');
    if (!row.account || row.matches !== 1n || candidates.length > 1) codes.push('legacy_ai_source_ambiguous');
    if (candidates.length === 1 && new Set(origins.get(candidates[0])).size > 1) codes.push('legacy_ai_mapping_ambiguous');
    if (link && !['recorded', 'disabled'].includes(link.state)) codes.push('legacy_ai_mapped_agent_unverified');
    const report = { ordinal, state: codes.length ? 'requires_review' : link ? 'migration_recorded' : 'legacy_only', codes,
      ...(link && { agent: link }) };
    rows.push(report);
    configurations?.push({ account: row.account, config: config?.ai, report,
      mappedAgentId: candidates.length === 1 && id(candidates[0]) ? candidates[0] : null });
  }
  return { source: 'present', rows };
}

const count = (database, schema, name) => database.prepare(`SELECT count(*) AS count FROM ${schema}.${name}`).get().count;
const noCount = source => ({ source, count: 0 });

function actionHistory(database, actions) {
  const absent = actions.source === 'absent';
  const confirmations = table(database, 'ai_actions', 'ai_action_confirmations', ['fingerprint', 'turn_id', 'expires_at']);
  const candidates = confirmations ? { source: 'present', count: count(database, 'ai_actions', 'ai_action_confirmations'), disposition: 'requires_review' }
    : noCount(absent ? 'absent' : 'unrecorded');
  if (!table(database, 'ai_actions', 'ai_action_runs', ['id', 'action_id', 'status', 'created_at', 'updated_at'])) {
    return { source: absent ? 'absent' : 'unrecorded', rows: [], confirmations: candidates };
  }
  const rows = [];
  for (const row of query(database, `SELECT ${bounded('r.id', 144)} AS id, ${bounded('r.action_id', 144)} AS action_id,
    ${bounded('r.status', 64)} AS status, r.created_at, r.updated_at, count(*) OVER(PARTITION BY r.id COLLATE BINARY) AS matches
    FROM ai_actions.ai_action_runs r ORDER BY r.id COLLATE BINARY`)) {
    const codes = [];
    const state = isLegacyAiActionRunState(row.status) ? row.status : 'unknown';
    const options = actions.byId.get(row.action_id) ?? [];
    if (!id(row.id) || row.matches !== 1n) codes.push('action_run_id_unverified');
    if (!epoch(row.created_at) || !epoch(row.updated_at) || row.created_at > row.updated_at) codes.push('action_run_time_unverified');
    if (state === 'unknown') codes.push('action_run_state_unrecognized');
    if (options.length !== 1 || options[0].state !== 'protected_unverified') codes.push('action_run_definition_unverified');
    const disposition = ['processing', 'uncertain'].includes(state) ? 'effect_uncertain'
      : codes.length || state === 'confirmation_required' ? 'requires_review' : 'closed_unverified';
    rows.push({ ordinal: rows.length + 1, state, disposition, codes,
      ...(options.length === 1 && { actionOrdinal: options[0].ordinal }) });
  }
  return { source: 'present', rows, confirmations: candidates };
}

/** Stream bounded private action history in the same order as the accepted primary keys. */
export function readLegacyAiActionHistoryRows(database, kind) {
  const run = kind === 'run';
  const name = run ? 'ai_action_runs' : 'ai_action_confirmations';
  const fields = run ? ['id', 'action_id', 'fingerprint', 'turn_key', 'turn_scope', 'status', 'encrypted', 'created_at', 'updated_at']
    : ['fingerprint', 'turn_id', 'expires_at', 'encrypted'];
  if (!table(database, 'main', name, fields)) return null;
  // The first 16 base64 characters are the 12-byte GCM nonce. All three tables share one encryption domain.
  const nonces = ['ai_actions', 'ai_action_runs', 'ai_action_confirmations']
    .filter(candidate => table(database, 'main', candidate, ['encrypted']))
    .map(candidate => `SELECT substr(encrypted,1,16) AS nonce FROM main.${candidate}
      WHERE typeof(encrypted)='text' AND length(encrypted)>=40`).join(' UNION ALL ');
  const coordinate = run ? 'r.id' : 'r.fingerprint';
  const encoding = database.prepare('PRAGMA main.encoding').get().encoding;
  const unitSize = encoding.startsWith('UTF-16') ? 2 : 1;
  const maximumEnvelope = unitSize * 4 * Math.ceil(((run ? 16 : 512) * 1024 + 28) / 3);
  const text = (field, maximum = 144) => privateText(field, maximum, true);
  const extra = run
    ? `${text('r.id')} AS id, ${text('r.action_id')} AS action_id, ${text('r.turn_key')} AS turn_key,
       ${text('r.turn_scope')} AS turn_scope, ${text('r.status', 64)} AS status,
       ${boundedInteger('r.created_at')} AS created_at, ${boundedInteger('r.updated_at')} AS updated_at,
       count(*) OVER(PARTITION BY r.turn_key COLLATE BINARY) AS key_matches,
       r.fingerprint COLLATE BINARY IN (SELECT fingerprint FROM conflicts) AS fingerprint_ambiguous,`
    : `${text('r.turn_id', 800)} AS turn_id, ${boundedInteger('r.expires_at')} AS expires_at,`;
  const fingerprintConflicts = run ? `, conflicts AS (
      SELECT fingerprint FROM main.ai_action_runs WHERE ${bounded('fingerprint', 128)} IS NOT NULL AND length(fingerprint)=64
      GROUP BY fingerprint COLLATE BINARY HAVING count(DISTINCT COALESCE(${bounded('action_id', 144)},'' ) COLLATE BINARY)>1
    )` : '';
  return query(database, `WITH repeated AS (
      SELECT nonce FROM (${nonces}) GROUP BY nonce COLLATE BINARY HAVING count(*)>1
    )${fingerprintConflicts}
    SELECT ${extra} ${text('r.fingerprint')} AS fingerprint,
     ${bounded('r.encrypted', maximumEnvelope)} AS encrypted,
     substr(r.encrypted,1,16) COLLATE BINARY IN (SELECT nonce FROM repeated) AS repeated_nonce,
     count(*) OVER(PARTITION BY ${coordinate} COLLATE BINARY) AS matches
     FROM main.${name} r ORDER BY ${coordinate} COLLATE BINARY`);
}

export function legacyAiActionDefinitionLookup(database) {
  const lookup = table(database, 'main', 'ai_actions', ['id', 'created_at', 'updated_at'])
    && database.prepare(`SELECT ${bounded('created_at', 160)} AS created_at, ${bounded('updated_at', 160)} AS updated_at
      FROM main.ai_actions WHERE id COLLATE BINARY=? LIMIT 2`);
  return value => lookup ? lookup.all(value) : [];
}

export function legacyAiActionConfirmationHistoryLookup(database) {
  const fields = ['fingerprint', 'turn_key', 'turn_scope', 'status', 'created_at', 'updated_at'];
  const lookup = table(database, 'main', 'ai_action_runs', fields)
    && database.prepare(`SELECT ${bounded('turn_key', 144)} AS turn_key, ${bounded('turn_scope', 144)} AS turn_scope,
      ${bounded('status', 64)} AS status, ${boundedInteger('created_at')} AS created_at, ${boundedInteger('updated_at')} AS updated_at
      FROM main.ai_action_runs WHERE fingerprint COLLATE BINARY=?`);
  if (lookup) lookup.setReadBigInts(true);
  return fingerprint => lookup ? lookup.iterate(fingerprint) : null;
}

export function decodeLegacyAiActionHistoryRow(database, kind) {
  const decoder = sourceDecoder(database, 'main');
  const fields = kind === 'run' ? ['id', 'action_id', 'fingerprint', 'turn_key', 'turn_scope', 'status'] : ['fingerprint', 'turn_id'];
  return row => decodeFields(row, fields, decoder);
}

function queueRoutes(database) {
  const selectLead = table(database, 'inbox', 'leads', ['id', 'channel'])
    && database.prepare("SELECT channel FROM inbox.leads WHERE typeof(id)='integer' AND id=? LIMIT 2");
  const catalog = new Map();
  for (const row of readLegacyChannelRows(database, 'channels') ?? []) if (isLegacyChannelId(row.id)) add(catalog, row.id, row);
  return row => {
    if (typeof row.lead_id !== 'bigint' || row.lead_id <= 0n || row.lead_id > maxRuntimeInteger) return 'queue_lead_unverified';
    const leads = selectLead ? selectLead.all(row.lead_id) : [];
    if (leads.length !== 1) return 'queue_lead_unverified';
    if (leads[0].channel === 'demo') {
      return row.account === 'demo' && (row.channel_absent === 1n || row.channel_id === 'demo') ? null : 'queue_channel_unverified';
    }
    if (leads[0].channel !== 'whatsapp' || !isLegacyWhatsAppAccount(row.account)) return 'queue_channel_unverified';
    const candidates = catalog.get(row.channel_id) ?? [];
    const [channel] = candidates;
    return candidates.length === 1 && channel.account === row.account && channel.archived === 0n && channel.paused === 0n
      && period(channel) && epoch(row.updated_at) && BigInt(legacyUtcMillis(channel.created_at)) <= row.updated_at
      ? null : 'queue_channel_unverified';
  };
}

function responseQueue(database, present, agents) {
  const warningSource = table(database, 'ai_queue', 'ai_runtime_warnings', ['id', 'lead_id', 'account']);
  const warnings = warningSource ? { source: 'present', count: count(database, 'ai_queue', 'ai_runtime_warnings') }
    : noCount(present ? 'unrecorded' : 'absent');
  const fields = ['id', 'lead_id', 'account', 'revision', 'agent_id', 'channel_id', 'payload', 'due_at', 'status', 'updated_at'];
  if (!table(database, 'ai_queue', 'ai_response_batches', fields)) return { source: present ? 'unrecorded' : 'absent', rows: [], warnings };
  const routeIssue = queueRoutes(database);
  const rows = [];
  for (const row of query(database, `WITH batches AS (
    SELECT ${bounded('b.id', 144)} AS id, b.lead_id, ${bounded('b.account')} AS account, b.revision,
      ${bounded('b.agent_id', 144)} AS agent_id, ${bounded('b.channel_id', 320)} AS channel_id, b.channel_id IS NULL AS channel_absent,
      b.due_at, b.updated_at, ${bounded('b.status', 64)} AS status, ${bounded('b.payload', 8388608)} AS payload,
      count(*) OVER(PARTITION BY b.lead_id,b.account COLLATE BINARY) AS matches,
      count(*) OVER(PARTITION BY b.id COLLATE BINARY) AS id_matches FROM ai_queue.ai_response_batches b
    ) SELECT id,lead_id,account,revision,agent_id,channel_id,channel_absent,due_at,updated_at,status,matches,id_matches,
      CASE WHEN instr(payload,char(0))=0 AND json_valid(payload) THEN CASE WHEN json_type(payload)='object' THEN
        (SELECT count(*)=6 FROM json_each(payload) WHERE key<>'result')
        AND NOT EXISTS(SELECT key FROM json_each(payload) GROUP BY key HAVING count(*)<>1 OR CASE key
          WHEN 'bodies' THEN min(type)<>'array' WHEN 'eventIds' THEN min(type)<>'array' WHEN 'mediaIds' THEN min(type)<>'array'
          WHEN 'incoming' THEN min(type)<>'text' WHEN 'confirmationText' THEN min(type)<>'text'
          WHEN 'mediaUnavailable' THEN min(type) NOT IN ('true','false') WHEN 'result' THEN 0 ELSE 1 END)
        AND NOT EXISTS(SELECT 1 FROM json_each(payload,'$.bodies') WHERE type<>'text')
        AND NOT EXISTS(SELECT atom FROM json_each(payload,'$.eventIds') GROUP BY atom
          HAVING count(*)<>1 OR min(type)<>'text' OR atom='')
        AND json_array_length(payload,'$.mediaIds')<=10
        AND NOT EXISTS(SELECT 1 FROM json_each(payload,'$.mediaIds') WHERE type<>'integer' OR atom<1 OR atom>9007199254740991)
        END END AS payload_valid,
      CASE WHEN instr(payload,char(0))=0 AND json_valid(payload) THEN json_array_length(payload,'$.eventIds') END AS recorded_events,
      CASE WHEN json_valid(payload) THEN EXISTS(SELECT 1 FROM json_each(payload) WHERE key='result') END AS has_result
      FROM batches ORDER BY lead_id,account COLLATE BINARY,id COLLATE BINARY`)) {
    const state = responseStates.has(row.status) ? row.status : 'unknown';
    const agent = agentReference(agents, row.agent_id);
    const codes = [];
    if (!id(row.id) || row.matches !== 1n || row.id_matches !== 1n || typeof row.revision !== 'bigint'
      || row.revision < 1n || row.revision > maxRuntimeInteger) codes.push('queue_coordinate_unverified');
    if (!epoch(row.due_at) || !epoch(row.updated_at)) codes.push('queue_time_unverified');
    if (state === 'unknown') codes.push('queue_state_unrecognized');
    if (row.payload_valid !== 1n) codes.push('queue_payload_unverified');
    else if (typeof row.revision === 'bigint' && row.revision > 1n && row.revision > row.recorded_events) {
      codes.push('queue_revision_history_unverified');
    }
    if (agent.state !== 'recorded') codes.push('queue_agent_unverified');
    else if (!agents.byId.get(row.agent_id)[0].default) codes.push('queue_default_agent_unverified');
    const route = routeIssue(row);
    if (route) codes.push(route);
    const disposition = ['processing', 'interrupted'].includes(state) || row.has_result === 1n ? 'effect_uncertain'
      : codes.length ? 'requires_review' : 'paused_pending';
    rows.push({ ordinal: rows.length + 1, state, disposition, agent, codes });
  }
  return { source: 'present', rows, warnings };
}

function knowledge(database, agents, present) {
  if (!table(database, 'main', 'knowledge', ['id', 'agent_id'])) return noCount(present ? 'unrecorded' : 'absent');
  const result = { source: 'present', count: 0, unverified: 0 };
  for (const row of query(database, `SELECT ${bounded('k.id', 144)} AS id, ${bounded('k.agent_id', 144)} AS agent_id,
    count(*) OVER(PARTITION BY k.id COLLATE BINARY) AS matches FROM main.knowledge k`)) {
    result.count += 1;
    if (!id(row.id) || row.matches !== 1n || agents.byId.get(row.agent_id)?.length !== 1) result.unverified += 1;
  }
  return result;
}

function workspaceEvidence(database, sources, workspaceId) {
  const present = key => sources[key].status === 'present';
  const providers = readProviders(database, present('ai'), workspaceId);
  const actions = actionCatalog(database, present('actions'));
  const agents = agentCatalog(database, present('ai'), providers, actions);
  const published = ({ source, rows }) => ({ source, rows });
  return { agents: published(agents), providers: published(providers), actions: published(actions),
    legacy: legacyConfigurations(database, agents), workflow: workflowLinks(database, present('workflow'), agents),
    knowledge: knowledge(database, agents, present('ai')), actionHistory: actionHistory(database, actions),
    queue: responseQueue(database, present('queue'), agents) };
}

const filenames = { ai: 'ai.sqlite', actions: 'ai-actions.sqlite', queue: 'ai-response-queue.sqlite', workflow: 'workflows.sqlite',
  inbox: 'inbox.sqlite', channels: 'channels.sqlite' };
const workspaceSources = databases => Object.fromEntries(Object.entries(filenames).map(([key, name]) => [key,
  databases.find(({ file }) => file === name || file.endsWith(`/${name}`))]));

export const legacyAiAgentPlanSha256 = manifestSha256 =>
  createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ai-agent-configurations', 1, manifestSha256])).digest('hex');

const archiveSourceFailure = () => Object.assign(new Error('A configuração de agentes diverge da cópia aceita.'), { code: 'LEGACY_AI_INVALID' });

function attachmentLookup(database) {
  const complete = table(database, 'inbox', 'quick_replies', ['id', 'audio_id'])
    && table(database, 'inbox', 'audio_clips', ['id', 'bytes']) && table(database, 'inbox', 'attachment_details', ['id', 'kind']);
  if (!complete) return () => 'unrecorded';
  const lookup = database.prepare(`SELECT d.kind, typeof(a.bytes)='blob' AND length(a.bytes)>0 AS available
    FROM inbox.quick_replies q LEFT JOIN inbox.audio_clips a ON a.id=q.audio_id
    LEFT JOIN inbox.attachment_details d ON d.id=a.id WHERE typeof(q.id)='integer' AND q.id=? LIMIT 2`);
  return attachmentId => {
    const candidates = lookup.all(attachmentId);
    if (candidates.length !== 1) return candidates.length ? 'ambiguous' : 'missing';
    const [row] = candidates;
    return row.available && ['image', 'video', 'document'].includes(row.kind) ? 'present_unverified' : 'ineligible';
  };
}

function* agentConfigurations(database, scope) {
  const { sources, selection: { workspaceId }, currentCount, legacyCount } = scope;
  const providers = readProviders(database, sources.ai.status === 'present', workspaceId);
  const actions = actionCatalog(database, sources.actions.status === 'present');
  const current = [], legacy = [];
  const agents = agentCatalog(database, sources.ai.status === 'present', providers, actions, current);
  const old = legacyConfigurations(database, agents, legacy);
  if (agents.source === 'present' && current.length !== currentCount) throw archiveSourceFailure();
  if (old.source === 'present' && legacy.some(({ report }) => report.ordinal > legacyCount)) throw archiveSourceFailure();
  const unresolvedDefault = current.some(({ config }) => typeof config?.isDefault !== 'boolean');
  const attachment = attachmentLookup(database);
  const countKnowledge = table(database, 'main', 'knowledge', ['agent_id'])
    && database.prepare('SELECT count(*) AS count FROM main.knowledge WHERE agent_id COLLATE BINARY=?');
  const links = config => Array.isArray(config?.attachmentIds) ? config.attachmentIds.map((key, index) => ({ position: index + 1,
    state: Number.isSafeInteger(key) && key > 0 ? attachment(key) : 'ineligible' })) : [];
  if (agents.source === 'unrecorded') for (let ordinal = 1; ordinal <= currentCount; ordinal += 1) {
    yield { ordinal, codes: ['agent_configuration_schema_unrecorded'] };
  }
  for (const { row, config, report } of current) {
    const defaultState = !report.default ? 'not_selected' : report.codes.includes('agent_default_ambiguous') ? 'ambiguous'
      : unresolvedDefault ? 'unverified' : config.enabled ? 'selected' : 'recorded_disabled';
    const definition = { id: row.id, name: row.name, config, createdAt: row.created_at, updatedAt: row.updated_at };
    const evidence = { defaultState, providerState: report.provider.state, legacyState: 'not_applicable', actions: report.actions,
      attachments: links(config), knowledgeCount: countKnowledge ? countKnowledge.get(row.id).count : null };
    yield { ordinal: report.ordinal, codes: report.codes, payload: !report.codes.includes('agent_id_ambiguous')
      ? { kind: 'agent', sourceOrdinal: report.ordinal, definition, evidence } : null };
  }
  if (old.source === 'unrecorded') for (let index = 1; index <= legacyCount; index += 1) {
    yield { ordinal: currentCount + index, codes: ['agent_configuration_schema_unrecorded'] };
  }
  for (const { account, config, mappedAgentId, report } of legacy) {
    const evidence = { defaultState: 'unrecorded', providerState: providers.byId.get(config?.provider)?.state ?? 'unverified',
      legacyState: report.state, actions: actionReferences(undefined, actions), attachments: links(config), knowledgeCount: null };
    yield { ordinal: currentCount + report.ordinal, codes: report.codes, payload: !report.codes.includes('legacy_ai_source_ambiguous')
      ? { kind: 'legacy', sourceOrdinal: report.ordinal, definition: { account, config, mappedAgentId }, evidence } : null };
  }
}

async function withAgentScan(directory, scope, use) {
  const { sources, selection } = scope;
  return inspectAcceptedLegacyAiConfiguration(directory, selection.workspaceId, sources, async database => {
    let active = true, busy = false, borrowed;
    try {
      return await use(async consume => {
        if (!active || busy || typeof consume !== 'function') throw archiveSourceFailure();
        busy = true;
        try {
          for (const { ordinal, codes, payload } of agentConfigurations(database, scope)) {
            if (!active) throw archiveSourceFailure();
            const metadata = legacyAiAgentArchiveMetadata(payload);
            const bytes = metadata ? Buffer.from(JSON.stringify(payload)) : null;
            borrowed = bytes;
            try {
              await consume(bytes && bytes.length <= maxAiAgentArchiveBytes ? { ordinal, metadata, bytes }
                : { ordinal, codes, code: 'agent_configuration_requires_review' });
            } finally { bytes?.fill(0); borrowed = null; }
            if (!active) throw archiveSourceFailure();
          }
        } finally { busy = false; }
      });
    } finally { active = false; borrowed?.fill(0); }
  });
}

/** Prepare only private agent configuration, never a provider or action vault. */
export async function prepareLegacyAiAgentArchiveSource(directory, acceptedInventory, workspaceId) {
  const manifest = structuredClone(acceptedInventory);
  const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
  const company = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!company) throw archiveSourceFailure();
  const sources = workspaceSources(company.databases);
  const countRows = (source, table) => Number(source?.tables?.find(({ name }) => name === table)?.rows ?? 0);
  const currentCount = countRows(sources.ai, 'agents'), legacyCount = countRows(sources.inbox, 'auto_configs');
  const count = currentCount + legacyCount;
  if (![currentCount, legacyCount, count].every(value => Number.isInteger(value) && value >= 0 && value <= 2_147_483_647)) throw archiveSourceFailure();
  const selection = Object.freeze({ workspaceId, sourceManifestSha256, aiAgentPlanSha256: legacyAiAgentPlanSha256(sourceManifestSha256) });
  const status = company.provisioned ? 'ready' : 'unprovisioned';
  return { selection, status, count, withRecords(use) {
    if (status !== 'ready' || typeof use !== 'function') throw archiveSourceFailure();
    return withAgentScan(directory, { sources, selection, currentCount, legacyCount }, use);
  } };
}

/** Inventory a frozen workspace without opening vault keys, running queued work or contacting providers. */
export async function inventoryLegacyAi(directory, acceptedInventory) {
  try {
    const manifest = structuredClone(acceptedInventory);
    const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
    const workspaces = [];
    for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
      if (!provisioned) {
        workspaces.push({ workspaceId, status: 'unprovisioned' });
        continue;
      }
      const sources = workspaceSources(databases);
      const evidence = await inspectAcceptedLegacyAiSources(directory, workspaceId, sources, database => workspaceEvidence(database, sources, workspaceId));
      workspaces.push({ workspaceId, status: 'ready', ...evidence });
    }
    return { sourceManifestSha256, workspaces, ...paused };
  } catch (error) {
    let code = 'LEGACY_AI_INVALID';
    try {
      const candidate = error?.code;
      if (sourceErrors.has(candidate)) code = candidate;
    } catch { /* Hide opaque storage exceptions. */ }
    throw Object.assign(new Error('A cópia legada da inteligência artificial não pôde ser conciliada.'), { code });
  }
}
