import { createHash } from 'node:crypto';
import { legacyCalendarEventOrder, legacyCalendarEventsPlanSha256, legacyCalendarPlanSha256 } from './legacy-calendars.js';
import { inspectAcceptedLegacyMeetingSources, inspectAcceptedLegacyOperations } from './legacy-inventory.js';
import { hasOperationTable, isOperationsFile, legacyLeadReferenceIssue, legacyTrimCharactersSql, operationsVaultMarker,
  reconcileLegacyOperationScope, withLegacyOperationKey } from './legacy-operations-source.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

export const legacyMeetingSessionStates = Object.freeze(['recording', 'complete', 'failed']);
export const legacyMeetingTranscriptMaxBatch = 16;
export const legacyMeetingChunkOrder = 'transcript_id COLLATE BINARY, sequence';
const sessionOrder = 'created_at, id COLLATE BINARY';
const receiptOrder = 'r.created_at, r.event_key COLLATE BINARY';
const requestOrder = 'r.session_id COLLATE BINARY, r.sequence';
export const legacyMeetingRequestStates = Object.freeze(['processing', 'interrupted', 'complete', 'failed']);
export const legacyMeetingAudioProviders = Object.freeze(['openai', 'gemini']);
const requestFile = file => file === 'meeting-transcriptions.sqlite' || file.endsWith('/meeting-transcriptions.sqlite');
const openedMeetingSources = new WeakMap();

function invalid() {
  return Object.assign(new Error('A cópia contém estrutura ou contagens incompatíveis com o inventário de transcrições.'),
    { code: 'LEGACY_MEETING_TRANSCRIPTS_INVALID' });
}

function rows(database, sql) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.iterate();
}

function assertUnique(database, table, grouping, condition = '') {
  if (database.prepare(`SELECT 1 FROM ${table} ${condition} GROUP BY ${grouping} HAVING count(*) > 1 LIMIT 1`).get()) throw invalid();
}

function technicalId(value) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed() && !value.includes('\0');
}

function remember(index, id, value) {
  if (!technicalId(id) || index.has(id)) throw invalid();
  index.set(id, value);
}

function instant(raw, note, code, { optional = false } = {}) {
  if (optional && raw === null) return null;
  try { return new Date(legacyUtcMillis(raw)).toISOString(); }
  catch { note(code); return null; }
}

function originalSequence(raw, maximum, note) {
  if (typeof raw === 'bigint' && raw >= 0n && raw <= BigInt(maximum)) return Number(raw);
  note('sequence_invalid');
  return null;
}

function providerCategory(provider) {
  if (legacyMeetingAudioProviders.includes(provider)) return provider;
  return provider === '' ? 'unspecified' : 'other';
}

function readEvents(database, tables, members) {
  const events = new Map();
  if (!hasOperationTable(database, tables, 'op_events', invalid)) return events;
  const calendars = new Map();
  if (hasOperationTable(database, tables, 'op_calendars', invalid)) {
    for (const { id, owner_user_id: owner } of rows(database, 'SELECT id, owner_user_id FROM main.op_calendars')) {
      remember(calendars, id, members.has(owner));
    }
  }
  for (const row of rows(database, `SELECT id, calendar_id, owner_user_id, lead_id, created_at FROM main.op_events ORDER BY ${legacyCalendarEventOrder}`)) {
    const inScope = calendars.get(row.calendar_id) === true && members.has(row.owner_user_id);
    remember(events, row.id, { ordinal: events.size + 1, leadId: row.lead_id, createdAt: row.created_at, inScope });
  }
  return events;
}

function sessionLead(row, event, leads, note) {
  if (!event?.inScope) {
    return row.lead_id === null ? 'unavailable' : 'requires_reconciliation';
  }
  if (row.lead_id !== event.leadId) {
    note('session_lead_event_mismatch');
    return 'requires_reconciliation';
  }
  if (row.lead_id === null) return 'absent';
  if (typeof row.lead_id !== 'bigint' || row.lead_id < 1n) {
    note('session_lead_invalid');
    return 'requires_reconciliation';
  }
  let earliestCreation;
  try { earliestCreation = new Date(Math.min(legacyUtcMillis(event.createdAt), legacyUtcMillis(row.created_at))).toISOString(); }
  catch {
    note('session_lead_link_time_unknown');
    return 'requires_reconciliation';
  }
  const issue = legacyLeadReferenceIssue(leads, legacyId(row.lead_id), earliestCreation);
  if (issue) note(`session_lead_${issue}`);
  return issue ? 'requires_reconciliation' : 'verified';
}

