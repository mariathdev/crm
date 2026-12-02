import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { calendarEventsPosition, createCalendarEventRepository } from '../calendar/events.js';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { isLegacyActorId, matchesImportedActivity } from '../import/memberships.js';
import { legacyCalendarEventsPlanSha256, legacyCalendarPlanSha256 } from '../legacy/calendars.js';
import { legacyMeetingSessionStates, legacyMeetingTranscriptMaxBatch, legacyMeetingTranscriptPlanSha256,
  readLegacyPrivateMeetingTranscriptBatch, readPreparedLegacyMeetingBatch } from '../legacy/meeting-transcripts.js';
import { legacyId, legacyUtcMillis } from '../legacy/snapshot.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption, withPinnedImportKey } from '../core/record-encryption.js';

const version = 1;
const domains = new Map([['session', 'sessoes-transcricao'], ['chunk', 'trechos-transcricao']]);
const identityPurpose = 'meeting-transcript-identity';
const emptyReferences = { items: new Map(), async assertUnchanged() {} };
const archiveBytes = 8 * 1024 * 1024;
const chunkPageBytes = 3 * 1024 * 1024;

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de transcrições.'), { code: 'IMPORT_MEETING_TRANSCRIPTS_MISMATCH' });
}

export function meetingTranscriptPosition({ workspaceId, sourceManifestSha256, transcriptPlanSha256, type,
  batchSize = 16, batchNumber, calendarBatchSize = 100 } = {}) {
  if (!isPostgresWorkspaceId(workspaceId) || !domains.has(type) || !Number.isInteger(batchSize)
    || batchSize < 1 || batchSize > legacyMeetingTranscriptMaxBatch || !Number.isInteger(calendarBatchSize)
    || calendarBatchSize < 1 || calendarBatchSize > 100 || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || typeof sourceManifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sourceManifestSha256)) {
    throw new TypeError('Informe a empresa e a página do plano aceito de transcrições.');
  }
  const calendarPlanSha256 = legacyCalendarPlanSha256(sourceManifestSha256, calendarBatchSize);
  const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendarPlanSha256);
  if (legacyMeetingTranscriptPlanSha256(sourceManifestSha256, eventsPlanSha256, batchSize) !== transcriptPlanSha256) throw mismatch();
  const calendarSelection = calendarEventsPosition({
    workspaceId, sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, batchSize: calendarBatchSize, batchNumber: 1
  });
  const batchId = deterministicImportBatchId(['follow-leadz.crm.meeting-transcript-batch',
    version, workspaceId, transcriptPlanSha256, type, batchNumber]);
  return { workspaceId, sourceManifestSha256, eventsPlanSha256, transcriptPlanSha256, type, batchSize, batchNumber, calendarBatchSize,
    batchId, calendarSelection, identityBatchId: calendarSelection.identityBatchId };
}

export function meetingTranscriptCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain: domains.get(scope.type), manifestSha256: scope.transcriptPlanSha256,
    batchNumber: scope.batchNumber, transformVersion: version, expectedCount };
}

function coordinates({ ordinal, batchPosition, idDigest, sessionKeyDigest, eventOrdinal, authorId, linkedLeadId,
  status, sessionOrdinal, sequence, effectsPaused }) {
  return { ordinal, batchPosition, idDigest, sessionKeyDigest, eventOrdinal, authorId, linkedLeadId, status, sessionOrdinal, sequence, effectsPaused };
}

function context(scope, pin, row) {
  const { workspaceId, sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, identityBatchId, type, batchId, batchNumber, batchSize } = scope;
  return { workspaceId, purpose: 'meeting-transcript-' + type,
    recordId: JSON.stringify([sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, identityBatchId, batchId, batchNumber, batchSize, pin.id,
      ...Object.values(coordinates(row))]) };
}

const optionalOrdinal = value => value === null || (Number.isSafeInteger(value) && value > 0);

function canonicalTime(value) {
  try { return new Date(legacyUtcMillis(value)).toISOString(); }
  catch { return null; }
}

