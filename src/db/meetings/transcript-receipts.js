import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { legacyMeetingReceiptPlanSha256, readLegacyPrivateMeetingTranscriptBatch, readPreparedLegacyMeetingBatch } from '../legacy/meeting-transcripts.js';
import { legacyUtcMillis } from '../legacy/snapshot.js';
import { assertMeetingTranscriptImportSource, createMeetingTranscriptRepository, ensureMeetingTranscriptImportSource,
  meetingTranscriptPosition, withMeetingTranscriptImportIdentity } from './transcripts.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'recibos-transcricao';
const version = 1;
const emptyReferences = { items: new Map(), async assertUnchanged() {} };

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de recibos de transcrição.'), { code: 'IMPORT_MEETING_RECEIPTS_MISMATCH' });
}

export function meetingReceiptPosition(selection) {
  const scope = meetingTranscriptPosition({ ...selection, type: 'session' });
  const { receiptPlanSha256 } = selection;
  if (legacyMeetingReceiptPlanSha256(scope.transcriptPlanSha256) !== receiptPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.meeting-transcript-receipt-batch',
    version, scope.workspaceId, receiptPlanSha256, scope.batchNumber]);
  return { ...scope, receiptPlanSha256, batchId };
}

export function meetingReceiptCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.receiptPlanSha256, batchNumber: scope.batchNumber,
    transformVersion: version, expectedCount };
}

function coordinates({ ordinal, batchPosition, receiptDigest, state, sessionOrdinal, eventOrdinal, chunkOrdinal, effectsPaused }) {
  return { ordinal, batchPosition, receiptDigest, state, sessionOrdinal, eventOrdinal, chunkOrdinal, effectsPaused };
}

function context(scope, pin, row) {
  const { workspaceId, sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, receiptPlanSha256, identityBatchId, batchId, batchNumber, batchSize } = scope;
  return { workspaceId, purpose: 'meeting-transcript-receipt',
    recordId: JSON.stringify([sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, receiptPlanSha256, identityBatchId,
      batchId, batchNumber, batchSize, pin.id, ...Object.values(coordinates(row))]) };
}

const positiveOrdinal = value => Number.isSafeInteger(value) && value > 0;

function canonicalTime(value) {
  try { return new Date(legacyUtcMillis(value)).toISOString(); }
  catch { return null; }
}

function matchedArchive(data, archive) {
  if (!archive || typeof data.eventKey !== 'string' || archive.transcriptId !== data.transcriptId
    || archive.sessionOrdinal !== data.sessionOrdinal || archive.sessionOrdinal !== data.linkedSessionOrdinal
    || archive.eventOrdinal !== data.linkedEventOrdinal || archive.sessionKey !== 'callback:' + data.eventKey
    || data.createdAt === null || archive.createdAt !== data.createdAt || archive.completedAt !== data.createdAt) return false;
  const prefix = archive.eventId + ':';
  const suffix = data.eventKey.slice(prefix.length);
  return data.eventKey.startsWith(prefix) && suffix.length > 0 && suffix.length <= 300 && suffix === suffix.trim();
}

function prepareReceipts(receipts, scope, archives, digest) {
  if (!Array.isArray(receipts) || !receipts.length || receipts.length > scope.batchSize) throw mismatch();
  const { workspaceId, sourceManifestSha256, batchSize, batchNumber } = scope;
  const offset = (batchNumber - 1) * batchSize;
  return receipts.map((data, index) => {
    const batchPosition = index + 1;
    const ordinal = offset + batchPosition;
    if (data?.ordinal !== ordinal) throw mismatch();
    const { eventKey, transcriptId, state, sessionOrdinal, linkedSessionOrdinal, linkedEventOrdinal, linkedChunkOrdinal } = data;
    const links = [linkedSessionOrdinal, linkedEventOrdinal, linkedChunkOrdinal];
    const correctLink = state === 'matched' ? links.every(positiveOrdinal) && matchedArchive(data, archives.get(linkedChunkOrdinal))
      : state === 'requires_reconciliation' && links.every(value => value === null);
    if (!correctLink || (eventKey !== null && typeof eventKey !== 'string') || (transcriptId !== null && typeof transcriptId !== 'string')
      || (sessionOrdinal !== null && !positiveOrdinal(sessionOrdinal)) || canonicalTime(data.sourceCreatedAt) !== data.createdAt) throw mismatch();
    const receiptDigest = digest(['follow-leadz.crm.meeting-transcript-receipt-index', version, workspaceId, sourceManifestSha256, eventKey]);
    return {
      data,
      row: { ordinal: String(ordinal), batchPosition, receiptDigest, state, sessionOrdinal: linkedSessionOrdinal?.toString() ?? null,
        eventOrdinal: linkedEventOrdinal?.toString() ?? null, chunkOrdinal: linkedChunkOrdinal?.toString() ?? null, effectsPaused: true }
    };
  });
}

function pageParameters(scope, pin) {
  const { workspaceId, sourceManifestSha256, eventsPlanSha256, transcriptPlanSha256, receiptPlanSha256, batchSize, identityBatchId, batchId, batchNumber } = scope;
  return [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(eventsPlanSha256, 'hex'), Buffer.from(transcriptPlanSha256, 'hex'),
    Buffer.from(receiptPlanSha256, 'hex'), batchSize, identityBatchId, pin.id, batchId, batchNumber];
}

