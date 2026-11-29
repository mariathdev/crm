import { isDeepStrictEqual } from 'node:util';
import { checkpointProjection, readImportAudit } from './import-audit.js';
import { identityBatchId } from './import-memberships.js';
import { verifyLegacyCalendarPrerequisites } from './legacy-calendar-import.js';
import { legacyCalendarEventsPlanSha256, legacyCalendarPlanSha256 } from './legacy-calendars.js';
import { legacyMeetingReceiptPlanSha256, legacyMeetingRequestPlanSha256, legacyMeetingTranscriptMaxBatch, legacyMeetingTranscriptPlanSha256,
  prepareLegacyMeetingImport, readPreparedLegacyMeetingBatch } from './legacy-meeting-transcripts.js';
import { isOperationsFile } from './legacy-operations-source.js';
import { createMeetingTranscriptReceiptRepository, meetingReceiptCheckpoint, meetingReceiptPosition } from './meeting-transcript-receipts.js';
import { createMeetingTranscriptRequestRepository, meetingRequestCheckpoint, meetingRequestPosition } from './meeting-transcript-requests.js';
import { createMeetingTranscriptRepository, meetingTranscriptCheckpoint, meetingTranscriptPosition } from './meeting-transcripts.js';

const domains = ['sessoes-transcricao', 'trechos-transcricao', 'recibos-transcricao', 'solicitacoes-transcricao'];
const reasons = new Set([
  'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_INBOX_INVALID', 'LEGACY_MEETING_TRANSCRIPTS_INVALID',
  'LEGACY_OPERATION_KEY_UNAVAILABLE', 'LEGACY_MEETING_CACHE_ATTESTATION_REQUIRED', 'LEGACY_CALENDAR_IMPORT_FAILED',
  'MEETING_IMPORT_AUDIT_REQUIRED', 'MEETING_IMPORT_AUDIT_DESTINATION_MISMATCH', 'MEETING_IMPORT_DESTINATION_MISMATCH',
  'IMPORT_MEETING_TRANSCRIPTS_MISMATCH', 'IMPORT_MEETING_RECEIPTS_MISMATCH', 'IMPORT_MEETING_REQUESTS_MISMATCH', 'IMPORT_BATCH_CONFLICT',
  'IMPORT_BATCH_COUNT', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE',
  'EACCES', 'ENOSPC', 'ENOENT', '23503', '23505', '23514', '40001', '40P01', '42501', '57014'
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function mismatch() {
  return failure('MEETING_IMPORT_DESTINATION_MISMATCH', 'O destino de reuniões diverge do manifesto aceito.');
}

function meetingPositions() {
  const reported = new WeakSet();
  return async function atPosition(position, operation, locateOrigin) {
    try { return await operation(); }
    catch (error) {
      if (reported.has(error)) throw error;
      let reason = 'IMPORT_FAILED';
      try {
        const candidate = error?.code;
        if (reasons.has(candidate)) reason = candidate;
      } catch { /* Dependency errors remain outside the technical report. */ }
      const workspaceId = locateOrigin?.(error);
      const coordinate = Object.freeze(workspaceId ? { ...position, workspaceId } : { ...position });
      const result = Object.freeze(Object.assign(failure('LEGACY_MEETING_IMPORT_FAILED', 'A migração de reuniões foi interrompida na posição registrada.'),
        { position: coordinate, reason }));
      reported.add(result);
      throw result;
    }
  };
}

async function auditDestination({ pool, auditPool }, workspaceIds) {
  const audit = await readImportAudit(pool, auditPool, workspaceIds[0], `jsonb_build_object(
    'meetingPages', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, record_type,
      pg_catalog.encode(source_manifest_sha256,'hex'), pg_catalog.encode(events_plan_sha256,'hex'),
      pg_catalog.encode(transcript_plan_sha256,'hex'), pg_catalog.encode(checkpoint_plan,'hex'), ordinal::text, batch_position, links, paused)
      ORDER BY batch_id, batch_position) FROM (
      SELECT workspace_id, batch_id, record_type, source_manifest_sha256, events_plan_sha256, transcript_plan_sha256,
        transcript_plan_sha256 AS checkpoint_plan, record_ordinal AS ordinal, batch_position,
        CASE WHEN record_type='session' THEN jsonb_build_array(event_ordinal::text, contact_id::text, author_user_id, original_status)
          ELSE jsonb_build_array(session_ordinal::text, sequence) END AS links, effects_paused AS paused
        FROM crm.meeting_transcript_records
      UNION ALL
      SELECT workspace_id, batch_id, 'receipt', source_manifest_sha256, events_plan_sha256, transcript_plan_sha256,
        receipt_plan_sha256, receipt_ordinal, batch_position,
        jsonb_build_array(state, session_ordinal::text, event_ordinal::text, chunk_ordinal::text), effects_paused
        FROM crm.meeting_transcript_receipts
      UNION ALL
      SELECT workspace_id, batch_id, 'request', source_manifest_sha256, events_plan_sha256, transcript_plan_sha256,
        request_plan_sha256, request_ordinal, batch_position,
        jsonb_build_array(source_kind, original_status, outcome, sequence, session_ordinal::text, event_ordinal::text, chunk_ordinal::text), retry_paused
        FROM crm.meeting_transcript_requests
    ) AS rows), '[]'::jsonb),
    'sources', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(calendar_plan_sha256,'hex'), pg_catalog.encode(events_plan_sha256,'hex'), pg_catalog.encode(transcript_plan_sha256,'hex'),
      calendar_batch_size, batch_size, identity_batch_id::text)) FROM crm.meeting_transcript_import_sources), '[]'::jsonb),
    'checkpoints', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, domain, batch_number, transform_version,
      pg_catalog.encode(manifest_sha256,'hex'), record_count)) FROM crm.import_batches WHERE domain=ANY($2::text[])), '[]'::jsonb)
  )`, [domains]);
  if (!audit?.backup) throw failure('MEETING_IMPORT_AUDIT_REQUIRED', 'A conciliação de reuniões requer o papel de backup.');
  if (!audit.same_database) throw failure('MEETING_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A auditoria e a carga de reuniões apontam para bases distintas.');
  const found = new Map(workspaceIds.map(id => [id, { pages: new Map(), sources: [], checkpoints: new Map(), sessionLinks: new Map() }]));
  function scope(workspaceId) {
    const workspace = found.get(workspaceId);
    if (!workspace) throw mismatch();
    return workspace;
  }
  for (const [workspaceId, batchId, ...record] of audit.workspaces.meetingPages) {
    const { pages, sessionLinks } = scope(workspaceId);
    if (!pages.has(batchId)) pages.set(batchId, []);
    if (record[0] === 'session') {
      const [eventOrdinal, contactId, authorId, status] = record[7];
      sessionLinks.set(record[5], [contactId, authorId]);
      record[7] = [eventOrdinal, contactId !== null, authorId !== null, status];
    }
    pages.get(batchId).push(record);
  }
  for (const [workspaceId, ...source] of audit.workspaces.sources) scope(workspaceId).sources.push(source);
  for (const [workspaceId, ...checkpoint] of audit.workspaces.checkpoints) scope(workspaceId).checkpoints.set(checkpoint[0], checkpoint);
  return found;
}

const coordinate = ordinal => ordinal === null ? null : String(ordinal);

function planWorkspace(workspace, hasOperations, base) {
  const { workspaceId, origin } = workspace;
  const sourceTotals = workspace.totals ?? { sessions: 0, chunks: 0, receipts: 0, requests: 0 };
  const status = hasOperations && origin === 'marker_absent' && Object.values(sourceTotals).some(count => count > 0)
    ? 'awaiting_origin' : workspace.status;
  const sourceKind = hasOperations ? 'operations_marker' : 'collection_attested';
  const { sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, transcriptPlanSha256, receiptPlanSha256,
    requestPlanSha256, calendarBatchSize, batchSize } = base;
  const pages = [];
  const recoveries = { receipts: {}, requests: {} };
  if (status === 'ready') {
    const sessions = new Map(workspace.sessions.map(session => [session.ordinal, session]));
    const callbackChunks = new Map(workspace.chunks.filter(chunk => chunk.sequence === 0).map(chunk => [chunk.sessionOrdinal, chunk.ordinal]));
    const sessionLinks = session => [coordinate(session.eventOrdinal), session.lead === 'verified', ['active', 'inactive'].includes(session.author), session.status];
    const chunkLinks = chunk => [coordinate(chunk.sessionOrdinal), chunk.sequence];
    const receiptLinks = receipt => receipt.state === 'matched'
      ? [receipt.state, coordinate(receipt.sessionOrdinal), coordinate(sessions.get(receipt.sessionOrdinal).eventOrdinal),
        coordinate(callbackChunks.get(receipt.sessionOrdinal))]
      : [receipt.state, null, null, null];
    const requestLinks = request => {
      const linked = request.outcome !== 'requires_reconciliation';
      return [sourceKind, request.status, request.outcome, request.sequence, linked ? coordinate(request.sessionOrdinal) : null,
        linked ? coordinate(sessions.get(request.sessionOrdinal).eventOrdinal) : null, request.outcome === 'archived' ? coordinate(request.chunkOrdinal) : null];
    };
    for (const [type, position, checkpointFor, digest, linksFor] of [
      ['session', meetingTranscriptPosition, meetingTranscriptCheckpoint, transcriptPlanSha256, sessionLinks],
      ['chunk', meetingTranscriptPosition, meetingTranscriptCheckpoint, transcriptPlanSha256, chunkLinks],
      ['receipt', meetingReceiptPosition, meetingReceiptCheckpoint, receiptPlanSha256, receiptLinks],
      ['request', meetingRequestPosition, meetingRequestCheckpoint, requestPlanSha256, requestLinks]
    ]) {
      const domain = type + 's';
      const records = workspace[domain];
      for (let offset = 0; offset < records.length; offset += batchSize) {
        const batchNumber = offset / batchSize + 1;
        const selection = { ...base, workspaceId, type, batchNumber };
        const scope = position(selection);
        const batch = records.slice(offset, offset + batchSize);
        const checkpoint = checkpointProjection(checkpointFor(scope, batch.length));
        const rows = batch.map((record, index) => [
          type, sourceManifestSha256, eventsPlanSha256, transcriptPlanSha256, digest, String(record.ordinal), index + 1, linksFor(record), true
        ]);
        pages.push({ selection, checkpoint, rows, position: { workspaceId, stage: domain, batchNumber } });
      }
    }
    for (const item of workspace.receipts) recoveries.receipts[item.state] = (recoveries.receipts[item.state] ?? 0) + 1;
    for (const item of workspace.requests) recoveries.requests[item.outcome] = (recoveries.requests[item.outcome] ?? 0) + 1;
  }
  const diagnostics = [...workspace.diagnostics ?? []];
  if (status === 'awaiting_origin') diagnostics.push({ code: 'meeting_source_marker_absent', domain: 'source' });
  const totals = status === 'ready' ? { ...sourceTotals, checkpoints: pages.length }
    : { sessions: 0, chunks: 0, receipts: 0, requests: 0, checkpoints: 0 };
  return { workspaceId, status, pages, expected: new Map(pages.map(page => [page.checkpoint[0], page])),
    source: [sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, transcriptPlanSha256, calendarBatchSize, batchSize,
      identityBatchId(workspaceId, sourceManifestSha256)], totals, sourceTotals, diagnostics, recoveries, sessionLinks: new Map() };
}

function verifyAudit(actual, workspace, complete) {
  const expected = new Map();
  for (const [id, checkpoint] of actual.checkpoints) {
    const page = workspace.expected.get(id);
    if (!page || !isDeepStrictEqual(checkpoint, page.checkpoint)) throw mismatch();
    expected.set(id, page.rows);
  }
  const sources = expected.size ? [workspace.source] : [];
  if ((complete && (actual.checkpoints.size !== workspace.expected.size || !isDeepStrictEqual(workspace.sessionLinks, actual.sessionLinks)))
    || !isDeepStrictEqual(sources, actual.sources)
    || !isDeepStrictEqual(expected, actual.pages)) throw mismatch();
}

async function verifyExisting(repository, source, { selection }) {
  const { records } = readPreparedLegacyMeetingBatch(source, selection);
  const pauseField = selection.type === 'request' ? 'retryPaused' : 'effectsPaused';
  const actual = (await repository.readBatch(selection)).map(({ [pauseField]: paused, ...record }) => {
    if (paused !== true) throw mismatch();
    return record;
  });
  if (!isDeepStrictEqual(records, actual)) throw mismatch();
  return records;
}

function rememberSessionLinks(links, records) {
  for (const { ordinal, linkedLeadId, createdBy, author } of records) {
    links.set(String(ordinal), [linkedLeadId, ['active', 'inactive'].includes(author) ? createdBy : null]);
  }
}

/** Coordinate the archive and its request cache with every imported effect paused. */
export async function importLegacyMeetings(ports, directory, acceptedInventory, {
  inboxBatchSize = 100, inboxPageSize = 80, historyBatchSize = 100, calendarBatchSize = 100, batchSize = 16
} = {}) {
  if (![inboxBatchSize, historyBatchSize, calendarBatchSize].every(value => Number.isInteger(value) && value >= 1 && value <= 100)
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > legacyMeetingTranscriptMaxBatch
    || !Number.isInteger(inboxPageSize) || inboxPageSize < 1 || inboxPageSize > 80) throw new TypeError('Informe os tamanhos válidos da carga de reuniões.');
  const atPosition = meetingPositions();
  const { manifest, prepared } = await atPosition({ stage: 'source' }, async () => {
    const manifest = structuredClone(acceptedInventory);
    return { manifest, prepared: await prepareLegacyMeetingImport(directory, manifest, { batchSize, calendarBatchSize }) };
  });
  const { manifestSha256 } = prepared.plan;
  const calendarPlanSha256 = legacyCalendarPlanSha256(manifestSha256, calendarBatchSize);
  const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendarPlanSha256);
  const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(manifestSha256, eventsPlanSha256, batchSize);
  const receiptPlanSha256 = legacyMeetingReceiptPlanSha256(transcriptPlanSha256);
  const requestPlanSha256 = legacyMeetingRequestPlanSha256(transcriptPlanSha256);
  const base = { sourceManifestSha256: manifestSha256, calendarPlanSha256, eventsPlanSha256, transcriptPlanSha256, receiptPlanSha256,
    requestPlanSha256, calendarBatchSize, batchSize };
  const operations = new Set(manifest.workspaces.filter(({ databases }) => databases.some(({ file, status }) => isOperationsFile(file) && status === 'present'))
    .map(({ id }) => id));
  const workspaces = prepared.plan.workspaces.map(workspace => planWorkspace(workspace, operations.has(workspace.workspaceId), base));
  const dependencies = await atPosition({ stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider, legacyCustody } = ports;
    return Object.freeze({ pool, auditPool, keyProvider, legacyCustody });
  });
  const workspaceIds = workspaces.map(item => item.workspaceId);
  const audit = () => atPosition({ stage: 'destination' }, () => auditDestination(dependencies, workspaceIds));
  const initial = await audit();
  for (const workspace of workspaces) {
    await atPosition({ workspaceId: workspace.workspaceId, stage: 'preflight' }, () => verifyAudit(initial.get(workspace.workspaceId), workspace, false));
  }
  await atPosition({ stage: 'calendar' }, async () => {
    const verified = await verifyLegacyCalendarPrerequisites(dependencies, directory, manifest, {
      inboxBatchSize, inboxPageSize, historyBatchSize, batchSize: calendarBatchSize
    });
    if (verified.manifestSha256 !== manifestSha256 || verified.calendarPlanSha256 !== calendarPlanSha256
      || verified.eventsPlanSha256 !== eventsPlanSha256 || verified.syncPaused !== true) throw mismatch();
  });

  const archive = createMeetingTranscriptRepository(dependencies);
  const repositories = { session: archive, chunk: archive, receipt: createMeetingTranscriptReceiptRepository(dependencies),
    request: createMeetingTranscriptRequestRepository(dependencies) };
  const active = workspaces.filter(workspace => workspace.pages.length);
  const replayed = new Map();
  await atPosition({ stage: 'origin' }, () => prepared.authorize(active.map(workspace => workspace.workspaceId), dependencies.legacyCustody, async open => {
    for (const { workspaceId, pages, sessionLinks } of active) {
      const completed = initial.get(workspaceId).checkpoints;
      replayed.set(workspaceId, completed.size);
      if (!completed.size) continue;
      await atPosition({ workspaceId, stage: 'source' }, () => open(workspaceId, async source => {
        for (const page of pages) {
          if (!completed.has(page.checkpoint[0])) continue;
          await atPosition(page.position, async () => {
            const { type } = page.selection;
            const records = await verifyExisting(repositories[type], source, page);
            if (type === 'session') rememberSessionLinks(sessionLinks, records);
          });
        }
      }));
    }
    for (const { workspaceId, pages, sessionLinks } of active) {
      const completed = initial.get(workspaceId).checkpoints;
      if (completed.size === pages.length) continue;
      await atPosition({ workspaceId, stage: 'source' }, () => open(workspaceId, async source => {
        for (const page of pages) {
          if (completed.has(page.checkpoint[0])) continue;
          await atPosition(page.position, async () => {
            const { type } = page.selection;
            const result = await repositories[type].importPreparedBatch(source, page.selection);
            if (!isDeepStrictEqual(checkpointProjection(result), page.checkpoint)) throw mismatch();
            if (type === 'session') rememberSessionLinks(sessionLinks, readPreparedLegacyMeetingBatch(source, page.selection).records);
            if (result.replayed) replayed.set(workspaceId, replayed.get(workspaceId) + 1);
          });
        }
      }));
    }
  }), prepared.reportedOriginWorkspace);

  const final = await audit();
  const report = [];
  for (const workspace of workspaces) {
    const { workspaceId, status, totals, sourceTotals, diagnostics, recoveries } = workspace;
    await atPosition({ workspaceId, stage: 'reconcile' }, () => verifyAudit(final.get(workspaceId), workspace, true));
    report.push({ workspaceId, status, totals, sourceTotals, diagnostics, recoveries, replayed: replayed.get(workspaceId) ?? 0 });
  }
  return { manifestSha256, transcriptPlanSha256, receiptPlanSha256, requestPlanSha256, effectsPaused: true, workspaces: report };
}
