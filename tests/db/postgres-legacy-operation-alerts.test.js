import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createOperations } from '../../src/operations/index.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { legacyOperationAlertPlanSha256, planLegacyOperationTasks, readLegacyOperationAlertBatch } from '../../src/db/legacy/operation-tasks.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { createOperationAlertRepository } from '../../src/db/operations/alerts.js';
import { createOperationTaskRepository } from '../../src/db/operations/tasks.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_OPERATION_ALERTS_MISMATCH' };
const invalid = { code: 'LEGACY_OPERATION_TASKS_INVALID' };
const marker = 'MIG27_PRIVADO';
const sameTaskId = 'mig27-tarefa-original';
const sameAlertId = 'mig27-alerta-original';
const encryptionIds = ['mig27-first', 'mig27-second'];
const rawDue = '2026-11-28T18:12:00-03:00';
const rawRead = '2026-11-28T18:14:00-03:00';
const at = minute => `2026-11-28T21:${String(minute).padStart(2, '0')}:00.000Z`;
const owner = { id: 'owner', name: 'Gestor', permissions: ['tasks.view_team', 'tasks.manage'] };

function seed(directory, workspaceId, member) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  const team = () => member ? [owner, member] : [owner];
  let time = 1;
  let op;
  try {
    const lead = crm.captureLead({ channel: 'email', name: marker, address: 'mig27-lead@example.test', createdAt: at(0) });
    op = createOperations({ directory, workspaceId, crm, team, now: () => Date.parse(at(time)) });
    const primary = op.createTask({ title: marker, leadId: lead.id, dueAt: at(10), assigneeId: member?.id ?? owner.id, alertMinutes: 3 }, owner);
    if (!member) {
      time = 11;
      assert.equal(op.checkDue().created, 1);
      return { primary, current: op.notifications(owner), history: null };
    }
    op.createTask({ title: marker, dueAt: at(11), status: 'cancelled' }, owner);
    const terminal = op.createTask({ title: marker, dueAt: at(20), alertMinutes: 1 }, owner);
    time = 8;
    assert.equal(op.checkDue().created, 1);
    const history = op.notifications(member)[0];
    time = 9;
    op.acknowledgeNotification(history.id, member);
    op.updateTask(primary.id, { dueAt: at(12), assigneeId: owner.id }, owner);
    time = 10;
    assert.equal(op.checkDue().created, 1);
    time = 13;
    assert.equal(op.checkDue().created, 1);
    time = 14;
    op.acknowledgeNotification(op.notifications(owner)[0].id, owner);
    time = 19;
    assert.equal(op.checkDue().created, 1);
    time = 20;
    op.updateTask(terminal.id, { status: 'done' }, owner);
    assert.deepEqual(op.notifications(member), []);
    return { primary, current: op.notifications(owner), history };
  } finally { op?.close(); crm.close(); }
}

function adjust(directory, { primary, current, history }) {
  using db = new DatabaseSync(join(directory, 'operations.sqlite'), { enableForeignKeyConstraints: false });
  db.prepare('UPDATE op_tasks SET id=? WHERE id=?').run(sameTaskId, primary.id);
  db.prepare('UPDATE op_alerts SET task_id=? WHERE task_id=?').run(sameTaskId, primary.id);
  db.prepare('UPDATE op_alerts SET id=? WHERE id=?').run(sameAlertId, current[0].id);
  if (!history) return;
  db.prepare("UPDATE op_alerts SET read_at=?, payload=json_set(payload,'$.dueAt',?) WHERE id=?").run(rawRead, rawDue, sameAlertId);
  db.prepare(`INSERT INTO op_alerts (id,task_id,user_id,type,task_version,payload,created_at,read_at)
    VALUES (?,?,?,'overdue',9,?,?,NULL)`).run('mig27-versao-futura', sameTaskId, owner.id,
    JSON.stringify({ message: `${marker}-futuro`, dueAt: at(41) }), at(21));
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig27-');
  const email = 'mig27-owner@example.test';
  const memberPassword = 'Senha sintética de alertas cifrados';
  let peer, member, peerDirectory, root, second;
  const auth = createAuth({ directory, ownerEmail: email });
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password: memberPassword }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    member = auth.createTeamMember({ email: 'mig27-responsavel@example.test', name: 'Histórico', password: memberPassword, jobRole: 'sdr' }, request).member;
    peer = auth.createWorkspace({ name: 'Empresa de alertas secundária' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    mkdirSync(peerDirectory, { recursive: true });
    root = seed(directory, 'default', member);
    second = seed(peerDirectory, peer);
    adjust(directory, root);
    adjust(peerDirectory, second);
    auth.updateTeamMember(member.id, { active: false }, request);
  } finally { auth.close(); }
  const keys = new Map();
  for (const [id, folder] of [['default', directory], [peer, peerDirectory]]) {
    const path = join(folder, 'operations-vault.key');
    keys.set(id, readFileSync(path));
    renameSync(path, join(folder, 'synthetic-mig27-custody.key'));
  }
  const inventory = await inventoryLegacyCopy(directory);
  const batchSize = 2;
  const plan = await planLegacyOperationTasks(directory, inventory, { batchSize });
  const alertsPlanSha256 = legacyOperationAlertPlanSha256(plan.planSha256);
  const pagesFor = domain => plan.workspaces.flatMap(workspace => workspace[domain].map(({ batchNumber }) => ({ workspaceId: workspace.workspaceId,
    tasksPlanSha256: plan.planSha256, alertsPlanSha256, sourceManifestSha256: plan.manifestSha256, batchNumber, batchSize })));
  const custody = { getLegacyKey(scope) {
    assert.equal(scope.sourceManifestSha256, plan.manifestSha256);
    return keys.get(scope.workspaceId);
  } };
  return { directory, inventory, peer, peerDirectory, member, plan, taskPages: pagesFor('tasks'), alertPages: pagesFor('alerts'),
    root, second, custody, keys };
}

