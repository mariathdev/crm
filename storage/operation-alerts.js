import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { isLegacyActorId, matchesImportedActivity } from './import-memberships.js';
import { legacyOperationAlertDisposition, legacyOperationAlertPlanSha256, readLegacyOperationAlertBatch,
  readPreparedLegacyOperationBatch } from './legacy-operation-tasks.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { assertOperationTaskLeadReferences, createOperationTaskRepository, operationTaskPosition } from './operation-tasks.js';
import { withWorkspaceTransaction } from './postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption } from './record-encryption.js';

const domain = 'alertas-operacionais';
const version = 1;

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de alertas.'), { code: 'IMPORT_OPERATION_ALERTS_MISMATCH' });
}

export function operationAlertPosition(selection) {
  const scope = operationTaskPosition(selection);
  const { alertsPlanSha256 } = selection;
  if (legacyOperationAlertPlanSha256(scope.tasksPlanSha256) !== alertsPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.operation-alert-batch', version, scope.workspaceId, alertsPlanSha256, scope.batchNumber]);
  return { ...scope, alertsPlanSha256, batchId };
}

export function operationAlertCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.alertsPlanSha256, batchNumber: scope.batchNumber,
    transformVersion: version, expectedCount };
}

function coordinates({ ordinal, batchPosition, taskOrdinal, taskVersion, taskStatus, taskAssigneeId, recipientId, alertVersion,
  type, createdMs, readMs, disposition, dispatchPaused }) {
  return { ordinal, batchPosition, taskOrdinal, taskVersion, taskStatus, taskAssigneeId, recipientId, alertVersion,
    type, createdMs, readMs, disposition, dispatchPaused };
}

function context({ workspaceId, sourceManifestSha256, tasksPlanSha256, alertsPlanSha256, identityBatchId, batchId, batchNumber, batchSize }, row) {
  return { workspaceId, purpose: 'operation-alert',
    recordId: JSON.stringify([sourceManifestSha256, tasksPlanSha256, alertsPlanSha256, identityBatchId, batchId, batchNumber, batchSize,
      ...Object.values(coordinates(row))]) };
}

function timestamp(raw, normalized) {
  if (raw === null && normalized === null) return null;
  try {
    const millis = legacyUtcMillis(raw);
    if (new Date(millis).toISOString() !== normalized) throw mismatch();
    return String(millis);
  } catch { throw mismatch(); }
}

function prepareAlerts(alerts, { batchSize, batchNumber }, tasks) {
  if (!Array.isArray(alerts) || !alerts.length || alerts.length > batchSize) throw mismatch();
  return alerts.map((data, index) => {
    const batchPosition = index + 1;
    const ordinal = (batchNumber - 1) * batchSize + batchPosition;
    if (data?.ordinal !== ordinal) throw mismatch();
    const task = tasks.get(data.taskOrdinal);
    const { id, taskId, userId, type, version: alertVersion } = data;
    if (!task || task.id !== taskId || typeof id !== 'string' || !id || !id.isWellFormed() || id.includes('\0')
      || !userId || !isLegacyActorId(userId) || typeof data.userActive !== 'boolean'
      || !['due_soon', 'overdue'].includes(type) || typeof alertVersion !== 'string') throw mismatch();
    try { legacyId(alertVersion); } catch { throw mismatch(); }
    timestamp(data.sourceDueAt, data.dueAt);
    if (alertVersion === task.version && (userId !== task.assigneeId || (data.dueAt !== null && data.dueAt !== task.dueAt))) throw mismatch();
    const disposition = legacyOperationAlertDisposition(alertVersion, task.status, task.version);
    if (data.current !== (disposition === 'current')) throw mismatch();
    const row = { ordinal: String(ordinal), batchPosition, taskOrdinal: String(data.taskOrdinal), taskVersion: task.version, taskStatus: task.status,
      taskAssigneeId: task.assigneeId, recipientId: userId, alertVersion, type, createdMs: timestamp(data.sourceCreatedAt, data.createdAt),
      readMs: timestamp(data.sourceReadAt, data.readAt), disposition, dispatchPaused: true };
    return { row, data };
  });
}

function readRows(tx, { workspaceId, batchId, sourceManifestSha256, tasksPlanSha256, alertsPlanSha256,
  identityBatchId, batchNumber, batchSize }) {
  return tx.query(`SELECT alert_ordinal::text AS ordinal, batch_position AS "batchPosition", task_ordinal::text AS "taskOrdinal",
    source_task_version::text AS "taskVersion", source_task_status AS "taskStatus", source_task_assignee_id AS "taskAssigneeId",
    recipient_user_id AS "recipientId", alert_version::text AS "alertVersion", alert_type AS type, created_at_ms::text AS "createdMs",
    read_at_ms::text AS "readMs", disposition, dispatch_paused AS "dispatchPaused", envelope_version AS version, key_id AS "keyId",
    pg_catalog.encode(nonce,'hex') AS nonce, pg_catalog.encode(tag,'hex') AS tag, pg_catalog.encode(ciphertext,'hex') AS ciphertext
    FROM crm.operation_alerts WHERE workspace_id=$1 AND batch_id=$2 AND source_manifest_sha256=$3 AND tasks_plan_sha256=$4
      AND alerts_plan_sha256=$5 AND identity_batch_id=$6 AND batch_number=$7 AND batch_size=$8 ORDER BY batch_position`,
  [workspaceId, batchId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(tasksPlanSha256, 'hex'),
    Buffer.from(alertsPlanSha256, 'hex'), identityBatchId, batchNumber, batchSize]);
}

