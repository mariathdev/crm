import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { authenticateLegacyOperationRecord } from '../operations-vault.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectAcceptedLegacyOperations, inventoryLegacyCopy } from './legacy-inventory.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const formatVersion = 1;
const fileName = 'operations.sqlite';
const statuses = ['open', 'in_progress', 'done', 'cancelled'];
const priorities = ['low', 'normal', 'high', 'urgent'];
const alertTypes = ['due_soon', 'overdue'];
const operationFile = file => file === fileName || file.endsWith(`/${fileName}`);
const preparedSources = new WeakMap();

function invalid(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_OPERATION_TASKS_INVALID' });
}

export function legacyOperationTaskPlanSha256(manifestSha256, batchSize) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.operation-tasks', formatVersion, manifestSha256, batchSize])).digest('hex');
}

export function legacyOperationAlertPlanSha256(tasksPlanSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.operation-alerts', formatVersion, tasksPlanSha256])).digest('hex');
}

export function legacyOperationAlertDisposition(alertVersion, taskStatus, taskVersion) {
  if (BigInt(alertVersion) > BigInt(taskVersion)) return 'future';
  if (taskStatus === 'done' || taskStatus === 'cancelled') return 'terminal';
  return alertVersion === taskVersion ? 'current' : 'superseded';
}

function rows(database, sql) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.iterate();
}

function numericId(value) {
  if (typeof value !== 'bigint' || value < 1n) throw invalid('Tarefa ou alerta tem uma posição numérica inválida.');
  return legacyId(value);
}

function instant(value) {
  try { return new Date(legacyUtcMillis(value)).toISOString(); }
  catch { throw invalid('Tarefa ou alerta tem data inválida ou sem fuso horário.'); }
}

function rememberId(ids, value, coordinate) {
  if (typeof value !== 'string' || !value || !value.isWellFormed() || value.includes('\0') || ids.has(value)) {
    throw invalid('Tarefa ou alerta tem um identificador inválido ou duplicado.');
  }
  ids.set(value, coordinate);
}

function knownMember(members, id) {
  if (!members.has(id)) throw invalid('Tarefa ou alerta tem autoria, responsável ou destinatário fora da sua empresa.');
  return members.get(id);
}

function hasTable(database, tables, table) {
  if (tables.has(table)) return true;
  if (database.prepare("SELECT 1 FROM main.sqlite_schema WHERE lower(name) = ? AND type IN ('table', 'view')").get(table)) {
    throw invalid('A cópia contém um objeto incompatível com as tabelas de tarefas.');
  }
  return false;
}

function readLeads(database) {
  const columns = new Set(database.prepare('PRAGMA main.table_info(leads)').all().map(row => row.name));
  const createdAt = columns.has('created_at') ? 'created_at' : 'NULL AS created_at';
  const leads = new Map();
  for (const { id, created_at } of rows(database, `SELECT id, ${createdAt} FROM main.leads`)) {
    const key = numericId(id);
    if (leads.has(key)) throw invalid('A caixa tem um identificador de lead duplicado.');
    // A data só é usada quando a cópia a representa de forma inequívoca.
    let created = null;
    try { if (created_at !== null) created = legacyUtcMillis(created_at); }
    catch { /* Older inbox schemas may contain noncanonical timestamps. */ }
    leads.set(key, created);
  }
  return leads;
}

