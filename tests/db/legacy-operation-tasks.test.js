import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createOperations } from '../../src/operations/index.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { legacyOperationTaskPlanSha256, planLegacyOperationTasks, readLegacyOperationTaskBatch,
  verifyLegacyOperationTaskSource } from '../../src/db/legacy/operation-tasks.js';
import { seedReusedLeadTask } from '../fixtures/legacy-task-provenance-fixture.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const marker = 'MIG25_PRIVADO';
const password = 'Senha sintética de tarefas';
const owner = { id: 'owner', name: 'Gestor', permissions: ['tasks.view_team', 'tasks.manage'] };
const invalid = { code: 'LEGACY_OPERATION_TASKS_INVALID' };
const at = minute => `2026-11-28T18:${String(minute).padStart(2, '0')}:00.000Z`;
const records = pages => pages.flatMap(page => page.records);

function change(directory, sql) {
  const database = new DatabaseSync(join(directory, 'operations.sqlite'), { enableForeignKeyConstraints: false });
  try { database.exec(sql); }
  finally { database.close(); }
}

function withOperations(directory, workspaceId, members, run) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let clock = Date.parse(at(1));
  let operations;
  try {
    const lead = crm.captureLead({ channel: 'email', address: 'lead@example.test', name: marker, createdAt: at(0) });
    operations = createOperations({ directory, workspaceId, crm, team: () => [owner, ...members], now: () => clock });
    return run(operations, lead, minute => { clock = Date.parse(at(minute)); }, crm);
  } finally {
    operations?.close();
    crm.close();
  }
}

function seedRoot(directory, alice, bob) {
  return withOperations(directory, 'default', [alice, bob], (op, lead, time) => {
    const title = marker;
    const primary = op.createTask({ title, description: marker, leadId: lead.id, dueAt: at(10), assigneeId: alice.id, priority: 'high', alertMinutes: 5 }, owner);
    const terminal = op.createTask({ title, dueAt: at(20), alertMinutes: 5, priority: 'urgent' }, owner);
    const inactive = op.createTask({ title, dueAt: at(59), alertMinutes: 0, status: 'in_progress', suggestionKey: '   ' }, { id: alice.id });
    assert.equal(inactive.suggestionKey, '');
    const suggestion = op.suggestionsForLead(lead.id, owner)[0];
    const accepted = op.acceptSuggestion(lead.id, suggestion.key, { dueAt: at(45) }, owner);
    assert.equal(op.acceptSuggestion(lead.id, suggestion.key, {}, owner).id, accepted.id);
    assert.equal(op.tasks({ leadId: lead.id }, owner).length, 2);
    time(6);
    assert.equal(op.checkDue().created, 1);
    const historical = op.notifications(alice)[0];
    time(7);
    op.acknowledgeNotification(historical.id, alice);
    time(8);
    op.updateTask(primary.id, { dueAt: at(12), assigneeId: bob.id }, owner);
    assert.deepEqual(op.notifications(alice), []);
    time(10);
    assert.equal(op.checkDue().created, 1);
    time(13);
    assert.equal(op.checkDue().created, 1);
    assert.equal(op.checkDue().created, 0);
    time(14);
    op.acknowledgeNotification(op.notifications(bob)[0].id, bob);
    time(16);
    assert.equal(op.checkDue().created, 1);
    const closedAlert = op.notifications(owner)[0];
    time(17);
    op.updateTask(terminal.id, { status: 'done' }, owner);
    assert.deepEqual(op.notifications(owner), []);
    const visibleTasks = op.tasks({}, owner);
    const visibleAlerts = op.notifications(bob);
    const personalTasks = op.tasks({}, { id: bob.id });
    assert.deepEqual(personalTasks.map(task => task.id), [primary.id]);
    assert.deepEqual(op.tasks({}, { id: alice.id }).map(task => task.id), [inactive.id]);
    return { leadId: lead.id, primary, suggestion, historical, closedAlert, visibleTasks, personalTasks, visibleAlerts };
  });
}