function readSessions(database, hasSessions, events, members, leads, diagnose) {
  const index = new Map();
  if (!hasSessions) return index;
  assertUnique(database, 'main.op_transcripts', 'session_key COLLATE BINARY', 'WHERE session_key IS NOT NULL');
  const sql = `SELECT id, event_id, lead_id, status, provider, created_by, created_at, completed_at,
      CASE
        WHEN session_key IS NULL THEN 'capture'
        WHEN typeof(session_key) <> 'text' OR instr(session_key, char(0)) > 0
          OR session_key GLOB ('*[' || char(8,11,12,14) || '-' || char(31,127) || ']*') THEN 'unknown'
        WHEN substr(session_key, 1, length('callback:' || event_id || ':')) COLLATE BINARY = ('callback:' || event_id || ':')
          AND length(session_key) > length('callback:' || event_id || ':') THEN 'callback'
        WHEN substr(session_key, 1, length(event_id || ':')) COLLATE BINARY = (event_id || ':')
          AND length(session_key) > length(event_id || ':') THEN 'capture'
        ELSE 'unknown'
      END AS origin
    FROM main.op_transcripts ORDER BY ${sessionOrder}`;
  for (const row of rows(database, sql)) {
    const ordinal = index.size + 1;
    const note = code => diagnose(code, 'sessions', ordinal);
    const event = events.get(row.event_id);
    if (!event?.inScope) note('session_event_unavailable');
    const createdAt = instant(row.created_at, note, 'session_creation_invalid');
    const completedAt = instant(row.completed_at, note, 'session_completion_invalid', { optional: true });
    const status = legacyMeetingSessionStates.includes(row.status) ? row.status : 'unknown';
    if (status === 'unknown') note('session_state_unknown');
    if ((status === 'recording' && row.completed_at !== null)
      || (['complete', 'failed'].includes(status) && completedAt === null)
      || (createdAt && completedAt && Date.parse(completedAt) < Date.parse(createdAt))) note('session_state_time_mismatch');
    const author = row.created_by === null ? 'absent' : members.has(row.created_by) ? (members.get(row.created_by) ? 'active' : 'inactive') : 'outside_scope';
    if (author === 'outside_scope') note('session_author_outside_scope');
    if (row.origin === 'unknown') note('session_origin_unknown');
    remember(index, row.id, {
      record: { ordinal, eventOrdinal: event?.inScope ? event.ordinal : null, lead: sessionLead(row, event, leads, note),
        status, author, origin: row.origin, provider: providerCategory(row.provider), createdAt, completedAt, chunkGaps: [] },
      chunks: new Map(),
      chunkCount: 0,
      receiptCount: 0,
      matchedReceipts: 0
    });
  }
  return index;
}

function readChunks(database, hasChunks, sessions, diagnose) {
  if (!hasChunks) return [];
  assertUnique(database, 'main.op_transcript_chunks', 'transcript_id COLLATE BINARY, sequence');
  return Array.from(rows(database, `SELECT transcript_id, sequence, provider, started_at, ended_at,
      typeof(text) = 'text' AND length(CAST(trim(text, ${legacyTrimCharactersSql}) AS BLOB)) > 0
        AND instr(text, char(0)) = 0 AND text NOT GLOB ('*[' || char(8,11,12,14) || '-' || char(31,127) || ']*') AS has_text
    FROM main.op_transcript_chunks ORDER BY ${legacyMeetingChunkOrder}`), (row, index) => {
    const ordinal = index + 1;
    const note = code => diagnose(code, 'chunks', ordinal);
    const session = sessions.get(row.transcript_id);
    if (!session) note('chunk_session_missing');
    if (row.has_text !== 1n) note('chunk_content_invalid');
    const sequence = originalSequence(row.sequence, 5000, note);
    const startedAt = instant(row.started_at, note, 'chunk_start_invalid', { optional: true });
    const endedAt = instant(row.ended_at, note, 'chunk_end_invalid', { optional: true });
    if (startedAt && endedAt && Date.parse(endedAt) < Date.parse(startedAt)) note('chunk_interval_invalid');
    if (session) {
      session.chunkCount += 1;
      if (sequence !== null) session.chunks.set(sequence, {
        ordinal, validContent: row.has_text === 1n, untimed: row.started_at === null && row.ended_at === null
      });
    }
    return { ordinal, sessionOrdinal: session?.record.ordinal ?? null, sequence, provider: providerCategory(row.provider), startedAt, endedAt };
  });
}

function addGaps(sessions, diagnose) {
  for (const { record, chunks } of sessions.values()) {
    let next = 0;
    // Chunks are read in sequence order for each session, including when archived out of order.
    for (const sequence of chunks.keys()) {
      if (sequence > next) record.chunkGaps.push({ from: next, to: sequence - 1 });
      next = sequence + 1;
    }
    if (record.chunkGaps.length) diagnose('session_chunk_gaps', 'sessions', record.ordinal);
  }
}

