import { createHash } from 'node:crypto';
import { boundedLegacyChannelText as bounded, isLegacyChannelId, isLegacyWhatsAppAccount,
  legacyChannelTable, readLegacyChannelRows } from './legacy-channel-source.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectAcceptedLegacyChannelSources } from './legacy-inventory.js';
import { legacyUtcMillis } from './legacy-snapshot.js';

const paused = { connectionsPaused: true, effectsPaused: true };
const sourceCodes = new Set(['LEGACY_PATH_INVALID', 'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID',
  'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH']);
const date = value => {
  try { return legacyUtcMillis(value); }
  catch { return null; }
};
const stateValue = value => value === 0n || value === 1n;
const channelState = ({ archived, paused }) => !stateValue(archived) || !stateValue(paused) ? 'requires_review'
  : archived === 1n ? 'archived' : paused === 1n ? 'paused' : 'active';
const countReport = (source = 'absent') => ({ source, corroborated: 0, requiresReview: 0, issues: {} });
const channelLimit = 8192;
const payloadFields = ['id', 'name', 'account', 'createdAt', 'updatedAt', 'historicalPaused', 'historicalArchived', 'ambiguousAccount'];
export const maxWhatsAppChannelBytes = channelLimit;
export const legacyWhatsAppPlanSha256 = manifestSha256 =>
  createHash('sha256').update(JSON.stringify(['follow-leadz.crm.whatsapp-channels', 1, manifestSha256])).digest('hex');

export function legacyWhatsAppConfigurationMetadata(payload) {
  if (!payload || Object.keys(payload).length !== payloadFields.length || !payloadFields.every(key => Object.hasOwn(payload, key))) return null;
  const { id, name, account, createdAt, updatedAt, historicalPaused, historicalArchived, ambiguousAccount } = payload;
  if (!isLegacyChannelId(id) || typeof name !== 'string' || !name.isWellFormed() || !name || name !== name.trim() || name.length > 80
    || (account !== null && account !== '' && !isLegacyWhatsAppAccount(account))
    || ![historicalPaused, historicalArchived, ambiguousAccount].every(value => typeof value === 'boolean')
    || (ambiguousAccount && (!account || historicalArchived))) return null;
  const created = date(createdAt), updated = date(updatedAt);
  if (created === null || updated === null || updated < created) return null;
  return { kind: id === 'primary' ? 'primary' : 'secondary', state: historicalArchived ? 'archived' : historicalPaused ? 'paused' : 'active',
    accountState: ambiguousAccount ? 'ambiguous' : account ? 'recorded' : 'unrecorded',
    pairing: historicalArchived ? 'keep_archived' : 'pairing_required', ...paused };
}

function add(index, key, entry) {
  const entries = index.get(key) ?? [];
  if (!entries.length) index.set(key, entries);
  entries.push(entry);
}

function readCatalog(database, session, source, configurations) {
  const rows = readLegacyChannelRows(database, 'main', { configuration: true });
  const byId = new Map(), byAccount = new Map(), channels = [];
  for (const row of rows ?? []) {
    const codes = [];
    const validId = isLegacyChannelId(row.id);
    const state = channelState(row);
    const created = date(row.created_at), updated = date(row.updated_at);
    if (!validId) codes.push('channel_id_invalid');
    if (state === 'requires_review') codes.push('channel_state_invalid');
    const timeVerified = created !== null && updated !== null && updated >= created;
    if (!timeVerified) codes.push('channel_time_invalid');
    if (typeof row.name !== 'string' || !row.name.isWellFormed() || !row.name.trim() || row.name !== row.name.trim() || row.name.length > 80) {
      codes.push('channel_name_unverified');
    }
    const validAccount = isLegacyWhatsAppAccount(row.account);
    if (!validAccount && row.account_missing !== 1n && row.account !== '') codes.push('channel_account_invalid');
    const report = { ordinal: channels.length + 1, kind: validId ? row.id === 'primary' ? 'primary' : 'secondary' : 'unknown',
      state, account: validAccount ? 'recorded' : codes.includes('channel_account_invalid') ? 'unverified' : 'unrecorded',
      ...(session && { session: validId ? session(row.id) : 'unverified' }), history: { messages: 0, scheduled: 0, recipientScopes: 0 }, codes };
    channels.push(report);
    configurations?.push({ row, report });
    if (validId) add(byId, row.id, { report, created: timeVerified ? created : null, account: validAccount ? row.account : null });
    if (validAccount) add(byAccount, row.account, report);
  }
  for (const entries of byId.values()) {
    if (entries.length > 1) for (const { report } of entries) report.codes.push('channel_id_ambiguous');
  }
  for (const entries of byAccount.values()) {
    const configured = entries.filter(channel => channel.state !== 'archived');
    if (configured.length > 1) for (const report of configured) report.codes.push('channel_active_account_ambiguous');
  }
  const catalog = rows ? 'present' : source ? 'unrecorded' : 'absent';
  return { catalog, byId, byAccount, channels, legacyPrimarySession: !session || byId.has('primary') ? null : session('primary') };
}