function readTasks(database, members, leads, note) {
  const columns = new Set(database.prepare('PRAGMA main.table_info(op_tasks)').all().map(row => row.name));
  const hasSuggestions = columns.has('suggestion_key');
  if (hasSuggestions && database.prepare(`SELECT 1 FROM main.op_tasks WHERE suggestion_key IS NOT NULL GROUP BY suggestion_key
    HAVING typeof(suggestion_key) <> 'text' OR count(*) > 1 LIMIT 1`).get()) {
    throw invalid('A procedência de uma sugestão está inválida ou duplicada.');
  }
  const hasSuggestion = hasSuggestions ? "CASE WHEN length(trim(suggestion_key)) > 0 THEN 1 ELSE 0 END" : '0';
  const statement = `SELECT id, owner_user_id, assignee_id, lead_id, due_at, status, version, created_at, updated_at,
    ${hasSuggestion} AS has_suggestion,
    CASE WHEN json_valid(payload) THEN json_type(payload) END AS payload_type,
    CASE WHEN json_valid(payload) THEN EXISTS (
      SELECT 1 FROM json_each(payload) WHERE key IN ('createdBy', 'priority', 'alertMinutes', 'completedAt')
      GROUP BY key HAVING count(*) > 1
    ) END AS duplicate_fields,
    CASE WHEN json_valid(payload) THEN json_type(payload, '$.createdBy') IS NOT NULL
      AND json_extract(payload, '$.createdBy') COLLATE BINARY IS NOT owner_user_id END AS conflicting_author,
    CASE WHEN json_valid(payload) THEN json_extract(payload, '$.priority') END AS priority,
    CASE WHEN json_valid(payload) THEN json_extract(payload, '$.alertMinutes') END AS alert_minutes,
    CASE WHEN json_valid(payload) THEN json_type(payload, '$.alertMinutes') END AS alert_minutes_type,
    CASE WHEN json_valid(payload) THEN json_extract(payload, '$.completedAt') END AS completed_at
    FROM main.op_tasks ORDER BY due_at, created_at, id COLLATE BINARY`;
  const ids = new Map();
  const records = Array.from(rows(database, statement), (row, index) => {
    const ordinal = index + 1;
    const ownerActive = knownMember(members, row.owner_user_id);
    const assigneeActive = knownMember(members, row.assignee_id);
    const leadId = row.lead_id === null ? null : numericId(row.lead_id);
    const dueAt = instant(row.due_at);
    const createdAt = instant(row.created_at);
    const updatedAt = instant(row.updated_at);
    const version = numericId(row.version);
    const { status, priority } = row;
    if (row.duplicate_fields === 1n || row.conflicting_author === 1n) {
      throw invalid('O conteúdo técnico da tarefa legada contém campos repetidos ou autoria divergente.');
    }
    if (row.payload_type !== 'object' || !statuses.includes(status) || (priority !== null && !priorities.includes(priority))
      || (row.alert_minutes !== null && (row.alert_minutes_type !== 'integer' || typeof row.alert_minutes !== 'bigint'
        || row.alert_minutes < 0n || row.alert_minutes > 10080n))) {
      throw invalid('A tarefa legada tem status, prioridade ou antecedência de alerta inválida.');
    }
    const leadCreatedAt = leads.get(leadId);
    const reusedLead = Number.isFinite(leadCreatedAt) && leadCreatedAt > Date.parse(updatedAt);
    if (leadId !== null && !leads.has(leadId)) note('task_lead_missing', 'tasks', ordinal);
    else if (reusedLead) note('task_lead_newer_than_link', 'tasks', ordinal);
    const record = { ordinal, ownerUserId: row.owner_user_id, assigneeId: row.assignee_id, ownerActive, assigneeActive, leadId,
      linkedLeadId: leadId !== null && leads.has(leadId) && !reusedLead ? leadId : null, status, priority, dueAt, createdAt, updatedAt,
      completedAt: row.completed_at === null ? null : instant(row.completed_at), alertMinutes: row.alert_minutes === null ? null : Number(row.alert_minutes),
      version, hasSuggestion: row.has_suggestion === 1n, open: status === 'open' || status === 'in_progress' };
    rememberId(ids, row.id, record);
    return record;
  });
  return { ids, records };
}

function readAlerts(database, members, tasks, note) {
  const ids = new Map();
  const versions = new Set();
  return Array.from(rows(database, `SELECT id, task_id, user_id, type, task_version, created_at, read_at
    FROM main.op_alerts ORDER BY created_at DESC, id COLLATE BINARY`), (row, index) => {
    const ordinal = index + 1;
    const task = tasks.get(row.task_id);
    if (!task) throw invalid('Um alerta não referencia uma tarefa da mesma empresa.');
    const userActive = knownMember(members, row.user_id);
    const version = numericId(row.task_version);
    if (!alertTypes.includes(row.type)) throw invalid('O alerta legado tem tipo inválido.');
    const key = JSON.stringify([task.ordinal, version, row.type]);
    if (versions.has(key)) throw invalid('Há alertas repetidos para a mesma tarefa, versão e tipo.');
    versions.add(key);
    if (version === task.version && row.user_id !== task.assigneeId) throw invalid('Um alerta da versão atual está associado a outro responsável.');
    if (BigInt(version) > BigInt(task.version)) note('alert_version_ahead_of_task', 'alerts', ordinal);
    const record = { ordinal, taskOrdinal: task.ordinal, userId: row.user_id, userActive, type: row.type, version,
      createdAt: instant(row.created_at), readAt: row.read_at === null ? null : instant(row.read_at), current: task.open && version === task.version };
    rememberId(ids, row.id, ordinal);
    return record;
  });
}