function readReceipts(database, hasReceipts, hasSessions, hasChunks, sessions, diagnose) {
  if (hasReceipts) assertUnique(database, 'main.op_meeting_receipts', 'event_key COLLATE BINARY');
  const source = hasSessions ? 'LEFT JOIN main.op_transcripts t ON t.id COLLATE BINARY = r.transcript_id' : '';
  const suffix = 'substr(r.event_key, length(t.event_id) + 2)';
  // SQLite length counts code points. The legacy JavaScript limit counts UTF-16 units.
  const keyFits = `CASE WHEN length(${suffix}) <= 150 THEN 1
    WHEN length(${suffix}) > 300 THEN 0
    ELSE (WITH RECURSIVE code_units(position, units) AS (
      VALUES (1, 0)
      UNION ALL
      SELECT position + 1, units + 1 + (unicode(substr(${suffix}, position, 1)) > 65535)
      FROM code_units WHERE position <= length(${suffix}) AND units <= 300
    ) SELECT position > length(${suffix}) AND units <= 300 FROM code_units ORDER BY position DESC LIMIT 1) END`;
  const keyMatch = hasSessions ? `typeof(r.event_key) = 'text' AND instr(r.event_key, char(0)) = 0
    AND length(${suffix}) > 0 AND ${suffix} COLLATE BINARY = trim(${suffix}, ${legacyTrimCharactersSql}) AND ${keyFits}
    AND ('callback:' || r.event_key) COLLATE BINARY = t.session_key` : '0';
  const providerMatch = hasSessions && hasChunks ? `EXISTS (SELECT 1 FROM main.op_transcript_chunks c
    WHERE c.transcript_id COLLATE BINARY = t.id AND c.sequence = 0 AND c.provider COLLATE BINARY = t.provider)` : '0';
  const receipts = hasReceipts ? Array.from(rows(database, `SELECT r.transcript_id, r.created_at, ${keyMatch} AS key_matches,
      ${providerMatch} AS provider_matches
    FROM main.op_meeting_receipts r ${source} ORDER BY ${receiptOrder}`), (row, index) => {
    const ordinal = index + 1;
    const note = code => diagnose(code, 'receipts', ordinal);
    const session = sessions.get(row.transcript_id);
    if (!session) note('receipt_session_missing');
    const createdAt = instant(row.created_at, note, 'receipt_creation_invalid');
    const chunk = session?.chunks.get(0);
    const matched = session?.record.origin === 'callback' && row.key_matches === 1n
      && session.record.status === 'complete' && session.record.author === 'absent' && session.record.eventOrdinal !== null
      && session.chunkCount === 1 && chunk?.validContent && chunk.untimed && row.provider_matches === 1n
      && createdAt !== null && session.record.createdAt === createdAt && session.record.completedAt === createdAt;
    if (session) {
      session.receiptCount += 1;
      if (matched) session.matchedReceipts += 1;
      else note('receipt_session_mismatch');
    }
    return { ordinal, sessionOrdinal: session?.record.ordinal ?? null, createdAt, state: matched ? 'matched' : 'requires_reconciliation' };
  }) : [];
  const conflictingSessions = new Set();
  for (const session of sessions.values()) {
    if (session.record.origin === 'callback' && (session.matchedReceipts !== 1 || session.receiptCount !== 1)) {
      conflictingSessions.add(session.record.ordinal);
      diagnose('callback_receipt_unverified', 'sessions', session.record.ordinal);
    }
  }
  for (const receipt of receipts) {
    if (receipt.state === 'matched' && conflictingSessions.has(receipt.sessionOrdinal)) {
      receipt.state = 'requires_reconciliation';
      diagnose('receipt_session_conflict', 'receipts', receipt.ordinal);
    }
  }
  return receipts;
}

