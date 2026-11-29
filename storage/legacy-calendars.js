import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openLegacyOperationRecord } from '../operations-vault.js';
import { inspectAcceptedLegacyOperations, inventoryLegacyCopy } from './legacy-inventory.js';
import { hasOperationTable, isOperationsFile, legacyLeadReferenceIssue, legacyTrimCharactersSql, operationsVaultMarker,
  reconcileLegacyOperationScope, withLegacyOperationKey } from './legacy-operations-source.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const formatVersion = 1;
const providers = ['local', 'connector', 'google', 'microsoft'];
const nativeProviders = ['google', 'microsoft'];
const statuses = ['scheduled', 'tentative', 'cancelled'];
const syncStatuses = ['local', 'synced', 'pending', 'uncertain', 'failed'];
const oauthStatuses = ['connected', 'reconnect_required', 'disconnected'];
export const calendarEventLeadIssues = Object.freeze(['event_lead_missing', 'event_lead_creation_unknown', 'event_lead_newer_than_link']);
export const legacyCalendarEventOrder = 'start_at, id COLLATE BINARY';
const oauthFile = file => file === 'integration-oauth.sqlite' || file.endsWith('/integration-oauth.sqlite');
const openCalendarSources = new WeakMap();

function invalid(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_CALENDARS_INVALID' });
}

export function legacyCalendarPlanSha256(manifestSha256, batchSize) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.calendars', formatVersion, manifestSha256, batchSize])).digest('hex');
}

export function legacyCalendarEventsPlanSha256(calendarPlanSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.calendar-events', formatVersion, calendarPlanSha256])).digest('hex');
}

function rows(database, sql) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.iterate();
}

function instant(value) {
  try { return new Date(legacyUtcMillis(value)).toISOString(); }
  catch { throw invalid('Uma agenda ou um compromisso contém data inválida ou sem fuso horário.'); }
}

function timezone(value) {
  try {
    if (typeof value !== 'string' || !value || value.length > 100 || value !== value.trim()) throw new TypeError();
    new Intl.DateTimeFormat('pt-BR', { timeZone: value });
    return value;
  } catch { throw invalid('Uma agenda ou um compromisso contém fuso horário inválido.'); }
}

function scopedOwner(members, id) {
  if (!members.has(id)) throw invalid('O titular da agenda ou do compromisso está fora da sua empresa.');
  return members.get(id);
}

function techId(value) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed() && !value.includes('\0');
}

function remember(map, id, item) {
  if (!techId(id) || map.has(id)) throw invalid('A cópia contém um identificador de agenda ou compromisso inválido ou duplicado.');
  map.set(id, item);
}

function booleanValue(value) {
  if (value !== 0n && value !== 1n) throw invalid('Uma agenda contém estado de acesso inválido.');
  return value === 1n;
}

function readCalendars(database, members) {
  const ids = new Map();
  const projected = Array.from(rows(database, `SELECT id, owner_user_id, shared, provider, active, created_at, updated_at,
    typeof(encrypted) = 'text' AND length(encrypted) > 0 AS protected_config
    FROM main.op_calendars ORDER BY created_at, id COLLATE BINARY`), (row, index) => {
    if (!providers.includes(row.provider) || row.protected_config !== 1n) throw invalid('A agenda contém provedor ou configuração protegida inválida.');
    const calendar = { ordinal: index + 1, ownerUserId: row.owner_user_id, ownerActive: scopedOwner(members, row.owner_user_id),
      shared: booleanValue(row.shared), active: booleanValue(row.active), provider: row.provider, configuration: 'protected',
      createdAt: instant(row.created_at), updatedAt: instant(row.updated_at) };
    remember(ids, row.id, calendar);
    return calendar;
  });
  return { ids, projected };
}

export function legacyCalendarEventRecovery(state, source) {
  if (state === 'synced') return source === 'external' ? 'confirmed' : 'requires_reconciliation';
  if (state === 'pending' || state === 'uncertain') return 'requires_reconciliation';
  if (state === 'failed') return 'requires_review';
  return state === 'local' ? 'local' : 'unknown';
}

function optionalFlag(type) {
  if (type === null || type === 'null') return null;
  if (type !== 'true' && type !== 'false') throw invalid('O compromisso contém uma opção de gravação inválida.');
  return type === 'true';
}

