import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { identityBatchId, isLegacyActorId, matchesImportedActivity } from './import-memberships.js';
import { legacyOperationTaskPlanSha256, operationTaskLeadIssues, readLegacyOperationTaskBatch, readPreparedLegacyOperationBatch } from './legacy-operation-tasks.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from './postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption, withPinnedImportKey } from './record-encryption.js';

const domain = 'tarefas-operacionais';
const version = 1;
const digestPattern = /^[0-9a-f]{64}$/;
const identityPurpose = 'operation-task-identity';
const reportedTaskLeadOrdinals = new WeakMap();

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de tarefas.'), { code: 'IMPORT_OPERATION_TASKS_MISMATCH' });
}

export function operationTaskLeadReviewRequired(taskOrdinal) {
  if (!Number.isSafeInteger(taskOrdinal) || taskOrdinal < 1) throw mismatch();
  const error = Object.assign(new Error('A referência ao lead de uma tarefa precisa ser conciliada.'), { code: 'OPERATION_TASK_LEAD_REVIEW_REQUIRED', taskOrdinal });
  reportedTaskLeadOrdinals.set(error, taskOrdinal);
  return Object.freeze(error);
}

export function reportedTaskLeadOrdinal(error) {
  return reportedTaskLeadOrdinals.get(error);
}

export function assertOperationTaskLeadReferences(expected, saved) {
  for (const { ordinal, leadId, linkedLeadId } of expected) {
    const task = saved.get(ordinal);
    if (!task) throw mismatch();
    if (task.leadId !== leadId || task.linkedLeadId !== linkedLeadId) throw operationTaskLeadReviewRequired(ordinal);
  }
}

export function operationTaskPosition({ workspaceId, sourceManifestSha256, tasksPlanSha256, batchSize = 100, batchNumber } = {}) {
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || [sourceManifestSha256, tasksPlanSha256].some(value => typeof value !== 'string' || !digestPattern.test(value))) {
    throw new TypeError('Informe a empresa, a raiz e a posição no plano aceito de tarefas.');
  }
  if (legacyOperationTaskPlanSha256(sourceManifestSha256, batchSize) !== tasksPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.operation-task-batch', version, workspaceId, tasksPlanSha256, batchNumber]);
  return { workspaceId, sourceManifestSha256, tasksPlanSha256, batchSize, batchNumber, batchId,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256) };
}

export function operationTaskCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.tasksPlanSha256, batchNumber: scope.batchNumber,
    transformVersion: version, expectedCount };
}

function coordinates({ ordinal, batchPosition, idDigest, suggestionDigest, ownerUserId, assigneeId, linkedLeadId, status, taskVersion, dueMs, alertsPaused }) {
  return { ordinal, batchPosition, idDigest, suggestionDigest, ownerUserId, assigneeId, linkedLeadId, status, taskVersion, dueMs, alertsPaused };
}

function context({ workspaceId, sourceManifestSha256, tasksPlanSha256, identityBatchId, batchNumber, batchSize, batchId }, pin, row) {
  return { workspaceId, purpose: 'operation-task',
    recordId: JSON.stringify([sourceManifestSha256, tasksPlanSha256, identityBatchId, batchId, batchNumber, batchSize, pin.id,
      ...Object.values(coordinates(row))]) };
}

function positiveId(value) {
  return typeof value === 'string' && legacyId(value) === value;
}

function taskDueMillis(task) {
  try {
    const dueMs = legacyUtcMillis(task.sourceDueAt);
    if (new Date(dueMs).toISOString() !== task.dueAt
      || new Date(legacyUtcMillis(task.sourceCreatedAt)).toISOString() !== task.createdAt
      || new Date(legacyUtcMillis(task.sourceUpdatedAt)).toISOString() !== task.updatedAt
      || (task.completedAt !== null && new Date(legacyUtcMillis(task.completedAt)).toISOString() !== task.completedAt)
      || !positiveId(task.version) || (task.leadId !== null && !positiveId(task.leadId))) throw mismatch();
    return String(dueMs);
  } catch { throw mismatch(); }
}