function pages(records, batchSize) {
  const batches = [];
  for (let offset = 0; offset < records.length; offset += batchSize) {
    batches.push({ batchNumber: batches.length + 1, records: records.slice(offset, offset + batchSize) });
  }
  return batches;
}

function markerQuery(database, tables, fields) {
  if (!hasTable(database, tables, 'op_meta')) return [];
  const markers = database.prepare(`SELECT ${fields} FROM main.op_meta WHERE key = 'meeting_webhook' LIMIT 2`).all();
  if (markers.length > 1) throw invalid('O domínio tem mais de um marcador de origem.');
  return markers;
}

function projectWorkspace(database, tables, members, leads, batchSize) {
  const diagnostics = [];
  const note = (code, domain, ordinal) => diagnostics.push({ code, domain, ordinal });
  const tasks = readTasks(database, members, leads, note);
  const alerts = hasTable(database, tables, 'op_alerts') ? readAlerts(database, members, tasks.ids, note) : [];
  const origin = markerQuery(database, tables, '1').length ? 'custody_required' : 'marker_absent';
  const totals = { tasks: tasks.records.length, alerts: alerts.length };
  return { status: 'ready', origin, totals, diagnostics, suggestionCount: tasks.records.filter(task => task.hasSuggestion).length,
    currentAlertCount: alerts.filter(alert => alert.current).length, readAlertCount: alerts.filter(alert => alert.readAt !== null).length,
    supersededAlertCount: alerts.filter(alert => BigInt(alert.version) < BigInt(tasks.records[alert.taskOrdinal - 1].version)).length,
    tasks: pages(tasks.records, batchSize), alerts: pages(alerts, batchSize) };
}

/** Project task and alert coordinates from an accepted SQLite copy without opening the operations runtime. */
export async function planLegacyOperationTasks(directory, expectedInventory, { batchSize = 100 } = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new TypeError('Informe um tamanho de lote de tarefas de 1 a 100.');
  const manifest = structuredClone(expectedInventory);
  const leads = new Map();
  const identity = await reconcileLegacyIdentity(directory, manifest, {
    inspectInbox(database, workspaceId) { leads.set(workspaceId, readLeads(database)); }
  });
  const globalActive = new Map(identity.users.map(({ id, active }) => [id, active]));
  const members = new Map(identity.workspaceIds.map(id => [id, new Map()]));
  for (const { workspaceId, userId, active } of identity.memberships) {
    members.get(workspaceId).set(userId, active && globalActive.get(userId));
  }
  const projections = new Map();
  const checked = await inventoryLegacyCopy(directory, ({ database, tables, file, workspaceId }) => {
    if (workspaceId && operationFile(file)) {
      if (!leads.has(workspaceId) || !members.has(workspaceId)) throw invalid('As operações não têm caixa e identidade da mesma empresa.');
      projections.set(workspaceId, projectWorkspace(database, tables, members.get(workspaceId), leads.get(workspaceId), batchSize));
    }
  });
  if (!isDeepStrictEqual(checked, manifest)) throw invalid('As operações divergem do manifesto aceito.');
  const workspaces = manifest.workspaces.map(({ id, provisioned, databases }) => {
    if (!provisioned) return { workspaceId: id, status: 'unprovisioned' };
    const projection = projections.get(id);
    if (!projection) return { workspaceId: id, status: 'absent' };
    const operation = databases.find(({ file }) => operationFile(file));
    const counts = new Map(operation.tables.map(({ name, rows }) => [name, rows]));
    if (counts.get('op_tasks') !== String(projection.totals.tasks) || (counts.get('op_alerts') ?? '0') !== String(projection.totals.alerts)) {
      throw invalid('A contagem das operações diverge do manifesto aceito.');
    }
    return { workspaceId: id, ...projection };
  });
  const { manifestSha256 } = identity;
  return { formatVersion, manifestSha256, batchSize, planSha256: legacyOperationTaskPlanSha256(manifestSha256, batchSize), workspaces };
}

async function readOriginMarkers(directory, manifest, workspaceIds) {
  const markers = new Map();
  const checked = await inventoryLegacyCopy(directory, ({ database, tables, file, workspaceId: id }) => {
    if (workspaceIds.has(id) && operationFile(file)) markers.set(id, markerQuery(database, tables, 'value')[0]);
  });
  if (!isDeepStrictEqual(checked, manifest)) {
    throw invalid('A origem da cópia de operações não pôde ser confirmada com o manifesto aceito.');
  }
  return { markers, sourceManifestSha256: createHash('sha256').update(JSON.stringify(checked)).digest('hex') };
}