function verifyEventIdentities(database) {
  const keys = [
    ['request_id', 'request_id COLLATE BINARY'],
    ['external_id', 'calendar_id COLLATE BINARY, external_id COLLATE BINARY']
  ];
  for (const [key, grouping] of keys) {
    if (database.prepare(`SELECT 1 FROM main.op_events WHERE ${key} IS NOT NULL GROUP BY ${grouping}
      HAVING typeof(${key}) <> 'text' OR length(CAST(${key} AS BLOB)) = 0 OR count(*) > 1 LIMIT 1`).get()) {
      throw invalid('A cópia contém identidade de sincronização inválida ou duplicada para os compromissos.');
    }
  }
}

function eventLead(raw, leads, createdAt, note) {
  if (raw === null) return { leadId: null, linkedLeadId: null };
  if (typeof raw !== 'bigint' || raw < 1n) throw invalid('O compromisso tem um identificador de lead inválido.');
  const leadId = legacyId(raw);
  const issue = legacyLeadReferenceIssue(leads, leadId, createdAt);
  if (issue) note(`event_lead_${issue}`);
  return { leadId, linkedLeadId: issue ? null : leadId };
}

function readEvents(database, calendars, members, leads, note) {
  verifyEventIdentities(database);
  // Some successful connector responses contain an ID made entirely of whitespace.
  const sql = `SELECT id, calendar_id, owner_user_id, lead_id, start_at, end_at, status, created_at, updated_at,
    COALESCE(length(trim(external_id, ${legacyTrimCharactersSql})) > 0 AND instr(external_id, char(0)) = 0, 0) AS has_external,
    request_id IS NOT NULL AS has_request,
    CASE WHEN typeof(payload) = 'text' AND json_valid(payload) THEN json_type(payload) END AS payload_type,
    CASE WHEN json_valid(payload) THEN EXISTS (
      SELECT 1 FROM json_each(payload) WHERE key IN ('timezone','syncStatus','icsUid','recordingRequested','transcriptionRequested')
      GROUP BY key HAVING count(*) > 1) END AS duplicates,
    CASE WHEN json_valid(payload) THEN json_extract(payload, '$.timezone') END AS time_zone,
    CASE WHEN json_valid(payload) THEN json_extract(payload, '$.syncStatus') END AS sync_status,
    CASE WHEN json_valid(payload) THEN json_type(payload, '$.recordingRequested') END AS recording_type,
    CASE WHEN json_valid(payload) THEN json_type(payload, '$.transcriptionRequested') END AS transcription_type,
    CASE WHEN json_valid(payload) THEN json_type(payload, '$.icsUid') END AS ics_type,
    CASE WHEN json_valid(payload) THEN external_id COLLATE BINARY = ('ics:' || json_extract(payload, '$.icsUid')) END AS ics_matches
    FROM main.op_events ORDER BY ${legacyCalendarEventOrder}`;
  const ids = new Map();
  return Array.from(rows(database, sql), (row, index) => {
    const ordinal = index + 1;
    const calendar = calendars.get(row.calendar_id);
    if (!calendar) throw invalid('O compromisso não referencia uma agenda da mesma empresa.');
    const ownerActive = scopedOwner(members, row.owner_user_id);
    const { status, sync_status: syncStatus } = row;
    if (row.payload_type !== 'object' || row.duplicates === 1n || !statuses.includes(status) || (syncStatus !== null && !syncStatuses.includes(syncStatus))
      || (row.ics_type !== null && !['text', 'null'].includes(row.ics_type))) {
      throw invalid('O compromisso contém estado ou metadados técnicos inválidos.');
    }
    const start = instant(row.start_at);
    const end = instant(row.end_at);
    if (Date.parse(end) <= Date.parse(start) || Date.parse(end) - Date.parse(start) > 31 * 86400000) {
      throw invalid('O compromisso contém um intervalo inválido.');
    }
    const createdAt = instant(row.created_at);
    const updatedAt = instant(row.updated_at);
    const diagnose = code => note(code, 'events', ordinal);
    const lead = eventLead(row.lead_id, leads, createdAt, diagnose);
    if (row.ics_type === 'text' && row.ics_matches !== 1n) diagnose('ics_identity_mismatch');
    const source = row.ics_matches === 1n ? 'ics' : row.has_external === 1n ? 'external' : 'local';
    const referenceMissing = syncStatus === 'synced' && source !== 'external';
    if (referenceMissing) diagnose('synced_event_without_external_reference');
    const event = { ordinal, calendarOrdinal: calendar.ordinal, ownerUserId: row.owner_user_id, ownerActive, ...lead, start, end, status,
      timezone: row.time_zone === null ? null : timezone(row.time_zone), syncStatus,
      recovery: legacyCalendarEventRecovery(syncStatus, source), source,
      hasRequest: row.has_request === 1n, recordingRequested: optionalFlag(row.recording_type), transcriptionRequested: optionalFlag(row.transcription_type),
      createdAt, updatedAt };
    remember(ids, row.id, ordinal);
    return event;
  });
}