function sessionFields(data, parents, identityDigest) {
  const { id, eventId, eventOrdinal, author, createdBy, sessionKey, lead, leadId, linkedLeadId, sourceStatus } = data;
  const authorId = ['active', 'inactive'].includes(author) ? createdBy : null;
  const parent = parents.get(eventOrdinal);
  const status = legacyMeetingSessionStates.includes(sourceStatus) ? sourceStatus : 'unknown';
  if (typeof id !== 'string' || !id || id.includes('\0') || typeof eventId !== 'string'
    || !optionalOrdinal(eventOrdinal) || (eventOrdinal !== null && parent?.id !== eventId)
    || !['active', 'inactive', 'outside_scope', 'absent'].includes(author) || ((author === 'absent') !== (createdBy === null))
    || (['active', 'inactive'].includes(author) && !isLegacyActorId(authorId))
    || (sessionKey !== null && typeof sessionKey !== 'string')
    || !['verified', 'requires_reconciliation', 'unavailable', 'absent'].includes(lead)
    || (lead === 'verified' ? (linkedLeadId === null || linkedLeadId !== leadId || parent?.linkedLeadId !== linkedLeadId) : linkedLeadId !== null)
    || status !== data.status || canonicalTime(data.sourceCreatedAt) !== data.createdAt || canonicalTime(data.sourceCompletedAt) !== data.completedAt) {
    throw mismatch();
  }
  return { idDigest: identityDigest('id', id), sessionKeyDigest: sessionKey === null ? null : identityDigest('key', sessionKey),
    eventOrdinal: eventOrdinal === null ? null : String(eventOrdinal), authorId, linkedLeadId, status, sessionOrdinal: null, sequence: null };
}

function chunkFields(data, parents) {
  const { sessionOrdinal, transcriptId, sourceSequence } = data;
  const sequence = /^(?:0|[1-9][0-9]{0,3})$/.test(sourceSequence) && Number(sourceSequence) <= 5000 ? Number(sourceSequence) : null;
  if (typeof transcriptId !== 'string' || typeof sourceSequence !== 'string' || !optionalOrdinal(sessionOrdinal)
    || (sessionOrdinal !== null && parents.get(sessionOrdinal)?.id !== transcriptId) || sequence !== data.sequence
    || canonicalTime(data.sourceStartedAt) !== data.startedAt || canonicalTime(data.sourceEndedAt) !== data.endedAt) throw mismatch();
  return { idDigest: null, sessionKeyDigest: null, eventOrdinal: null, authorId: null, linkedLeadId: null, status: null,
    sessionOrdinal: sessionOrdinal === null ? null : String(sessionOrdinal), sequence };
}

function meetingDigest({ workspaceId, sourceManifestSha256 }, digest, kind, value) {
  return digest(['follow-leadz.crm.meeting-transcript-identity', version, workspaceId, sourceManifestSha256, kind, value]);
}

function prepareRecords(records, scope, parents, digest, ordinals) {
  if (!Array.isArray(records) || !records.length || records.length > scope.batchSize) throw mismatch();
  const { type, batchSize, batchNumber } = scope;
  const offset = (batchNumber - 1) * batchSize;
  const identityDigest = (kind, value) => meetingDigest(scope, digest, kind, value);
  return records.map((data, index) => {
    const ordinal = ordinals ? ordinals[index] : offset + index + 1;
    const batchPosition = ordinal - offset;
    if (data?.ordinal !== ordinal || batchPosition < 1 || batchPosition > batchSize) throw mismatch();
    const fields = type === 'session' ? sessionFields(data, parents, identityDigest) : chunkFields(data, parents);
    return { data, row: { ordinal: String(ordinal), batchPosition, ...fields, effectsPaused: true } };
  });
}

function sourceParameters({ workspaceId, sourceManifestSha256, eventsPlanSha256, transcriptPlanSha256, batchSize, identityBatchId }) {
  return [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(eventsPlanSha256, 'hex'),
    Buffer.from(transcriptPlanSha256, 'hex'), batchSize, identityBatchId];
}

function scopedPin(pin, { eventsPlanSha256, transcriptPlanSha256, batchSize, calendarBatchSize, calendarSelection, identityBatchId }) {
  return { ...pin, eventsPlanSha256, transcriptPlanSha256, batchSize, calendarBatchSize, calendarPlanSha256: calendarSelection.calendarPlanSha256, identityBatchId };
}

async function readPin(tx, scope) {
  const { rows: [pin] } = await tx.query(`SELECT identity_key_id AS id, pg_catalog.encode(verification_tag,'hex') AS "verificationTag",
    pg_catalog.encode(events_plan_sha256,'hex') AS "eventsPlanSha256", pg_catalog.encode(transcript_plan_sha256,'hex') AS "transcriptPlanSha256",
    batch_size AS "batchSize", calendar_batch_size AS "calendarBatchSize",
    pg_catalog.encode(calendar_plan_sha256,'hex') AS "calendarPlanSha256", identity_batch_id::text AS "identityBatchId"
    FROM crm.meeting_transcript_import_sources WHERE workspace_id=$1 AND source_manifest_sha256=$2`, sourceParameters(scope).slice(0, 2));
  return pin ?? null;
}

