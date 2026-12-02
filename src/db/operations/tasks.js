import { isDeepStrictEqual } from 'node:util';
import { hasPermission } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { identityBatchId, isLegacyActorId, matchesImportedActivity } from '../import/memberships.js';
import { legacyOperationTaskPlanSha256, operationTaskLeadIssues, readLegacyOperationTaskBatch, readPreparedLegacyOperationBatch } from '../legacy/operation-tasks.js';
import { legacyId, legacyUtcMillis } from '../legacy/snapshot.js';
import { isPostgresWorkspaceId, postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption, withPinnedImportKey } from '../core/record-encryption.js';

const domain = 'tarefas-operacionais';
const version = 1;
const digestPattern = /^[0-9a-f]{64}$/;
const identityPurpose = 'operation-task-identity';
const reportedTaskLeadOrdinals = new WeakMap();
const archiveLimit = () => Object.assign(new RequestError(409, 'O histórico de tarefas excede o limite da consulta. Restrinja o filtro.'),
  { code: 'OPERATION_TASK_ARCHIVE_LIMIT' });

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

function taskDto(task, now) {
  const { id, title, description, priority, dueAt, createdAt, updatedAt, completedAt, assigneeId, assigneeName,
    ownerUserId, linkedLeadId, status, version, suggestionKey, alertMinutes, open } = task;
  const publicId = value => value !== null && Number.isSafeInteger(Number(value)) ? Number(value) : value;
  return { id, title, archived: true, description: description ?? '', priority: priority ?? 'normal', dueAt, createdAt, updatedAt, completedAt,
    assigneeId, assigneeName: assigneeName ?? '', ownerUserId, createdBy: ownerUserId, leadId: publicId(linkedLeadId),
    status, version: publicId(version), suggestionKey, alertMinutes, isOverdue: open && Date.parse(dueAt) < now };
}

function taskIdentityDigest(digest, { workspaceId, sourceManifestSha256 }, type, value) {
  return digest(['follow-leadz.crm.operation-task-identity', version, workspaceId, sourceManifestSha256, type, value]);
}

