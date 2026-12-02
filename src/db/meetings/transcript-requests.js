import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { legacyMeetingAudioProviders, legacyMeetingRequestPlanSha256, legacyMeetingRequestStates,
  readLegacyPrivateMeetingTranscriptBatch, readPreparedLegacyMeetingBatch } from '../legacy/meeting-transcripts.js';
import { assertMeetingTranscriptImportSource, createMeetingTranscriptRepository, ensureMeetingTranscriptImportSource,
  meetingTranscriptPosition, withMeetingTranscriptImportIdentity } from './transcripts.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'solicitacoes-transcricao';
const version = 1;
const hexSha256 = /^[0-9a-f]{64}$/;
const collectionId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const noReferences = { async assertUnchanged() {} };

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de solicitações de transcrição.'),
    { code: 'IMPORT_MEETING_REQUESTS_MISMATCH' });
}

export function meetingRequestPosition(selection) {
  const scope = meetingTranscriptPosition({ ...selection, type: 'session' });
  const { requestPlanSha256 } = selection;
  if (legacyMeetingRequestPlanSha256(scope.transcriptPlanSha256) !== requestPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.meeting-transcript-request-batch',
    version, scope.workspaceId, requestPlanSha256, scope.batchNumber]);
  return { ...scope, requestPlanSha256, batchId };
}

export function meetingRequestCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.requestPlanSha256, batchNumber: scope.batchNumber,
    transformVersion: version, expectedCount };
}

function coordinates({ ordinal, batchPosition, requestDigest, sourceKind, status, outcome, sequence,
  sessionOrdinal, eventOrdinal, chunkOrdinal, retryPaused }) {
  return { ordinal, batchPosition, requestDigest, sourceKind, status, outcome, sequence, sessionOrdinal, eventOrdinal, chunkOrdinal, retryPaused };
}

function context(scope, pin, row) {
  const { workspaceId, sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, requestPlanSha256, identityBatchId, batchId, batchNumber, batchSize } = scope;
  return { workspaceId, purpose: 'meeting-transcript-request',
    recordId: JSON.stringify([sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, requestPlanSha256, identityBatchId,
      batchId, batchNumber, batchSize, pin.id, ...Object.values(coordinates(row))]) };
}

const positiveOrdinal = value => Number.isSafeInteger(value) && value > 0;
const optionalOrdinal = value => value === null || positiveOrdinal(value);
const optionalText = value => value === null || typeof value === 'string';
const validDigest = value => typeof value === 'string' && value.length === 64 && hexSha256.test(value);

function matchesOutcome({ status, outcome, text, sourceError, chunkOrdinal }) {
  const validResult = typeof text === 'string' && text.length <= 50_000 && text === text.trim();
  switch (outcome) {
    case 'archived': return status === 'complete' && validResult && text.length > 0 && sourceError === null && positiveOrdinal(chunkOrdinal);
    case 'confirmed_empty': return status === 'complete' && text === '' && sourceError === null && chunkOrdinal === null;
    case 'confirmed_unarchived': return status === 'complete' && validResult && text.length > 0 && sourceError === null && chunkOrdinal === null;
    case 'interrupted': return ['processing', 'interrupted'].includes(status) && text === null && sourceError === null && chunkOrdinal === null;
    case 'failed': return status === 'failed' && text === null && Boolean(sourceError?.trim()) && !sourceError.includes('\0') && chunkOrdinal === null;
    default: return false;
  }
}