function overlapCount(events, note) {
  const entries = events.filter(event => event.status !== 'cancelled').sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
  const previous = new Map();
  const overlapping = new Set();
  for (const event of entries) {
    const start = Date.parse(event.start);
    const end = Date.parse(event.end);
    const latest = previous.get(event.calendarOrdinal);
    if (latest && start < latest.end) {
      overlapping.add(event.ordinal);
      overlapping.add(latest.ordinal);
    }
    if (!latest || latest.end < end) previous.set(event.calendarOrdinal, { end, ordinal: event.ordinal });
  }
  for (const id of [...overlapping].sort((a, b) => a - b)) note('event_overlap', 'events', id);
  return overlapping.size;
}

function pages(records, batchSize) {
  const batches = [];
  for (let offset = 0; offset < records.length; offset += batchSize) {
    batches.push({ batchNumber: batches.length + 1, records: records.slice(offset, offset + batchSize) });
  }
  return batches;
}

function projectWorkspace(database, tables, members, leads, batchSize, includeMarkers) {
  const hasCalendars = hasOperationTable(database, tables, 'op_calendars', invalid);
  const hasEvents = hasOperationTable(database, tables, 'op_events', invalid);
  if (!hasCalendars) {
    if (hasEvents) throw invalid('Os compromissos da cópia ficaram sem a tabela de agendas.');
    return null;
  }
  const diagnostics = [];
  const note = (code, domain, ordinal) => diagnostics.push({ code, domain, ordinal });
  const { ids, projected: calendars } = readCalendars(database, members);
  const events = hasEvents ? readEvents(database, ids, members, leads, note) : [];
  const marker = operationsVaultMarker(database, tables, invalid, { includeValue: includeMarkers });
  const origin = marker ? 'custody_required' : 'marker_absent';
  const projection = { status: 'ready', origin, totals: { calendars: calendars.length, events: events.length }, diagnostics,
    overlappingEvents: overlapCount(events, note), calendars: pages(calendars, batchSize), events: pages(events, batchSize) };
  return { projection, marker };
}

function readOAuthAccounts(database, tables) {
  const accounts = new Map();
  if (!hasOperationTable(database, tables, 'integration_accounts', invalid)) return accounts;
  for (const { id, provider, owner_id: ownerUserId, status } of database.prepare('SELECT id,provider,owner_id,status FROM main.integration_accounts').iterate()) {
    if (!techId(id) || accounts.has(id)) throw invalid('A cópia contém um identificador de autorização da agenda inválido ou duplicado.');
    accounts.set(id, { provider, ownerUserId, status: oauthStatuses.includes(status) ? status : 'requires_review' });
  }
  return accounts;
}