function readRequests(database, hasRequests, hasChunks, sessions, diagnose) {
  if (!hasRequests) return [];
  assertUnique(database, 'meeting_requests.transcript_requests', 'session_id COLLATE BINARY, sequence');
  const archive = hasChunks
    ? `EXISTS (SELECT 1 FROM main.op_transcript_chunks c WHERE c.transcript_id COLLATE BINARY = r.session_id
        AND c.sequence = r.sequence AND typeof(c.text) = 'text' AND CAST(c.text AS BLOB) = CAST(r.text AS BLOB)
        AND c.provider COLLATE BINARY = r.provider)` : '0';
  const bytes = 'CAST(r.text AS BLOB)';
  const size = `length(${bytes})`;
  const firstByte = `substr(${bytes}, position, 1)`;
  // The cache files use UTF-8. Walk bytes only when length cannot decide the runtime's UTF-16 limit.
  const resultFits = `CASE WHEN ${size} <= 50000 THEN 1
    WHEN ${size} > 150000 OR length(r.text) > 50000 THEN 0
    WHEN instr(r.text, char(0)) = 0 AND (length(r.text) <= 25000
      OR r.text NOT GLOB ('*[' || char(65536) || '-' || char(1114111) || ']*')) THEN 1
    ELSE (WITH RECURSIVE utf16(position, units) AS (
      VALUES (1, 0)
      UNION ALL
      SELECT position + CASE WHEN ${firstByte} < X'C0' THEN 1 WHEN ${firstByte} < X'E0' THEN 2
        WHEN ${firstByte} < X'F0' THEN 3 ELSE 4 END,
        units + 1 + (${firstByte} >= X'F0')
      FROM utf16 WHERE position <= ${size} AND units <= 50000
    ) SELECT units <= 50000 FROM utf16 WHERE position > ${size} OR units > 50000 LIMIT 1) END`;
  const sql = `SELECT r.session_id, r.sequence, r.status, r.provider,
      CASE WHEN r.text IS NULL THEN 'absent'
        WHEN typeof(r.text) <> 'text' THEN 'invalid'
        WHEN length(CAST(r.text AS BLOB)) = 0 THEN 'empty'
        WHEN NOT (${resultFits}) OR r.text COLLATE BINARY <> trim(r.text, ${legacyTrimCharactersSql}) THEN 'outside_runtime'
        WHEN length(CAST(trim(r.text, ${legacyTrimCharactersSql}) AS BLOB)) > 0 THEN 'present'
        ELSE 'invalid' END AS text_state,
      CASE WHEN r.error IS NULL THEN 'absent'
        WHEN typeof(r.error) = 'text' AND instr(r.error, char(0)) = 0
          AND length(CAST(trim(r.error, ${legacyTrimCharactersSql}) AS BLOB)) > 0 THEN 'present'
        ELSE 'invalid' END AS error_state, ${archive} AS archive_matches,
      typeof(r.audio_hash) = 'text' AND length(CAST(r.audio_hash AS BLOB)) = 64
        AND instr(r.audio_hash, char(0)) = 0 AND r.audio_hash NOT GLOB '*[^0-9a-f]*' AS valid_audio_hash
    FROM meeting_requests.transcript_requests r ORDER BY ${requestOrder}`;
  return Array.from(rows(database, sql), (row, index) => {
    const ordinal = index + 1;
    const note = code => diagnose(code, 'requests', ordinal);
    const session = sessions.get(row.session_id);
    if (!session) note('request_session_missing');
    if (session?.record.origin === 'callback') note('request_session_is_callback');
    const sequence = originalSequence(row.sequence, 10000, note);
    if (sequence > 5000) note('request_sequence_outside_archive');
    if (!legacyMeetingAudioProviders.includes(row.provider)) note('request_provider_unknown');
    if (row.valid_audio_hash !== 1n) note('request_audio_fingerprint_invalid');
    const status = legacyMeetingRequestStates.includes(row.status) ? row.status : 'unknown';
    if (status === 'unknown') note('request_state_unknown');
    const errorStateMismatch = status !== 'unknown' && row.error_state !== (status === 'failed' ? 'present' : 'absent');
    if (errorStateMismatch) note('request_error_state_mismatch');
    const chunk = session?.chunks.get(sequence);
    const chunkOrdinal = chunk?.ordinal ?? null;
    let outcome = 'requires_reconciliation';
    if (status === 'complete') {
      if (row.text_state === 'empty' && chunkOrdinal === null) outcome = 'confirmed_empty';
      else if (row.text_state === 'outside_runtime') note('request_result_outside_runtime');
      else if (row.text_state !== 'present') note('request_completion_content_invalid');
      else if (chunkOrdinal === null) {
        note('request_archive_missing');
        outcome = 'confirmed_unarchived';
      } else if (chunk.validContent && row.archive_matches === 1n) outcome = 'archived';
      else note('request_archive_mismatch');
    } else if (status !== 'unknown') {
      if (chunkOrdinal !== null || row.text_state !== 'absent') note('request_unconfirmed_archive_present');
      else outcome = status === 'failed' ? 'failed' : 'interrupted';
    }
    if (!session || session.record.origin !== 'capture' || session.record.eventOrdinal === null || session.record.author === 'outside_scope'
      || sequence === null || !legacyMeetingAudioProviders.includes(row.provider) || row.valid_audio_hash !== 1n || errorStateMismatch) {
      outcome = 'requires_reconciliation';
    }
    return { ordinal, sessionOrdinal: session?.record.ordinal ?? null, chunkOrdinal, sequence, status,
      provider: providerCategory(row.provider), outcome, retry: 'paused' };
  });
}