async function verifyParents(tx, scope, parents, entries) {
  await parents.assertUnchanged(tx);
  if (!await matchesImportedActivity(tx, scope, entries.map(({ data }) => [data.userId, data.userActive]))) throw mismatch();
}

async function writeRows(tx, scope, parents, entries, sealed) {
  await verifyParents(tx, scope, parents, entries);
  const { workspaceId, batchId, sourceManifestSha256, tasksPlanSha256, alertsPlanSha256, identityBatchId, batchNumber, batchSize } = scope;
  const { rowCount } = await tx.query(`INSERT INTO crm.operation_alerts (workspace_id, batch_id, source_manifest_sha256, tasks_plan_sha256,
    alerts_plan_sha256, identity_batch_id, batch_number, batch_size, alert_ordinal, batch_position, task_ordinal, source_task_version,
    source_task_status, source_task_assignee_id, recipient_user_id, alert_version, alert_type, created_at_ms, read_at_ms, dispatch_paused,
    envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,ordinal,"batchPosition","taskOrdinal","taskVersion","taskStatus","taskAssigneeId","recipientId",
      "alertVersion",type,"createdMs","readMs","dispatchPaused",version,"keyId",
      pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($9::jsonb) AS data(ordinal bigint, "batchPosition" integer, "taskOrdinal" bigint, "taskVersion" bigint,
      "taskStatus" text, "taskAssigneeId" text, "recipientId" text, "alertVersion" bigint, type text, "createdMs" bigint, "readMs" bigint,
      "dispatchPaused" boolean, version smallint, "keyId" text, nonce text, tag text, ciphertext text)`,
  [workspaceId, batchId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(tasksPlanSha256, 'hex'),
    Buffer.from(alertsPlanSha256, 'hex'), identityBatchId, batchNumber, batchSize, JSON.stringify(sealed)]);
  if (!isDeepStrictEqual((await readRows(tx, scope)).rows, sealed)) throw mismatch();
  return rowCount;
}

async function sealAlerts(encryption, scope, entries) {
  const sealed = [];
  for (const { row, data } of entries) sealed.push({ ...row, ...await sealImportRecord(encryption, context(scope, row), data) });
  return sealed;
}

async function openAlerts(encryption, scope, rows) {
  const alerts = [];
  for (const row of rows) alerts.push(await openImportRecord(encryption, context(scope, row), row));
  return alerts;
}

/** Offline migration and recovery for paused alert pages from an accepted operations copy. */
export function createOperationAlertRepository({ pool, keyProvider }) {
  const tasks = createOperationTaskRepository({ pool, keyProvider });
  const parentsFor = (scope, alerts) => tasks.verifyTaskReferences(scope, alerts.map(alert => alert.taskOrdinal));

  async function readSnapshot(tx, scope) {
    const { workspaceId, batchId, alertsPlanSha256, batchNumber } = scope;
    const { rows: [saved] } = await tx.query(`SELECT record_count FROM crm.import_batches
      WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
    [workspaceId, batchId, domain, Buffer.from(alertsPlanSha256, 'hex'), version, batchNumber]);
    const { rows } = await readRows(tx, scope);
    if (!rows.length || saved?.record_count !== rows.length) throw mismatch();
    return rows;
  }

  async function readVerified(scope, taskLeadReferences) {
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readSnapshot(tx, scope));
    const alerts = await withBatchRecordEncryption(keyProvider, encryption => openAlerts(encryption, scope, rows));
    const parents = await parentsFor(scope, alerts);
    if (taskLeadReferences) assertOperationTaskLeadReferences(taskLeadReferences, parents.tasks);
    const entries = prepareAlerts(alerts, scope, parents.tasks);
    if (!isDeepStrictEqual(rows.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
    await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
      await verifyParents(tx, scope, parents, entries);
      if (!isDeepStrictEqual(await readSnapshot(tx, scope), rows)) throw mismatch();
    });
    return entries;
  }

  async function importPage(chosen, { alerts, sourceManifestSha256, taskLeadReferences }) {
    const scope = operationAlertPosition({ ...chosen, sourceManifestSha256 });
    const parents = await parentsFor(scope, alerts);
    assertOperationTaskLeadReferences(taskLeadReferences, parents.tasks);
    const entries = prepareAlerts(alerts, scope, parents.tasks);
    const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealAlerts(encryption, scope, entries));
    let saved;
    try {
      saved = await applyImportBatch(pool, scope.workspaceId, operationAlertCheckpoint(scope, entries.length),
        tx => writeRows(tx, scope, parents, entries, sealed));
    } catch (error) {
      if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
      throw error;
    }
    if (saved.replayed && !isDeepStrictEqual(await readVerified(scope, taskLeadReferences), entries)) throw mismatch();
    return saved;
  }

  return {
    async readBatch(selection, { taskLeadReferences } = {}) {
      const entries = await readVerified(operationAlertPosition(selection), taskLeadReferences);
      return entries.map(({ data, row }) => ({ ...data, disposition: row.disposition, dispatchPaused: row.dispatchPaused }));
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection };
      return importPage(chosen, await readLegacyOperationAlertBatch(directory, inventory, chosen, custody, { includeTaskLeads: true }));
    },
    async importPreparedBatch(source, selection) {
      const chosen = { ...selection };
      return importPage(chosen, readPreparedLegacyOperationBatch(source, chosen, 'alerts', { includeTaskLeads: true }));
    }
  };
}