async function inspectPlan(directory, manifest, batchSize, { includeMarkers = false } = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new TypeError('Informe um tamanho de lote de agenda de 1 a 100.');
  const { leads, members, manifestSha256 } = await reconcileLegacyOperationScope(directory, manifest, invalid);
  const projected = new Map();
  const accounts = new Map();
  const markers = new Map();
  const checked = await inventoryLegacyCopy(directory, ({ database, tables, file, workspaceId }) => {
    if (!workspaceId) return;
    if (isOperationsFile(file)) {
      if (!members.has(workspaceId) || !leads.has(workspaceId)) throw invalid('As agendas não têm identidade e caixa da mesma empresa.');
      const source = projectWorkspace(database, tables, members.get(workspaceId), leads.get(workspaceId), batchSize, includeMarkers);
      if (includeMarkers) markers.set(workspaceId, source?.marker);
      projected.set(workspaceId, source?.projection);
    }
    if (oauthFile(file)) accounts.set(workspaceId, readOAuthAccounts(database, tables));
  });
  if (!isDeepStrictEqual(checked, manifest)) throw invalid('As agendas divergem do manifesto aceito.');
  const workspaces = manifest.workspaces.map(({ id: workspaceId, provisioned, databases }) => {
    if (!provisioned) return { workspaceId, status: 'unprovisioned' };
    const projection = projected.get(workspaceId);
    if (!projection) return { workspaceId, status: 'absent' };
    const counts = new Map(databases.find(({ file }) => isOperationsFile(file)).tables.map(({ name, rows }) => [name, rows]));
    if (counts.get('op_calendars') !== String(projection.totals.calendars) || (counts.get('op_events') ?? '0') !== String(projection.totals.events)) {
      throw invalid('A contagem das agendas diverge do manifesto aceito.');
    }
    const oauthScopes = new Set([...accounts.get(workspaceId)?.values() ?? []]
      .filter(item => nativeProviders.includes(item.provider) && item.status !== 'disconnected')
      .map(item => JSON.stringify([item.provider, item.ownerUserId])));
    for (const calendar of projection.calendars.flatMap(batch => batch.records)) {
      if (!nativeProviders.includes(calendar.provider)) continue;
      const candidate = oauthScopes.has(JSON.stringify([calendar.provider, calendar.ownerUserId]));
      calendar.oauth = candidate ? 'protected_binding' : 'account_candidate_missing';
      projection.diagnostics.push({ code: candidate ? 'calendar_oauth_binding_requires_custody' : 'calendar_oauth_candidate_missing',
        domain: 'calendars', ordinal: calendar.ordinal });
    }
    return { workspaceId, ...projection };
  });
  return { plan: { formatVersion, manifestSha256, batchSize, planSha256: legacyCalendarPlanSha256(manifestSha256, batchSize), workspaces }, accounts, markers };
}

/** Project calendar and event semantics without opening protected calendar settings or OAuth tokens. */
export async function planLegacyCalendars(directory, inventory, { batchSize = 100 } = {}) {
  const { plan } = await inspectPlan(directory, structuredClone(inventory), batchSize);
  return plan;
}