function projectArchive(database, tables, members, leads, diagnose) {
  const hasSessions = hasOperationTable(database, tables, 'op_transcripts', invalid);
  const hasChunks = hasOperationTable(database, tables, 'op_transcript_chunks', invalid);
  const events = readEvents(database, tables, members);
  const sessions = readSessions(database, hasSessions, events, members, leads, diagnose);
  const chunks = readChunks(database, hasChunks, sessions, diagnose);
  addGaps(sessions, diagnose);
  return { hasSessions, hasChunks, events, sessions, chunks };
}

function inspectWorkspace(database, operations, requests, members, leads, includeMarker = false) {
  const counts = new Map(operations?.tables?.map(({ name, rows }) => [name, rows]));
  const tables = new Set(counts.keys());
  const diagnostics = [];
  const diagnose = (code, domain, ordinal) => diagnostics.push({ code, domain, ordinal });
  const archive = projectArchive(database, tables, members, leads, diagnose);
  const { hasSessions, hasChunks, events, sessions, chunks } = archive;
  const hasReceipts = hasOperationTable(database, tables, 'op_meeting_receipts', invalid);
  const hasRequests = requests?.status === 'present';
  const receipts = readReceipts(database, hasReceipts, hasSessions, hasChunks, sessions, diagnose);
  const requestRows = readRequests(database, hasRequests, hasChunks, sessions, diagnose);
  Object.assign(archive, { receipts, requests: requestRows });
  const totals = { sessions: sessions.size, chunks: chunks.length, receipts: receipts.length, requests: requestRows.length };
  const requestCount = hasRequests ? requests.tables.find(({ name }) => name === 'transcript_requests')?.rows : '0';
  if ((counts.get('op_events') ?? '0') !== String(events.size)
    || (counts.get('op_transcripts') ?? '0') !== String(totals.sessions)
    || (counts.get('op_transcript_chunks') ?? '0') !== String(totals.chunks)
    || (counts.get('op_meeting_receipts') ?? '0') !== String(totals.receipts)
    || requestCount !== String(totals.requests)) throw invalid();
  const hasMeetingArchive = hasSessions || hasChunks || hasReceipts;
  const marker = operationsVaultMarker(database, tables, invalid, { includeValue: includeMarker });
  const projection = {
    status: hasMeetingArchive || hasRequests ? 'ready' : 'absent',
    origin: marker ? 'custody_required' : 'marker_absent',
    sources: { archive: hasMeetingArchive ? 'present' : 'absent', requests: hasRequests ? 'present' : 'absent' },
    totals, sessions: Array.from(sessions.values(), ({ record }) => record), chunks, receipts, requests: requestRows, diagnostics
  };
  return { marker, projection, archive, diagnostics };
}

async function inspectMeetingPlan(directory, manifest, includeMarker = false) {
  const { manifestSha256, members, leads } = await reconcileLegacyOperationScope(directory, manifest, invalid);
  const workspaces = [];
  const sources = new Map();
  for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
    if (!provisioned) {
      workspaces.push({ workspaceId, status: 'unprovisioned' });
      continue;
    }
    const operations = databases.find(({ file }) => isOperationsFile(file));
    const requests = databases.find(({ file }) => requestFile(file));
    const scope = { operations, requests, members: members.get(workspaceId), leads: leads.get(workspaceId) };
    const { projection, marker } = await inspectAcceptedLegacyMeetingSources(directory, workspaceId, scope, database => {
      try { return inspectWorkspace(database, operations, requests, scope.members, scope.leads, includeMarker); }
      catch { throw invalid(); }
    });
    if (includeMarker) sources.set(workspaceId, { ...scope, marker, totals: projection.totals });
    workspaces.push({ workspaceId, ...projection });
  }
  return { plan: { formatVersion: 1, manifestSha256, workspaces }, sources };
}

/** Inventory coordinates and recovery status, keeping content comparisons inside verified SQLite snapshots. */
export async function planLegacyMeetingTranscripts(directory, acceptedInventory) {
  return (await inspectMeetingPlan(directory, structuredClone(acceptedInventory))).plan;
}

export function legacyMeetingTranscriptPlanSha256(sourceManifestSha256, eventsPlanSha256, batchSize) {
  return createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.meeting-transcripts', 1, sourceManifestSha256, eventsPlanSha256, batchSize
  ])).digest('hex');
}

export function legacyMeetingReceiptPlanSha256(transcriptPlanSha256) {
  return createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.meeting-transcript-receipts', 1, transcriptPlanSha256
  ])).digest('hex');
}

export function legacyMeetingRequestPlanSha256(transcriptPlanSha256) {
  return createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.meeting-transcript-requests', 1, transcriptPlanSha256
  ])).digest('hex');
}