function withStoredTranscriptIdentity(keyProvider, scope, stored, allowNew, operation) {
  if (stored ? !isDeepStrictEqual(stored, scopedPin({ id: stored.id, verificationTag: stored.verificationTag }, scope)) : !allowNew) throw mismatch();
  const { workspaceId, sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, identityBatchId } = scope;
  return withPinnedImportKey(keyProvider, { workspaceId, purpose: identityPurpose }, stored,
    ['follow-leadz.crm.meeting-transcript-key-pin', version, workspaceId, sourceManifestSha256, transcriptPlanSha256, eventsPlanSha256, identityBatchId],
    operation);
}

export async function withMeetingTranscriptImportIdentity(pool, keyProvider, scope, allowNew, operation) {
  const stored = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readPin(tx, scope));
  return withStoredTranscriptIdentity(keyProvider, scope, stored, allowNew, operation);
}

export async function assertMeetingTranscriptImportSource(tx, scope, pin) {
  if (!isDeepStrictEqual(await readPin(tx, scope), scopedPin(pin, scope))) throw mismatch();
}

export async function ensureMeetingTranscriptImportSource(tx, scope, pin) {
  await tx.query(`INSERT INTO crm.meeting_transcript_import_sources (workspace_id, source_manifest_sha256, events_plan_sha256,
    transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id, verification_tag, calendar_batch_size, calendar_plan_sha256)
    VALUES ($1,$2,$3,$4,$5,$6,$7,pg_catalog.decode($8,'hex'),$9,$10) ON CONFLICT (workspace_id,source_manifest_sha256) DO NOTHING`,
  [...sourceParameters(scope), pin.id, pin.verificationTag, scope.calendarBatchSize, Buffer.from(scope.calendarSelection.calendarPlanSha256, 'hex')]);
  await assertMeetingTranscriptImportSource(tx, scope, pin);
}

const pageFilter = `FROM crm.meeting_transcript_records WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND events_plan_sha256=$3
  AND transcript_plan_sha256=$4 AND batch_size=$5 AND identity_batch_id=$6 AND identity_key_id=$7
  AND record_type=$8 AND batch_id=$9 AND batch_number=$10`;
const pageParameters = (scope, pin) => [...sourceParameters(scope), pin.id, scope.type, scope.batchId, scope.batchNumber];

async function readRows(tx, scope, pin, ordinals) {
  const filter = ordinals ? 'AND record_ordinal=ANY($11::bigint[])' : '';
  const parameters = pageParameters(scope, pin);
  if (ordinals) parameters.push(ordinals);
  const { rows } = await tx.query(`SELECT record_ordinal::text AS ordinal, batch_position AS "batchPosition",
    pg_catalog.encode(session_id_digest,'hex') AS "idDigest", pg_catalog.encode(session_key_digest,'hex') AS "sessionKeyDigest",
    event_ordinal::text AS "eventOrdinal", author_user_id AS "authorId", contact_id::text AS "linkedLeadId", original_status AS status,
    session_ordinal::text AS "sessionOrdinal", sequence, effects_paused AS "effectsPaused",
    envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce,'hex') AS nonce,
    pg_catalog.encode(tag,'hex') AS tag, pg_catalog.encode(ciphertext,'hex') AS ciphertext
    ${pageFilter} ${filter} ORDER BY batch_position`, parameters);
  return rows;
}