function readDefault(database, byId) {
  const columns = legacyChannelTable(database, 'main', 'channel_settings');
  if (!columns?.has('key') || !columns.has('value')) return { status: 'unrecorded' };
  const rows = database.prepare(`SELECT ${bounded('value', 144)} AS id FROM main.channel_settings
    WHERE key COLLATE BINARY='default' LIMIT 2`).all();
  if (!rows.length) return { status: 'unrecorded' };
  const options = byId.get(rows[0].id) ?? [];
  if (rows.length !== 1 || options.length !== 1 || !['active', 'paused'].includes(options[0].report.state)) {
    return { status: 'requires_review' };
  }
  return { status: 'recorded', ordinal: options[0].report.ordinal };
}

function exactChannel(byId, id) {
  if (!isLegacyChannelId(id)) return 'reference_channel_invalid';
  const channels = byId.get(id) ?? [];
  return channels.length === 1 ? channels[0] : channels.length ? 'reference_channel_ambiguous' : 'reference_channel_missing';
}

function classifyAccountReference(catalog, { channel_id: channelId, account, channel_absent: absent, account_absent: accountAbsent }) {
  if (absent) {
    if (!isLegacyWhatsAppAccount(account)) return accountAbsent ? 'reference_unrecorded' : 'reference_account_invalid';
    const candidates = catalog.byAccount.get(account) ?? [];
    return candidates.length > 1 ? 'reference_account_ambiguous' : candidates.length ? 'reference_account_only' : 'reference_account_missing';
  }
  const channel = exactChannel(catalog.byId, channelId);
  if (typeof channel === 'string') return channel;
  if (!isLegacyWhatsAppAccount(account)) return accountAbsent ? 'reference_account_unrecorded' : 'reference_account_invalid';
  if (!channel.account) return 'reference_channel_account_unverified';
  return channel.account === account ? channel : 'reference_account_mismatch';
}

const absent = field => `(${field} IS NULL OR ${field} COLLATE BINARY='')`;

function withRecordedTime(channel, row, scheduled) {
  if (typeof channel === 'string') return channel;
  if (channel.created === null) return 'reference_channel_time_unverified';
  const recordedAt = date(row.recorded_at);
  if (recordedAt === null) return 'reference_time_unverified';
  // Provider timestamps may predate the channel. A scheduled due date describes a local job.
  return scheduled && recordedAt < channel.created ? 'reference_predates_channel' : channel;
}