function privateText(value, maximum, optional = false) {
  if (value === null && optional) return value;
  if (typeof value !== 'string' || !value.isWellFormed() || value.length > maximum) throw invalid();
  return value;
}

function privateNumber(value, optional = false) {
  if (value === null && optional) return value;
  if (typeof value !== 'bigint') throw invalid();
  return value.toString();
}

function sessionPayload(row, record) {
  const leadId = privateNumber(row.lead_id, true);
  return { ...record, chunkGaps: record.chunkGaps.map(gap => ({ ...gap })), id: privateText(row.id, 1024), eventId: privateText(row.event_id, 1024),
    leadId, linkedLeadId: record.lead === 'verified' ? leadId : null,
    createdBy: privateText(row.created_by, 1024, true), sessionKey: privateText(row.session_key, 1024, true),
    title: privateText(row.title, 200), sourceStatus: privateText(row.status, 1024), sourceProvider: privateText(row.provider, 100),
    sourceCreatedAt: privateText(row.created_at, 1024), sourceCompletedAt: privateText(row.completed_at, 1024, true) };
}

function chunkPayload(row, record) {
  return { ...record, transcriptId: privateText(row.transcript_id, 1024), sourceSequence: privateNumber(row.sequence),
    text: privateText(row.text, 1_000_000), sourceProvider: privateText(row.provider, 100),
    sourceStartedAt: privateText(row.started_at, 1024, true), sourceEndedAt: privateText(row.ended_at, 1024, true) };
}

function receiptPayload(row, record, archive) {
  const session = archive.sessions.get(row.transcript_id);
  const matched = record.state === 'matched';
  return { ...record, eventKey: privateText(row.event_key, 1024, true),
    transcriptId: privateText(row.transcript_id, 1024, true), sourceCreatedAt: privateText(row.created_at, 1024),
    linkedSessionOrdinal: matched ? session.record.ordinal : null,
    linkedEventOrdinal: matched ? session.record.eventOrdinal : null,
    linkedChunkOrdinal: matched ? session.chunks.get(0).ordinal : null };
}

function requestPayload(row, record, archive) {
  const session = archive.sessions.get(row.session_id);
  const text = privateText(row.text, 1_000_000, true);
  const issues = [];
  let { outcome } = record;
  if (outcome !== 'requires_reconciliation' && record.status === 'complete' && text !== null && (text.length > 50_000 || text !== text.trim())) {
    issues.push('request_result_outside_runtime');
    outcome = 'requires_reconciliation';
  }
  const linked = outcome !== 'requires_reconciliation';
  return { ...record, outcome, issues, sessionId: privateText(row.session_id, 1024), sourceSequence: privateNumber(row.sequence),
    audioHash: privateText(row.audio_hash, 1024), sourceProvider: privateText(row.provider, 1024),
    sourceStatus: privateText(row.status, 1024), text, sourceError: privateText(row.error, 50_000, true),
    collection: { ...archive.collection }, linkedSessionOrdinal: linked ? session.record.ordinal : null,
    linkedEventOrdinal: linked ? session.record.eventOrdinal : null, linkedChunkOrdinal: outcome === 'archived' ? record.chunkOrdinal : null };
}

const archivePages = {
  session: {
    domain: 'sessions', records: archive => Array.from(archive.sessions.values(), ({ record }) => record),
    sql: `SELECT id,event_id,lead_id,title,created_by,session_key,status,provider,created_at,completed_at
      FROM main.op_transcripts ORDER BY ${sessionOrder} LIMIT ? OFFSET ?`,
    project: sessionPayload
  },
  chunk: {
    domain: 'chunks', records: archive => archive.chunks,
    sql: `SELECT transcript_id,sequence,text,provider,started_at,ended_at
      FROM main.op_transcript_chunks ORDER BY ${legacyMeetingChunkOrder} LIMIT ? OFFSET ?`,
    project: chunkPayload
  },
  receipt: {
    domain: 'receipts', records: archive => archive.receipts,
    sql: `SELECT event_key,transcript_id,created_at FROM main.op_meeting_receipts r ORDER BY ${receiptOrder} LIMIT ? OFFSET ?`,
    project: receiptPayload
  },
  request: {
    domain: 'requests', records: archive => archive.requests,
    sql: `SELECT session_id,sequence,audio_hash,provider,status,text,error
      FROM meeting_requests.transcript_requests r ORDER BY ${requestOrder} LIMIT ? OFFSET ?`,
    project: requestPayload
  }
};