async function authenticateOrigin(marker, scope, getLegacyKey) {
  if (!marker) throw invalid('A origem da cópia de operações não pôde ser confirmada com o manifesto aceito.');
  if (typeof getLegacyKey !== 'function') throw new TypeError('Informe a custódia da chave de operações.');
  let provided;
  try { provided = await getLegacyKey({ ...scope }); }
  catch { /* Keep custody failures out of migration reports. */ }
  if (!Buffer.isBuffer(provided) || provided.length !== 32) {
    throw Object.assign(new Error('Chave legada de operações indisponível para a empresa.'), { code: 'LEGACY_OPERATION_KEY_UNAVAILABLE' });
  }
  const key = Buffer.from(provided);
  try { authenticateLegacyOperationRecord(key, scope.workspaceId, marker.value); }
  catch { throw invalid('O marcador cifrado de operações não confirma a empresa da cópia.'); }
  finally { key.fill(0); }
}

/** Confirm the workspace AAD using the custodian's key and the frozen SQLite copy. */
export async function verifyLegacyOperationTaskSource(directory, expectedInventory, { workspaceId, getLegacyKey } = {}) {
  if (!isPostgresWorkspaceId(workspaceId) || typeof getLegacyKey !== 'function') {
    throw new TypeError('Informe a empresa e a custódia da chave de operações.');
  }
  const { markers, sourceManifestSha256 } = await readOriginMarkers(directory, structuredClone(expectedInventory), new Set([workspaceId]));
  const scope = { workspaceId, sourceManifestSha256 };
  await authenticateOrigin(markers.get(workspaceId), scope, getLegacyKey);
  return scope;
}

function privatePayload(payload) {
  try {
    if (typeof payload !== 'string') throw new TypeError();
    const content = JSON.parse(payload);
    if (!content || typeof content !== 'object' || Array.isArray(content)) throw new TypeError();
    return content;
  } catch { throw invalid('O conteúdo privado de tarefas ou alertas é inválido.'); }
}

function privateTasks(database, batch, workspace, batchSize) {
  const issues = new Map(workspace.diagnostics.filter(({ domain }) => domain === 'tasks').map(({ ordinal, code }) => [ordinal, code]));
  const columns = new Set(database.prepare('PRAGMA main.table_info(op_tasks)').all().map(row => row.name));
  const suggestion = columns.has('suggestion_key') ? 'suggestion_key' : 'NULL AS suggestion_key';
  const found = database.prepare(`SELECT id, payload, ${suggestion}, due_at, created_at, updated_at
    FROM main.op_tasks ORDER BY due_at, created_at, id COLLATE BINARY LIMIT ? OFFSET ?`)
    .all(batchSize, (batch.batchNumber - 1) * batchSize);
  if (found.length !== batch.records.length) throw invalid('A página privada diverge do plano aceito de tarefas.');
  return found.map((row, index) => {
    const task = batch.records[index];
    const { title, description = null, assigneeName = null } = privatePayload(row.payload);
    if (typeof title !== 'string' || !title.trim() || title.length > 200
      || (description !== null && (typeof description !== 'string' || description.length > 10000))
      || (assigneeName !== null && typeof assigneeName !== 'string')) {
      throw invalid('O conteúdo da tarefa legada é inválido.');
    }
    return { ...task, id: row.id, title, description, assigneeName, suggestionKey: row.suggestion_key,
      sourceDueAt: row.due_at, sourceCreatedAt: row.created_at, sourceUpdatedAt: row.updated_at,
      leadIssue: issues.get(task.ordinal) ?? null };
  });
}

function privateAlerts(database, batch, _workspace, batchSize) {
  const found = database.prepare(`SELECT id, task_id, payload, created_at, read_at FROM main.op_alerts
    ORDER BY created_at DESC, id COLLATE BINARY LIMIT ? OFFSET ?`).all(batchSize, (batch.batchNumber - 1) * batchSize);
  if (found.length !== batch.records.length) throw invalid('A página privada diverge do plano aceito de alertas.');
  return found.map((row, index) => {
    const { message = null, dueAt: sourceDueAt = null } = privatePayload(row.payload);
    if (message !== null && (typeof message !== 'string' || message.length > 10000)) throw invalid('O conteúdo do alerta legado é inválido.');
    return { ...batch.records[index], id: row.id, taskId: row.task_id, message,
      dueAt: sourceDueAt === null ? null : instant(sourceDueAt), sourceDueAt, sourceCreatedAt: row.created_at, sourceReadAt: row.read_at };
  });
}

