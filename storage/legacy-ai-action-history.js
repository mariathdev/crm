import { createHash } from 'node:crypto';
import { aiActionConfirmationLifetimeMs } from '../ai-actions.js';
import { openLegacyAiActionEnvelope } from './legacy-ai-action-definitions.js';
import { decodeLegacyAiActionHistoryRow, isLegacyAiActionRunState, legacyAiActionConfirmationHistoryLookup, legacyAiActionDefinitionLookup, readLegacyAiActionHistoryRows,
  validLegacyBase64 } from './legacy-ai.js';
import { legacyAiRecordId } from './legacy-ai-agent-config.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectAcceptedLegacyAiActionHistory } from './legacy-inventory.js';
import { legacyUtcMillis } from './legacy-snapshot.js';

const paused = Object.freeze({ actionsPaused: true, workersPaused: true, effectsPaused: true });
const digest = value => createHash('sha256').update(value).digest('hex');
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validId = value => typeof value === 'string' && legacyAiRecordId.test(value);
const epoch = value => typeof value === 'bigint' && value >= 0n && value <= 8_640_000_000_000_000n;
const sourceInvalid = () => Object.assign(new Error('O histórico das ações diverge da cópia aceita.'), { code: 'LEGACY_AI_ACTION_HISTORY_INVALID' });
const supported = new Map([['run', 'ai_action_runs'], ['confirmation', 'ai_action_confirmations']]);
const definitionStates = new Set(['definition_ambiguous', 'definition_missing', 'definition_time_unverified',
  'definition_updated_after_run', 'definition_revision_unrecorded']);
const runFields = ['kind', 'id', 'actionId', 'fingerprint', 'turnKey', 'turnScope', 'state', 'definition', 'createdAt', 'updatedAt', 'result'];
const safeErrors = new Set(['LEGACY_PATH_INVALID', 'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID',
  'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_AI_ACTION_HISTORY_INVALID']);

function reportError(error) {
  try {
    const code = error?.code;
    if (safeErrors.has(code)) return Object.assign(sourceInvalid(), { code });
  } catch { /* An error from a caller may have an opaque code getter. */ }
  return sourceInvalid();
}

function definitionState(lookup, actionId, createdAt) {
  const definitions = lookup(actionId);
  if (definitions.length !== 1) return definitions.length ? 'definition_ambiguous' : 'definition_missing';
  try {
    const [definition] = definitions;
    const created = legacyUtcMillis(definition.created_at), updated = legacyUtcMillis(definition.updated_at);
    if (created > updated || created > createdAt) return 'definition_time_unverified';
    return updated > createdAt ? 'definition_updated_after_run' : 'definition_revision_unrecorded';
  } catch { return 'definition_time_unverified'; }
}

function runEvidence(row) {
  const codes = [];
  const state = isLegacyAiActionRunState(row.status) ? row.status : 'unknown';
  if (!validId(row.id) || row.matches !== 1n) codes.push('run_identity_unverified');
  if (!validId(row.action_id)) codes.push('definition_id_unverified');
  if (row.key_matches !== 1n || !validTurnKey(row.fingerprint, row.turn_scope, row.turn_key)) codes.push('run_deduplication_unverified');
  if (row.fingerprint_ambiguous === 1n) codes.push('run_fingerprint_ambiguous');
  if (!epoch(row.created_at) || !epoch(row.updated_at) || row.created_at > row.updated_at) codes.push('run_time_unverified');
  if (state === 'unknown') codes.push('run_state_unrecognized');
  return { state, codes };
}

function confirmationEvidence(row) {
  const codes = [];
  if (!validDigest(row.fingerprint) || row.matches !== 1n) codes.push('confirmation_fingerprint_unverified');
  if (typeof row.turn_id !== 'string' || !row.turn_id.length || row.turn_id.length > 200) codes.push('confirmation_turn_unverified');
  if (!epoch(row.expires_at)) codes.push('confirmation_expiry_unverified');
  return { state: 'pending_review', codes };
}

