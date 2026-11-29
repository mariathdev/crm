import { isDeepStrictEqual } from 'node:util';
import { calendarEventsCheckpoint, calendarEventsPosition, createCalendarEventRepository } from './calendar-events.js';
import { calendarSettingsCheckpoint, calendarSettingsPosition, createCalendarSettingsRepository } from './calendar-settings.js';
import { checkpointProjection, readImportAudit } from './import-audit.js';
import { identityBatchId } from './import-memberships.js';
import { legacyCalendarEventsPlanSha256, prepareLegacyCalendarImport, readPreparedLegacyCalendarBatch } from './legacy-calendars.js';
import { verifyLegacyCommercialPrerequisites } from './legacy-commercial-import.js';

const domains = ['config-agendas', 'compromissos-agenda'];
const reasons = new Set([
  'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_INBOX_INVALID', 'LEGACY_CALENDARS_INVALID',
  'LEGACY_OPERATION_KEY_UNAVAILABLE', 'CALENDAR_IMPORT_AUDIT_REQUIRED', 'CALENDAR_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'CALENDAR_IMPORT_DESTINATION_MISMATCH', 'LEGACY_COMMERCIAL_IMPORT_FAILED', 'IMPORT_CALENDAR_SETTINGS_MISMATCH',
  'IMPORT_CALENDAR_EVENTS_MISMATCH', 'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'RECORD_ENVELOPE_INVALID',
  'RECORD_KEY_UNAVAILABLE', 'EACCES', 'ENOSPC', 'ENOENT', '23503', '23505', '23514', '40001', '40P01', '42501', '57014'
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function mismatch() {
  return failure('CALENDAR_IMPORT_DESTINATION_MISMATCH', 'O destino de agendas diverge do manifesto aceito.');
}

function calendarPositions() {
  const reported = new WeakSet();
  return async function atPosition(position, operation, originWorkspace) {
    try { return await operation(); }
    catch (error) {
      if (reported.has(error)) throw error;
      let reason = 'IMPORT_FAILED';
      try {
        const candidate = error?.code;
        if (reasons.has(candidate)) reason = candidate;
      } catch { /* Dependency errors remain outside the technical report. */ }
      const originWorkspaceId = originWorkspace?.(error);
      const coordinate = Object.freeze(originWorkspaceId ? { ...position, workspaceId: originWorkspaceId } : { ...position });
      const result = Object.freeze(Object.assign(failure('LEGACY_CALENDAR_IMPORT_FAILED', 'A migração de agendas foi interrompida na posição registrada.'),
        { position: coordinate, reason }));
      reported.add(result);
      throw result;
    }
  };
}

async function auditDestination({ pool, auditPool }, workspaceIds) {
  const audit = await readImportAudit(pool, auditPool, workspaceIds[0], `jsonb_build_object(
    'calendars', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(calendar_plan_sha256,'hex'), calendar_ordinal::text, batch_position, owner_user_id, shared, original_active, provider, sync_paused)
      ORDER BY batch_id, batch_position) FROM crm.calendar_settings), '[]'::jsonb),
    'events', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(events_plan_sha256,'hex'), event_ordinal::text, batch_position, calendar_ordinal::text, owner_user_id, contact_id::text,
      original_status, original_sync_status, origin_kind, recovery, start_at_ms::text, end_at_ms::text, request_digest IS NOT NULL, sync_paused)
      ORDER BY batch_id, batch_position) FROM crm.calendar_events), '[]'::jsonb),
    'sources', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(calendar_plan_sha256,'hex'), batch_size, identity_batch_id::text)) FROM crm.calendar_import_sources), '[]'::jsonb),
    'pins', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(calendar_plan_sha256,'hex'), pg_catalog.encode(events_plan_sha256,'hex'), batch_size, identity_batch_id::text))
      FROM crm.calendar_event_import_keys), '[]'::jsonb),
    'checkpoints', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, domain, batch_number,
      transform_version, pg_catalog.encode(manifest_sha256,'hex'), record_count))
      FROM crm.import_batches WHERE domain=ANY($2::text[])), '[]'::jsonb)
  )`, [domains]);
  if (!audit?.backup) throw failure('CALENDAR_IMPORT_AUDIT_REQUIRED', 'A conciliação de agendas requer o papel de backup.');
  if (!audit.same_database) throw failure('CALENDAR_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A auditoria e a carga de agendas apontam para bases distintas.');

  const found = new Map(workspaceIds.map(id => [id, { calendars: new Map(), events: new Map(), sources: [], pins: [], checkpoints: new Map() }]));
  function scope(workspaceId) {
    const workspace = found.get(workspaceId);
    if (!workspace) throw mismatch();
    return workspace;
  }
  for (const kind of ['calendars', 'events']) {
    for (const [workspaceId, batchId, ...record] of audit.workspaces[kind]) {
      const pages = scope(workspaceId)[kind];
      if (!pages.has(batchId)) pages.set(batchId, []);
      pages.get(batchId).push(record);
    }
  }
  for (const kind of ['sources', 'pins']) {
    for (const [workspaceId, ...record] of audit.workspaces[kind]) scope(workspaceId)[kind].push(record);
  }
  for (const [workspaceId, ...checkpoint] of audit.workspaces.checkpoints) scope(workspaceId).checkpoints.set(checkpoint[0], checkpoint);
  return found;
}

function calendarRow(calendar) {
  return [calendar.ownerUserId, calendar.shared, calendar.active, calendar.provider, true];
}

function eventRow(event) {
  return [String(event.calendarOrdinal), event.ownerUserId, event.linkedLeadId, event.status, event.syncStatus, event.source, event.recovery,
    String(Date.parse(event.start)), String(Date.parse(event.end)), event.hasRequest, true];
}

function planWorkspace(workspace, base) {
  const { workspaceId, origin } = workspace;
  const status = origin === 'marker_absent' ? 'awaiting_origin' : workspace.status;
  const sourceTotals = workspace.totals ?? { calendars: 0, events: 0 };
  const pages = [];
  if (status === 'ready') {
    for (const [kind, locate, checkpointFor, digest, rowFor] of [
      ['calendars', calendarSettingsPosition, calendarSettingsCheckpoint, base.calendarPlanSha256, calendarRow],
      ['events', calendarEventsPosition, calendarEventsCheckpoint, base.eventsPlanSha256, eventRow]
    ]) {
      for (const { batchNumber, records } of workspace[kind]) {
        const selection = { ...base, workspaceId, batchNumber };
        const scope = locate(selection);
        const checkpoint = checkpointProjection(checkpointFor(scope, records.length));
        const rows = records.map((record, index) => [base.sourceManifestSha256, digest, String(record.ordinal), index + 1, ...rowFor(record)]);
        pages.push({ kind, selection, checkpoint, rows, position: { workspaceId, stage: kind, batchNumber } });
      }
    }
  }
  const diagnostics = [...workspace.diagnostics ?? []];
  if (status === 'awaiting_origin') diagnostics.push({ code: 'calendar_source_marker_absent', domain: 'source' });
  const { sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, batchSize } = base;
  const identity = identityBatchId(workspaceId, sourceManifestSha256);
  const totals = status === 'ready' ? { ...sourceTotals, checkpoints: pages.length } : { calendars: 0, events: 0, checkpoints: 0 };
  return { workspaceId, status, pages, expected: new Map(pages.map(page => [page.checkpoint[0], page])),
    source: [sourceManifestSha256, calendarPlanSha256, batchSize, identity],
    pin: [sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, batchSize, identity],
    totals, sourceTotals, diagnostics, overlappingEvents: workspace.overlappingEvents ?? 0 };
}

function verifyAudit(actual, workspace, complete) {
  const expected = { calendars: new Map(), events: new Map() };
  for (const [id, checkpoint] of actual.checkpoints) {
    const page = workspace.expected.get(id);
    if (!page || !isDeepStrictEqual(checkpoint, page.checkpoint)) throw mismatch();
    expected[page.kind].set(id, page.rows);
  }
  const sources = expected.calendars.size ? [workspace.source] : [];
  const pins = expected.events.size ? [workspace.pin] : [];
  if ((complete && actual.checkpoints.size !== workspace.expected.size) || !isDeepStrictEqual(sources, actual.sources)
    || !isDeepStrictEqual(pins, actual.pins) || !isDeepStrictEqual(expected.calendars, actual.calendars)
    || !isDeepStrictEqual(expected.events, actual.events)) throw mismatch();
}

async function verifyExisting(repository, source, { kind, selection }) {
  const expected = readPreparedLegacyCalendarBatch(source, selection, kind)[kind];
  const actual = (await repository.readBatch(selection)).map(({ syncPaused, ...record }) => {
    if (syncPaused !== true) throw mismatch();
    return record;
  });
  if (!isDeepStrictEqual(expected, actual)) throw mismatch();
}

async function runCalendarImport(ports, directory, acceptedInventory, {
  inboxBatchSize = 100, inboxPageSize = 80, historyBatchSize = 100, batchSize = 100
} = {}, verifyOnly = false) {
  if (![inboxBatchSize, historyBatchSize, batchSize].every(value => Number.isInteger(value) && value >= 1 && value <= 100)
    || !Number.isInteger(inboxPageSize) || inboxPageSize < 1 || inboxPageSize > 80) throw new TypeError('Informe os tamanhos válidos da carga de agendas.');
  const atPosition = calendarPositions();
  const { manifest, prepared } = await atPosition({ stage: 'source' }, async () => {
    const manifest = structuredClone(acceptedInventory);
    return { manifest, prepared: await prepareLegacyCalendarImport(directory, manifest, { batchSize }) };
  });
  const { manifestSha256, planSha256: calendarPlanSha256 } = prepared.plan;
  const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendarPlanSha256);
  const base = { sourceManifestSha256: manifestSha256, calendarPlanSha256, eventsPlanSha256, batchSize };
  const workspaces = prepared.plan.workspaces.map(workspace => planWorkspace(workspace, base));
  const dependencies = await atPosition({ stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider, legacyCustody } = ports;
    return Object.freeze({ pool, auditPool, keyProvider, legacyCustody });
  });
  const workspaceIds = workspaces.map(item => item.workspaceId);
  const audit = () => atPosition({ stage: 'destination' }, () => auditDestination(dependencies, workspaceIds));
  const initial = await audit();
  for (const workspace of workspaces) {
    await atPosition({ workspaceId: workspace.workspaceId, stage: 'preflight' }, () => verifyAudit(initial.get(workspace.workspaceId), workspace, verifyOnly));
  }
  await atPosition({ stage: 'commercial' }, async () => {
    const verified = await verifyLegacyCommercialPrerequisites(dependencies, directory, manifest, {
      batchSize: inboxBatchSize, pageSize: inboxPageSize, historyBatchSize
    });
    if (verified.manifestSha256 !== manifestSha256) throw mismatch();
  });

  const repositories = { calendars: createCalendarSettingsRepository(dependencies), events: createCalendarEventRepository(dependencies) };
  const active = workspaces.filter(workspace => workspace.pages.length);
  const replayed = new Map();
  await atPosition({ stage: 'origin' }, () => prepared.authorize(active.map(workspace => workspace.workspaceId), dependencies.legacyCustody, async open => {
    const repairs = new Set();
    // Authenticate every saved page before adding any new page to the destination.
    for (const { workspaceId, pages } of active) {
      const completed = initial.get(workspaceId).checkpoints;
      replayed.set(workspaceId, completed.size);
      await atPosition({ workspaceId, stage: 'source' }, () => open(workspaceId, async source => {
        for (const page of pages) {
          await atPosition(page.position, async () => {
            if (!completed.has(page.checkpoint[0])) {
              if (page.kind === 'calendars') await repositories.calendars.preflightPreparedDirectory(source, page.selection);
              return;
            }
            if (page.kind === 'calendars') {
              if (await repositories.calendars.checkPreparedDirectory(source, page.selection, { allowBackfill: !verifyOnly })) repairs.add(page);
            }
            else await verifyExisting(repositories[page.kind], source, page);
          });
        }
      }));
    }
    if (verifyOnly) return;
    for (const { workspaceId, pages } of active) {
      const completed = initial.get(workspaceId).checkpoints;
      if (completed.size === pages.length && !pages.some(page => repairs.has(page))) continue;
      await atPosition({ workspaceId, stage: 'source' }, () => open(workspaceId, async source => {
        for (const page of pages) {
          if (repairs.has(page)) await atPosition(page.position,
            () => repositories.calendars.checkPreparedDirectory(source, page.selection, { allowBackfill: true, repair: true }));
          if (completed.has(page.checkpoint[0])) continue;
          await atPosition(page.position, async () => {
            const result = await repositories[page.kind].importPreparedBatch(source, page.selection);
            if (!isDeepStrictEqual(checkpointProjection(result), page.checkpoint)) throw mismatch();
            if (result.replayed) replayed.set(workspaceId, replayed.get(workspaceId) + 1);
          });
        }
      }));
    }
  }), prepared.reportedOriginWorkspace);

  const final = await audit();
  const report = [];
  for (const workspace of workspaces) {
    const { workspaceId, status, totals, sourceTotals, diagnostics, overlappingEvents } = workspace;
    await atPosition({ workspaceId, stage: 'reconcile' }, () => verifyAudit(final.get(workspaceId), workspace, true));
    report.push({ workspaceId, status, totals, sourceTotals, diagnostics, overlappingEvents, replayed: replayed.get(workspaceId) ?? 0 });
  }
  return { manifestSha256, calendarPlanSha256, eventsPlanSha256, syncPaused: true, workspaces: report };
}

/** Reconcile calendars and appointments with synchronization paused. */
export function importLegacyCalendars(ports, directory, acceptedInventory, options) {
  return runCalendarImport(ports, directory, acceptedInventory, options);
}

/** Authenticate a complete calendar destination for dependent meeting imports without writing. */
export function verifyLegacyCalendarPrerequisites(ports, directory, acceptedInventory, options) {
  return runCalendarImport(ports, directory, acceptedInventory, options, true);
}
