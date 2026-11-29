import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isLegacyChannelId } from './legacy-channel-source.js';
import { legacyWhatsAppConfigurationMetadata, legacyWhatsAppPlanSha256, maxWhatsAppChannelBytes,
  prepareLegacyWhatsAppArchiveSource, whatsappChannelFingerprint } from './legacy-whatsapp.js';
import { withWorkspaceTransaction } from './postgres.js';
import { importOrdinalArchives, openOrdinalEnvelope, ordinalArchivePosition, readOrdinalEnvelope, withOrdinalArchive,
  workflowArchiveFailure } from './workflow-archive.js';

const paused = { connectionsPaused: true, effectsPaused: true };
const plan = { key: 'channelPlanSha256', column: 'channel_plan_sha256', digest: legacyWhatsAppPlanSha256 };
const failure = () => Object.assign(new Error('O arquivo de canais de WhatsApp diverge da origem aceita.'), { code: 'WHATSAPP_ARCHIVE_FAILED' });
const shared = { plan, scan: 'withRecords', maxBytes: maxWhatsAppChannelBytes, paused, failure };
const pauseColumns = { connectionsPaused: 'connections_paused', effectsPaused: 'effects_paused' };

const channels = {
  ...shared, table: 'whatsapp_channels', domain: 'canais-whatsapp', purpose: 'whatsapp-channel', stage: 'channel',
  columns: { kind: 'kind', state: 'state', accountState: 'account_state', pairing: 'pairing', ...pauseColumns },
  validate: (payload, flags) => isDeepStrictEqual(legacyWhatsAppConfigurationMetadata(payload), flags),
  pending: ({ ordinal, codes = [] }, code) => ({ ordinal, codes, code: code ?? 'channel_configuration_requires_review' }),
  report: (ordinal, flags) => ({ ordinal, ...flags })
};

function archiveCoordinate(row) {
  const flags = [row.kind, row.state, row.accountState, row.pairing, Number(row.connectionsPaused), Number(row.effectsPaused)];
  const sha256 = createHash('sha256').update(flags.join('|') + '|').update(row.nonce).update(row.tag).update(row.ciphertext).digest('hex');
  return [row.version, row.keyId, sha256];
}

async function proveChannel(pool, encryption, selection, sourceDigest) {
  const scope = ordinalArchivePosition(channels, selection);
  const row = await withWorkspaceTransaction(pool, scope.workspaceId,
    tx => readOrdinalEnvelope(tx, channels, scope, { optional: true }));
  if (!row) return null;
  if (row.state === 'archived' || row.accountState === 'ambiguous') throw workflowArchiveFailure();
  const proof = archiveCoordinate(row);
  const [channelEnvelopeVersion, channelKeyId, channelArchiveSha256] = proof;
  const id = await openOrdinalEnvelope(encryption, channels, scope, row, (bytes, payload) => {
    if (sourceDigest && whatsappChannelFingerprint(bytes, row) !== sourceDigest) throw workflowArchiveFailure();
    return payload.id;
  });
  return {
    flags: { channelOrdinal: scope.ordinal, channelBatchId: scope.batchId, channelEnvelopeVersion, channelKeyId, channelArchiveSha256 },
    async assertUnchanged(tx) {
      if (!isDeepStrictEqual(proof, archiveCoordinate(await readOrdinalEnvelope(tx, channels, scope)))) throw workflowArchiveFailure();
    },
    verifyPayload(payload) {
      if (payload.channelId !== id || payload.candidateOrdinal !== scope.ordinal) throw workflowArchiveFailure();
    }
  };
}

const targetColumns = { channelOrdinal: 'channel_ordinal', channelBatchId: 'channel_batch_id',
  channelEnvelopeVersion: 'channel_envelope_version', channelKeyId: 'channel_key_id', channelArchiveSha256: 'channel_archive_sha256' };