function confirmationHistory(lookup, row) {
  if (!validDigest(row.fingerprint) || !epoch(row.expires_at)) return 'confirmation_history_unverified';
  const candidates = lookup(row.fingerprint);
  if (!candidates) return 'confirmation_history_unrecorded';
  const issuedAt = row.expires_at - BigInt(aiActionConfirmationLifetimeMs);
  let seen = false, eligible = false;
  for (const candidate of candidates) {
    seen = true;
    if (!['processing', 'uncertain', 'confirmation_required'].includes(candidate.status)
      || !validTurnKey(row.fingerprint, candidate.turn_scope, candidate.turn_key)
      || !epoch(candidate.created_at) || !epoch(candidate.updated_at)
      || candidate.created_at > candidate.updated_at || candidate.created_at > issuedAt
      || (candidate.status === 'confirmation_required' && candidate.updated_at < issuedAt)) continue;
    if (eligible) return 'confirmation_history_ambiguous';
    eligible = true;
  }
  return eligible ? 'confirmation_history_candidate' : seen ? 'confirmation_history_unverified' : 'confirmation_history_missing';
}

function validPayload(kind, state, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (kind === 'run') {
    const resultState = state === 'processing' ? 'uncertain' : state;
    return payload.status === resultState && payload.ok === (state === 'succeeded');
  }
  const fields = Object.entries(payload);
  return fields.length <= 24 && fields.every(([name, value]) => /^[a-z][a-z0-9_]{0,63}$/.test(name)
    && !['constructor', 'prototype'].includes(name) && ((typeof value === 'string' && value.length > 0 && value.length <= 4000
      && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) || Number.isFinite(value) || typeof value === 'boolean'));
}

function validTurnKey(fingerprint, turnScope, turnKey) {
  return validDigest(fingerprint) && validDigest(turnScope) && turnKey === digest(fingerprint + ':' + turnScope);
}

export function legacyAiActionRunArchiveMetadata(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || Object.keys(payload).length !== runFields.length || !runFields.every(key => Object.hasOwn(payload, key))) return null;
  const { kind, id, actionId, fingerprint, turnKey, turnScope, state, definition, createdAt, updatedAt, result } = payload;
  if (kind !== 'run' || !validId(id) || !validId(actionId) || !validTurnKey(fingerprint, turnScope, turnKey)
    || ![createdAt, updatedAt].every(time => Number.isSafeInteger(time) && epoch(BigInt(time))) || createdAt > updatedAt
    || !isLegacyAiActionRunState(state) || !definitionStates.has(definition) || !validPayload(kind, state, result)) return null;
  return { state, definitionState: definition, envelopeBinding: 'workspace_only', ...paused };
}

function privateRecord(kind, row, state, definition, confirmation, payload) {
  if (kind === 'confirmation') return {
    kind, fingerprint: row.fingerprint, turnId: row.turn_id, expiresAt: Number(row.expires_at), history: confirmation, arguments: payload
  };
  return { kind, id: row.id, actionId: row.action_id, fingerprint: row.fingerprint, turnKey: row.turn_key, turnScope: row.turn_scope,
    state, definition, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), result: payload };
}