function prepareTasks(tasks, scope, digest, ordinals) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > scope.batchSize) throw mismatch();
  const { workspaceId, sourceManifestSha256, batchSize, batchNumber } = scope;
  const offset = (batchNumber - 1) * batchSize;
  const identityDigest = (type, value) => digest(['follow-leadz.crm.operation-task-identity', version, workspaceId, sourceManifestSha256, type, value]);
  return tasks.map((task, index) => {
    const ordinal = ordinals ? ordinals[index] : offset + index + 1;
    const batchPosition = ordinal - offset;
    if (task?.ordinal !== ordinal) throw mismatch();
    const { id, suggestionKey, ownerUserId, assigneeId, leadId, linkedLeadId, status, version: taskVersion, leadIssue } = task;
    const validLead = leadIssue === null
      ? linkedLeadId === leadId
      : leadId !== null && linkedLeadId === null && operationTaskLeadIssues.includes(leadIssue);
    if (!validLead || typeof id !== 'string' || !id || !id.isWellFormed() || id.includes('\0')
      || (suggestionKey !== null && (typeof suggestionKey !== 'string' || !suggestionKey.isWellFormed() || suggestionKey.includes('\0')
        || suggestionKey !== suggestionKey.trim() || suggestionKey.length > 300))
      || task.hasSuggestion !== Boolean(suggestionKey) || !ownerUserId || !assigneeId || !isLegacyActorId(ownerUserId) || !isLegacyActorId(assigneeId)
      || typeof task.ownerActive !== 'boolean' || typeof task.assigneeActive !== 'boolean'
      || !['open', 'in_progress', 'done', 'cancelled'].includes(status) || task.open !== (status === 'open' || status === 'in_progress')) {
      throw mismatch();
    }
    const row = { ordinal: String(ordinal), batchPosition, idDigest: identityDigest('task', id),
      suggestionDigest: suggestionKey ? identityDigest('suggestion', suggestionKey) : null, ownerUserId, assigneeId, linkedLeadId, status, taskVersion,
      dueMs: taskDueMillis(task), alertsPaused: true };
    return { row, data: task };
  });
}

function readPin(tx, { workspaceId, sourceManifestSha256 }) {
  return tx.query(`SELECT identity_key_id AS id, pg_catalog.encode(verification_tag, 'hex') AS "verificationTag",
    identity_batch_id::text AS "identityBatchId", pg_catalog.encode(tasks_plan_sha256, 'hex') AS "tasksPlanSha256"
    FROM crm.operation_task_import_keys WHERE workspace_id=$1 AND source_manifest_sha256=$2`,
  [workspaceId, Buffer.from(sourceManifestSha256, 'hex')]).then(({ rows: [pin] }) => pin ?? null);
}

function pinForScope(pin, { identityBatchId, tasksPlanSha256 }) {
  return { ...pin, identityBatchId, tasksPlanSha256 };
}

const taskBatchFilter = `FROM crm.operation_tasks WHERE workspace_id=$1 AND batch_id=$2
  AND source_manifest_sha256=$3 AND tasks_plan_sha256=$4 AND batch_number=$5 AND batch_size=$6
  AND identity_batch_id=$7 AND identity_key_id=$8`;

function taskBatchParameters({ workspaceId, batchId, sourceManifestSha256, tasksPlanSha256, batchNumber, batchSize, identityBatchId }, pin) {
  return [workspaceId, batchId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(tasksPlanSha256, 'hex'), batchNumber, batchSize, identityBatchId, pin.id];
}

function readRows(tx, scope, pin, ordinals = null) {
  return tx.query(`SELECT task_ordinal::text AS ordinal, batch_position AS "batchPosition", pg_catalog.encode(task_id_digest,'hex') AS "idDigest",
    pg_catalog.encode(suggestion_digest,'hex') AS "suggestionDigest", owner_user_id AS "ownerUserId", assignee_user_id AS "assigneeId",
    contact_id::text AS "linkedLeadId", status, task_version::text AS "taskVersion", due_at_ms::text AS "dueMs", alerts_paused AS "alertsPaused",
    envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce,'hex') AS nonce, pg_catalog.encode(tag,'hex') AS tag,
    pg_catalog.encode(ciphertext,'hex') AS ciphertext ${taskBatchFilter}
    AND ($9::bigint[] IS NULL OR task_ordinal=ANY($9::bigint[])) ORDER BY batch_position`,
  [...taskBatchParameters(scope, pin), ordinals]);
}