const targetFields = Object.keys(targetColumns);
const noTarget = Object.fromEntries(targetFields.map(field => [field, null]));
const defaultFields = ['observedState', 'candidateOrdinal', 'channelId', 'catalogState', 'channelCount'];
const states = ['recorded', 'unrecorded', 'requires_review'];
const catalogStates = ['present', 'absent', 'unrecorded'];

function validateDefault(payload, flags) {
  if (!payload || Object.keys(payload).length !== defaultFields.length || !defaultFields.every(key => Object.hasOwn(payload, key))) return false;
  const { state, catalogState, channelCount } = flags;
  const { observedState, candidateOrdinal, channelId } = payload;
  if (!flags.connectionsPaused || !flags.effectsPaused || !catalogStates.includes(catalogState) || !states.includes(observedState)
    || payload.catalogState !== catalogState || payload.channelCount !== channelCount || !Number.isInteger(channelCount) || channelCount < 0
    || (catalogState === 'absent' && channelCount !== 0)) return false;
  const candidateValid = Number.isInteger(candidateOrdinal) && candidateOrdinal > 0 && candidateOrdinal <= channelCount;
  if (observedState === 'recorded' ? !candidateValid || catalogState !== 'present' : candidateOrdinal !== null) return false;
  if (state === 'recorded') {
    return observedState === 'recorded' && flags.channelOrdinal === candidateOrdinal && isLegacyChannelId(channelId)
      && targetFields.every(key => flags[key] != null);
  }
  return state === (observedState === 'recorded' ? 'requires_review' : observedState) && channelId === null
    && targetFields.every(key => flags[key] === null);
}

const defaultSelection = {
  ...shared, table: 'whatsapp_channel_selections', domain: 'selecao-canais-whatsapp', purpose: 'whatsapp-channel-selection',
  stage: 'default', fixedOrdinal: 1,
  columns: { state: 'state', catalogState: 'catalog_state', channelCount: 'channel_count', ...targetColumns, ...pauseColumns },
  validate: validateDefault, emptyParent: noTarget,
  parentRequired: item => item.metadata.state === 'recorded', missingParentCode: 'channel_archive_missing',
  pending: ({ ordinal }, code) => ({ ordinal, code }),
  report: (ordinal, flags) => ({ ordinal, state: flags.state, catalogState: flags.catalogState, channelCount: flags.channelCount,
    ...(flags.channelOrdinal && { channelOrdinal: flags.channelOrdinal }), ...paused }),
  planParent: (pool, encryption) => (scope, item) => proveChannel(pool, encryption, { ...scope, ordinal: item.channelOrdinal }, item.channelDigest),
  async readParent(pool, encryption, scope, row) {
    if (row.state !== 'recorded') return null;
    const proof = await proveChannel(pool, encryption, { ...scope, ordinal: row.channelOrdinal });
    if (!proof || !isDeepStrictEqual(targetFields.map(key => proof.flags[key]), targetFields.map(key => row[key]))) throw workflowArchiveFailure();
    return proof;
  }
};

export function whatsappChannelPosition(selection) {
  return ordinalArchivePosition(channels, selection);
}

export function whatsappChannelDefaultPosition(selection) {
  return ordinalArchivePosition(defaultSelection, selection);
}

/** Archive the channel records, then the historical default against the exact selected envelope. */
export async function importLegacyWhatsAppChannels(ports, directory, manifest, options) {
  const [catalog, selection] = await importOrdinalArchives([channels, defaultSelection], ports, async () => {
    const source = await prepareLegacyWhatsAppArchiveSource(directory, manifest, options?.workspaceId);
    return [source.channels, source.defaultSelection];
  });
  return { catalog, selection };
}

export function withArchivedWhatsAppChannel(ports, selection, use) {
  return withOrdinalArchive(channels, ports, selection, use);
}

export function withArchivedWhatsAppDefault(ports, selection, use) {
  return withOrdinalArchive(defaultSelection, ports, selection, use);
}