function history(database, catalog, table, field) {
  const columns = legacyChannelTable(database, 'inbox', table);
  const lead = legacyChannelTable(database, 'inbox', 'leads');
  if (!columns?.has('lead_id') || !lead?.has('channel') || !lead.has('id')) return countReport('unrecorded');
  const scopes = field === 'recipientScopes';
  if (scopes && (!columns.has('scope') || !columns.has('address'))) return countReport('unrecorded');
  const idField = columns.has('channel_id') ? 'h.channel_id' : 'NULL';
  const accountField = columns.has('account') ? 'h.account' : 'NULL';
  const scheduled = field === 'scheduled';
  const timeField = scheduled ? 'due_at' : 'created_at';
  const projection = scopes ? `${bounded('h.scope', 480)} AS route_scope, ${bounded('h.address', 480)} AS route_address,
    count(*) OVER(PARTITION BY h.scope COLLATE BINARY,h.address COLLATE BINARY) AS route_matches`
    : `${bounded(idField, 144)} AS channel_id, ${bounded(accountField, 480)} AS account,
       ${absent(idField)} AS channel_absent, ${absent(accountField)} AS account_absent,
       ${bounded(columns.has(timeField) ? `h.${timeField}` : 'NULL', 160)} AS recorded_at`;
  const relevant = scopes ? '1' : `(l.channel COLLATE BINARY='whatsapp'
    OR ${accountField} GLOB '*@s.whatsapp.net' OR ${accountField} GLOB '*@lid'
    OR (${idField} IS NOT NULL AND ${idField} COLLATE BINARY NOT IN ('','demo')))`;
  const report = countReport('present');
  const rows = database.prepare(`WITH contacts AS (
      SELECT id, CASE WHEN count(*)=1 THEN min(channel) END AS channel FROM inbox.leads
      WHERE typeof(id)='integer' AND id>0 GROUP BY id
    ) SELECT l.channel COLLATE BINARY='whatsapp' AS lead_state, ${projection}
      FROM inbox.${table} h LEFT JOIN contacts l ON typeof(h.lead_id)='integer' AND l.id=h.lead_id WHERE ${relevant}`);
  for (const row of rows.iterate()) {
    const channel = !row.lead_state ? 'reference_lead_unverified' : scopes
      ? classifyRecipientScope(catalog, row) : withRecordedTime(classifyAccountReference(catalog, row), row, scheduled);
    if (typeof channel === 'string') {
      report.requiresReview += 1;
      report.issues[channel] = (report.issues[channel] ?? 0) + 1;
    } else {
      report.corroborated += 1;
      channel.report.history[field] += 1;
    }
  }
  return report;
}

function classifyRecipientScope(catalog, { route_scope: scope, route_address: address, route_matches: matches }) {
  if (!isLegacyWhatsAppAccount(address)) return 'reference_recipient_invalid';
  if (matches !== 1) return 'reference_recipient_ambiguous';
  if (isLegacyWhatsAppAccount(scope)) return classifyAccountReference(catalog, { channel_absent: true, account: scope });
  const channel = exactChannel(catalog.byId, scope);
  return typeof channel !== 'string' && channel.created === null ? 'reference_channel_time_unverified' : channel;
}

function inspectWorkspace(database, session, channels) {
  const catalog = readCatalog(database, session, channels);
  const { catalog: source, channels: entries, legacyPrimarySession } = catalog;
  return { source, channels: entries, legacyPrimarySession,
    defaultSelection: readDefault(database, catalog.byId), history: {
      messages: history(database, catalog, 'messages', 'messages'),
      scheduled: history(database, catalog, 'scheduled_messages', 'scheduled'),
      recipientScopes: history(database, catalog, 'whatsapp_scoped_addresses', 'recipientScopes')
    } };
}

function privateChannel({ row, report }) {
  if (report.codes.some(code => code !== 'channel_active_account_ambiguous')) return null;
  const payload = { id: row.id, name: row.name, account: row.account, createdAt: row.created_at, updatedAt: row.updated_at,
    historicalPaused: row.paused === 1n, historicalArchived: row.archived === 1n,
    ambiguousAccount: report.codes.includes('channel_active_account_ambiguous') };
  const metadata = legacyWhatsAppConfigurationMetadata(payload);
  return metadata && { payload, metadata };
}

export const whatsappChannelFingerprint = (bytes, flags) => createHash('sha256').update(JSON.stringify([
  flags.kind, flags.state, flags.accountState, flags.pairing, flags.connectionsPaused, flags.effectsPaused
])).update(bytes).digest('hex');

function prepareDefault(database, catalog, configurations, count) {
  const observed = readDefault(database, catalog.byId);
  const candidateOrdinal = observed.ordinal ?? null;
  const target = candidateOrdinal && privateChannel(configurations[candidateOrdinal - 1]);
  const selected = target && target.metadata.accountState !== 'ambiguous' ? target : null;
  const state = selected ? 'recorded' : observed.status === 'recorded' ? 'requires_review' : observed.status;
  const payload = { observedState: observed.status, candidateOrdinal, channelId: selected?.payload.id ?? null,
    catalogState: catalog.catalog, channelCount: count };
  return { ordinal: 1, metadata: { state, catalogState: catalog.catalog, channelCount: count, ...paused }, payload,
    ...(selected && { channelOrdinal: candidateOrdinal, channelDigest: digestChannel(selected) }) };
}

function digestChannel({ payload, metadata }) {
  const bytes = Buffer.from(JSON.stringify(payload));
  try { return whatsappChannelFingerprint(bytes, metadata); }
  finally { bytes.fill(0); }
}