function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig25-');
  const email = 'owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    const addMember = name => auth.createTeamMember({ name, email: `${name}@example.test`, password, jobRole: 'sdr' }, request).member;
    const alice = addMember('alice');
    const bob = addMember('bob');
    const makeWorkspace = name => auth.createWorkspace({ name }, request).workspace.id;
    const peer = makeWorkspace('Empresa secundária');
    const absent = makeWorkspace('Empresa sem operações');
    const unprovisioned = makeWorkspace('Empresa sem caixa');
    const peerDirectory = auth.workspaceDirectory(peer);
    const emptyDirectory = auth.workspaceDirectory(absent);
    mkdirSync(peerDirectory, { recursive: true });
    mkdirSync(emptyDirectory, { recursive: true });
    openCrm(join(emptyDirectory, 'inbox.sqlite')).close();

    const root = seedRoot(directory, alice, bob);
    auth.updateTeamMember(alice.id, { active: false }, request);
    const second = withOperations(peerDirectory, peer, [], (op, lead, time) => {
      const task = op.createTask({ title: marker, leadId: lead.id, dueAt: at(10), alertMinutes: 0 }, owner);
      time(11);
      assert.equal(op.checkDue().created, 1);
      return { task, alert: op.notifications(owner)[0] };
    });
    return { directory, peerDirectory, peer, absent, unprovisioned, root, second, alice, bob };
  } finally { auth.close(); }
}

