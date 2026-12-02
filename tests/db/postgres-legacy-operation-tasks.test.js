import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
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
import { planLegacyOperationTasks, readLegacyOperationTaskBatch } from '../../src/db/legacy/operation-tasks.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { createOperationTaskRepository } from '../../src/db/operations/tasks.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_OPERATION_TASKS_MISMATCH' };
const invalid = { code: 'LEGACY_OPERATION_TASKS_INVALID' };
const noKey = { code: 'RECORD_KEY_UNAVAILABLE' };
const marker = 'MIG26_PRIVADO';
const sameTaskId = 'mig26-registro-original';
const suggestionKey = 'lead:1:mig26-origem';
const keyIds = ['mig26-first', 'mig26-second'];
const at = minute => `2026-11-28T20:${String(minute).padStart(2, '0')}:00.000Z`;
const owner = { id: 'owner', name: `${marker}-gestor`, permissions: ['tasks.manage'] };

function seedOperations(directory, workspaceId, member) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  const team = () => member ? [owner, member] : [owner];
  let now = Date.parse(at(2));
  let op;
  try {
    const addLead = (suffix, minute) => crm.captureLead({ channel: 'email', name: marker,
      address: `mig26-${suffix}@example.test`, createdAt: at(minute) });
    const lead = addLead('lead', 0);
    op = createOperations({ directory, workspaceId, crm, team, now: () => now });
    const title = marker;
    const first = op.createTask({ title, leadId: lead.id, dueAt: at(10), description: `${marker}-descrição`, suggestionKey, priority: 'high' }, owner);
    if (!member) return { first };

    const completed = op.createTask({ title, dueAt: at(20), assigneeId: member.id, suggestionKey: '   ' }, owner);
    now = Date.parse(at(4));
    op.updateTask(completed.id, { status: 'done' }, { id: member.id });
    const missing = op.createTask({ title, dueAt: at(30), status: 'in_progress' }, owner);
    const reused = op.createTask({ title, dueAt: at(40), status: 'cancelled' }, owner);
    const newer = addLead('reaproveitado', 6);
    return { first, completed, missing, reused, newer };
  } finally { op?.close(); crm.close(); }
}

function adjust(directory, { first, missing, reused, newer }) {
  using db = new DatabaseSync(join(directory, 'operations.sqlite'));
  db.prepare('UPDATE op_tasks SET id=? WHERE id=?').run(sameTaskId, first.id);
  if (!missing) return;
  db.prepare('UPDATE op_tasks SET lead_id=42 WHERE id=?').run(missing.id);
  db.prepare('UPDATE op_tasks SET lead_id=? WHERE id=?').run(newer.id, reused.id);
  db.prepare('UPDATE op_tasks SET created_at=? WHERE id=?').run('2026-11-28T17:02:00-03:00', sameTaskId);
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig26-');
  const email = 'mig26-owner@example.test';
  const memberPassword = 'Senha sintética de tarefas cifradas';
  let peer, member, peerDirectory;
  {
    const auth = createAuth({ directory, ownerEmail: email });
    try {
      const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
      const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
      const session = auth.setup({ email, token, password: memberPassword }, client);
      const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
      member = auth.createTeamMember({ email: 'mig26-responsavel@example.test', name: `${marker}-responsável`,
        password: memberPassword, jobRole: 'sdr' }, request).member;
      peer = auth.createWorkspace({ name: 'Empresa de tarefas secundária' }, request).workspace.id;
      peerDirectory = auth.workspaceDirectory(peer);
      mkdirSync(peerDirectory, { recursive: true });
      adjust(directory, seedOperations(directory, 'default', member));
      adjust(peerDirectory, seedOperations(peerDirectory, peer));
      auth.updateTeamMember(member.id, { active: false }, request);
    } finally { auth.close(); }
  }
  const keys = new Map();
  for (const [id, folder] of [['default', directory], [peer, peerDirectory]]) {
    const path = join(folder, 'operations-vault.key');
    keys.set(id, readFileSync(path));
    renameSync(path, join(folder, 'synthetic-mig26-custody.key'));
  }
  const inventory = await inventoryLegacyCopy(directory);
  const batchSize = 1;
  const plan = await planLegacyOperationTasks(directory, inventory, { batchSize });
  const positions = plan.workspaces.flatMap(workspace => workspace.tasks.map(({ batchNumber }) => ({ workspaceId: workspace.workspaceId,
    tasksPlanSha256: plan.planSha256, sourceManifestSha256: plan.manifestSha256, batchNumber, batchSize })));
  const custody = { getLegacyKey(scope) {
    assert.equal(scope.sourceManifestSha256, plan.manifestSha256);
    return keys.get(scope.workspaceId);
  } };
  return { directory, inventory, plan, peer, peerDirectory, member, positions, custody, keys };
}