async function readSnapshot(tx, scope, pin, ordinals) {
  const { batchId, workspaceId, transcriptPlanSha256, batchNumber, type } = scope;
  const { rows: [saved] } = await tx.query(`SELECT record_count FROM crm.import_batches
    WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
  [workspaceId, batchId, domains.get(type), Buffer.from(transcriptPlanSha256, 'hex'), version, batchNumber]);
  const rows = await readRows(tx, scope, pin, ordinals);
  let count = rows.length;
  if (ordinals) {
    if (count !== ordinals.length) throw mismatch();
    const { rows: [total] } = await tx.query(`SELECT count(*)::int AS count ${pageFilter}`, pageParameters(scope, pin));
    count = total.count;
  }
  if (!rows.length || saved?.record_count !== count) throw mismatch();
  return rows;
}

async function checkParents(tx, scope, parents, entries) {
  await parents.assertUnchanged(tx);
  const authors = entries.filter(({ row }) => row.authorId !== null).map(({ row, data }) => [row.authorId, data.author === 'active']);
  if (authors.length && !await matchesImportedActivity(tx, scope, authors)) throw mismatch();
}

async function writeRows(tx, scope, pin, parents, entries, sealed) {
  await checkParents(tx, scope, parents, entries);
  await ensureMeetingTranscriptImportSource(tx, scope, pin);
  const { rowCount } = await tx.query(`INSERT INTO crm.meeting_transcript_records (workspace_id, source_manifest_sha256,
    events_plan_sha256, transcript_plan_sha256, batch_size, identity_batch_id, identity_key_id, record_type, batch_id, batch_number,
    record_ordinal, batch_position, session_id_digest, session_key_digest, event_ordinal, author_user_id, contact_id, original_status,
    session_ordinal, sequence, effects_paused, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,ordinal,"batchPosition",pg_catalog.decode("idDigest",'hex'),pg_catalog.decode("sessionKeyDigest",'hex'),
      "eventOrdinal","authorId","linkedLeadId",status,"sessionOrdinal",sequence,"effectsPaused",version,"keyId",
      pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($11::jsonb) AS data (ordinal bigint, "batchPosition" integer, "idDigest" text, "sessionKeyDigest" text,
      "eventOrdinal" bigint, "authorId" text, "linkedLeadId" bigint, status text, "sessionOrdinal" bigint, sequence integer, "effectsPaused" boolean,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text)`, [...pageParameters(scope, pin), JSON.stringify(sealed)]);
  if (!isDeepStrictEqual(await readRows(tx, scope, pin), sealed)) throw mismatch();
  return rowCount;
}

function archiveFilters({ id = null, eventId = null, leadId = null, after = null }) {
  const valid = value => typeof value === 'string' && value.length > 0 && value.length <= 1024
    && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
  let lead = null;
  if (leadId !== null) {
    try { lead = legacyId(leadId); }
    catch { throw new RequestError(400, 'Informe um lead válido.'); }
  }
  if ([id,eventId].some(value => value !== null && !valid(value))
    || (after !== null && (!id || !/^(?:0|[1-9]\d{0,3})$/.test(after) || Number(after) > 5000))) {
    throw new RequestError(400, 'Confira os filtros da transcrição.');
  }
  return { id, eventId, lead, after: after === null ? -1 : Number(after) };
}

function transcriptCard({ id, eventId, linkedLeadId, title, status, sourceProvider, createdBy, createdAt, completedAt }) {
  return { id, eventId, leadId: linkedLeadId, title, status, provider: sourceProvider, createdBy, createdAt, completedAt, archived: true };
}

const archiveBudgetError = () => new RequestError(409, 'O histórico excede o limite da consulta. Use os filtros disponíveis.');

async function archiveScope(tx, workspaceId) {
  const { rows } = await tx.query(`SELECT pg_catalog.encode(source_manifest_sha256,'hex') AS "sourceManifestSha256",
    pg_catalog.encode(transcript_plan_sha256,'hex') AS "transcriptPlanSha256",batch_size AS "batchSize",
    calendar_batch_size AS "calendarBatchSize"
    FROM crm.meeting_transcript_import_sources WHERE workspace_id=$1 LIMIT 2`, [workspaceId]);
  if (rows.length > 1) throw mismatch();
  return rows.length ? meetingTranscriptPosition({ workspaceId, ...rows[0], type: 'session', batchNumber: 1 }) : null;
}

async function checkArchiveCounts(tx, scope) {
  const { rows: [check] } = await tx.query(`SELECT EXISTS (
    SELECT 1 FROM crm.import_batches b
    LEFT JOIN crm.meeting_transcript_records r ON r.workspace_id=b.workspace_id AND r.batch_id=b.batch_id
    WHERE b.workspace_id=$1 AND b.manifest_sha256=$2 AND b.domain=ANY($3::text[]) AND b.transform_version=1
    GROUP BY b.batch_id,b.record_count HAVING count(r.record_ordinal)<>b.record_count
  ) AS incomplete`, [scope.workspaceId, Buffer.from(scope.transcriptPlanSha256, 'hex'), [...domains.values()]]);
  if (check.incomplete) throw mismatch();
}

async function readArchivePages(tx, scope, identity, rows, parents, keyProvider) {
  const pages = new Map(), { pin, digest } = identity;
  let bytes = 0;
  for (const row of rows) {
    bytes += row.bytes;
    if (bytes > archiveBytes) throw archiveBudgetError();
    if (!pages.has(row.batchNumber)) pages.set(row.batchNumber, []);
    pages.get(row.batchNumber).push(Number(row.ordinal));
  }
  const result = [];
  await withBatchRecordEncryption(keyProvider, async encryption => {
    for (const [batchNumber, ids] of pages) {
      const page = meetingTranscriptPosition({ ...scope, batchNumber });
      const ordinals = ids.sort((first, second) => first - second);
      const envelopes = await readSnapshot(tx, page, pin, ordinals);
      const records = [];
      for (const row of envelopes) records.push(await openImportRecord(encryption, context(page, pin, row), row));
      const entries = prepareRecords(records, page, parents, digest, ordinals);
      if (!isDeepStrictEqual(envelopes.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
      await checkParents(tx, page, emptyReferences, entries);
      result.push(...records);
    }
  });
  return result;
}

async function archiveChunkPage(tx, scope, pin, ordinal, after) {
  const { rows } = await tx.query(`SELECT record_ordinal::text AS ordinal,batch_number AS "batchNumber",
    sequence,pg_catalog.octet_length(ciphertext) AS bytes
    FROM crm.meeting_transcript_records WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND events_plan_sha256=$3
      AND transcript_plan_sha256=$4 AND batch_size=$5 AND identity_batch_id=$6 AND identity_key_id=$7
      AND record_type='chunk' AND session_ordinal=$8 AND sequence>$9 ORDER BY sequence LIMIT 129`,
  [...sourceParameters(scope), pin.id, ordinal, after]);
  const page = [];
  let bytes = 0;
  for (const row of rows) {
    if (page.length === 128 || (page.length && bytes + row.bytes > chunkPageBytes)) break;
    page.push(row);
    bytes += row.bytes;
  }
  return { page, bytes, nextAfter: page.length < rows.length ? page.at(-1).sequence : null };
}

async function hasUnplacedChunks(tx, scope, pin, ordinal) {
  const { rows: [result] } = await tx.query(`SELECT EXISTS (
    SELECT 1 FROM crm.meeting_transcript_records WHERE workspace_id=$1 AND source_manifest_sha256=$2
      AND events_plan_sha256=$3 AND transcript_plan_sha256=$4 AND batch_size=$5 AND identity_batch_id=$6 AND identity_key_id=$7
      AND record_type='chunk' AND session_ordinal=$8 AND sequence IS NULL
  ) AS unplaced`, [...sourceParameters(scope), pin.id, ordinal]);
  return result.unplaced;
}

/** Offline storage for paused and authenticated meeting archives. */
export function createMeetingTranscriptRepository({ pool, keyProvider }) {
  const calendar = createCalendarEventRepository({ pool, keyProvider });
  const withIdentity = (scope, allowNew, operation) => withMeetingTranscriptImportIdentity(pool, keyProvider, scope, allowNew, operation);

  async function referencedPages(scope, identity, ordinals, type) {
    const grouped = new Map();
    for (const ordinal of ordinals) {
      const batchNumber = Math.ceil(ordinal / scope.batchSize);
      if (!grouped.has(batchNumber)) grouped.set(batchNumber, []);
      grouped.get(batchNumber).push(ordinal);
    }
    const pages = [];
    for (const [batchNumber, ids] of grouped) pages.push(await authenticatePage(meetingTranscriptPosition({ ...scope, type, batchNumber }), identity, ids));
    return { pages, async assertUnchanged(tx) {
      for (const page of pages) await assertPageUnchanged(tx, page, identity.pin);
    } };
  }

  async function getReferences(scope, records, identity) {
    const field = scope.type === 'session' ? 'eventOrdinal' : 'sessionOrdinal';
    const ordinals = [...new Set(records.map(data => data[field]).filter(value => value !== null))].sort((first, second) => first - second);
    if (ordinals.some(ordinal => !optionalOrdinal(ordinal))) throw mismatch();
    if (!ordinals.length) return emptyReferences;
    if (scope.type === 'chunk') {
      const { pages, assertUnchanged } = await referencedPages(scope, identity, ordinals, 'session');
      const items = new Map(pages.flatMap(({ records: parents }) => parents.map(parent => [parent.ordinal, parent])));
      return { items, assertUnchanged };
    }
    const { events: items, assertUnchanged } = await calendar.verifyCalendarEventReferences(scope.calendarSelection, ordinals);
    return { items, assertUnchanged };
  }

  async function authenticatePage(scope, identity, ordinals) {
    const { pin, digest } = identity;
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readSnapshot(tx, scope, pin, ordinals));
    const records = await withBatchRecordEncryption(keyProvider, async encryption => {
      const data = [];
      for (const row of rows) data.push(await openImportRecord(encryption, context(scope, pin, row), row));
      return data;
    });
    const parents = await getReferences(scope, records, identity);
    const entries = prepareRecords(records, scope, parents.items, digest, ordinals);
    if (!isDeepStrictEqual(rows.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
    return { scope, rows, records, ordinals, parents, entries };
  }

  async function assertPageUnchanged(tx, { scope, rows, ordinals, parents, entries }, pin) {
    await checkParents(tx, scope, parents, entries);
    await assertMeetingTranscriptImportSource(tx, scope, pin);
    if (!isDeepStrictEqual(await readSnapshot(tx, scope, pin, ordinals), rows)) throw mismatch();
  }

  async function readVerified(scope, identity) {
    const page = await authenticatePage(scope, identity);
    await withWorkspaceTransaction(pool, scope.workspaceId, tx => assertPageUnchanged(tx, page, identity.pin));
    return page.records;
  }

  async function importPage(chosen, { sourceManifestSha256, records }) {
  const scope = meetingTranscriptPosition({ ...chosen, sourceManifestSha256 });
  return withIdentity(scope, true, async identity => {
    const parents = await getReferences(scope, records, identity);
    const entries = prepareRecords(records, scope, parents.items, identity.digest);
    const sealed = await withBatchRecordEncryption(keyProvider, async encryption => {
      const rows = [];
      for (const { row, data } of entries) rows.push({ ...row, ...await sealImportRecord(encryption, context(scope, identity.pin, row), data) });
      return rows;
    });
    let saved;
    try {
      saved = await applyImportBatch(pool, scope.workspaceId, meetingTranscriptCheckpoint(scope, entries.length),
        tx => writeRows(tx, scope, identity.pin, parents, entries, sealed));
    } catch (error) {
      if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
      throw error;
    }
    if (saved.replayed && !isDeepStrictEqual(await readVerified(scope, identity), records)) throw mismatch();
    return saved;
  });
  }

  async function transcriptChunkPage(tx, chunkScope, identity, session, after, work) {
    const { page, bytes, nextAfter } = await archiveChunkPage(tx, chunkScope, identity.pin, session.ordinal, after);
    if (work) {
      work.bytes -= bytes;
      work.records -= page.length;
      if (work.bytes < 0 || work.records < 0) throw archiveBudgetError();
    }
    const decoded = await readArchivePages(tx, chunkScope, identity, page, new Map([[session.ordinal, session]]), keyProvider);
    if (decoded.some(data => data.sequence === null || data.sequence <= after)) throw mismatch();
    const chunks = decoded.sort((a,b) => a.sequence - b.sequence)
      .map(({ sequence, text, sourceProvider, startedAt, endedAt }) => ({ sequence, text, provider: sourceProvider, startedAt, endedAt }));
    return { chunks, nextAfter };
  }

  async function readPortableTranscripts(tx, scope, identity, sessions, { exportMaximumBytes, checkAccess }) {
    const chunkScope = meetingTranscriptPosition({ ...scope, type:'chunk' });
    const results = [];
    const work = { bytes: 2 * archiveBytes, records: 8000 };
    let usedBytes = 0;
    for (const session of sessions) {
      const parts = [];
      let after = -1, textBytes = 0;
      for (;;) {
        await checkAccess();
        const { chunks, nextAfter } = await transcriptChunkPage(tx, chunkScope, identity, session, after, work);
        for (const { text } of chunks) {
          textBytes += Buffer.byteLength(JSON.stringify(text)) - 2 + (parts.length ? 4 : 0);
          if (usedBytes + textBytes > exportMaximumBytes) throw archiveBudgetError();
          parts.push(text);
        }
        if (nextAfter === null) break;
        if (nextAfter <= after) throw mismatch();
        after = nextAfter;
      }
      const incomplete = Boolean(session.chunkGaps?.length) || await hasUnplacedChunks(tx, chunkScope, identity.pin, session.ordinal);
      const transcript = { ...transcriptCard(session), text:parts.join('\n\n'), incomplete };
      usedBytes += Buffer.byteLength(JSON.stringify(transcript));
      if (usedBytes > exportMaximumBytes) throw archiveBudgetError();
      results.push(transcript);
    }
    return results;
  }

  async function readOnlineRecords(tx, scope, member, filters, canReadLead, identity, options) {
    const { complete, exportMaximumBytes } = options;
    const { pin, digest } = identity;
    let parents;
    if (filters.eventId) {
      parents = await calendar.readArchiveReferences(tx, scope.calendarSelection, member, { eventId: filters.eventId }, canReadLead);
      if (!parents.size) throw new RequestError(404, 'Compromisso indisponível para este acesso.');
    }
    const visibleCalendars = complete ? await calendar.visibleArchiveCalendarOrdinals(tx, scope.calendarSelection, member) : null;
    if (visibleCalendars?.length === 0) return [];
    const calendarPlan = visibleCalendars ? Buffer.from(scope.calendarSelection.calendarPlanSha256, 'hex') : null;
    const idDigest = filters.id ? Buffer.from(meetingDigest(scope, digest, 'id', filters.id), 'hex') : null;
    const { rows } = await tx.query(`SELECT record_ordinal::text AS ordinal,batch_number AS "batchNumber",
      event_ordinal::text AS "eventOrdinal",contact_id::text AS "linkedLeadId",pg_catalog.octet_length(ciphertext) AS bytes
      FROM crm.meeting_transcript_records transcript WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND events_plan_sha256=$3
        AND transcript_plan_sha256=$4 AND batch_size=$5 AND identity_batch_id=$6 AND identity_key_id=$7
        AND record_type='session' AND event_ordinal IS NOT NULL
        AND ($8::bytea IS NULL OR session_id_digest=$8)
        AND ($9::bigint IS NULL OR contact_id=$9) AND ($10::bigint[] IS NULL OR event_ordinal=ANY($10::bigint[]))
        AND ($11::bigint[] IS NULL OR EXISTS (
          SELECT 1 FROM crm.calendar_events event
          WHERE event.workspace_id=$1 AND event.source_manifest_sha256=$2 AND event.events_plan_sha256=$3
            AND event.calendar_plan_sha256=$12
            AND event.event_ordinal=transcript.event_ordinal AND event.calendar_ordinal=ANY($11::bigint[])
        ))
      ORDER BY record_ordinal LIMIT 801`, [...sourceParameters(scope), pin.id, idDigest, filters.lead,
      parents ? [...parents.keys()] : null, visibleCalendars, calendarPlan]);
    if (rows.length > 800) throw archiveBudgetError();
    if (!rows.length) return [];
    if (!parents) {
      const ordinals = [...new Set(rows.map(row => Number(row.eventOrdinal)))];
      parents = await calendar.readArchiveReferences(tx, scope.calendarSelection, member, { ordinals }, canReadLead);
    }
    const references = new Map([...parents].map(([ordinal, event]) => [ordinal, { id: event.id, linkedLeadId: event.leadId }]));
    const authorized = rows.filter(row => {
      const parent = references.get(Number(row.eventOrdinal));
      return parent && (row.linkedLeadId === null || row.linkedLeadId === parent.linkedLeadId);
    });
    if (!authorized.length) return [];
    await checkArchiveCounts(tx, scope);
    const sessions = (await readArchivePages(tx, scope, identity, authorized, references, keyProvider))
      .filter(data => data.author !== 'outside_scope' && ['verified','absent'].includes(data.lead));
    if (complete && sessions.length > 200) throw archiveBudgetError();
    if (!filters.id) {
      const ordered = sessions.sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.ordinal - a.ordinal);
      return exportMaximumBytes === undefined
        ? ordered.slice(0,200).map(data => ({ ...transcriptCard(data), text:'', truncated:true }))
        : readPortableTranscripts(tx,scope,identity,ordered,options);
    }
    if (!sessions.length) return [];
    if (sessions.length !== 1 || sessions[0].id !== filters.id) throw mismatch();
    const [session] = sessions;
    const chunkScope = meetingTranscriptPosition({ ...scope, type: 'chunk' });
    const { chunks, nextAfter } = await transcriptChunkPage(tx, chunkScope, identity, session, filters.after);
    const text = chunks.map(chunk => chunk.text).join('\n\n');
    const incomplete = Boolean(session.chunkGaps?.length) || await hasUnplacedChunks(tx, chunkScope, pin, session.ordinal);
    const transcript = { ...transcriptCard(session), chunks, text, characters: text.length, nextAfter, incomplete };
    if (Buffer.byteLength(JSON.stringify(transcript)) > 2 * archiveBytes) throw archiveBudgetError();
    return [transcript];
  }

  return {
    async readArchiveInTransaction(tx, workspaceId, member, input, canReadLead, options = {}) {
      const { complete, exportMaximumBytes, checkAccess } = options;
      const filters = archiveFilters(input);
      if (exportMaximumBytes !== undefined && (!complete || !filters.lead || filters.id
        || !Number.isSafeInteger(exportMaximumBytes) || exportMaximumBytes < 0 || typeof checkAccess !== 'function')) {
        throw new TypeError('Informe o contato e o limite da exportação da transcrição.');
      }
      if (filters.lead && !await canReadLead(filters.lead)) throw new RequestError(404, 'Lead indisponível para este acesso.');
      const scope = await archiveScope(tx, workspaceId);
      if (!scope) return [];
      const stored = await readPin(tx, scope);
      return withStoredTranscriptIdentity(keyProvider, scope, stored, false,
        identity => readOnlineRecords(tx, scope, member, filters, canReadLead, identity, options));
    },
    /** Check the archived or absent chunk and the exact capture session named by each request. */
    async verifyAudioRequestArchives(selection, links) {
      const scope = meetingTranscriptPosition({ ...selection, type: 'session' });
      if (!links.length || links.length > scope.batchSize || links.some(({ sessionOrdinal, chunkOrdinal }) =>
        !optionalOrdinal(sessionOrdinal) || sessionOrdinal === null || !optionalOrdinal(chunkOrdinal))) throw mismatch();
      return withIdentity(scope, false, async identity => {
        const chunkOrdinals = [...new Set(links.map(item => item.chunkOrdinal).filter(ordinal => ordinal !== null))].sort((a, b) => a - b);
        const chunks = new Map();
        const sessions = new Map();
        const chunkPages = await referencedPages(scope, identity, chunkOrdinals, 'chunk');
        for (const page of chunkPages.pages) {
          for (const chunk of page.records) {
            chunks.set(chunk.ordinal, chunk);
            sessions.set(chunk.sessionOrdinal, page.parents.items.get(chunk.sessionOrdinal));
          }
        }
        const sessionOrdinals = [...new Set(links.map(item => item.sessionOrdinal).filter(ordinal => !sessions.get(ordinal)))].sort((a, b) => a - b);
        const sessionPages = await referencedPages(scope, identity, sessionOrdinals, 'session');
        for (const page of sessionPages.pages) for (const session of page.records) sessions.set(session.ordinal, session);
        const absentChunks = [];
        for (const link of links) {
          const session = sessions.get(link.sessionOrdinal);
          if (!session || session.origin !== 'capture' || session.author === 'outside_scope' || session.id !== link.sessionId
            || session.eventOrdinal === null || session.eventOrdinal !== link.eventOrdinal) throw mismatch();
          if (link.chunkOrdinal === null) {
            absentChunks.push({ session_ordinal: link.sessionOrdinal, sequence: link.sequence });
            continue;
          }
          const chunk = chunks.get(link.chunkOrdinal);
          if (!chunk || chunk.sessionOrdinal !== session.ordinal || chunk.transcriptId !== session.id || chunk.sequence !== link.sequence
            || chunk.sourceProvider !== link.provider || chunk.text !== link.text) throw mismatch();
        }
        return { async assertUnchanged(tx) {
          await sessionPages.assertUnchanged(tx);
          await chunkPages.assertUnchanged(tx);
          if (absentChunks.length) {
            const { rowCount } = await tx.query(`SELECT 1 FROM crm.meeting_transcript_records r
              JOIN pg_catalog.jsonb_to_recordset($3::jsonb) AS p(session_ordinal bigint, sequence integer)
                ON r.session_ordinal=p.session_ordinal AND r.sequence=p.sequence
              WHERE r.workspace_id=$1 AND r.source_manifest_sha256=$2 AND r.record_type='chunk' LIMIT 1`,
            [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'), JSON.stringify(absentChunks)]);
            if (rowCount) throw mismatch();
          }
        } };
      });
    },
    /** Provide minimal callback proof from the selected chunks and their authenticated parents. */
    async verifyCallbackArchives(selection, ordinals) {
      const scope = meetingTranscriptPosition({ ...selection, type: 'chunk' });
      const requested = [...new Set(ordinals)].sort((first, second) => first - second);
      if (!requested.length || requested.length > scope.batchSize || requested.some(ordinal => !optionalOrdinal(ordinal) || ordinal === null)) {
        throw mismatch();
      }
      return withIdentity(scope, false, async identity => {
        const { pages, assertUnchanged } = await referencedPages(scope, identity, requested, 'chunk');
        const items = new Map();
        const sessions = new Set();
        for (const page of pages) {
          for (const chunk of page.records) {
            const session = page.parents.items.get(chunk.sessionOrdinal);
            if (!session || session.origin !== 'callback' || session.status !== 'complete' || session.author !== 'absent'
              || session.eventOrdinal === null || chunk.sequence !== 0 || chunk.sourceStartedAt !== null || chunk.sourceEndedAt !== null
              || chunk.sourceProvider !== session.sourceProvider || typeof chunk.text !== 'string' || !chunk.text.trim()
              || /[\x00\x08\x0b\x0c\x0e-\x1f\x7f]/.test(chunk.text)) throw mismatch();
            const { ordinal: sessionOrdinal, id: transcriptId, eventId, eventOrdinal, sessionKey, createdAt, completedAt } = session;
            items.set(chunk.ordinal, { sessionOrdinal, transcriptId, eventId, eventOrdinal, sessionKey, createdAt, completedAt });
            sessions.add(String(sessionOrdinal));
          }
        }
        return { items, async assertUnchanged(tx) {
          await assertUnchanged(tx);
          const { rows } = await tx.query(`SELECT count(*)::int AS count FROM crm.meeting_transcript_records
            WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND record_type='chunk' AND session_ordinal=ANY($3::bigint[])
            GROUP BY session_ordinal`, [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'), [...sessions]]);
          if (rows.length !== sessions.size || rows.some(row => row.count !== 1)) throw mismatch();
        } };
      });
    },
    async readBatch(selection) {
      const scope = meetingTranscriptPosition(selection);
      const records = await withIdentity(scope, false, identity => readVerified(scope, identity));
      return records.map(record => ({ ...record, effectsPaused: true }));
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection };
      return importPage(chosen, await readLegacyPrivateMeetingTranscriptBatch(directory, inventory, chosen, custody));
    },
    async importPreparedBatch(source, selection) {
      const chosen = { ...selection };
      return importPage(chosen, readPreparedLegacyMeetingBatch(source, chosen));
    }
  };
}
