import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { identityBatchId, isLegacyActorId } from './import-memberships.js';
import { legacyOperationTaskPlanSha256, readLegacyOperationTaskBatch } from './legacy-operation-tasks.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from './postgres.js';
import { withBatchRecordEncryption, withPinnedImportKey } from './record-encryption.js';

const domain = 'tarefas-operacionais';
const version = 1;
const digestPattern = /^[0-9a-f]{64}$/;
const identityPurpose = 'operation-task-identity';

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de tarefas.'), { code: 'IMPORT_OPERATION_TASKS_MISMATCH' });
}

function position({ workspaceId, sourceManifestSha256, tasksPlanSha256, batchSize = 100, batchNumber } = {}) {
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

function checkpoint(scope, expectedCount) {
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

function prepareTasks(tasks, scope, digest) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > scope.batchSize) throw mismatch();
  const { workspaceId, sourceManifestSha256, batchSize, batchNumber } = scope;
  const identityDigest = (type, value) => digest(['follow-leadz.crm.operation-task-identity', version, workspaceId, sourceManifestSha256, type, value]);
  return tasks.map((task, index) => {
    const batchPosition = index + 1;
    const ordinal = (batchNumber - 1) * batchSize + batchPosition;
    if (task?.ordinal !== ordinal) throw mismatch();
    const { id, suggestionKey, ownerUserId, assigneeId, leadId, linkedLeadId, status, version: taskVersion, leadIssue } = task;
    const validLead = leadIssue === null
      ? linkedLeadId === leadId
      : leadId !== null && linkedLeadId === null && ['task_lead_missing', 'task_lead_newer_than_link'].includes(leadIssue);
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

function readRows(tx, { workspaceId, batchId, sourceManifestSha256, tasksPlanSha256, batchNumber, batchSize, identityBatchId }, pin) {
  return tx.query(`SELECT task_ordinal::text AS ordinal, batch_position AS "batchPosition", pg_catalog.encode(task_id_digest,'hex') AS "idDigest",
    pg_catalog.encode(suggestion_digest,'hex') AS "suggestionDigest", owner_user_id AS "ownerUserId", assignee_user_id AS "assigneeId",
    contact_id::text AS "linkedLeadId", status, task_version::text AS "taskVersion", due_at_ms::text AS "dueMs", alerts_paused AS "alertsPaused",
    envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce,'hex') AS nonce, pg_catalog.encode(tag,'hex') AS tag,
    pg_catalog.encode(ciphertext,'hex') AS ciphertext FROM crm.operation_tasks WHERE workspace_id=$1 AND batch_id=$2
    AND source_manifest_sha256=$3 AND tasks_plan_sha256=$4 AND batch_number=$5 AND batch_size=$6
    AND identity_batch_id=$7 AND identity_key_id=$8 ORDER BY batch_position`,
  [workspaceId, batchId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(tasksPlanSha256, 'hex'), batchNumber, batchSize, identityBatchId, pin.id]);
}

async function verifyActors(tx, { workspaceId, identityBatchId }, entries) {
  const expected = new Map();
  for (const { data: { ownerUserId, ownerActive, assigneeId, assigneeActive } } of entries) {
    for (const [id, active] of [[ownerUserId, ownerActive], [assigneeId, assigneeActive]]) {
      if (expected.has(id) && expected.get(id) !== active) throw mismatch();
      expected.set(id, active);
    }
  }
  const { rows } = await tx.query(`SELECT user_id AS id, active AND user_active AS active
    FROM crm.imported_memberships WHERE workspace_id=$1 AND batch_id=$2 AND user_id=ANY($3::text[])`,
  [workspaceId, identityBatchId, [...expected.keys()]]);
  if (rows.length !== expected.size || rows.some(({ id, active }) => expected.get(id) !== active)) throw mismatch();
}

async function sealRows(encryption, scope, pin, entries) {
  const sealed = [];
  for (const { row, data } of entries) {
    const aad = context(scope, pin, row);
    const envelope = await encryption.seal(aad, data);
    if (!isDeepStrictEqual(await encryption.open(aad, envelope), data)) throw mismatch();
    const { version, keyId, nonce, tag, ciphertext } = envelope;
    sealed.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return sealed;
}

async function openRows(encryption, scope, pin, rows) {
  const tasks = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    tasks.push(await encryption.open(context(scope, pin, row), { version, keyId, nonce: Buffer.from(nonce, 'hex'),
      tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') }));
  }
  return tasks;
}

async function writeRows(tx, scope, pin, entries, sealed) {
  await verifyActors(tx, scope, entries);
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

  async function readVerified(scope, { pin, digest }) {
    const { workspaceId, batchId, tasksPlanSha256, batchNumber } = scope;
    const rows = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      const { rows: [saved] } = await tx.query(`SELECT record_count FROM crm.import_batches
        WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
      [workspaceId, batchId, domain, Buffer.from(tasksPlanSha256, 'hex'), version, batchNumber]);
      const { rows } = await readRows(tx, scope, pin);
      if (!rows.length || saved?.record_count !== rows.length) throw mismatch();
      return rows;
    });
    const tasks = await withBatchRecordEncryption(keyProvider, encryption => openRows(encryption, scope, pin, rows));
    const entries = prepareTasks(tasks, scope, digest);
    if (!isDeepStrictEqual(rows.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
    await withWorkspaceTransaction(pool, workspaceId, async tx => {
      if (!isDeepStrictEqual(await readPin(tx, scope), pinForScope(pin, scope))) throw mismatch();
      await verifyActors(tx, scope, entries);
    });
    return tasks;
  }

  return {
    readBatch(selection) {
      const scope = position(selection);
      return withIdentity(scope, false, identity => readVerified(scope, identity));
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection };
      const { tasks, sourceManifestSha256 } = await readLegacyOperationTaskBatch(directory, inventory, chosen, custody);
      const scope = position({ ...chosen, sourceManifestSha256 });
      return withIdentity(scope, true, async identity => {
        const entries = prepareTasks(tasks, scope, identity.digest);
        const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealRows(encryption, scope, identity.pin, entries));
        let saved;
        try {
          saved = await applyImportBatch(pool, scope.workspaceId, checkpoint(scope, entries.length),
            tx => writeRows(tx, scope, identity.pin, entries, sealed));
        } catch (error) {
          if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
          throw error;
        }
        if (saved.replayed && !isDeepStrictEqual(await readVerified(scope, identity), tasks)) throw mismatch();
        return saved;
      });
    }
  };
}