test('concilia tarefas, sugestões aceitas e alertas projetados com o runtime e duas empresas', async t => {
  const { directory, root, peer, absent, unprovisioned, second, alice, bob } = fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyOperationTasks(directory, manifest, { batchSize: 2 });
  assert.deepEqual(await planLegacyOperationTasks(directory, manifest, { batchSize: 2 }), plan);
  assert.equal(plan.planSha256, legacyOperationTaskPlanSha256(plan.manifestSha256, 2));
  assert.notEqual((await planLegacyOperationTasks(directory, manifest)).planSha256, plan.planSha256);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  const workspaces = new Map(plan.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  assert.deepEqual(workspaces.get(absent), { workspaceId: absent, status: 'absent' });
  assert.deepEqual(workspaces.get(unprovisioned), { workspaceId: unprovisioned, status: 'unprovisioned' });
  const primary = workspaces.get('default');
  const other = workspaces.get(peer);
  assert.deepEqual(primary.totals, { tasks: 4, alerts: 4 });
  assert.deepEqual(other.totals, { tasks: 1, alerts: 1 });
  assert.equal(primary.origin, 'custody_required');
  assert.equal(other.origin, 'custody_required');
  assert.deepEqual(primary.diagnostics, []);
  assert.deepEqual(other.diagnostics, []);
  for (const batches of [primary.tasks, primary.alerts]) {
    assert.deepEqual(batches.map(batch => [batch.batchNumber, batch.records.length]), [[1, 2], [2, 2]]);
  }
  const tasks = records(primary.tasks);
  const inactive = tasks.at(-1);
  const alerts = records(primary.alerts);
  assert.deepEqual(tasks.map(task => [task.status, task.dueAt, task.priority, task.assigneeId, task.ownerUserId, task.version, task.completedAt]),
    root.visibleTasks.map(task => [task.status, task.dueAt, task.priority, task.assigneeId, task.ownerUserId, String(task.version), task.completedAt]));
  assert.deepEqual(tasks.filter(task => task.ownerUserId === bob.id || task.assigneeId === bob.id).map(task => task.dueAt), root.personalTasks.map(task => task.dueAt));
  assert.equal(tasks[0].linkedLeadId, String(root.leadId));
  assert.equal(records(other.tasks)[0].linkedLeadId, String(second.task.leadId));
  assert.equal(root.leadId, second.task.leadId);
  assert.equal(tasks[1].leadId, null);
  assert.equal(tasks[1].linkedLeadId, null);
  assert.equal(tasks[1].open, false);
  assert.equal(inactive.ownerUserId, alice.id);
  assert.equal(inactive.ownerActive, false);
  assert.equal(inactive.assigneeActive, false);
  assert.equal(inactive.alertMinutes, 0);
  assert.equal(inactive.hasSuggestion, false);
  assert.equal(primary.suggestionCount, 1);
  assert.equal(tasks[2].hasSuggestion, true);
  assert.deepEqual(alerts.filter(alert => alert.current).map(alert => [alert.taskOrdinal, alert.userId, alert.type, alert.createdAt, alert.readAt]),
    root.visibleAlerts.map(alert => [root.visibleTasks.findIndex(task => task.id === alert.taskId) + 1, alert.userId, alert.type, alert.createdAt, alert.readAt]));
  assert.deepEqual(alerts.map(alert => alert.createdAt), [root.closedAlert.createdAt, ...root.visibleAlerts.map(alert => alert.createdAt), root.historical.createdAt]);
  assert.deepEqual(alerts.at(-1), { ordinal: 4, taskOrdinal: 1, userId: alice.id, userActive: false,
    type: 'due_soon', version: '1', createdAt: at(6), readAt: at(7), current: false });
  assert.equal(primary.currentAlertCount, 2);
  assert.equal(primary.readAlertCount, 2);
  assert.equal(primary.supersededAlertCount, 2);
  assert.equal(records(other.alerts)[0].type, second.alert.type);
  assert.equal(records(other.alerts)[0].current, true);
  const report = JSON.stringify(plan);
  for (const value of [marker, '@example.test', root.suggestion.key, root.primary.id, root.historical.id, second.task.id]) {
    assert.equal(report.includes(value), false);
  }
});

test('edição após mesclagem e reaproveitamento do ID mantém o vínculo pendente na carga', async t => {
  const { directory, peer, peerDirectory, root } = fixture(t);
  const edited = withOperations(directory, 'default', [], (op, _lead, setClock, crm) => seedReusedLeadTask(crm, op, owner, at, setClock));
  {
    using db = new DatabaseSync(join(peerDirectory, 'inbox.sqlite'));
    db.prepare('UPDATE leads SET created_at=NULL').run();
  }
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyOperationTasks(directory, manifest, { batchSize: 2 });
  assert.equal(plan.planSha256, legacyOperationTaskPlanSha256(plan.manifestSha256, 2));
  const primary = plan.workspaces.find(item => item.workspaceId === 'default');
  const other = plan.workspaces.find(item => item.workspaceId === peer);
  const retained = records(primary.tasks).find(task => task.dueAt === edited.dueAt);
  assert.deepEqual([retained.leadId, retained.linkedLeadId, retained.updatedAt], [String(edited.leadId), null, at(25)]);
  assert.equal(records(primary.tasks).find(task => task.leadId === String(root.leadId)).linkedLeadId, String(root.leadId));
  assert.ok(primary.diagnostics.some(item => item.code === 'task_lead_newer_than_link' && item.ordinal === retained.ordinal));
  assert.equal(records(other.tasks)[0].linkedLeadId, null);
  assert.ok(other.diagnostics.some(item => item.code === 'task_lead_creation_unknown'));
  const result = await readLegacyOperationTaskBatch(directory, manifest, { workspaceId: 'default', tasksPlanSha256: plan.planSha256,
    batchSize: 2, batchNumber: Math.ceil(retained.ordinal / 2) }, { getLegacyKey: () => readFileSync(join(directory, 'operations-vault.key')) });
  const original = result.tasks.find(task => task.id === edited.id);
  assert.deepEqual([original.title, original.leadId, original.linkedLeadId, original.leadIssue],
    [edited.title, String(edited.leadId), null, 'task_lead_newer_than_link']);
});

test('identifica referências de lead ausentes ou reaproveitadas e versões futuras sem promover o alerta', async t => {
  const { directory } = fixture(t);
  const inbox = new DatabaseSync(join(directory, 'inbox.sqlite'));
  try { inbox.prepare('UPDATE leads SET created_at=? WHERE id=1').run(at(27)); }
  finally { inbox.close(); }
  change(directory, `UPDATE op_tasks SET lead_id=42 WHERE status='in_progress';
    UPDATE op_alerts SET task_version=99 WHERE type='overdue'`);
  const plan = await planLegacyOperationTasks(directory, await inventoryLegacyCopy(directory));
  const workspace = plan.workspaces.find(item => item.workspaceId === 'default');
  assert.deepEqual(workspace.diagnostics, [
    { code: 'task_lead_newer_than_link', domain: 'tasks', ordinal: 1 },
    { code: 'task_lead_newer_than_link', domain: 'tasks', ordinal: 3 },
    { code: 'task_lead_missing', domain: 'tasks', ordinal: 4 },
    { code: 'alert_version_ahead_of_task', domain: 'alerts', ordinal: 2 }
  ]);
  assert.deepEqual(records(workspace.tasks).map(task => [task.leadId, task.linkedLeadId]), [['1', null], [null, null], ['1', null], ['42', null]]);
  assert.equal(records(workspace.alerts)[1].current, false);
  assert.equal(workspace.currentAlertCount, 1);
});

test('recusa alteração após o manifesto e responsáveis exclusivos de outra empresa', async t => {
  const { directory, peerDirectory, alice } = fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const database = new DatabaseSync(join(peerDirectory, 'operations.sqlite'));
  try { database.prepare('UPDATE op_tasks SET assignee_id=?').run(alice.id); }
  finally { database.close(); }
  await assert.rejects(() => planLegacyOperationTasks(directory, manifest), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const fresh = await inventoryLegacyCopy(directory);
  await assert.rejects(() => planLegacyOperationTasks(directory, fresh), invalid);
});

test('recusa chaves de sugestão duplicadas e antecedência de alerta booleana', async t => {
  const { directory } = fixture(t);
  change(directory, "UPDATE op_tasks SET payload=json_set(payload, '$.alertMinutes', json('true')) WHERE status='in_progress'");
  await assert.rejects(async () => planLegacyOperationTasks(directory, await inventoryLegacyCopy(directory)), invalid);
  change(directory, `UPDATE op_tasks SET payload=json_set(payload, '$.alertMinutes', 0) WHERE status='in_progress';
    ALTER TABLE op_tasks RENAME TO op_tasks_original;
    CREATE TABLE op_tasks AS SELECT * FROM op_tasks_original;
    UPDATE op_tasks SET suggestion_key='${marker}'`);
  await assert.rejects(async () => planLegacyOperationTasks(directory, await inventoryLegacyCopy(directory)), invalid);
});

test('recusa autoria divergente e campos técnicos duplicados, inclusive com chave JSON escapada', async t => {
  const { directory } = fixture(t);
  change(directory, "UPDATE op_tasks SET payload=json_set(payload, '$.createdBy', 'other') WHERE status='in_progress'");
  await assert.rejects(async () => planLegacyOperationTasks(directory, await inventoryLegacyCopy(directory)), invalid);
  change(directory, String.raw`UPDATE op_tasks SET payload='{"priority":"normal","pr\u0069ority":"urgent"}' WHERE status='in_progress'`);
  await assert.rejects(async () => planLegacyOperationTasks(directory, await inventoryLegacyCopy(directory)), invalid);
});

test('origem exige custódia da empresa e recusa a cópia de outra empresa mesmo com IDs coincidentes', async t => {
  const { directory, peer, peerDirectory, second } = fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyOperationTasks(directory, manifest);
  const key = readFileSync(join(peerDirectory, 'operations-vault.key'));
  const scope = { workspaceId: peer, sourceManifestSha256: plan.manifestSha256 };
  const getLegacyKey = received => {
    assert.deepEqual(received, scope);
    return key;
  };
  assert.deepEqual(await verifyLegacyOperationTaskSource(directory, manifest, { workspaceId: peer, getLegacyKey }), scope);
  assert.deepEqual(key, readFileSync(join(peerDirectory, 'operations-vault.key')));
  await assert.rejects(() => verifyLegacyOperationTaskSource(directory, manifest, { workspaceId: peer, getLegacyKey: () => undefined }),
    { code: 'LEGACY_OPERATION_KEY_UNAVAILABLE' });

  const keepOwned = "DELETE FROM op_tasks WHERE owner_user_id<>'owner' OR assignee_id<>'owner'; DELETE FROM op_alerts";
  change(directory, keepOwned);
  copyFileSync(join(directory, 'operations.sqlite'), join(peerDirectory, 'operations.sqlite'));
  const swapped = await inventoryLegacyCopy(directory);
  const projection = (await planLegacyOperationTasks(directory, swapped)).workspaces.find(workspace => workspace.workspaceId === peer);
  assert.equal(projection.origin, 'custody_required');
  assert.ok(records(projection.tasks).some(task => task.linkedLeadId === String(second.task.leadId)));
  let requested = false;
  await assert.rejects(() => verifyLegacyOperationTaskSource(directory, manifest, { workspaceId: peer, getLegacyKey: () => {
    requested = true;
    return key;
  } }), invalid);
  assert.equal(requested, false);
  const wrongCompanyKey = readFileSync(join(directory, 'operations-vault.key'));
  await assert.rejects(() => verifyLegacyOperationTaskSource(directory, swapped, { workspaceId: peer, getLegacyKey: () => wrongCompanyKey }), invalid);
});

test('lê tabelas antigas de tarefas sem coluna de sugestão ou caixa de alertas', async t => {
  const { directory, peer, peerDirectory } = fixture(t);
  change(peerDirectory, `DROP TABLE op_alerts; DROP TABLE op_meta;
    ALTER TABLE op_tasks RENAME TO op_tasks_original;
    CREATE TABLE op_tasks AS SELECT id, assignee_id, owner_user_id, lead_id, due_at, status, version, payload, created_at, updated_at FROM op_tasks_original;
    DROP TABLE op_tasks_original`);
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyOperationTasks(directory, manifest);
  const workspace = plan.workspaces.find(item => item.workspaceId === peer);
  assert.deepEqual(workspace.totals, { tasks: 1, alerts: 0 });
  assert.equal(workspace.origin, 'marker_absent');
  assert.equal(records(workspace.tasks)[0].hasSuggestion, false);
  assert.deepEqual(workspace.alerts, []);
  await assert.rejects(() => verifyLegacyOperationTaskSource(directory, manifest, { workspaceId: peer, getLegacyKey: () => {
    assert.fail('Custódia não precisaria ser consultada.');
  } }), invalid);
});