function destinationKeys() {
  const keys = new Map();
  const read = ({ workspaceId, purpose, keyId }) => {
    const id = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(id)) keys.set(id, randomBytes(32));
    return keys.get(id);
  };
  return {
    active: encryptionIds[0],
    blocked: null,
    getActiveKey(scope) {
      const id = scope.purpose === 'operation-alert' ? this.active : 'mig27-fixture';
      return { id, key: scope.purpose === this.blocked ? null : read({ ...scope, keyId: id }) };
    },
    getKey(scope) { return scope.purpose === this.blocked ? null : read(scope); },
    readLookupKeyIds: () => ['mig27-fixture']
  };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('abre páginas autenticadas de alertas e conserva leitura, horário e ordem do runtime', async t => {
  const { directory, inventory, alertPages, root, second, member, custody } = await fixture(t);
  const pages = [];
  for (const page of alertPages) pages.push((await readLegacyOperationAlertBatch(directory, inventory, page, custody)).alerts);
  const rows = pages.flat();
  assert.deepEqual(pages.map(page => page.length), [2, 2, 1, 1]);
  assert.deepEqual(rows.slice(0, 5).map(row => [row.ordinal, row.version, row.current]), [
    [1, '9', false], [2, '1', false], [3, '2', true], [4, '2', true], [5, '1', false]
  ]);
  assert.equal(rows[1].taskOrdinal, 3);
  assert.deepEqual(rows[2].sourceReadAt, rawRead);
  assert.deepEqual(rows[2].sourceDueAt, rawDue);
  const visible = ['type', 'createdAt', 'readAt', 'dueAt', 'message'];
  assert.deepEqual(rows.slice(0, 5).filter(({ current }) => current).map(row => visible.map(key => row[key])),
    root.current.map(row => visible.map(key => row[key])));
  assert.deepEqual(visible.filter(key => key !== 'readAt').map(key => rows[4][key]), visible.filter(key => key !== 'readAt').map(key => root.history[key]));
  assert.deepEqual([rows[4].readAt, rows[4].userId, rows[4].userActive], [at(9), member.id, false]);
  assert.deepEqual([rows[2].taskId, rows.at(-1).taskId, rows[2].id, rows.at(-1).id], [sameTaskId, sameTaskId, sameAlertId, sameAlertId]);
  assert.equal(rows.at(-1).message, second.current[0].message);
  await assert.rejects(() => readLegacyOperationAlertBatch(directory, inventory, { ...alertPages[0], alertsPlanSha256: '0'.repeat(64) }, custody), invalid);
  await assert.rejects(() => readLegacyOperationAlertBatch(directory, inventory, alertPages[0], { getLegacyKey: () => null }),
    { code: 'LEGACY_OPERATION_KEY_UNAVAILABLE' });
});