function destinationKeys() {
  const keys = new Map();
  const read = ({ workspaceId, purpose, keyId }) => {
    const id = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(id)) keys.set(id, randomBytes(32));
    return keys.get(id);
  };
  return {
    active: keyIds[0],
    blocked: null,
    changedIdentityMaterial: false,
    getActiveKey(scope) {
      const id = scope.purpose.startsWith('operation-task') ? this.active : 'mig26-fixture';
      return { id, key: scope.purpose === this.blocked ? null : read({ ...scope, keyId: id }) };
    },
    getKey(scope) {
      if (scope.purpose === this.blocked) return null;
      if (this.changedIdentityMaterial && scope.purpose === 'operation-task-identity') return read({ ...scope, keyId: 'mig26-wrong' });
      return read(scope);
    },
    readLookupKeyIds: () => ['mig26-fixture']
  };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('abre somente a página autenticada e preserva conteúdo, ausência e referências históricas', async t => {
  const { directory, inventory, positions, custody, member } = await fixture(t);
  const rows = [];
  for (const position of positions) rows.push(...(await readLegacyOperationTaskBatch(directory, inventory, position, custody)).tasks);
  assert.equal(rows.length, 5);
  assert.deepEqual([rows[0].id, rows[4].id, rows[0].leadId, rows[4].leadId], [sameTaskId, sameTaskId, '1', '1']);
  assert.deepEqual([rows[0].title, rows[0].description, rows[0].suggestionKey, rows[0].sourceCreatedAt],
    [marker, `${marker}-descrição`, suggestionKey, '2026-11-28T17:02:00-03:00']);
  assert.deepEqual([rows[1].status, rows[1].completedAt, rows[1].suggestionKey, rows[1].assigneeActive, rows[1].assigneeId, rows[1].assigneeName],
    ['done', at(4), '', false, member.id, `${marker}-responsável`]);
  assert.deepEqual(rows.slice(2, 4).map(row => [row.status, row.leadId, row.linkedLeadId, row.leadIssue]), [
    ['in_progress', '42', null, 'task_lead_missing'], ['cancelled', '2', null, 'task_lead_newer_than_link']
  ]);
  await assert.rejects(() => readLegacyOperationTaskBatch(directory, inventory, { ...positions[0], batchNumber: 25 }, custody), invalid);
  await assert.rejects(() => readLegacyOperationTaskBatch(directory, inventory, positions[0], { getLegacyKey: () => null }),
    { code: 'LEGACY_OPERATION_KEY_UNAVAILABLE' });

  const connection = new DatabaseSync(join(directory, 'operations.sqlite'));
  try { connection.prepare("UPDATE op_tasks SET payload=json_remove(payload,'$.title') WHERE status='cancelled'").run(); }
  finally { connection.close(); }
  const changed = await inventoryLegacyCopy(directory);
  const replanned = await planLegacyOperationTasks(directory, changed, { batchSize: 1 });
  const accepted = { ...positions[0], tasksPlanSha256: replanned.planSha256 };
  const currentCustody = { getLegacyKey: scope => custody.getLegacyKey({ ...scope, sourceManifestSha256: positions[0].sourceManifestSha256 }) };
  assert.equal((await readLegacyOperationTaskBatch(directory, changed, accepted, currentCustody)).tasks.length, 1);
  await assert.rejects(() => readLegacyOperationTaskBatch(directory, changed, { ...accepted, batchNumber: 4 }, currentCustody), invalid);
});

test('recusa banco e marcador trocados e mudança do arquivo durante a custódia', async t => {
  const { directory, inventory, peer, peerDirectory, positions, custody, keys } = await fixture(t);
  const row = positions[0];
  await assert.rejects(() => readLegacyOperationTaskBatch(directory, inventory, row, { async getLegacyKey(scope) {
    const value = custody.getLegacyKey(scope);
    using database = new DatabaseSync(join(directory, 'operations.sqlite'));
    database.prepare("UPDATE op_tasks SET payload=json_remove(payload,'$.title') WHERE status='open'").run();
    return value;
  } }), { code: 'LEGACY_COPY_CHANGED' });

  const otherDatabase = join(peerDirectory, 'operations.sqlite');
  copyFileSync(otherDatabase, join(directory, 'operations.sqlite'));
  const replaced = await inventoryLegacyCopy(directory);
  const plan = await planLegacyOperationTasks(directory, replaced, { batchSize: 1 });
  await assert.rejects(() => readLegacyOperationTaskBatch(directory, replaced, { ...row, tasksPlanSha256: plan.planSha256 }, {
    getLegacyKey: () => keys.get(peer)
  }), invalid);
  {
    using database = new DatabaseSync(otherDatabase);
    database.exec('DROP TABLE op_meta');
  }
  const missing = await inventoryLegacyCopy(directory);
  const noMarker = await planLegacyOperationTasks(directory, missing, { batchSize: 1 });
  await assert.rejects(() => readLegacyOperationTaskBatch(directory, missing,
    { ...positions.at(-1), tasksPlanSha256: noMarker.planSha256 }, {}), invalid);
});

