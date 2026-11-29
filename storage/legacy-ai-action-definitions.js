import { createDecipheriv, createHash } from 'node:crypto';
import { validStoredAiActionDefinition } from '../ai-actions.js';
import { requireNativeCalendarActionBinding } from '../calendar-ai-actions.js';
import { decodeLegacyAiActionRow, legacyAiActionRowIssues, maxAiActionArchiveBytes, readLegacyAiActionRows, validLegacyBase64 } from './legacy-ai.js';
import { legacyAiRecordId } from './legacy-ai-agent-config.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectAcceptedLegacyAiActionSources } from './legacy-inventory.js';
import { legacyUtcMillis } from './legacy-snapshot.js';

const paused = { actionsPaused: true, connectorsPaused: true, effectsPaused: true };
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nativeStates = ['calendar_bound_pending', 'calendar_unrecorded', 'calendar_unverified', 'owner_unverified',
  'calendar_access_unverified', 'calendar_write_unverified'];
const acceptedProviders = ['local', 'connector', 'google', 'microsoft'];
const payloadFields = ['id', 'name', 'createdAt', 'updatedAt', 'config', 'targetState'];
const invalid = () => Object.assign(new Error('A definição de ação diverge da cópia aceita.'), { code: 'LEGACY_AI_ACTION_INVALID' });

export const legacyAiActionPlanSha256 = manifestSha256 =>
  createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ai-action-definitions', 1, manifestSha256])).digest('hex');

function period(createdAt, updatedAt) {
  try { return legacyUtcMillis(createdAt) <= legacyUtcMillis(updatedAt); }
  catch { return false; }
}

export function legacyAiActionDefinitionMetadata(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== payloadFields.length
    || !payloadFields.every(field => Object.hasOwn(payload, field))) return null;
  const { id, name, createdAt, updatedAt, config, targetState } = payload;
  if (typeof id !== 'string' || !legacyAiRecordId.test(id) || !period(createdAt, updatedAt)
    || !validStoredAiActionDefinition(config) || config.name !== name) return null;
  const native = Boolean(config.nativeKind);
  if (native ? !nativeStates.includes(targetState) : targetState !== 'destination_pending') return null;
  if (targetState === 'calendar_write_unverified' && config.nativeKind !== 'calendar_book') return null;
  return { kind: native ? 'native' : 'https', effect: config.effect, historicalEnabled: config.enabled,
    confirmationRequired: config.requireConfirmation, targetState, ...paused };
}

function calendarEvidence(database, members) {
  const [entry] = database.prepare("SELECT type FROM pragma_table_list WHERE schema='operations' AND name COLLATE BINARY='op_calendars'").all();
  const columns = entry?.type === 'table' && new Set(database.prepare("SELECT name FROM pragma_table_info('op_calendars','operations')")
    .all().map(row => row.name));
  const lookup = columns && ['id', 'owner_user_id', 'provider', 'active', 'created_at', 'updated_at', 'encrypted'].every(column => columns.has(column))
    && database.prepare(`SELECT owner_user_id AS ownerUserId, provider, active=1 AND typeof(active)='integer' AS active, created_at, updated_at,
      CASE WHEN typeof(encrypted)='text' AND length(CAST(encrypted AS BLOB))<=33554432 THEN encrypted END AS protectedConfig
      FROM operations.op_calendars
      WHERE id COLLATE BINARY=? LIMIT 2`);
  return (config, updatedAt) => {
    if (!config.nativeKind) return 'destination_pending';
    const actor = members.get(config.nativeOwnerUserId);
    if (!actor?.active) return 'owner_unverified';
    if (!lookup) return 'calendar_unrecorded';
    const candidates = lookup.all(config.calendarId);
    const [calendar] = candidates;
    if (candidates.length !== 1 || !members.get(calendar.ownerUserId)?.active || !acceptedProviders.includes(calendar.provider)
      || !validLegacyBase64(calendar.protectedConfig, 29) || calendar.active !== 1 || !period(calendar.created_at, calendar.updated_at)
      || !period(calendar.created_at, updatedAt)) return 'calendar_unverified';
    try {
      requireNativeCalendarActionBinding(actor, config, {}, { calendar: () => ({ ownerUserId: calendar.ownerUserId, active: true, id: config.calendarId }) });
      return config.nativeKind === 'calendar_book' && calendar.provider !== 'local' ? 'calendar_write_unverified' : 'calendar_bound_pending';
    } catch { return 'calendar_access_unverified'; }
  };
}

export function openLegacyAiActionEnvelope(encrypted, key, workspaceId) {
  const frame = Buffer.from(encrypted, 'base64');
  let part, final, opened;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, frame.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from('follow-leadz-actions:' + workspaceId));
    decipher.setAuthTag(frame.subarray(12, 28));
    part = decipher.update(frame.subarray(28));
    final = decipher.final();
  } catch { return { code: 'action_authentication_failed' }; }
  finally { frame.fill(0); if (!final) part?.fill(0); }
  try {
    opened = Buffer.concat([part, final]);
    const config = JSON.parse(decoder.decode(opened));
    return config && typeof config === 'object' && !Array.isArray(config) ? { value: config } : { code: 'action_payload_requires_review' };
  } catch { return { code: 'action_payload_requires_review' }; }
  finally { opened?.fill(0); part.fill(0); final.fill(0); }
}