function chosenPage(selection, plan, workspace, domain) {
  const { workspaceId, tasksPlanSha256, batchSize = 100, batchNumber } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || typeof tasksPlanSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(tasksPlanSha256)) {
    throw new TypeError('Informe a empresa e a página do plano aceito de operações.');
  }
  const batch = workspace?.[domain]?.[batchNumber - 1];
  if (plan.planSha256 !== tasksPlanSha256 || plan.batchSize !== batchSize || !batch || workspace.workspaceId !== workspaceId
    || workspace.origin !== 'custody_required'
    || (domain === 'alerts' && legacyOperationAlertPlanSha256(tasksPlanSha256) !== selection.alertsPlanSha256)) {
    throw invalid('A página ou a origem da cópia de operações não consta no plano aceito.');
  }
  return batch;
}

/** Prepare one immutable plan and issue workspace sources that close when their callback finishes. */
export async function prepareLegacyOperationImport(directory, expectedInventory, { batchSize = 100 } = {}) {
  const manifest = structuredClone(expectedInventory);
  const plan = await planLegacyOperationTasks(directory, manifest, { batchSize });
  const workspaces = new Map(plan.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  return {
    plan: structuredClone(plan),
    checkPage(selection, domain) { chosenPage(selection, plan, workspaces.get(selection?.workspaceId), domain); },
    async authorize(workspaceIds, { getLegacyKey } = {}, run) {
      const scope = new Set(workspaceIds);
      for (const id of scope) {
        if (workspaces.get(id)?.origin !== 'custody_required') throw invalid('A empresa informada precisa de origem comprovada.');
      }
      if (scope.size) {
        const { markers, sourceManifestSha256 } = await readOriginMarkers(directory, manifest, scope);
        for (const workspaceId of scope) {
          try { await authenticateOrigin(markers.get(workspaceId), { workspaceId, sourceManifestSha256 }, getLegacyKey); }
          catch (error) { throw Object.assign(error, { workspaceId }); }
        }
      }
      let active = true;
      try {
        return await run(async (workspaceId, use) => {
          if (!active || !scope.has(workspaceId)) throw invalid('A cópia da empresa está fora da autorização atual.');
          const workspace = workspaces.get(workspaceId);
          const accepted = manifest.workspaces.find(item => item.id === workspaceId).databases.find(({ file }) => operationFile(file));
          return inspectAcceptedLegacyOperations(directory, workspaceId, accepted, async database => {
            if (!active) throw invalid('A autorização de operações foi encerrada.');
            const source = Object.freeze({});
            preparedSources.set(source, { database, plan, workspace, isActive: () => active });
            try { return await use(source); }
            finally { preparedSources.delete(source); }
          });
        });
      } finally { active = false; }
    }
  };
}

export function readPreparedLegacyOperationBatch(source, selection, domain) {
  const opened = preparedSources.get(source);
  if (!opened?.isActive() || !['tasks', 'alerts'].includes(domain)) throw invalid('A página requer uma cópia de operações autenticada e aberta.');
  const { database, plan, workspace } = opened;
  const batch = chosenPage(selection, plan, workspace, domain);
  const project = domain === 'tasks' ? privateTasks : privateAlerts;
  return { sourceManifestSha256: plan.manifestSha256, [domain]: project(database, batch, workspace, plan.batchSize) };
}

async function readPrivateOperationBatch(directory, inventory, selection, custody, domain) {
  const chosen = { ...selection };
  const prepared = await prepareLegacyOperationImport(directory, inventory, { batchSize: chosen.batchSize });
  prepared.checkPage(chosen, domain);
  return prepared.authorize([chosen.workspaceId], custody,
    open => open(chosen.workspaceId, source => readPreparedLegacyOperationBatch(source, chosen, domain)));
}

/** Authenticate the accepted copy before selecting one private task page. */
export function readLegacyOperationTaskBatch(directory, expectedInventory, selection, custody) {
  return readPrivateOperationBatch(directory, expectedInventory, selection, custody, 'tasks');
}

/** Authenticate the accepted copy before selecting one private alert page. */
export async function readLegacyOperationAlertBatch(directory, expectedInventory, selection, custody) {
  if (typeof selection?.tasksPlanSha256 !== 'string' || legacyOperationAlertPlanSha256(selection.tasksPlanSha256) !== selection.alertsPlanSha256) {
    throw invalid('Informe o plano aceito de alertas da mesma cópia de operações.');
  }
  return readPrivateOperationBatch(directory, expectedInventory, selection, custody, 'alerts');
}