test('carga cifrada e restauro PostgreSQL das tarefas em duas empresas', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 90_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  const pool = connect('crm_operation_tasks_fixture');
  const auditPool = connect('crm_operation_tasks_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_operation_tasks_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const { directory, inventory, positions, plan, custody, peer, member } = await fixture(t);
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createOperationTaskRepository({ pool: db, keyProvider });
  const archived = (db, workspaceId, actor, query = {}, permitsLead = false, options) =>
    withWorkspaceTransaction(db, workspaceId, tx =>
      repository(db).readArchivedInTransaction(tx, workspaceId, actor, query, async id => permitsLead && id === '1', options));
  const importPage = (position = positions[0], db = pool) => repository(db).importBatch(directory, inventory, position, custody);
  const checkpoints = [];
  const destinationCounts = async () => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.operation_tasks) AS tasks, (SELECT count(*)::int FROM crm.operation_task_import_keys) AS pins,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='tarefas-operacionais') AS batches`)).rows[0];

  await t.test('exige identidade e lead da raiz e reverte checkpoint, pinagem e tarefas', async () => {
    await assert.rejects(() => importPage(), mismatch);
    const options = { pool, auditPool, keyProvider };
    const batchOptions = { batchSize: 4, pageSize: 4, historyBatchSize: 4 };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig26-'));
    await importLegacyInbox({ ...options, store, readLookupKeyIds: keyProvider.readLookupKeyIds }, directory, inventory, batchOptions);
    await assert.rejects(() => importPage(), mismatch);
    await importLegacyCommercial(options, directory, inventory, batchOptions);
    await assert.rejects(() => repository().importBatch(directory, inventory, positions[0], { getLegacyKey: () => null }),
      { code: 'LEGACY_OPERATION_KEY_UNAVAILABLE' });
    for (const purpose of ['operation-task-identity', 'operation-task']) {
      keyProvider.blocked = purpose;
      try { await assert.rejects(() => importPage(), noKey); }
      finally { keyProvider.blocked = null; }
    }
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.operation_tasks')) throw new Error('Interrupção sintética após a gravação.');
      return result;
    });
    await assert.rejects(() => importPage(positions[0], interrupted), /Interrupção sintética/);
    assert.deepEqual(await destinationCounts(), { tasks: 0, pins: 0, batches: 0 });
  });

  await t.test('mantém idempotência concorrente e unicidade de sugestões após rotação', async () => {
    const results = await Promise.all([importPage(), importPage()]);
    assert.deepEqual(results.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(results.find(result => !result.replayed));
    const { rows: [first] } = await auditPool.query("SELECT pg_catalog.encode(suggestion_digest,'hex') AS digest FROM crm.operation_tasks");
    keyProvider.active = keyIds[1];
    keyProvider.changedIdentityMaterial = true;
    try { await assert.rejects(() => importPage(positions[1]), noKey); }
    finally { keyProvider.changedIdentityMaterial = false; }

    const duplicate = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.operation_tasks')) return client.query(sql, args);
      const original = JSON.parse(args[8]);
      const replaced = [...args.slice(0, 8), JSON.stringify([{ ...original[0], suggestionDigest: first.digest }])];
      await assert.rejects(() => client.query(sql, replaced), { code: '23505', constraint: 'operation_task_suggestion_key' });
      throw Object.assign(new Error('Duplicidade esperada.'), { code: '23505' });
    });
    await assert.rejects(() => importPage(positions[1], duplicate), mismatch);
    assert.deepEqual(await destinationCounts(), { tasks: 1, pins: 1, batches: 1 });
    for (const position of positions.slice(1)) checkpoints.push(await importPage(position));
    assert.deepEqual(await destinationCounts(), { tasks: 5, pins: 2, batches: 5 });
    const { rows: pins } = await auditPool.query('SELECT workspace_id, identity_key_id FROM crm.operation_task_import_keys ORDER BY identity_key_id');
    assert.deepEqual(pins, [{ workspace_id: 'default', identity_key_id: keyIds[0] }, { workspace_id: peer, identity_key_id: keyIds[1] }]);
    const { rows: tasks } = await auditPool.query(`SELECT workspace_id, task_ordinal::int, key_id, alerts_paused,
      pg_catalog.encode(suggestion_digest,'hex') AS suggestion FROM crm.operation_tasks ORDER BY workspace_id, task_ordinal`);
    assert.ok(tasks.every(task => task.alerts_paused));
    const root = tasks.filter(task => task.workspace_id === 'default');
    assert.deepEqual(root.map(task => task.key_id), [keyIds[0], keyIds[1], keyIds[1], keyIds[1]]);
    assert.notEqual(root[0].suggestion, tasks.find(task => task.workspace_id === peer).suggestion);
  });

  await t.test('aplica fronteira de empresa e autentica os metadados lidos no replay', async () => {
    assert.deepEqual((await pool.query('SELECT task_ordinal FROM crm.operation_tasks')).rows, []);
    const { rows: local } = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.operation_tasks'));
    assert.deepEqual(local, [{ workspace_id: peer }]);
    await assert.rejects(() => withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.operation_tasks SET alerts_paused=false')), { code: '42501' });
    const corrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.operation_tasks WHERE workspace_id') && result.rows.length) result.rows[0].assigneeId = member.id;
      return result;
    });
    await assert.rejects(() => repository(corrupted).readBatch(positions[0]), { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(() => importPage(positions[0], corrupted), { code: 'RECORD_ENVELOPE_INVALID' });
    const alternative = await planLegacyOperationTasks(directory, inventory, { batchSize: 2 });
    await assert.rejects(() => importPage({ ...positions[0], batchSize: 2, tasksPlanSha256: alternative.planSha256 }), mismatch);
    assert.equal(plan.workspaces.find(workspace => workspace.workspaceId === 'default').totals.alerts, 0);
  });

  await t.test('consulta tarefas pelo responsável e pela carteira e preserva a identidade cifrada', async () => {
    const listed = await archived(pool, 'default', owner, {}, true);
    assert.deepEqual(listed.map(task => [task.leadId, task.status, task.archived]), [[1, 'open', true], [null, 'done', true]]);
    assert.equal(listed[0].id, sameTaskId);
    assert.equal(listed[0].sourceDueAt, undefined);
    assert.deepEqual((await archived(pool, 'default', { ...member, permissions: ['tasks.view'] })).map(task => task.id), [listed[1].id]);
    assert.deepEqual((await archived(pool, 'default', owner, { id: sameTaskId })).map(task => task.id), []);
    assert.deepEqual(await archived(pool, 'default', owner, { id: sameTaskId }, true), [listed[0]]);
    await assert.rejects(archived(pool, 'default', owner, { leadId: '1' }), { status: 404 });
    assert.deepEqual(await archived(pool, 'default', owner, { leadId: '1' }, true, { complete: true }), [listed[0]]);
    await assert.rejects(archived(pool, peer, owner, { leadId: '1' }, false, { complete: true }), { status:404 });
    assert.equal((await archived(pool, 'default', owner, { search: marker, status: 'done' }, true)).length, 1);
    assert.deepEqual((await archived(pool, 'default', owner, { mine: '1', status: 'active',
      from: at(8), until: at(15) }, true)).map(task => task.id), [sameTaskId]);
    await assert.rejects(archived(pool, 'default', owner, { from: at(15), until: at(8) }, true), { status: 400 });
    assert.deepEqual((await archived(pool, peer, owner, {}, true)).map(task => task.id), [sameTaskId]);
    assert.deepEqual(await archived(pool, peer, { ...member, permissions: ['tasks.view'] }), []);
  });

  await t.test('restaura cinco tarefas cifradas e compara todos os campos e checkpoints com a fonte', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_operation_tasks_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: tarefas operacionais prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    assert.deepEqual(await archived(restored, 'default', owner, {}, true), await archived(pool, 'default', owner, {}, true));
    assert.deepEqual(await archived(restored, 'default', owner, { leadId:'1' }, true, { complete:true }),
      await archived(pool, 'default', owner, { leadId:'1' }, true, { complete:true }));
    for (const [index, position] of positions.entries()) {
      const { tasks } = await readLegacyOperationTaskBatch(directory, inventory, position, custody);
      assert.deepEqual(await repository(restored).readBatch(position), tasks);
      assert.deepEqual(await importPage(position, restored), { ...checkpoints[index], replayed: true });
    }
  });
});