function calendarSettings(row, calendar, scope, key, accounts) {
  let config;
  try {
    if (typeof row.encrypted !== 'string') throw new TypeError();
    config = openLegacyOperationRecord(key, scope.workspaceId, row.encrypted);
  } catch { throw invalid('A configuração protegida da agenda não pôde ser autenticada.'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || (config.id !== undefined && config.id !== row.id)
    || (config.ownerUserId !== undefined && config.ownerUserId !== calendar.ownerUserId)
    || (config.provider !== undefined && config.provider !== calendar.provider)
    || (config.active !== undefined && config.active !== calendar.active)
    || (config.shared !== undefined && config.shared !== calendar.shared)
    || (config.syncEnabled !== undefined && typeof config.syncEnabled !== 'boolean')
    || (config.lastError != null && typeof config.lastError !== 'string')
    || (config.writable !== undefined && typeof config.writable !== 'boolean')) {
    throw invalid('A configuração protegida diverge dos metadados da agenda.');
  }
  const settings = { ...calendar, configuration: 'verified', timezone: config.timezone == null ? null : timezone(config.timezone),
    syncEnabled: config.syncEnabled !== false, writable: config.writable ?? null,
    lastSyncAt: config.lastSyncAt == null ? null : instant(config.lastSyncAt), hasSyncError: Boolean(config.lastError) };
  if (nativeProviders.includes(calendar.provider)) {
    if (config.native !== true || !techId(config.oauthAccountId) || !techId(config.remoteCalendarId)) {
      throw invalid('A agenda nativa contém uma autorização ou um recurso protegido inválido.');
    }
    const account = accounts?.get(config.oauthAccountId);
    if (account && (account.provider !== calendar.provider || account.ownerUserId !== calendar.ownerUserId)) {
      throw invalid('O vínculo OAuth da agenda nativa pertence a outro titular ou provedor.');
    }
    settings.oauth = !account ? 'account_missing' : account.status === 'connected' ? 'candidate_requires_oauth_verification' : account.status;
  }
  return { settings, config };
}

function calendarPageSelection(selection, domain) {
  const { workspaceId, calendarPlanSha256, batchNumber, batchSize = 100 } = selection ?? {};
  if (!['calendars', 'events'].includes(domain) || !isPostgresWorkspaceId(workspaceId)
    || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647) {
    throw new TypeError('Informe a empresa e a página do plano aceito de agendas.');
  }
  return { workspaceId, calendarPlanSha256, batchNumber, batchSize };
}

function chosenCalendarPage(plan, workspace, selection, domain) {
  const { workspaceId, calendarPlanSha256, batchNumber, batchSize } = calendarPageSelection(selection, domain);
  const batch = workspace?.[domain]?.[batchNumber - 1];
  if (workspaceId !== workspace?.workspaceId || batchSize !== plan.batchSize || calendarPlanSha256 !== plan.planSha256 || !batch
    || workspace.origin !== 'custody_required' || (selection.sourceManifestSha256 !== undefined && selection.sourceManifestSha256 !== plan.manifestSha256)
    || (domain === 'events' && selection.eventsPlanSha256 !== legacyCalendarEventsPlanSha256(plan.planSha256))) {
    throw invalid('A página ou a origem da cópia de agendas não consta no plano aceito.');
  }
  return batch;
}

function readCalendarSettingsPage({ database, batch, batchSize, scope, key, accounts }, includePrivate) {
  const statement = database.prepare('SELECT id, encrypted, created_at, updated_at FROM main.op_calendars ORDER BY created_at, id COLLATE BINARY LIMIT ? OFFSET ?');
  const found = Array.from(statement.iterate(batchSize, (batch.batchNumber - 1) * batchSize), (row, index) => {
    if (!batch.records[index]) throw invalid('A página de configurações diverge do plano aceito.');
    const { settings, config } = calendarSettings(row, batch.records[index], scope, key, accounts);
    return includePrivate ? { ...settings, id: row.id, sourceCreatedAt: row.created_at, sourceUpdatedAt: row.updated_at, config } : settings;
  });
  if (found.length !== batch.records.length) throw invalid('A página de configurações diverge do plano aceito.');
  return found;
}

function readCalendarEventPage({ database, batch, batchSize, workspace }) {
  const issues = new Map(workspace.diagnostics.filter(({ code }) => calendarEventLeadIssues.includes(code))
    .map(({ ordinal, code }) => [ordinal, code]));
  const statement = database.prepare(`SELECT id, calendar_id, external_id, request_id, payload, start_at, end_at, created_at, updated_at
    FROM main.op_events ORDER BY ${legacyCalendarEventOrder} LIMIT ? OFFSET ?`);
  const events = Array.from(statement.iterate(batchSize, (batch.batchNumber - 1) * batchSize), (row, index) => {
    const coordinate = batch.records[index];
    if (!coordinate) throw invalid('A página de compromissos diverge do plano aceito.');
    let payload;
    try { payload = JSON.parse(row.payload); }
    catch { throw invalid('O conteúdo privado do compromisso é inválido.'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw invalid('O conteúdo privado do compromisso é inválido.');
    return { ...coordinate, id: row.id, calendarId: row.calendar_id, externalId: row.external_id, requestId: row.request_id, payload,
      sourceStart: row.start_at, sourceEnd: row.end_at, sourceCreatedAt: row.created_at, sourceUpdatedAt: row.updated_at,
      leadIssue: issues.get(coordinate.ordinal) ?? null };
  });
  if (events.length !== batch.records.length) throw invalid('A página de compromissos diverge do plano aceito.');
  return events;
}

function readCalendarPage(source, selection, domain, includePrivate) {
  const opened = openCalendarSources.get(source);
  if (!opened?.isActive() || !['calendars', 'events'].includes(domain)) {
    throw invalid('A página requer uma cópia de agendas autenticada e aberta.');
  }
  const batch = chosenCalendarPage(opened.plan, opened.workspace, selection, domain);
  const page = { ...opened, batch, batchSize: opened.plan.batchSize };
  const records = domain === 'calendars' ? readCalendarSettingsPage(page, includePrivate) : readCalendarEventPage(page);
  return { sourceManifestSha256: opened.plan.manifestSha256, [domain]: records };
}

export function readPreparedLegacyCalendarBatch(source, selection, domain) {
  return readCalendarPage(source, selection, domain, true);
}

/** Fix the technical plan and open one verified SQLite copy at a time under workspace custody. */
export async function prepareLegacyCalendarImport(directory, inventory, { batchSize = 100 } = {}) {
  const manifest = structuredClone(inventory);
  const { plan, accounts, markers } = await inspectPlan(directory, manifest, batchSize, { includeMarkers: true });
  const workspaces = new Map(plan.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  const sources = new Map(manifest.workspaces.map(({ id, databases }) => [id, databases.find(({ file }) => isOperationsFile(file))]));
  const scopeFor = workspaceId => ({ workspaceId, sourceManifestSha256: plan.manifestSha256 });
  const originFailureWorkspaces = new WeakMap();

  async function open(workspaceId, getLegacyKey, use, isActive) {
    if (!isActive()) throw invalid('A autorização da cópia de agendas foi encerrada.');
    const workspace = workspaces.get(workspaceId);
    const accepted = sources.get(workspaceId);
    const scope = scopeFor(workspaceId);
    const marker = markers.get(workspaceId);
    return withLegacyOperationKey(marker, scope, getLegacyKey, invalid, key => {
      if (!isActive()) throw invalid('A autorização da cópia de agendas foi encerrada.');
      return inspectAcceptedLegacyOperations(directory, workspaceId, accepted, async database => {
        if (!isActive()) throw invalid('A autorização da cópia de agendas foi encerrada.');
        const tables = new Set(accepted.tables.map(({ name }) => name));
        const copiedMarker = operationsVaultMarker(database, tables, invalid, { includeValue: true });
        if (copiedMarker?.value !== marker.value) throw invalid('O marcador da cópia de agendas diverge do manifesto aceito.');
        const source = Object.freeze({});
        openCalendarSources.set(source, { database, plan, workspace, scope, key, accounts: accounts.get(workspaceId), isActive });
        try { return await use(source); }
        finally { openCalendarSources.delete(source); }
      });
    });
  }

  return {
    plan: structuredClone(plan),
    reportedOriginWorkspace(error) { return originFailureWorkspaces.get(error); },
    read(selection, { getLegacyKey } = {}, domain, includePrivate) {
      const chosen = { ...selection };
      chosenCalendarPage(plan, workspaces.get(chosen.workspaceId), chosen, domain);
      return open(chosen.workspaceId, getLegacyKey, source => readCalendarPage(source, chosen, domain, includePrivate), () => true);
    },
    async authorize(workspaceIds, { getLegacyKey } = {}, run) {
      const authorized = new Set(workspaceIds);
      for (const workspaceId of authorized) {
        if (workspaces.get(workspaceId)?.origin !== 'custody_required') throw invalid('A empresa informada precisa de origem comprovada.');
        try {
          await withLegacyOperationKey(markers.get(workspaceId), scopeFor(workspaceId), getLegacyKey, invalid, () => {});
        } catch (error) {
          originFailureWorkspaces.set(error, workspaceId);
          throw error;
        }
      }
      let active = true;
      try {
        return await run((workspaceId, use) => {
          if (!authorized.has(workspaceId)) throw invalid('A cópia da empresa está fora da autorização atual.');
          return open(workspaceId, getLegacyKey, use, () => active);
        });
      } finally { active = false; }
    }
  };
}

async function inspectPrivateCalendarPage(directory, inventory, selection, custody, domain, includePrivate) {
  const chosen = { ...selection };
  const { batchSize } = calendarPageSelection(chosen, domain);
  const prepared = await prepareLegacyCalendarImport(directory, inventory, { batchSize });
  return prepared.read(chosen, custody, domain, includePrivate);
}

/** Open only the selected settings page with operations custody and return its technical fields. */
export function readLegacyCalendarSettingsBatch(directory, inventory, selection, custody) {
  return inspectPrivateCalendarPage(directory, inventory, selection, custody, 'calendars', false);
}

export function readLegacyPrivateCalendarSettingsBatch(directory, inventory, selection, custody) {
  return inspectPrivateCalendarPage(directory, inventory, selection, custody, 'calendars', true);
}

export function readLegacyPrivateCalendarEventBatch(directory, inventory, selection, custody) {
  return inspectPrivateCalendarPage(directory, inventory, selection, custody, 'events', true);
}