function privatePage(database, archive, diagnostics, { type, batchSize, batchNumber }) {
  const offset = (batchNumber - 1) * batchSize;
  const { domain, records, sql, project } = archivePages[type];
  const page = records(archive).slice(offset, offset + batchSize);
  if (!page.length) throw invalid();
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  const lookup = new Map(page.map(({ ordinal }) => [ordinal, []]));
  for (const { code, domain: scope, ordinal } of diagnostics) {
    if (scope === domain && lookup.has(ordinal)) lookup.get(ordinal).push(code);
  }
  const selected = Array.from(statement.iterate(batchSize, offset), (row, index) => {
    const record = page[index];
    if (!record) throw invalid();
    const payload = project(row, record, archive);
    return { ...payload, issues: [...lookup.get(record.ordinal), ...(payload.issues ?? [])] };
  });
  if (selected.length !== page.length) throw invalid();
  return selected;
}

async function cacheCollectionAttestation(scope, cacheSha256, getCacheCollectionAttestation) {
  try {
    const { workspaceId, sourceManifestSha256, cacheSha256: acceptedSha256, collectionId } = await getCacheCollectionAttestation?.({ ...scope }) ?? {};
    if (workspaceId === scope.workspaceId && sourceManifestSha256 === scope.sourceManifestSha256 && acceptedSha256 === cacheSha256
      && typeof collectionId === 'string' && collectionId === collectionId.trim() && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(collectionId)) {
      return { kind: 'collection_attested', cacheSha256, collectionId };
    }
  } catch { /* Custody dependencies may carry private context. */ }
  throw Object.assign(new Error('A cópia exclusiva do cache exige atestado de coleta e custódia da empresa.'),
    { code: 'LEGACY_MEETING_CACHE_ATTESTATION_REQUIRED' });
}

function meetingPageSelection(chosen) {
  const { workspaceId, type, batchSize = 16, batchNumber, transcriptPlanSha256, calendarBatchSize = 100 } = chosen;
  if (!isPostgresWorkspaceId(workspaceId) || typeof type !== 'string' || !Object.hasOwn(archivePages, type)
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > legacyMeetingTranscriptMaxBatch
    || !Number.isInteger(calendarBatchSize) || calendarBatchSize < 1 || calendarBatchSize > 100
    || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647) {
    throw new TypeError('Informe a empresa e a página do plano aceito de transcrições.');
  }
  return { ...chosen, workspaceId, type, batchSize, batchNumber, transcriptPlanSha256, calendarBatchSize };
}

function assertMeetingPlan(chosen, sourceManifestSha256) {
  const { type, batchSize, transcriptPlanSha256, calendarBatchSize } = chosen;
  const calendarPlanSha256 = legacyCalendarPlanSha256(sourceManifestSha256, calendarBatchSize);
  const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendarPlanSha256);
  if (transcriptPlanSha256 !== legacyMeetingTranscriptPlanSha256(sourceManifestSha256, eventsPlanSha256, batchSize)
    || (type === 'receipt' && chosen.receiptPlanSha256 !== legacyMeetingReceiptPlanSha256(transcriptPlanSha256))
    || (type === 'request' && chosen.requestPlanSha256 !== legacyMeetingRequestPlanSha256(transcriptPlanSha256))
    || (chosen.sourceManifestSha256 !== undefined && chosen.sourceManifestSha256 !== sourceManifestSha256)) throw invalid();
}

/** Only the selected private page leaves the authenticated copy. */
export async function readLegacyPrivateMeetingTranscriptBatch(directory, inventory, selection, {
  getLegacyKey, getCacheCollectionAttestation
} = {}) {
  const chosen = meetingPageSelection({ ...selection });
  const { workspaceId, type, batchSize, batchNumber } = chosen;
  const manifest = structuredClone(inventory);
  const { manifestSha256: sourceManifestSha256, members, leads } = await reconcileLegacyOperationScope(directory, manifest, invalid);
  const databases = manifest.workspaces.find(item => item.id === workspaceId)?.databases;
  const operations = databases?.find(({ file }) => isOperationsFile(file));
  const requests = databases?.find(({ file }) => requestFile(file));
  const isRequest = type === 'request';
  if (isRequest ? requests?.status !== 'present' : operations?.status !== 'present') throw invalid();
  assertMeetingPlan(chosen, sourceManifestSha256);
  const scope = { workspaceId, sourceManifestSha256 };
  const inspect = async database => {
    const tables = new Set(operations?.tables?.map(({ name }) => name));
    const diagnostics = [];
    const diagnose = (code, domain, ordinal) => diagnostics.push({ code, domain, ordinal });
    let archive, marker;
    try {
      archive = projectArchive(database, tables, members.get(workspaceId), leads.get(workspaceId), diagnose);
      if (type === 'receipt') archive.receipts = readReceipts(database, hasOperationTable(database, tables, 'op_meeting_receipts', invalid),
        archive.hasSessions, archive.hasChunks, archive.sessions, diagnose);
      if (isRequest) archive.requests = readRequests(database, true, archive.hasChunks, archive.sessions, diagnose);
      marker = operationsVaultMarker(database, tables, invalid, { includeValue: true });
      const count = type === 'session' ? archive.sessions.size : archivePages[type].records(archive).length;
      if ((batchNumber - 1) * batchSize >= count) throw invalid();
    } catch { throw invalid(); }
    const readPage = () => {
      try { return privatePage(database, archive, diagnostics, { type, batchSize, batchNumber }); }
      catch { throw invalid(); }
    };
    if (isRequest && operations?.status !== 'present') {
      archive.collection = await cacheCollectionAttestation(scope, requests.sha256, getCacheCollectionAttestation);
      return readPage();
    }
    if (isRequest) archive.collection = { kind: 'operations_marker', cacheSha256: requests.sha256, collectionId: null };
    return withLegacyOperationKey(marker, scope, getLegacyKey, invalid, readPage);
  };
  const records = isRequest
    ? await inspectAcceptedLegacyMeetingSources(directory, workspaceId, { operations, requests }, inspect)
    : await inspectAcceptedLegacyOperations(directory, workspaceId, operations, inspect);
  return { sourceManifestSha256, records };
}