function requestFields(data) {
  const { sessionId, sourceSequence, audioHash, sourceProvider, sourceStatus, text, sourceError, collection,
    outcome, sessionOrdinal, chunkOrdinal, linkedSessionOrdinal, linkedEventOrdinal, linkedChunkOrdinal } = data;
  const { kind: sourceKind, cacheSha256, collectionId: attestationId } = collection ?? {};
  const status = legacyMeetingRequestStates.includes(sourceStatus) ? sourceStatus : 'unknown';
  const sequence = /^(?:0|[1-9][0-9]{0,3}|10000)$/.test(sourceSequence) && sourceSequence === String(Number(sourceSequence)) ? Number(sourceSequence) : null;
  const originValid = validDigest(cacheSha256)
    && (sourceKind === 'operations_marker' ? attestationId === null
      : sourceKind === 'collection_attested' && typeof attestationId === 'string' && attestationId === attestationId.trim() && collectionId.test(attestationId));
  if (!originValid || typeof sessionId !== 'string' || typeof sourceSequence !== 'string'
    || typeof audioHash !== 'string' || typeof sourceProvider !== 'string' || typeof sourceStatus !== 'string'
    || !optionalText(text) || !optionalText(sourceError) || !optionalOrdinal(sessionOrdinal) || !optionalOrdinal(chunkOrdinal)
    || status !== data.status || sequence !== data.sequence || data.retry !== 'paused') throw mismatch();
  const linked = [linkedSessionOrdinal, linkedEventOrdinal, linkedChunkOrdinal];
  if (outcome === 'requires_reconciliation') {
    if (linked.some(value => value !== null)) throw mismatch();
  } else if (sourceKind !== 'operations_marker' || sequence === null || !validDigest(audioHash) || !legacyMeetingAudioProviders.includes(sourceProvider)
    || !positiveOrdinal(linkedSessionOrdinal) || !positiveOrdinal(linkedEventOrdinal) || linkedSessionOrdinal !== sessionOrdinal
    || linkedChunkOrdinal !== chunkOrdinal || !matchesOutcome(data)) throw mismatch();
  return { sourceKind, status, outcome, sequence, sessionOrdinal: linkedSessionOrdinal?.toString() ?? null,
    eventOrdinal: linkedEventOrdinal?.toString() ?? null, chunkOrdinal: linkedChunkOrdinal?.toString() ?? null, retryPaused: true };
}

function prepareRequests(requests, scope, digest) {
  if (!Array.isArray(requests) || !requests.length || requests.length > scope.batchSize) throw mismatch();
  const { workspaceId, sourceManifestSha256, batchSize, batchNumber } = scope;
  const offset = (batchNumber - 1) * batchSize;
  return requests.map((data, index) => {
    const batchPosition = index + 1;
    const ordinal = offset + batchPosition;
    if (data?.ordinal !== ordinal) throw mismatch();
    const fields = requestFields(data);
    const requestDigest = digest(['follow-leadz.crm.meeting-transcript-request-index', version, workspaceId, sourceManifestSha256,
      data.sessionId, data.sourceSequence]);
    return { data, row: { ordinal: String(ordinal), batchPosition, requestDigest, ...fields } };
  });
}

function pageParameters(scope, pin) {
  const { workspaceId, sourceManifestSha256, eventsPlanSha256, transcriptPlanSha256, requestPlanSha256, batchSize, identityBatchId, batchId, batchNumber } = scope;
  return [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(eventsPlanSha256, 'hex'), Buffer.from(transcriptPlanSha256, 'hex'),
    Buffer.from(requestPlanSha256, 'hex'), batchSize, identityBatchId, pin.id, batchId, batchNumber];
}

async function readRows(tx, scope, pin) {
  const { rows } = await tx.query(`SELECT request_ordinal::text AS ordinal, batch_position AS "batchPosition",
    pg_catalog.encode(request_digest,'hex') AS "requestDigest", source_kind AS "sourceKind", original_status AS status, outcome, sequence,
    session_ordinal::text AS "sessionOrdinal", event_ordinal::text AS "eventOrdinal", chunk_ordinal::text AS "chunkOrdinal", retry_paused AS "retryPaused",
    envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce,'hex') AS nonce,
    pg_catalog.encode(tag,'hex') AS tag, pg_catalog.encode(ciphertext,'hex') AS ciphertext
    FROM crm.meeting_transcript_requests WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND events_plan_sha256=$3
      AND transcript_plan_sha256=$4 AND request_plan_sha256=$5 AND batch_size=$6 AND identity_batch_id=$7 AND identity_key_id=$8
      AND batch_id=$9 AND batch_number=$10 ORDER BY batch_position`, pageParameters(scope, pin));
  return rows;
}

