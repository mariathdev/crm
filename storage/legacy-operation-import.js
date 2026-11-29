import { isDeepStrictEqual } from 'node:util';
import { checkpointProjection, readImportAudit } from './import-audit.js';
import { identityBatchId } from './import-memberships.js';
import { verifyLegacyCommercialPrerequisites } from './legacy-commercial-import.js';
import { legacyOperationAlertDisposition, legacyOperationAlertPlanSha256, prepareLegacyOperationImport,
  readPreparedLegacyOperationBatch } from './legacy-operation-tasks.js';
import { createOperationAlertRepository, operationAlertCheckpoint, operationAlertPosition } from './operation-alerts.js';
import { assertOperationTaskLeadReferences, createOperationTaskRepository, operationTaskCheckpoint,
  operationTaskLeadReviewRequired, operationTaskPosition, reportedTaskLeadOrdinal } from './operation-tasks.js';
import { isPostgresWorkspaceId } from './postgres.js';

const domains = ['tarefas-operacionais', 'alertas-operacionais'];
const reasons = new Set([
  'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_INBOX_INVALID', 'LEGACY_PIPELINES_INVALID', 'LEGACY_COMMERCIAL_INVALID',
  'LEGACY_OPERATION_TASKS_INVALID', 'LEGACY_OPERATION_KEY_UNAVAILABLE', 'OPERATION_IMPORT_AUDIT_REQUIRED',
  'OPERATION_IMPORT_AUDIT_DESTINATION_MISMATCH', 'OPERATION_IMPORT_DESTINATION_MISMATCH', 'COMMERCIAL_DESTINATION_MISMATCH',
  'COMMERCIAL_AUDIT_REQUIRED', 'COMMERCIAL_AUDIT_DESTINATION_MISMATCH', 'LEGACY_INBOX_DESTINATION_MISMATCH',
  'LEGACY_INBOX_AUDIT_REQUIRED', 'LEGACY_INBOX_AUDIT_DESTINATION_MISMATCH', 'IMPORT_PIPELINE_CATALOG_MISMATCH',
  'IMPORT_COMMERCIAL_EVENTS_MISMATCH', 'IMPORT_COMMERCIAL_TOUCHES_MISMATCH', 'IMPORT_OPERATION_TASKS_MISMATCH',
  'IMPORT_OPERATION_ALERTS_MISMATCH', 'OPERATION_TASK_LEAD_REVIEW_REQUIRED', 'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT',
  'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE',
  'EACCES', 'ENOSPC', 'ENOENT', '23503', '23505', '23514', '40001', '40P01', '42501', '57014'
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function mismatch() {
  return failure('OPERATION_IMPORT_DESTINATION_MISMATCH', 'O destino de operações diverge do manifesto aceito.');
}

function operationPositions() {
  const reportedFailures = new WeakSet();
  return async function atPosition(position, operation) {
    try { return await operation(); }
    catch (error) {
      if (reportedFailures.has(error)) throw error;
      const commercial = error?.code === 'LEGACY_COMMERCIAL_IMPORT_FAILED';
      const candidate = commercial ? error.reason : error?.code;
      const workspaceId = commercial ? error.position?.workspaceId : error?.workspaceId;
      const provenanceFailure = candidate === 'OPERATION_TASK_LEAD_REVIEW_REQUIRED';
      const taskOrdinal = provenanceFailure && ['preflight', 'reconcile', 'tasks', 'alerts'].includes(position.stage)
        ? reportedTaskLeadOrdinal(error) : undefined;
      const reason = reasons.has(candidate) && (!provenanceFailure || taskOrdinal !== undefined) ? candidate : 'IMPORT_FAILED';
      const coordinate = !position.workspaceId && isPostgresWorkspaceId(workspaceId) ? { ...position, workspaceId } : { ...position };
      if (taskOrdinal !== undefined) coordinate.taskOrdinal = taskOrdinal;
      const reported = failure('LEGACY_OPERATION_IMPORT_FAILED', 'A migração de operações foi interrompida na posição registrada.');
      Object.assign(reported, { position: Object.freeze(coordinate), reason });
      reportedFailures.add(reported);
      throw Object.freeze(reported);
    }
  };
}

async function auditDestination({ pool, auditPool }, workspaceIds, reviewTaskOrdinals, sourceManifestSha256) {
  const audit = await readImportAudit(pool, auditPool, workspaceIds[0], `jsonb_build_object(
    'tasks', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(tasks_plan_sha256,'hex'), batch_id::text, status, linked, suggestion, total)) FROM (
        SELECT workspace_id, source_manifest_sha256, tasks_plan_sha256, batch_id, status, contact_id IS NOT NULL AS linked,
          suggestion_digest IS NOT NULL AS suggestion, count(*)::text AS total FROM crm.operation_tasks
        GROUP BY 1,2,3,4,5,6,7) AS groups), '[]'::jsonb),
    'alerts', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(alerts_plan_sha256,'hex'), batch_id::text, disposition, was_read, total)) FROM (
        SELECT workspace_id, source_manifest_sha256, alerts_plan_sha256, batch_id, disposition, read_at_ms IS NOT NULL AS was_read,
          count(*)::text AS total FROM crm.operation_alerts GROUP BY 1,2,3,4,5,6) AS groups), '[]'::jsonb),
    'pins', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(tasks_plan_sha256,'hex'), identity_batch_id::text)) FROM crm.operation_task_import_keys), '[]'::jsonb),
    'checkpoints', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, domain, batch_number, transform_version,
      pg_catalog.encode(manifest_sha256,'hex'), record_count)) FROM crm.import_batches WHERE domain=ANY($2::text[])), '[]'::jsonb),
    'leadLinksForReview', COALESCE((SELECT jsonb_agg(jsonb_build_array(t.workspace_id, t.task_ordinal::text) ORDER BY t.task_ordinal)
      FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS review(workspace_id text, task_ordinal bigint)
      JOIN crm.operation_tasks t ON t.workspace_id=review.workspace_id AND t.task_ordinal=review.task_ordinal
        AND t.source_manifest_sha256=$4 WHERE t.contact_id IS NOT NULL), '[]'::jsonb),
    'paused', NOT EXISTS (SELECT FROM crm.operation_tasks WHERE NOT alerts_paused)
      AND NOT EXISTS (SELECT FROM crm.operation_alerts WHERE NOT dispatch_paused)
  )`, [domains, JSON.stringify(reviewTaskOrdinals), Buffer.from(sourceManifestSha256, 'hex')]);
  if (!audit?.backup) throw failure('OPERATION_IMPORT_AUDIT_REQUIRED', 'A conciliação de operações requer o papel de backup.');
  if (!audit.same_database) throw failure('OPERATION_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A auditoria e a carga de operações apontam para bases distintas.');
  if (!audit.workspaces.paused) throw mismatch();

  const found = new Map(workspaceIds.map(id => [id, { tasks: new Map(), alerts: new Map(), checkpoints: new Map(), pins: [], leadLinksForReview: [] }]));
  function scope(workspaceId) {
    const workspace = found.get(workspaceId);
    if (!workspace) throw mismatch();
    return workspace;
  }
  for (const kind of ['tasks', 'alerts']) {
    for (const [workspaceId, ...group] of audit.workspaces[kind]) {
      const count = group.pop();
      scope(workspaceId)[kind].set(JSON.stringify(group), Number(count));
    }
  }
  for (const [workspaceId, ...pin] of audit.workspaces.pins) scope(workspaceId).pins.push(pin);
  for (const [workspaceId, ...checkpoint] of audit.workspaces.checkpoints) scope(workspaceId).checkpoints.set(checkpoint[0], checkpoint);
  for (const [workspaceId, ordinal] of audit.workspaces.leadLinksForReview) scope(workspaceId).leadLinksForReview.push(Number(ordinal));
  return found;
}

function increment(counts, key) {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function planWorkspace(workspace, base) {
  const { workspaceId, origin, status: inventoryStatus } = workspace;
  const status = origin === 'marker_absent' ? 'awaiting_origin' : inventoryStatus;
  const allTasks = workspace.tasks?.flatMap(page => page.records) ?? [];
  const allAlerts = workspace.alerts?.flatMap(page => page.records) ?? [];
  const taskGroups = task => [task.status, task.linkedLeadId !== null, task.hasSuggestion];
  const alertGroups = alert => {
    const task = allTasks[alert.taskOrdinal - 1];
    return [legacyOperationAlertDisposition(alert.version, task.status, task.version), alert.readAt !== null];
  };
  const pages = [];
  if (status === 'ready') {
    for (const [kind, locate, checkpointFor, digest, groupFor] of [
      ['tasks', operationTaskPosition, operationTaskCheckpoint, base.tasksPlanSha256, taskGroups],
      ['alerts', operationAlertPosition, operationAlertCheckpoint, base.alertsPlanSha256, alertGroups]
    ]) {
      for (const { batchNumber, records } of workspace[kind]) {
        const selection = { ...base, workspaceId, batchNumber };
        const scope = locate(selection);
        const checkpoint = checkpointProjection(checkpointFor(scope, records.length));
        const groups = new Map();
        for (const record of records) increment(groups, JSON.stringify([base.sourceManifestSha256, digest, scope.batchId, ...groupFor(record)]));
        pages.push({ kind, selection, checkpoint, groups, position: { workspaceId, stage: kind, batchNumber } });
      }
    }
  }
  const diagnostics = new Map();
  for (const { code } of workspace.diagnostics ?? []) increment(diagnostics, code);
  if (status === 'awaiting_origin') increment(diagnostics, 'operation_source_marker_absent');
  const taskStates = { open: 0, in_progress: 0, done: 0, cancelled: 0 };
  const alertStates = { current: 0, superseded: 0, terminal: 0, future: 0 };
  let readAlerts = 0;
  if (status === 'ready') {
    for (const task of allTasks) taskStates[task.status] += 1;
    for (const alert of allAlerts) {
      const [disposition, read] = alertGroups(alert);
      alertStates[disposition] += 1;
      if (read) readAlerts += 1;
    }
  }
  return { workspaceId, status, pages, expected: new Map(pages.map(page => [page.checkpoint[0], page])),
    pin: [base.sourceManifestSha256, base.tasksPlanSha256, identityBatchId(workspaceId, base.sourceManifestSha256)],
    totals: status === 'ready' ? { tasks: allTasks.length, alerts: allAlerts.length } : { tasks: 0, alerts: 0 },
    sourceTotals: workspace.totals ?? { tasks: 0, alerts: 0 }, taskStates, alertStates, readAlerts, diagnostics: Object.fromEntries(diagnostics),
    reviewTaskOrdinals: allTasks.filter(task => task.leadId !== null && task.linkedLeadId === null).map(task => task.ordinal) };
}

function verifyAudit(actual, workspace, complete) {
  if (actual.leadLinksForReview.length) throw operationTaskLeadReviewRequired(actual.leadLinksForReview[0]);
  const expected = { tasks: new Map(), alerts: new Map() };
  for (const [id, checkpoint] of actual.checkpoints) {
    const page = workspace.expected.get(id);
    if (!page || !isDeepStrictEqual(checkpoint, page.checkpoint)) throw mismatch();
    for (const [group, count] of page.groups) expected[page.kind].set(group, count);
  }
  const pins = expected.tasks.size ? [workspace.pin] : [];
  if ((complete && actual.checkpoints.size !== workspace.expected.size) || !isDeepStrictEqual(pins, actual.pins)
    || !isDeepStrictEqual(expected.tasks, actual.tasks) || !isDeepStrictEqual(expected.alerts, actual.alerts)) throw mismatch();
}

async function verifyExisting(repository, source, { kind, selection }) {
  const page = readPreparedLegacyOperationBatch(source, selection, kind, { includeTaskLeads: kind === 'alerts' });
  const expected = page[kind];
  const saved = await repository.readBatch(selection, { taskLeadReferences: page.taskLeadReferences });
  const comparable = kind === 'tasks' ? saved : saved.map(({ disposition, dispatchPaused, ...alert }) => {
    if (dispatchPaused !== true) throw mismatch();
    return alert;
  });
  if (kind === 'tasks') assertOperationTaskLeadReferences(expected, new Map(saved.map(task => [task.ordinal, task])));
  if (!isDeepStrictEqual(expected, comparable)) throw mismatch();
}

/** Coordinate an offline operations import and return only counts, status and checkpoints. */
export async function importLegacyOperations(ports, directory, acceptedInventory, {
  inboxBatchSize = 100, inboxPageSize = 80, historyBatchSize = 100, batchSize = 100
} = {}) {
  if (![inboxBatchSize, historyBatchSize, batchSize].every(value => Number.isInteger(value) && value >= 1 && value <= 100)
    || !Number.isInteger(inboxPageSize) || inboxPageSize < 1 || inboxPageSize > 80) throw new TypeError('Informe os tamanhos válidos da carga de operações.');
  const atPosition = operationPositions();
  const { manifest, prepared } = await atPosition({ stage: 'source' }, async () => {
    const manifest = structuredClone(acceptedInventory);
    return { manifest, prepared: await prepareLegacyOperationImport(directory, manifest, { batchSize }) };
  });
  const { manifestSha256, planSha256: tasksPlanSha256 } = prepared.plan;
  const alertsPlanSha256 = legacyOperationAlertPlanSha256(tasksPlanSha256);
  const base = { sourceManifestSha256: manifestSha256, tasksPlanSha256, alertsPlanSha256, batchSize };
  const workspaces = prepared.plan.workspaces.map(workspace => planWorkspace(workspace, base));
  const workspaceIds = workspaces.map(workspace => workspace.workspaceId);
  const reviewTaskOrdinals = workspaces.flatMap(workspace => workspace.reviewTaskOrdinals.map(taskOrdinal => ({
    workspace_id: workspace.workspaceId, task_ordinal: taskOrdinal
  })));
  const audit = () => atPosition({ stage: 'destination' }, () => auditDestination(ports, workspaceIds, reviewTaskOrdinals, manifestSha256));
  const initial = await audit();
  for (const workspace of workspaces) {
    await atPosition({ workspaceId: workspace.workspaceId, stage: 'preflight' }, () => verifyAudit(initial.get(workspace.workspaceId), workspace, false));
  }
  await atPosition({ stage: 'commercial' }, async () => {
    const verified = await verifyLegacyCommercialPrerequisites(ports, directory, manifest, { batchSize: inboxBatchSize, pageSize: inboxPageSize, historyBatchSize });
    if (verified.manifestSha256 !== manifestSha256) throw mismatch();
  });

  const repositories = { tasks: createOperationTaskRepository(ports), alerts: createOperationAlertRepository(ports) };
  const active = workspaces.filter(workspace => workspace.pages.length);
  const replayed = new Map();
  await atPosition({ stage: 'origin' }, () => prepared.authorize(active.map(workspace => workspace.workspaceId), ports.legacyCustody, async open => {
    for (const workspace of active) {
      const { workspaceId, pages } = workspace;
      const completed = initial.get(workspaceId).checkpoints;
      await atPosition({ workspaceId, stage: 'source' }, () => open(workspaceId, async source => {
        for (const page of pages) {
          if (completed.has(page.checkpoint[0])) await atPosition(page.position, () => verifyExisting(repositories[page.kind], source, page));
        }
        replayed.set(workspaceId, completed.size);
        for (const page of pages) {
          if (completed.has(page.checkpoint[0])) continue;
          await atPosition(page.position, async () => {
            const result = await repositories[page.kind].importPreparedBatch(source, page.selection);
            if (!isDeepStrictEqual(checkpointProjection(result), page.checkpoint)) throw mismatch();
            if (result.replayed) increment(replayed, workspaceId);
          });
        }
      }));
    }
  }));

  const final = await audit();
  const report = [];
  for (const workspace of workspaces) {
    const { workspaceId, status, totals, sourceTotals, taskStates, alertStates, readAlerts, diagnostics, pages } = workspace;
    await atPosition({ workspaceId, stage: 'reconcile' }, () => verifyAudit(final.get(workspaceId), workspace, true));
    report.push({ workspaceId, status, totals: { ...totals, checkpoints: pages.length }, sourceTotals, taskStates, alertStates, readAlerts,
      diagnostics, replayed: replayed.get(workspaceId) ?? 0 });
  }
  return { manifestSha256, tasksPlanSha256, alertsPlanSha256, dispatchPaused: true, workspaces: report };
}