async function withActionScan(directory, { selection, sources, count, members }, custody, use) {
  const { workspaceId, sourceManifestSha256 } = selection;
  return inspectAcceptedLegacyAiActionSources(directory, workspaceId, sources, async database => {
    let active = true, busy = false, borrowed, key;
    let requestedKey = false;
    const target = calendarEvidence(database, members);
    async function custodyKey() {
      if (!requestedKey) {
        requestedKey = true;
        let provided;
        try { provided = await custody?.getLegacyAiActionKey?.({ workspaceId, sourceManifestSha256 }); }
        catch { /* Keep custody details inside the key provider. */ }
        if (!active) throw invalid();
        if (Buffer.isBuffer(provided) && provided.length === 32) key = Buffer.from(provided);
      }
      return key;
    }
    const scan = async consume => {
      if (!active || busy || typeof consume !== 'function') throw invalid();
      busy = true;
      const emit = async item => {
        if (!active) throw invalid();
        await consume(item);
        if (!active) throw invalid();
      };
      try {
        const rows = readLegacyAiActionRows(database, { configuration: true });
        if (!rows) {
          for (let ordinal = 1; ordinal <= count; ordinal += 1) {
            await emit({ ordinal, code: 'action_schema_unrecorded' });
          }
          return;
        }
        const decode = decodeLegacyAiActionRow(database);
        let ordinal = 0;
        for (const row of rows) {
          if (!active) throw invalid();
          ordinal += 1;
          decode(row);
          const codes = legacyAiActionRowIssues(row);
          if (row.id_matches !== 1n || row.name_matches !== 1n) codes.push('action_coordinate_ambiguous');
          if (!row.name) codes.push('action_name_unverified');
          if (codes.length) { await emit({ ordinal, codes, code: 'action_definition_requires_review' }); continue; }
          const candidate = await custodyKey();
          if (!active) throw invalid();
          if (!candidate) { await emit({ ordinal, code: 'action_key_unavailable' }); continue; }
          const opened = openLegacyAiActionEnvelope(row.encrypted, candidate, workspaceId);
          if (!opened.value) { await emit({ ordinal, code: opened.code === 'action_authentication_failed'
            ? opened.code : 'action_configuration_requires_review' }); continue; }
          const { value: config } = opened;
          if (!validStoredAiActionDefinition(config) || config.name !== row.name) {
            await emit({ ordinal, code: 'action_configuration_requires_review' });
            continue;
          }
          const payload = { id: row.id, name: row.name, createdAt: row.created_at, updatedAt: row.updated_at, config,
            targetState: target(config, row.updated_at) };
          const metadata = legacyAiActionDefinitionMetadata(payload);
          const bytes = metadata ? Buffer.from(JSON.stringify(payload)) : null;
          borrowed = bytes;
          try { await emit(bytes && bytes.length <= maxAiActionArchiveBytes ? { ordinal, metadata, bytes }
            : { ordinal, code: 'action_configuration_requires_review' }); }
          finally { bytes?.fill(0); borrowed = null; }
        }
        if (ordinal !== count) throw invalid();
      } finally { busy = false; }
    };
    try { return await use(scan); }
    finally { active = false; borrowed?.fill(0); key?.fill(0); }
  });
}

/** The key provider lends the key associated with this workspace and accepted manifest. */
export async function prepareLegacyAiActionDefinitionSource(directory, inventory, workspaceId, custody) {
  const manifest = structuredClone(inventory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const company = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!company) throw invalid();
  const source = name => company.databases.find(({ file }) => file === name || file.endsWith(`/${name}`));
  const sources = { actions: source('ai-actions.sqlite'), operations: source('operations.sqlite') };
  const count = Number(sources.actions.tables?.find(table => table.name === 'ai_actions')?.rows ?? 0);
  if (!Number.isInteger(count) || count < 0 || count > 2_147_483_647) throw invalid();
  const globalActive = new Map(identity.users.map(({ id, active }) => [id, active]));
  const members = new Map(identity.memberships.filter(member => member.workspaceId === workspaceId).map(member => [member.userId,
    { id: member.userId, permissions: member.permissions, active: member.active && globalActive.get(member.userId) }]));
  const selection = Object.freeze({ workspaceId, sourceManifestSha256: identity.manifestSha256,
    aiActionPlanSha256: legacyAiActionPlanSha256(identity.manifestSha256) });
  const status = !company.provisioned ? 'unprovisioned' : sources.actions.status === 'present' ? 'ready' : 'absent';
  return { selection, status, count, withRecords(use) {
    if (status !== 'ready' || typeof use !== 'function') throw invalid();
    return withActionScan(directory, { selection, sources, count, members }, custody, use);
  } };
}