function prepareTasks(tasks, scope, digest, ordinals) {
  if (!Array.isArray(tasks) || !tasks.length || tasks.length > scope.batchSize) throw mismatch();
  const { batchSize, batchNumber } = scope;
  const offset = (batchNumber - 1) * batchSize;
  const identityDigest = (type, value) => taskIdentityDigest(digest, scope, type, value);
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
  function withAcceptedIdentity(scope, stored, allowNew, operation) {
    const { workspaceId, identityBatchId, sourceManifestSha256, tasksPlanSha256 } = scope;
    if ((!stored && !allowNew) || (stored && (stored.identityBatchId !== identityBatchId || stored.tasksPlanSha256 !== tasksPlanSha256))) throw mismatch();
    return withPinnedImportKey(keyProvider, { workspaceId, purpose: identityPurpose }, stored,
      ['follow-leadz.crm.operation-task-key-pin', version, workspaceId, sourceManifestSha256, tasksPlanSha256, identityBatchId], operation);
  }
  async function withIdentity(scope, allowNew, operation) {
    const stored = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readPin(tx, scope));
    return withAcceptedIdentity(scope, stored, allowNew, operation);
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

  async function readArchivedInTransaction(tx, workspaceId, member, input, canReadLead, { references = null, includeArchivePointer = false, complete = false } = {}) {
    const { id = null, assigneeId = '', status = 'all', search = '' } = input;
    let leadId = null;
    if (input.leadId) {
      try { leadId = postgresRecordId(input.leadId); }
      catch { throw new RequestError(400, 'O filtro de contato é inválido.'); }
      if (!await canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível para este acesso.');
    }
    const { rows: sources } = await tx.query(`SELECT pg_catalog.encode(source_manifest_sha256,'hex') AS "sourceManifestSha256",
      pg_catalog.encode(tasks_plan_sha256,'hex') AS "tasksPlanSha256" FROM crm.operation_task_import_keys
      WHERE workspace_id=$1 ORDER BY source_manifest_sha256 LIMIT 2`, [workspaceId]);
    if (!sources.length) return [];
    if (sources.length > 1) throw new RequestError(409, 'Há mais de um arquivo de tarefas para esta empresa. Concilie a origem.');
    if (references && (references.sourceManifestSha256 !== sources[0].sourceManifestSha256
      || references.tasksPlanSha256 !== sources[0].tasksPlanSha256 || !Array.isArray(references.taskOrdinals)
      || references.taskOrdinals.length > 100
      || references.taskOrdinals.some(ordinal => !Number.isSafeInteger(ordinal) || ordinal < 1))) throw mismatch();

    const root = { workspaceId, ...sources[0], identityBatchId: identityBatchId(workspaceId, sources[0].sourceManifestSha256) };
    const stored = await readPin(tx, root);
    const team = input.mine !== '1' && (hasPermission(member, 'tasks.view_team') || hasPermission(member, 'tasks.manage'));
    const at = Date.now();
    const from = input.from ? Date.parse(input.from) : null;
    const until = input.until ? Date.parse(input.until) : null;
    if ((from !== null && !Number.isSafeInteger(from)) || (until !== null && !Number.isSafeInteger(until))
      || (from !== null && until !== null && from >= until)) throw new RequestError(400, 'O período de tarefas é inválido.');
    const needle = search.trim().slice(0, 100).toLocaleLowerCase('pt-BR');
    return withAcceptedIdentity(root, stored, false, async ({ pin, digest }) => {
      const idDigest = id ? Buffer.from(taskIdentityDigest(digest, root, 'task', id), 'hex') : null;
      const { rows } = await tx.query(`SELECT t.task_ordinal::text AS ordinal,t.batch_number AS "batchNumber",
        t.batch_size AS "batchSize",t.contact_id::text AS "contactId",pg_catalog.octet_length(t.ciphertext) AS bytes
        FROM crm.operation_tasks t
        WHERE t.workspace_id=$1 AND t.source_manifest_sha256=pg_catalog.decode($2,'hex')
          AND ($3::boolean OR t.owner_user_id=$4 OR t.assignee_user_id=$4)
          AND ($5::bytea IS NULL OR t.task_id_digest=$5) AND ($6='' OR t.assignee_user_id=$6)
          AND ($7::bigint IS NULL OR t.contact_id=$7)
          AND ($8='all' OR t.status=$8 OR ($8='active' AND t.status IN ('open','in_progress'))
            OR ($8='overdue' AND t.status IN ('open','in_progress') AND t.due_at_ms<$9))
          AND ($10::bigint IS NULL OR t.due_at_ms>=$10) AND ($11::bigint IS NULL OR t.due_at_ms<$11)
          AND ($12::bigint[] IS NULL OR t.task_ordinal=ANY($12))
          AND NOT EXISTS (SELECT 1 FROM crm.operation_task_records record WHERE record.workspace_id=t.workspace_id
            AND record.archive_source_manifest_sha256=t.source_manifest_sha256 AND record.archive_task_ordinal=t.task_ordinal)
        ORDER BY t.task_ordinal LIMIT 3201`,
      [workspaceId, root.sourceManifestSha256, team, member.id, idDigest, assigneeId, leadId, status, at, from, until,
        references?.taskOrdinals ?? null]);
      if (rows.length > 3200) throw archiveLimit();
      const batches = new Map(), leadAccess = new Map();
      let budget = 8 * 1024 * 1024;
      for (const row of rows) {
        if (row.contactId) {
          if (!leadAccess.has(row.contactId)) leadAccess.set(row.contactId, await canReadLead(row.contactId));
          if (!leadAccess.get(row.contactId)) continue;
        }
        budget -= row.bytes;
        if (budget < 0) throw archiveLimit();
        if (!batches.has(row.batchNumber)) batches.set(row.batchNumber, { batchSize: row.batchSize, ordinals: [] });
        const batch = batches.get(row.batchNumber);
        if (batch.batchSize !== row.batchSize) throw mismatch();
        batch.ordinals.push(Number(row.ordinal));
      }
      const tasks = await withBatchRecordEncryption(keyProvider, async encryption => {
        const accepted = [];
        for (const [batchNumber, { batchSize, ordinals }] of batches) {
          const scope = operationTaskPosition({ ...root, batchNumber, batchSize });
          const sealed = await readSnapshot(tx, scope, pin, ordinals);
          const values = await openRows(encryption, scope, pin, sealed);
          const entries = prepareTasks(values, scope, digest, ordinals);
          if (!isDeepStrictEqual(sealed.map(coordinates), entries.map(({ row }) => row))
            || !await matchesImportedActivity(tx, scope, taskActors(entries))) throw mismatch();
          for (const task of values) {
            if (id && task.id !== id) throw mismatch();
            if (task.leadIssue || (!team && member.id !== task.ownerUserId && member.id !== task.assigneeId)) continue;
            if (task.linkedLeadId && !leadAccess.get(task.linkedLeadId)) continue;
            const dto = taskDto(task, at);
            if (!needle || `${dto.title} ${dto.description} ${dto.assigneeName}`.toLocaleLowerCase('pt-BR').includes(needle)) {
              accepted.push({ ...dto, ...(references && { ordinal: task.ordinal }),
                ...(includeArchivePointer && { archiveManifest: root.sourceManifestSha256, archiveOrdinal: String(task.ordinal) }) });
            }
          }
        }
        return accepted;
      });
      if (complete && tasks.length > 1000) throw archiveLimit();
      return tasks.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, 1000);
    });
  }

  return {
    readArchivedInTransaction,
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