async function withCatalogScan(directory, selection, sources, count, kind, use) {
  return inspectAcceptedLegacyChannelSources(directory, selection.workspaceId, sources, async database => {
    const configurations = [];
    const catalog = readCatalog(database, null, sources.channels.status === 'present', configurations);
    if (catalog.catalog === 'present' && configurations.length !== count) throw invalidArchiveSource();
    let active = true, busy = false, borrowed;
    const scan = async consume => {
      if (!active || busy || typeof consume !== 'function') throw invalidArchiveSource();
      busy = true;
      try {
        const records = kind === 'channel' ? configurations.map(item => ({ ordinal: item.report.ordinal, codes: item.report.codes,
          ...privateChannel(item) })) : [prepareDefault(database, catalog, configurations, count)];
        for (const { payload, ...record } of records) {
          if (!active) throw invalidArchiveSource();
          const bytes = payload ? Buffer.from(JSON.stringify(payload)) : null;
          borrowed = bytes;
          try { await consume(bytes && bytes.length <= channelLimit ? { ...record, bytes }
            : { ordinal: record.ordinal, codes: record.codes, code: 'channel_configuration_requires_review' }); }
          finally { bytes?.fill(0); borrowed = null; }
          if (!active) throw invalidArchiveSource();
        }
      } finally { busy = false; }
    };
    try { return await use(scan); }
    finally { active = false; borrowed?.fill(0); }
  }, { observeSessions: false });
}

const workspaceSources = databases => {
  const find = name => databases.find(({ file }) => file === name || file.endsWith(`/${name}`));
  return { channels: find('channels.sqlite'), inbox: find('inbox.sqlite') };
};
const invalidArchiveSource = () => Object.assign(new Error('A configuração de canais diverge da cópia aceita.'), { code: 'LEGACY_WHATSAPP_INVALID' });

/** Private catalog and selection projections, each rechecked against the same accepted SQLite files. */
export async function prepareLegacyWhatsAppArchiveSource(directory, acceptedInventory, workspaceId) {
  const manifest = structuredClone(acceptedInventory);
  const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
  const company = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!company) throw invalidArchiveSource();
  const sources = workspaceSources(company.databases);
  const count = Number(sources.channels?.tables?.find(({ name }) => name === 'whatsapp_channels')?.rows ?? 0);
  if (!Number.isInteger(count) || count < 0 || count > 2_147_483_647) throw invalidArchiveSource();
  const selection = Object.freeze({ workspaceId, sourceManifestSha256, channelPlanSha256: legacyWhatsAppPlanSha256(sourceManifestSha256) });
  const source = (kind, status, records) => ({ selection, status, count: records, withRecords(use) {
    if (status !== 'ready' || typeof use !== 'function') throw invalidArchiveSource();
    return withCatalogScan(directory, selection, sources, count, kind, use);
  } });
  return {
    channels: source('channel', !company.provisioned ? 'unprovisioned' : sources.channels.status === 'present' ? 'ready' : 'absent', count),
    defaultSelection: source('default', company.provisioned ? 'ready' : 'unprovisioned', Number(company.provisioned))
  };
}

/** Reconcile a frozen installation without opening a WhatsApp connector or credential file. */
export async function inventoryLegacyWhatsApp(directory, acceptedInventory) {
  try {
    const manifest = structuredClone(acceptedInventory);
    const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
    const workspaces = [];
    for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
      const { channels, inbox } = workspaceSources(databases);
      const evidence = provisioned ? await inspectAcceptedLegacyChannelSources(directory, workspaceId, { channels, inbox },
        (database, session) => inspectWorkspace(database, session, channels?.status === 'present'))
        : { source: 'unprovisioned', channels: [], legacyPrimarySession: null, defaultSelection: { status: 'unrecorded' },
          history: { messages: countReport(), scheduled: countReport(), recipientScopes: countReport() } };
      workspaces.push({ workspaceId, ...evidence });
    }
    return { sourceManifestSha256, workspaces, ...paused };
  } catch (error) {
    let code = 'LEGACY_WHATSAPP_INVALID';
    try {
      const candidate = error?.code;
      if (sourceCodes.has(candidate)) code = candidate;
    } catch { /* Omit opaque exceptions from the report. */ }
    throw Object.assign(new Error('A cópia legada dos canais de WhatsApp não pôde ser conciliada.'), { code });
  }
}