async function readSnapshot(tx, scope, pin) {
  const { workspaceId, batchId, requestPlanSha256, batchNumber } = scope;
  const { rows: [saved] } = await tx.query(`SELECT record_count FROM crm.import_batches
    WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
  [workspaceId, batchId, domain, Buffer.from(requestPlanSha256, 'hex'), version, batchNumber]);
  const rows = await readRows(tx, scope, pin);
  if (!rows.length || saved?.record_count !== rows.length) throw mismatch();
  return rows;
}

async function writeRows(tx, scope, pin, archives, sealed) {
  await archives.assertUnchanged(tx);
  await ensureMeetingTranscriptImportSource(tx, scope, pin);
  const { rowCount } = await tx.query(`INSERT INTO crm.meeting_transcript_requests (workspace_id, source_manifest_sha256, events_plan_sha256,
    transcript_plan_sha256, request_plan_sha256, batch_size, identity_batch_id, identity_key_id, batch_id, batch_number,
    request_ordinal, batch_position, request_digest, source_kind, original_status, outcome, sequence, session_ordinal, event_ordinal, chunk_ordinal, retry_paused,
    envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,ordinal,"batchPosition",pg_catalog.decode("requestDigest",'hex'),"sourceKind",status,outcome,sequence,
      "sessionOrdinal","eventOrdinal","chunkOrdinal","retryPaused",version,"keyId",
      pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($11::jsonb) AS data (ordinal bigint, "batchPosition" integer, "requestDigest" text,
      "sourceKind" text, status text, outcome text, sequence integer, "sessionOrdinal" bigint, "eventOrdinal" bigint, "chunkOrdinal" bigint,
      "retryPaused" boolean, version smallint, "keyId" text, nonce text, tag text, ciphertext text)`,
  [...pageParameters(scope, pin), JSON.stringify(sealed)]);
  if (!isDeepStrictEqual(await readRows(tx, scope, pin), sealed)) throw mismatch();
  return rowCount;
}

/** Store the provider cache as paused evidence without submitting or retrying any request. */
export function createMeetingTranscriptRequestRepository({ pool, keyProvider }) {
  const transcripts = createMeetingTranscriptRepository({ pool, keyProvider });
  const withIdentity = (scope, allowNew, operation) => withMeetingTranscriptImportIdentity(pool, keyProvider, scope, allowNew, operation);

  function references(scope, entries) {
    const links = entries.filter(({ row }) => row.sessionOrdinal !== null).map(({ data }) => ({
      sessionId: data.sessionId, sessionOrdinal: data.linkedSessionOrdinal, eventOrdinal: data.linkedEventOrdinal,
      chunkOrdinal: data.linkedChunkOrdinal, sequence: data.sequence, provider: data.sourceProvider, text: data.text
    }));
    return links.length ? transcripts.verifyAudioRequestArchives(scope, links) : noReferences;
  }

  async function readVerified(scope, { pin, digest }) {
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readSnapshot(tx, scope, pin));
    const requests = await withBatchRecordEncryption(keyProvider, async encryption => {
      const data = [];
      for (const row of rows) data.push(await openImportRecord(encryption, context(scope, pin, row), row));
      return data;
    });
    const entries = prepareRequests(requests, scope, digest);
    if (!isDeepStrictEqual(rows.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
    const archives = await references(scope, entries);
    await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
      await archives.assertUnchanged(tx);
      await assertMeetingTranscriptImportSource(tx, scope, pin);
      if (!isDeepStrictEqual(await readSnapshot(tx, scope, pin), rows)) throw mismatch();
    });
    return requests;
  }

  async function importPage(chosen, { sourceManifestSha256, records: requests }) {
  const scope = meetingRequestPosition({ ...chosen, sourceManifestSha256 });
  return withIdentity(scope, true, async identity => {
    const entries = prepareRequests(requests, scope, identity.digest);
    const archives = await references(scope, entries);
    const sealed = await withBatchRecordEncryption(keyProvider, async encryption => {
      const rows = [];
      for (const { row, data } of entries) rows.push({ ...row, ...await sealImportRecord(encryption, context(scope, identity.pin, row), data) });
      return rows;
    });
    let saved;
    try {
      saved = await applyImportBatch(pool, scope.workspaceId, meetingRequestCheckpoint(scope, entries.length),
        tx => writeRows(tx, scope, identity.pin, archives, sealed));
    } catch (error) {
      if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
      throw error;
    }
    if (saved.replayed && !isDeepStrictEqual(await readVerified(scope, identity), requests)) throw mismatch();
    return saved;
  });
  }

  return {
    async readBatch(selection) {
      const scope = meetingRequestPosition(selection);
      const requests = await withIdentity(scope, false, identity => readVerified(scope, identity));
      return requests.map(request => ({ ...request, retryPaused: true }));
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection, type: 'request' };
      return importPage(chosen, await readLegacyPrivateMeetingTranscriptBatch(directory, inventory, chosen, custody));
    },
    async importPreparedBatch(source, selection) {
      const chosen = { ...selection, type: 'request' };
      return importPage(chosen, readPreparedLegacyMeetingBatch(source, chosen));
    }
  };
}