async function readRows(tx, scope, pin) {
  const { rows } = await tx.query(`SELECT receipt_ordinal::text AS ordinal, batch_position AS "batchPosition",
    pg_catalog.encode(receipt_key_digest,'hex') AS "receiptDigest", state, session_ordinal::text AS "sessionOrdinal",
    event_ordinal::text AS "eventOrdinal", chunk_ordinal::text AS "chunkOrdinal", effects_paused AS "effectsPaused",
    envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce,'hex') AS nonce,
    pg_catalog.encode(tag,'hex') AS tag, pg_catalog.encode(ciphertext,'hex') AS ciphertext
    FROM crm.meeting_transcript_receipts WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND events_plan_sha256=$3
      AND transcript_plan_sha256=$4 AND receipt_plan_sha256=$5 AND batch_size=$6 AND identity_batch_id=$7 AND identity_key_id=$8
      AND batch_id=$9 AND batch_number=$10 ORDER BY batch_position`, pageParameters(scope, pin));
  return rows;
}

async function readSnapshot(tx, scope, pin) {
  const { workspaceId, batchId, receiptPlanSha256, batchNumber } = scope;
  const { rows: [saved] } = await tx.query(`SELECT record_count FROM crm.import_batches
    WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
  [workspaceId, batchId, domain, Buffer.from(receiptPlanSha256, 'hex'), version, batchNumber]);
  const rows = await readRows(tx, scope, pin);
  if (!rows.length || saved?.record_count !== rows.length) throw mismatch();
  return rows;
}

async function writeRows(tx, scope, pin, archives, sealed) {
  await archives.assertUnchanged(tx);
  await ensureMeetingTranscriptImportSource(tx, scope, pin);
  const { rowCount } = await tx.query(`INSERT INTO crm.meeting_transcript_receipts (workspace_id, source_manifest_sha256, events_plan_sha256,
    transcript_plan_sha256, receipt_plan_sha256, batch_size, identity_batch_id, identity_key_id, batch_id, batch_number,
    receipt_ordinal, batch_position, receipt_key_digest, state, session_ordinal, event_ordinal, chunk_ordinal, effects_paused,
    envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,ordinal,"batchPosition",pg_catalog.decode("receiptDigest",'hex'),state,"sessionOrdinal",
      "eventOrdinal","chunkOrdinal","effectsPaused",version,"keyId",pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($11::jsonb) AS data (ordinal bigint, "batchPosition" integer, "receiptDigest" text,
      state text, "sessionOrdinal" bigint, "eventOrdinal" bigint, "chunkOrdinal" bigint, "effectsPaused" boolean,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text)`, [...pageParameters(scope, pin), JSON.stringify(sealed)]);
  if (!isDeepStrictEqual(await readRows(tx, scope, pin), sealed)) throw mismatch();
  return rowCount;
}

/** Offline persistence for callback receipts. It only authenticates evidence and records the paused outcome. */
export function createMeetingTranscriptReceiptRepository({ pool, keyProvider }) {
  const transcripts = createMeetingTranscriptRepository({ pool, keyProvider });
  const withIdentity = (scope, allowNew, operation) => withMeetingTranscriptImportIdentity(pool, keyProvider, scope, allowNew, operation);

  function references(scope, receipts) {
    const ordinals = receipts.filter(receipt => receipt.state === 'matched').map(receipt => receipt.linkedChunkOrdinal);
    return ordinals.length ? transcripts.verifyCallbackArchives(scope, ordinals) : emptyReferences;
  }

  async function readVerified(scope, { pin, digest }) {
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readSnapshot(tx, scope, pin));
    const receipts = await withBatchRecordEncryption(keyProvider, async encryption => {
      const data = [];
      for (const row of rows) data.push(await openImportRecord(encryption, context(scope, pin, row), row));
      return data;
    });
    const archives = await references(scope, receipts);
    const entries = prepareReceipts(receipts, scope, archives.items, digest);
    if (!isDeepStrictEqual(rows.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
    await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
      await archives.assertUnchanged(tx);
      await assertMeetingTranscriptImportSource(tx, scope, pin);
      if (!isDeepStrictEqual(await readSnapshot(tx, scope, pin), rows)) throw mismatch();
    });
    return receipts;
  }

  async function importPage(chosen, { sourceManifestSha256, records: receipts }) {
  const scope = meetingReceiptPosition({ ...chosen, sourceManifestSha256 });
  const archives = await references(scope, receipts);
  return withIdentity(scope, true, async identity => {
    const entries = prepareReceipts(receipts, scope, archives.items, identity.digest);
    const sealed = await withBatchRecordEncryption(keyProvider, async encryption => {
      const rows = [];
      for (const { row, data } of entries) rows.push({ ...row, ...await sealImportRecord(encryption, context(scope, identity.pin, row), data) });
      return rows;
    });
    let saved;
    try {
      saved = await applyImportBatch(pool, scope.workspaceId, meetingReceiptCheckpoint(scope, entries.length),
        tx => writeRows(tx, scope, identity.pin, archives, sealed));
    } catch (error) {
      if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
      throw error;
    }
    if (saved.replayed && !isDeepStrictEqual(await readVerified(scope, identity), receipts)) throw mismatch();
    return saved;
  });
  }

  return {
    async readBatch(selection) {
      const scope = meetingReceiptPosition(selection);
      const receipts = await withIdentity(scope, false, identity => readVerified(scope, identity));
      return receipts.map(receipt => ({ ...receipt, effectsPaused: true }));
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection, type: 'receipt' };
      return importPage(chosen, await readLegacyPrivateMeetingTranscriptBatch(directory, inventory, chosen, custody));
    },
    async importPreparedBatch(source, selection) {
      const chosen = { ...selection, type: 'receipt' };
      return importPage(chosen, readPreparedLegacyMeetingBatch(source, chosen));
    }
  };
}