test('recusa cópia alterada e conteúdos inválidos somente quando a página privada correspondente é lida', async t => {
  const { directory, inventory, alertPages, custody, keys } = await fixture(t);
  {
    using db = new DatabaseSync(join(directory, 'operations.sqlite'));
    db.prepare("UPDATE op_alerts SET payload='[]' WHERE created_at=?").run(at(8));
  }
  let custodyCalls = 0;
  await assert.rejects(() => readLegacyOperationAlertBatch(directory, inventory, alertPages[0], { getLegacyKey(scope) {
    custodyCalls += 1;
    return custody.getLegacyKey(scope);
  } }), { code: 'LEGACY_INVENTORY_MISMATCH' });
  assert.equal(custodyCalls, 0);
  const accepted = await inventoryLegacyCopy(directory);
  const plan = await planLegacyOperationTasks(directory, accepted, { batchSize: 2 });
  const selection = { ...alertPages[0], tasksPlanSha256: plan.planSha256, alertsPlanSha256: legacyOperationAlertPlanSha256(plan.planSha256) };
  const currentCustody = { getLegacyKey: ({ workspaceId }) => keys.get(workspaceId) };
  assert.equal((await readLegacyOperationAlertBatch(directory, accepted, selection, currentCustody)).alerts.length, 2);
  await assert.rejects(() => readLegacyOperationAlertBatch(directory, accepted, { ...selection, batchNumber: 3 }, currentCustody), invalid);
});