function taskActors(entries) {
  return entries.flatMap(({ data }) => [[data.ownerUserId, data.ownerActive], [data.assigneeId, data.assigneeActive]]);
}

async function sealRows(encryption, scope, pin, entries) {
  const sealed = [];
  for (const { row, data } of entries) {
    sealed.push({ ...row, ...await sealImportRecord(encryption, context(scope, pin, row), data) });
  }
  return sealed;
}

async function openRows(encryption, scope, pin, rows) {
  const tasks = [];
  for (const row of rows) tasks.push(await openImportRecord(encryption, context(scope, pin, row), row));
  return tasks;
}

async function writeRows(tx, scope, pin, entries, sealed) {
  if (!await matchesImportedActivity(tx, scope, taskActors(entries))) throw mismatch();
  const { workspaceId, identityBatchId, sourceManifestSha256, tasksPlanSha256, batchId, batchNumber, batchSize } = scope;
  const source = Buffer.from(sourceManifestSha256, 'hex');
  const plan = Buffer.from(tasksPlanSha256, 'hex');
  await tx.query(`INSERT INTO crm.operation_task_import_keys
    (workspace_id, source_manifest_sha256, identity_batch_id, tasks_plan_sha256, identity_key_id, verification_tag)
    VALUES ($1,$2,$3,$4,$5,pg_catalog.decode($6,'hex')) ON CONFLICT (workspace_id,source_manifest_sha256) DO NOTHING`,
  [workspaceId, source, identityBatchId, plan, pin.id, pin.verificationTag]);
  if (!isDeepStrictEqual(await readPin(tx, scope), pinForScope(pin, scope))) throw mismatch();

  const { rowCount } = await tx.query(`INSERT INTO crm.operation_tasks
    (workspace_id, source_manifest_sha256, tasks_plan_sha256, identity_batch_id, identity_key_id, batch_id, batch_number, batch_size,
     task_ordinal, batch_position, task_id_digest, suggestion_digest, owner_user_id, assignee_user_id, contact_id, status, task_version,
     due_at_ms, alerts_paused, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,ordinal,"batchPosition",pg_catalog.decode("idDigest",'hex'),pg_catalog.decode("suggestionDigest",'hex'),
      "ownerUserId","assigneeId","linkedLeadId",status,"taskVersion","dueMs","alertsPaused",version,"keyId",
      pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($9::jsonb) AS data(ordinal bigint, "batchPosition" integer, "idDigest" text, "suggestionDigest" text,
      "ownerUserId" text, "assigneeId" text, "linkedLeadId" bigint, status text, "taskVersion" bigint, "dueMs" bigint, "alertsPaused" boolean,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text)`,
  [workspaceId, source, plan, identityBatchId, pin.id, batchId, batchNumber, batchSize, JSON.stringify(sealed)]);
  if (!isDeepStrictEqual((await readRows(tx, scope, pin)).rows, sealed)) throw mismatch();
  return rowCount;
}