/** Fix the source plan and verify every active workspace before exposing any private page. */
export async function prepareLegacyMeetingImport(directory, acceptedInventory, { batchSize = 16, calendarBatchSize = 100 } = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > legacyMeetingTranscriptMaxBatch
    || !Number.isInteger(calendarBatchSize) || calendarBatchSize < 1 || calendarBatchSize > 100) {
    throw new TypeError('Informe os tamanhos válidos da carga de transcrições.');
  }
  const { plan, sources } = await inspectMeetingPlan(directory, structuredClone(acceptedInventory), true);
  const { manifestSha256: sourceManifestSha256 } = plan;
  const originFailures = new WeakMap();
  return {
    plan: structuredClone(plan),
    reportedOriginWorkspace(error) { return originFailures.get(error); },
    async authorize(workspaceIds, { getLegacyKey, getCacheCollectionAttestation } = {}, run) {
      const accepted = new Map();
      for (const workspaceId of new Set(workspaceIds)) {
        const source = sources.get(workspaceId);
        if (!source || !Object.values(source.totals).some(count => count > 0)) throw invalid();
        try {
          const scope = { workspaceId, sourceManifestSha256 };
          let collection;
          if (source.operations?.status === 'present') {
            await withLegacyOperationKey(source.marker, scope, getLegacyKey, invalid, () => {});
            collection = { kind: 'operations_marker', cacheSha256: source.requests?.sha256, collectionId: null };
          } else {
            collection = await cacheCollectionAttestation(scope, source.requests.sha256, getCacheCollectionAttestation);
          }
          accepted.set(workspaceId, collection);
        } catch (error) {
          originFailures.set(error, workspaceId);
          throw error;
        }
      }
      let active = true;
      try {
        return await run(async (workspaceId, use) => {
          if (!active || !accepted.has(workspaceId)) throw invalid();
          const { operations, requests, members, leads, marker: expectedMarker } = sources.get(workspaceId);
          return inspectAcceptedLegacyMeetingSources(directory, workspaceId, { operations, requests }, async database => {
            if (!active) throw invalid();
            let inspected;
            try { inspected = inspectWorkspace(database, operations, requests, members, leads, true); }
            catch { throw invalid(); }
            const { archive, diagnostics, marker } = inspected;
            if (marker?.value !== expectedMarker?.value) throw invalid();
            archive.collection = accepted.get(workspaceId);
            const source = Object.freeze({});
            openedMeetingSources.set(source, { workspaceId, sourceManifestSha256, archive, diagnostics,
              database, batchSize, calendarBatchSize, isActive: () => active });
            try { return await use(source); }
            finally { openedMeetingSources.delete(source); }
          });
        });
      } finally { active = false; }
    }
  };
}

export function readPreparedLegacyMeetingBatch(source, selection) {
  const opened = openedMeetingSources.get(source);
  if (!opened?.isActive()) throw invalid();
  const chosen = meetingPageSelection({ ...selection });
  if (chosen.workspaceId !== opened.workspaceId || chosen.batchSize !== opened.batchSize || chosen.calendarBatchSize !== opened.calendarBatchSize) throw invalid();
  assertMeetingPlan(chosen, opened.sourceManifestSha256);
  try {
    const records = privatePage(opened.database, opened.archive, opened.diagnostics, chosen);
    return { sourceManifestSha256: opened.sourceManifestSha256, records };
  } catch { throw invalid(); }
}