test('carga e restaura os alertas cifrados por versão e destinatário com efeitos pausados', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 90_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  const pool = connect('crm_operation_alerts_fixture');
  const auditPool = connect('crm_operation_alerts_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_operation_alerts_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const { directory, inventory, taskPages, alertPages, custody, peer, member } = await fixture(t);
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createOperationAlertRepository({ pool: db, keyProvider });
  const archived = (db, workspaceId, actor, allowLead) => withWorkspaceTransaction(db, workspaceId, tx =>
    repository(db).readArchivedInTransaction(tx, workspaceId, actor, references =>
      createOperationTaskRepository({ pool: db, keyProvider }).readArchivedInTransaction(tx, workspaceId, actor, { mine: '1' },
        async id => allowLead && id === '1', { references })));
  const importPage = (page = alertPages[0], db = pool) => repository(db).importBatch(directory, inventory, page, custody);
  const checkpoints = [];
  const counts = async () => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.operation_alerts) AS alerts,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='alertas-operacionais') AS batches`)).rows[0];

  await t.test('exige todas as tarefas da página e reverte alertas junto ao checkpoint', async () => {
    const options = { pool, auditPool, keyProvider };
    const batchOptions = { batchSize: 4, pageSize: 4, historyBatchSize: 4 };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig27-'));
    await importLegacyInbox({ ...options, store, readLookupKeyIds: keyProvider.readLookupKeyIds }, directory, inventory, batchOptions);
    await importLegacyCommercial(options, directory, inventory, batchOptions);
    const tasks = createOperationTaskRepository(options);
    const importTaskPage = page => tasks.importBatch(directory, inventory, page, custody);
    await importTaskPage(taskPages[0]);
    await assert.rejects(() => importPage(), { code: 'IMPORT_OPERATION_TASKS_MISMATCH' });
    for (const page of taskPages.slice(1)) await importTaskPage(page);

    keyProvider.blocked = 'operation-alert';
    try { await assert.rejects(() => importPage(), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.blocked = null; }
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.operation_alerts')) throw new Error('Falha sintética depois da escrita.');
      return result;
    });
    await assert.rejects(() => importPage(alertPages[0], interrupted), /Falha sintética/);
    assert.deepEqual(await counts(), { alerts: 0, batches: 0 });
  });

  await t.test('recusa vínculo adulterado e duplicidade entre páginas após rotação', async () => {
    const mutateInsert = (rowChanges, predicate) => intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.operation_alerts')) return client.query(sql, args);
      const rows = JSON.parse(args[8]);
      const changed = [{ ...rows[0], ...rowChanges }, ...rows.slice(1)];
      await assert.rejects(() => client.query(sql, [...args.slice(0, 8), JSON.stringify(changed)]), predicate);
      throw Object.assign(new Error('Restrição PostgreSQL confirmada.'), { code: '23503' });
    });
    const fakeRecipient = mutateInsert({ recipientId: randomUUID() }, { code: '23503', constraint: 'operation_alert_recipient_fk' });
    await assert.rejects(() => importPage(alertPages[0], fakeRecipient), mismatch);
    const fakeVersion = mutateInsert({ taskVersion: '7' }, { code: '23503', constraint: 'operation_alert_task_fk' });
    await assert.rejects(() => importPage(alertPages[0], fakeVersion), mismatch);
    assert.deepEqual(await counts(), { alerts: 0, batches: 0 });
    const parallel = await Promise.all([importPage(), importPage()]);
    assert.deepEqual(parallel.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(parallel.find(result => !result.replayed));
    keyProvider.active = encryptionIds[1];
    const duplicate = mutateInsert({ alertVersion: '9' }, { code: '23505', constraint: 'operation_alert_version_key' });
    await assert.rejects(() => importPage(alertPages[1], duplicate), mismatch);
    assert.deepEqual(await counts(), { alerts: 2, batches: 1 });
    for (const page of alertPages.slice(1)) checkpoints.push(await importPage(page));
    assert.deepEqual(await counts(), { alerts: 6, batches: 4 });
    const { rows } = await auditPool.query(`SELECT disposition, key_id, dispatch_paused FROM crm.operation_alerts
      WHERE workspace_id='default' ORDER BY alert_ordinal`);
    assert.deepEqual(rows.map(row => row.disposition), ['future', 'terminal', 'current', 'current', 'superseded']);
    assert.deepEqual(rows.map(row => row.key_id), [encryptionIds[0], encryptionIds[0], encryptionIds[1], encryptionIds[1], encryptionIds[1]]);
    assert.ok(rows.every(row => row.dispatch_paused));
  });

  await t.test('isola empresas e detecta alteração da leitura e da tarefa autenticada', async () => {
    assert.deepEqual((await pool.query('SELECT alert_ordinal FROM crm.operation_alerts')).rows, []);
    const { rows } = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.operation_alerts'));
    assert.deepEqual(rows, [{ workspace_id: peer }]);
    await assert.rejects(() => withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.operation_alerts SET dispatch_paused=false')), { code: '42501' });
    const alteredRead = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.operation_alerts WHERE workspace_id') && result.rows.length) result.rows[0].readMs = null;
      return result;
    });
    await assert.rejects(() => repository(alteredRead).readBatch(alertPages[1]), { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(() => importPage(alertPages[1], alteredRead), { code: 'RECORD_ENVELOPE_INVALID' });
    const selected = new Set();
    const selective = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.operation_tasks WHERE workspace_id') && sql.includes('AS ciphertext')) {
        for (const row of result.rows) selected.add(row.ordinal);
      }
      return result;
    });
    assert.equal((await repository(selective).readBatch(alertPages[0])).length, 2);
    assert.deepEqual([...selected].sort(), ['2', '3']);
    const alteredParent = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.operation_tasks WHERE workspace_id') && sql.includes('AS ciphertext') && result.rows.length) result.rows[0].status = 'cancelled';
      return result;
    });
    await assert.rejects(() => repository(alteredParent).readBatch(alertPages[0]), { code: 'RECORD_ENVELOPE_INVALID' });
  });

  await t.test('preserva alertas atuais só para o destinatário e a tarefa visível', async () => {
    const scoped = await archived(pool, 'default', owner, true);
    assert.equal(scoped.length, 2);
    assert.deepEqual(new Set(scoped.map(alert => alert.type)), new Set(['due_soon', 'overdue']));
    assert.ok(scoped.every(alert => alert.taskId === sameTaskId && alert.userId === owner.id && alert.archived));
    assert.equal(scoped.find(alert => alert.id === sameAlertId).readAt, new Date(rawRead).toISOString());
    assert.deepEqual(await archived(pool, 'default', member, true), []);
    assert.equal((await archived(pool, peer, owner, true)).length, 1);
    const denied = intercept(pool, (client, sql, args) => {
      assert.ok(!(sql.includes('FROM crm.operation_alerts') && sql.includes('AS ciphertext')));
      return client.query(sql, args);
    });
    assert.deepEqual(await archived(denied, 'default', owner, false), []);
  });

  await t.test('restaura versões, horários e estados originais com as chaves históricas', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_operation_alerts_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: alertas operacionais prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    assert.deepEqual(await archived(restored, 'default', owner, true), await archived(pool, 'default', owner, true));
    for (const [index, page] of alertPages.entries()) {
      const { alerts } = await readLegacyOperationAlertBatch(directory, inventory, page, custody);
      const reread = await repository(restored).readBatch(page);
      assert.ok(reread.every(alert => alert.dispatchPaused));
      assert.deepEqual(reread.map(({ disposition, dispatchPaused, ...source }) => source), alerts);
      assert.deepEqual(reread, await repository().readBatch(page));
      assert.deepEqual(await importPage(page, restored), { ...checkpoints[index], replayed: true });
    }
  });
});