/** Offline repository for authenticated, paused task imports and recovery with authorized keys. */
export function createOperationTaskRepository({ pool, keyProvider }) {
  async function withIdentity(scope, allowNew, operation) {
    const stored = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readPin(tx, scope));
    const { workspaceId, identityBatchId, sourceManifestSha256, tasksPlanSha256 } = scope;
    if ((!stored && !allowNew) || (stored && (stored.identityBatchId !== identityBatchId || stored.tasksPlanSha256 !== tasksPlanSha256))) throw mismatch();
    return withPinnedImportKey(keyProvider, { workspaceId, purpose: identityPurpose }, stored,
      ['follow-leadz.crm.operation-task-key-pin', version, workspaceId, sourceManifestSha256, tasksPlanSha256, identityBatchId], operation);
  }

  async function readSnapshot(tx, scope, pin, ordinals) {
    const { workspaceId, batchId, tasksPlanSha256, batchNumber } = scope;
    const { rows: [saved] } = await tx.query(`SELECT record_count FROM crm.import_batches
      WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
    [workspaceId, batchId, domain, Buffer.from(tasksPlanSha256, 'hex'), version, batchNumber]);
    const { rows } = await readRows(tx, scope, pin, ordinals);
    let count = rows.length;
    if (ordinals) {
      if (rows.length !== ordinals.length) throw mismatch();
      const { rows: [total] } = await tx.query(`SELECT count(*)::int AS count ${taskBatchFilter}`, taskBatchParameters(scope, pin));
      count = total.count;
    }
    if (!rows.length || saved?.record_count !== count) throw mismatch();
    return rows;
  }

  async function authenticatedBatch(scope, { pin, digest }, ordinals) {
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readSnapshot(tx, scope, pin, ordinals));
    const tasks = await withBatchRecordEncryption(keyProvider, encryption => openRows(encryption, scope, pin, rows));
    const entries = prepareTasks(tasks, scope, digest, ordinals);
    if (!isDeepStrictEqual(rows.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
    return { rows, tasks, scope, ordinals, actors: taskActors(entries) };
  }

  async function assertBatchesUnchanged(tx, scope, pin, batches) {
    if (!isDeepStrictEqual(await readPin(tx, scope), pinForScope(pin, scope))
      || !await matchesImportedActivity(tx, scope, batches.flatMap(batch => batch.actors))) throw mismatch();
    for (const batch of batches) {
      if (!isDeepStrictEqual(await readSnapshot(tx, batch.scope, pin, batch.ordinals), batch.rows)) throw mismatch();
    }
  }

  async function readVerified(scope, identity) {
    const batch = await authenticatedBatch(scope, identity);
    await withWorkspaceTransaction(pool, scope.workspaceId, tx => assertBatchesUnchanged(tx, scope, identity.pin, [batch]));
    return batch.tasks;
  }

  function importPage(chosen, { tasks, sourceManifestSha256 }) {
    const scope = operationTaskPosition({ ...chosen, sourceManifestSha256 });
    return withIdentity(scope, true, async identity => {
      const entries = prepareTasks(tasks, scope, identity.digest);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealRows(encryption, scope, identity.pin, entries));
      let saved;
      try {
        saved = await applyImportBatch(pool, scope.workspaceId, operationTaskCheckpoint(scope, entries.length),
          tx => writeRows(tx, scope, identity.pin, entries, sealed));
      } catch (error) {
        if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
        throw error;
      }
      if (saved.replayed) {
        const previous = await readVerified(scope, identity);
        assertOperationTaskLeadReferences(tasks, new Map(previous.map(task => [task.ordinal, task])));
        if (!isDeepStrictEqual(previous, tasks)) throw mismatch();
      }
      return saved;
    });
  }

  return {
    readBatch(selection) {
      const scope = operationTaskPosition(selection);
      return withIdentity(scope, false, identity => readVerified(scope, identity));
    },
    async verifyTaskReferences(selection, ordinals) {
      const scope = operationTaskPosition(selection);
      const requested = new Set(ordinals);
      if (!requested.size || requested.size > 100 || [...requested].some(ordinal => !Number.isSafeInteger(ordinal) || ordinal < 1)) throw mismatch();
      const grouped = new Map();
      for (const ordinal of [...requested].sort((first, second) => first - second)) {
        const batchNumber = Math.ceil(ordinal / scope.batchSize);
        if (!grouped.has(batchNumber)) grouped.set(batchNumber, []);
        grouped.get(batchNumber).push(ordinal);
      }
      return withIdentity(scope, false, async identity => {
        const batches = [];
        const tasks = new Map();
        for (const [batchNumber, ids] of grouped) {
          const batch = await authenticatedBatch(operationTaskPosition({ ...scope, batchNumber }), identity, ids);
          for (const { ordinal, id, status, version, assigneeId, dueAt, leadId, linkedLeadId } of batch.tasks) {
            tasks.set(ordinal, { id, status, version, assigneeId, dueAt, leadId, linkedLeadId });
          }
          batches.push({ rows: batch.rows, actors: batch.actors, scope: batch.scope, ordinals: batch.ordinals });
        }
        if (tasks.size !== requested.size) throw mismatch();
        return { tasks, assertUnchanged: tx => assertBatchesUnchanged(tx, scope, identity.pin, batches) };
      });
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection };
      return importPage(chosen, await readLegacyOperationTaskBatch(directory, inventory, chosen, custody));
    },
    async importPreparedBatch(source, selection) {
      const chosen = { ...selection };
      return importPage(chosen, readPreparedLegacyOperationBatch(source, chosen, 'tasks'));
    }
  };
}