async function withHistoryScan(directory, selection, source, counts, custody, use) {
  const { workspaceId, sourceManifestSha256 } = selection;
  return inspectAcceptedLegacyAiActionHistory(directory, workspaceId, source, async database => {
    let active = true, busy = false, key, keyRequested = false, borrowed;
    const lookup = legacyAiActionDefinitionLookup(database);
    const findConfirmationHistory = legacyAiActionConfirmationHistoryLookup(database);
    async function custodyKey() {
      if (!keyRequested) {
        keyRequested = true;
        let provided;
        try { provided = await custody?.getLegacyAiActionKey?.({ workspaceId, sourceManifestSha256 }); }
        catch { /* Custody failure is recorded without exposing provider details. */ }
        if (!active) throw sourceInvalid();
        if (Buffer.isBuffer(provided) && provided.length === 32) key = Buffer.from(provided);
      }
      return key;
    }
    const scan = async (kind, consume) => {
      if (!active || busy || !supported.has(kind) || typeof consume !== 'function') throw sourceInvalid();
      busy = true;
      try {
        const rows = readLegacyAiActionHistoryRows(database, kind);
        if (!rows) {
          for (let ordinal = 1; ordinal <= counts[kind]; ordinal += 1) {
            if (!active) throw sourceInvalid();
            await consume({ ordinal, state: 'unknown', disposition: 'requires_review', codes: ['history_schema_unrecorded'] });
          }
          if (!active) throw sourceInvalid();
          return;
        }
        const decode = decodeLegacyAiActionHistoryRow(database, kind);
        let ordinal = 0;
        for (const row of rows) {
          if (!active) throw sourceInvalid();
          ordinal += 1;
          decode(row);
          const { state, codes } = kind === 'run' ? runEvidence(row) : confirmationEvidence(row);
          const definition = kind === 'run' && validId(row.action_id) && epoch(row.created_at)
            ? definitionState(lookup, row.action_id, Number(row.created_at)) : undefined;
          const confirmation = kind === 'confirmation' ? confirmationHistory(findConfirmationHistory, row) : undefined;
          let payload;
          if (!validLegacyBase64(row.encrypted, 29)) codes.push('action_envelope_invalid');
          if (row.repeated_nonce === 1n) codes.push('action_nonce_ambiguous');
          if (!codes.length) {
            const candidate = await custodyKey();
            if (!active) throw sourceInvalid();
            if (!candidate) codes.push('action_key_unavailable');
            else {
              const opened = openLegacyAiActionEnvelope(row.encrypted, candidate, workspaceId);
              if (!opened.value) codes.push(opened.code);
              else if (!validPayload(kind, state, opened.value)) codes.push('action_payload_inconsistent');
              else payload = opened.value;
            }
          }
          const disposition = ['processing', 'uncertain'].includes(state) ? 'effect_uncertain'
            : codes.length || kind === 'confirmation' || state === 'confirmation_required' ? 'requires_review' : 'closed_unverified';
          const bytes = payload && Buffer.from(JSON.stringify(privateRecord(kind, row, state, definition, confirmation, payload)));
          borrowed = bytes;
          const evidence = { ordinal, state, disposition, codes, ...(definition && { definition }),
            ...(confirmation && { history: confirmation }),
            ...(kind === 'confirmation' && epoch(row.expires_at) && { expiresAt: Number(row.expires_at) }) };
          try { await consume(bytes ? { ...evidence, bytes } : evidence); }
          finally { bytes?.fill(0); borrowed = null; }
          if (!active) throw sourceInvalid();
        }
        if (ordinal !== counts[kind]) throw sourceInvalid();
      } finally { busy = false; }
    };
    try { return await use(scan); }
    finally { active = false; borrowed?.fill(0); key?.fill(0); }
  });
}

/** Legacy envelopes authenticate only the company. Historical rows carry no action revision or row AAD. */
async function prepareHistorySource(directory, inventory, workspaceId, custody) {
  const manifest = structuredClone(inventory);
  const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
  const company = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!company) throw sourceInvalid();
  const source = company.databases.find(({ file }) => file === 'ai-actions.sqlite' || file.endsWith('/ai-actions.sqlite'));
  const counts = Object.freeze(Object.fromEntries([...supported].map(([kind, name]) =>
    [kind, Number(source.tables?.find(table => table.name === name)?.rows ?? 0)])));
  if (!Object.values(counts).every(count => Number.isInteger(count) && count >= 0 && count <= 2_147_483_647)) throw sourceInvalid();
  const selection = Object.freeze({ workspaceId, sourceManifestSha256 });
  const status = !company.provisioned ? 'unprovisioned' : source.status === 'present' ? 'ready' : 'absent';
  return { selection, status, counts, async withRecords(use) {
    if (status !== 'ready' || typeof use !== 'function') throw sourceInvalid();
    try { return await withHistoryScan(directory, selection, source, counts, custody, use); }
    catch (error) { throw reportError(error); }
  } };
}

export async function prepareLegacyAiActionHistorySource(directory, inventory, workspaceId, custody) {
  try { return await prepareHistorySource(directory, inventory, workspaceId, custody); }
  catch (error) { throw reportError(error); }
}

/** Report only ordinals and technical evidence, never document arguments or result data. */
export async function reconcileLegacyAiActionHistory(directory, inventory, options) {
  try {
    const { workspaceId, custody, asOf = Date.now() } = options;
    if (!Number.isSafeInteger(asOf) || !epoch(BigInt(asOf))) throw sourceInvalid();
    const source = await prepareHistorySource(directory, inventory, workspaceId, custody);
    const report = { ...source.selection, status: source.status, counts: source.counts, runs: [], confirmations: [], ...paused };
    if (source.status === 'ready') await source.withRecords(async scan => {
      await scan('run', ({ bytes, ...evidence }) => report.runs.push({ ...evidence, workspaceEnvelopeAuthenticated: Boolean(bytes) }));
      await scan('confirmation', ({ bytes, expiresAt, ...evidence }) => report.confirmations.push({
        ...evidence, workspaceEnvelopeAuthenticated: Boolean(bytes),
        expiry: expiresAt === undefined ? 'unverified' : expiresAt <= asOf ? 'expired' : 'pending_review'
      }));
    });
    return report;
  } catch (error) { throw reportError(error); }
}
