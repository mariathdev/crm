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

function add(index, key, entry) {
  const entries = index.get(key) ?? [];
  if (!entries.length) index.set(key, entries);
  entries.push(entry);
}

function readCatalog(database, session, source) {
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
      session: validId ? session(row.id) : 'unverified', history: { messages: 0, scheduled: 0, recipientScopes: 0 }, codes };
    channels.push(report);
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
  return { catalog, byId, byAccount, channels, legacyPrimarySession: byId.has('primary') ? null : session('primary') };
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

/** Reconcile a frozen installation without opening a WhatsApp connector or credential file. */
export async function inventoryLegacyWhatsApp(directory, acceptedInventory) {
  try {
    const manifest = structuredClone(acceptedInventory);
    const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
    const workspaces = [];
    for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
      const files = name => databases.find(({ file }) => file === name || file.endsWith(`/${name}`));
      const channels = files('channels.sqlite'), inbox = files('inbox.sqlite');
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
