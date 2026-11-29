import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../auth.js';
import { openCrm } from '../crm.js';
import { createOperations } from '../operations.js';
import { applyImportBatch } from '../storage/import-batches.js';
import { importLegacyCommercial } from '../storage/legacy-commercial-import.js';
import { importLegacyInbox } from '../storage/legacy-inbox-import.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { importLegacyOperations } from '../storage/legacy-operation-import.js';
import { legacyOperationAlertPlanSha256, prepareLegacyOperationImport, readPreparedLegacyOperationBatch } from '../storage/legacy-operation-tasks.js';
import { createFilesystemAttachmentStore } from '../storage/message-attachments.js';
import { createOperationTaskRepository } from '../storage/operation-tasks.js';
import { temporaryDirectory } from './private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG28_PRIVADO';
const at = minute => `2026-11-28T22:${String(minute).padStart(2, '0')}:00.000Z`;
const owner = { id: 'owner', name: `${marker}-gestor`, permissions: ['tasks.manage'] };
const sizes = { inboxBatchSize: 4, inboxPageSize: 4, historyBatchSize: 4, batchSize: 1 };
const encryptionIds = ['mig28-first', 'mig28-second'];
const originInvalid = { code: 'LEGACY_OPERATION_TASKS_INVALID' };
const rejected = (stage, reason, workspaceId) => ({ code: 'LEGACY_OPERATION_IMPORT_FAILED',
  position: workspaceId ? { stage, workspaceId } : { stage }, reason });

function seed(directory, workspaceId) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let time = 1;
  let op;
  try {
    const lead = crm.captureLead({ channel: 'email', name: marker, address: 'mig28-lead@example.test', createdAt: at(0) });
    op = createOperations({ directory, workspaceId, crm, team: () => [owner], now: () => Date.parse(at(time)) });
    const title = `${marker}-${workspaceId === 'default' ? 'matriz' : 'filial'}`;
    const primary = op.createTask({ title, leadId: lead.id, dueAt: at(10), alertMinutes: 2 }, owner);
    if (workspaceId === 'default') {
      op.createTask({ title: marker, dueAt: at(40), status: 'cancelled' }, owner);
      time = 8;
      assert.equal(op.checkDue().created, 1);
      time = 9;
      op.acknowledgeNotification(op.notifications(owner)[0].id, owner);
      op.updateTask(primary.id, { dueAt: at(13), status: 'in_progress' }, owner);
      time = 12;
      assert.equal(op.checkDue().created, 1);
    }
    time = 14;
    assert.equal(op.checkDue().created, 1);
    return { title, id: primary.id };
  } finally { op?.close(); crm.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig28-');
  const email = 'mig28-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, absent, unprovisioned, markerless, peerDirectory, root;
  const keys = new Map();
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password: 'Senha sintética da migração' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    const makeWorkspace = name => auth.createWorkspace({ name }, request).workspace.id;
    peer = makeWorkspace('Filial com operações');
    absent = makeWorkspace('Empresa sem operações');
    unprovisioned = makeWorkspace('Empresa sem caixa');
    markerless = makeWorkspace('Empresa com cópia anterior ao marcador');
    peerDirectory = auth.workspaceDirectory(peer);
    for (const workspaceId of [peer, absent, markerless]) mkdirSync(auth.workspaceDirectory(workspaceId), { recursive: true });
    openCrm(join(auth.workspaceDirectory(absent), 'inbox.sqlite')).close();
    root = seed(directory, 'default');
    seed(peerDirectory, peer);
    const old = auth.workspaceDirectory(markerless);
    seed(old, markerless);
    {
      using db = new DatabaseSync(join(old, 'operations.sqlite'));
      db.exec('DROP TABLE op_meta');
    }
    for (const [id, folder] of [['default', directory], [peer, peerDirectory], [markerless, old]]) {
      const path = join(folder, 'operations-vault.key');
      keys.set(id, readFileSync(path));
      renameSync(path, join(folder, 'synthetic-mig28-custody.key'));
    }
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const requested = [];
  const legacyCustody = { getLegacyKey(scope) {
    requested.push(scope);
    return keys.get(scope.workspaceId);
  } };
  return { directory, inventory, peer, peerDirectory, absent, unprovisioned, markerless, root, requested, legacyCustody, keys };
}

function destinationKeys() {
  const keys = new Map();
  const read = ({ workspaceId, purpose, keyId }) => {
    const id = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(id)) keys.set(id, randomBytes(32));
    return keys.get(id);
  };
  return {
    active: 0,
    omitOld: false,
    getActiveKey(scope) {
      const id = scope.purpose.startsWith('operation-') ? encryptionIds[this.active] : 'mig28-fixture';
      return { id, key: read({ ...scope, keyId: id }) };
    },
    getKey(scope) { return this.omitOld && scope.keyId === encryptionIds[0] ? null : read(scope); },
    readLookupKeyIds: () => ['mig28-fixture']
  };
}

function intercept(pool, observe) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), async query(sql, parameters) {
      return observe(sql, await client.query(sql, parameters), parameters);
    } };
  } };
}

test('a origem preparada fixa o plano, reutiliza a cópia e expira ao sair do escopo', async t => {
  const { directory, inventory, root, peer, requested, legacyCustody } = await fixture(t);
  const prepared = await prepareLegacyOperationImport(directory, inventory, { batchSize: 1 });
  const selection = { workspaceId: 'default', tasksPlanSha256: prepared.plan.planSha256,
    alertsPlanSha256: legacyOperationAlertPlanSha256(prepared.plan.planSha256), batchSize: 1, batchNumber: 1 };
  prepared.plan.workspaces.find(item => item.workspaceId === 'default').tasks[0].records[0].status = 'done';
  let escapedSource, escapedOpen;
  await prepared.authorize(['default'], legacyCustody, async open => {
    escapedOpen = open;
    await assert.rejects(() => open(peer, () => assert.fail('A empresa não foi autorizada.')), originInvalid);
    await open('default', source => {
      escapedSource = source;
      const read = () => readPreparedLegacyOperationBatch(source, selection, 'tasks').tasks[0];
      assert.equal(read().status, 'in_progress');
      {
        using db = new DatabaseSync(join(directory, 'operations.sqlite'));
        db.prepare("UPDATE op_tasks SET payload=json_set(payload,'$.title','outra versão') WHERE id=?").run(root.id);
      }
      assert.equal(read().title, root.title);
      assert.equal(readPreparedLegacyOperationBatch(source, selection, 'alerts').alerts[0].message.includes(root.title), true);
      assert.throws(() => readPreparedLegacyOperationBatch(source, { ...selection, workspaceId: peer }, 'tasks'), originInvalid);
    });
  });
  assert.deepEqual(requested, [{ workspaceId: 'default', sourceManifestSha256: prepared.plan.manifestSha256 }]);
  assert.throws(() => readPreparedLegacyOperationBatch(escapedSource, selection, 'tasks'), originInvalid);
  await assert.rejects(() => escapedOpen('default', () => null), originInvalid);
  const repo = createOperationTaskRepository({ pool: { connect() { assert.fail('Origem expirada abriu o PostgreSQL.'); } } });
  await assert.rejects(() => repo.importPreparedBatch(Object.freeze({}), selection), originInvalid);
});

test('valida manifesto antes da base e recusa troca de empresa mesmo com IDs locais coincidentes', async t => {
  const { directory, inventory, peer, peerDirectory, requested, legacyCustody, keys } = await fixture(t);
  const ports = { pool: { connect() { assert.fail('Origem inválida abriu a base.'); } }, legacyCustody };
  await assert.rejects(importLegacyOperations(ports, directory, inventory, { ...sizes, batchSize: 101 }), TypeError);
  const changed = structuredClone(inventory);
  changed.workspaces[0].databases[0].sha256 = 'd'.repeat(64);
  await assert.rejects(importLegacyOperations(ports, directory, changed, sizes), rejected('source', 'LEGACY_INVENTORY_MISMATCH'));
  assert.deepEqual(requested, []);

  copyFileSync(join(directory, 'operations.sqlite'), join(peerDirectory, 'operations.sqlite'));
  const swapped = await inventoryLegacyCopy(directory);
  const prepared = await prepareLegacyOperationImport(directory, swapped, { batchSize: 1 });
  await assert.rejects(() => prepared.authorize([peer], { getLegacyKey: () => keys.get('default') },
    () => assert.fail('O marcador de outra empresa abriu a origem.')), { ...originInvalid, workspaceId: peer });
});

test('coordena, retoma e audita as tarefas e alertas cifrados de uma instalação', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 110_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  const pool = connect('crm_operation_import_fixture');
  const auditPool = connect('crm_operation_import_fixture', 'crm_backup', backupPassword);
  const wrongAudit = connect('crm_inbox_wrong_fixture', 'crm_backup', backupPassword);
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), wrongAudit.end()]); });
  const { directory, inventory, legacyCustody, requested, peer, absent, unprovisioned, markerless, root } = await fixture(t);
  const keyProvider = destinationKeys();
  const ports = { pool, auditPool, keyProvider, legacyCustody };
  const run = (overrides = {}) => importLegacyOperations({ ...ports, ...overrides }, directory, inventory, sizes);
  const counts = async () => (await auditPool.query(`SELECT (SELECT count(*)::int FROM crm.operation_tasks) AS tasks,
    (SELECT count(*)::int FROM crm.operation_alerts) AS alerts,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain IN ('tarefas-operacionais','alertas-operacionais')) AS batches`)).rows[0];

  await t.test('verifica auditor e caixa comercial antes de obter custódia e autentica todas as empresas antes de gravar', async () => {
    await assert.rejects(run({ auditPool: pool }), rejected('destination', 'OPERATION_IMPORT_AUDIT_REQUIRED'));
    await assert.rejects(run({ auditPool: wrongAudit }), rejected('destination', 'OPERATION_IMPORT_AUDIT_DESTINATION_MISMATCH'));
    const forged = Object.assign(new Error(marker), { code: 'LEGACY_OPERATION_IMPORT_FAILED', reason: marker, cause: marker });
    let prior;
    await assert.rejects(run({ auditPool: { query() { throw forged; } } }), error => {
      assert.notEqual(error, forged);
      assert.equal(error.code, 'LEGACY_OPERATION_IMPORT_FAILED');
      assert.equal(error.reason, 'IMPORT_FAILED');
      assert.deepEqual(error.position, { stage: 'destination' });
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.message, /MIG28_PRIVADO/);
      assert.ok(Object.isFrozen(error) && Object.isFrozen(error.position));
      prior = error;
      return true;
    });
    await assert.rejects(run({ auditPool: { query() { throw prior; } } }), error => {
      assert.notEqual(error, prior);
      assert.deepEqual(error.position, { stage: 'destination' });
      return true;
    });
    const options = { batchSize: sizes.inboxBatchSize, pageSize: sizes.inboxPageSize, historyBatchSize: sizes.historyBatchSize };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig28-'));
    await importLegacyInbox({ ...ports, readLookupKeyIds: keyProvider.readLookupKeyIds, store }, directory, inventory, options);
    await assert.rejects(run(), rejected('commercial', 'COMMERCIAL_DESTINATION_MISMATCH', 'default'));
    assert.deepEqual(requested, []);
    await importLegacyCommercial(ports, directory, inventory, options);
    await assert.rejects(run({ legacyCustody: { getLegacyKey(scope) {
      return legacyCustody.getLegacyKey(scope.workspaceId === peer ? { ...scope, workspaceId: 'default' } : scope);
    } } }), rejected('origin', 'LEGACY_OPERATION_TASKS_INVALID', peer));
    assert.deepEqual(await counts(), { tasks: 0, alerts: 0, batches: 0 });
    requested.length = 0;
  });

  await t.test('mantém tarefas e primeira página de alertas depois de interrupção', async () => {
    let alerts = 0;
    const scratch = new Set();
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.operation_tasks') || sql.includes('INSERT INTO crm.operation_alerts')) {
        const copies = readdirSync(tmpdir()).filter(entry => entry.startsWith('follow-crm-operation-read-'));
        assert.equal(copies.length, 1);
        scratch.add(copies[0]);
      }
      if (sql.includes('INSERT INTO crm.operation_alerts') && ++alerts === 2) throw Object.assign(new Error(marker), { code: marker });
      return result;
    });
    await assert.rejects(run({ pool: interrupted }), error => {
      assert.equal(error.code, 'LEGACY_OPERATION_IMPORT_FAILED');
      assert.equal(error.reason, 'IMPORT_FAILED');
      assert.deepEqual(error.position, { workspaceId: 'default', stage: 'alerts', batchNumber: 2 });
      assert.doesNotMatch(error.message, /MIG28_PRIVADO/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(scratch.size, 1);
    assert.equal(readdirSync(tmpdir()).some(entry => scratch.has(entry)), false);
    assert.deepEqual(requested.map(scope => scope.workspaceId), ['default', peer]);
    assert.deepEqual(await counts(), { tasks: 2, alerts: 1, batches: 3 });
  });

  let report;
  await t.test('confere envelopes existentes, retoma com chaves rotacionadas e produz relatório técnico', async () => {
    keyProvider.active = 1;
    keyProvider.omitOld = true;
    try { await assert.rejects(run(), error => error.reason === 'RECORD_KEY_UNAVAILABLE' && error.position.stage === 'tasks'); }
    finally { keyProvider.omitOld = false; }
    const tampered = intercept(pool, (sql, result) => {
      if (sql.includes('FROM crm.operation_alerts WHERE') && result.rows[0]?.taskOrdinal) result.rows[0].taskOrdinal = '2';
      return result;
    });
    await assert.rejects(run({ pool: tampered }), error => error.reason === 'RECORD_ENVELOPE_INVALID'
      && error.position.workspaceId === 'default' && error.position.stage === 'alerts');
    assert.deepEqual(await counts(), { tasks: 2, alerts: 1, batches: 3 });
    report = await run();
    assert.equal(report.dispatchPaused, true);
    const items = new Map(report.workspaces.map(workspace => [workspace.workspaceId, workspace]));
    assert.deepEqual(items.get('default').totals, { tasks: 2, alerts: 3, checkpoints: 5 });
    assert.deepEqual(items.get('default').taskStates, { open: 0, in_progress: 1, done: 0, cancelled: 1 });
    assert.deepEqual(items.get('default').alertStates, { current: 2, superseded: 1, terminal: 0, future: 0 });
    assert.equal(items.get('default').readAlerts, 1);
    assert.equal(items.get('default').replayed, 3);
    assert.deepEqual(items.get(peer).totals, { tasks: 1, alerts: 1, checkpoints: 2 });
    assert.equal(items.get(absent).status, 'absent');
    assert.equal(items.get(unprovisioned).status, 'unprovisioned');
    assert.equal(items.get(markerless).status, 'awaiting_origin');
    assert.deepEqual(items.get(markerless).sourceTotals, { tasks: 1, alerts: 1 });
    assert.deepEqual(items.get(markerless).totals, { tasks: 0, alerts: 0, checkpoints: 0 });
    assert.deepEqual(items.get(markerless).diagnostics, { operation_source_marker_absent: 1 });
    const serialized = JSON.stringify(report);
    assert.doesNotMatch(serialized, /MIG28_PRIVADO|example\.test|mig28-first|mig28-second/);
    assert.equal(serialized.includes(root.id), false);
    assert.deepEqual(await counts(), { tasks: 3, alerts: 4, batches: 7 });
    assert.deepEqual((await run()).workspaces, report.workspaces.map(item => ({ ...item, replayed: item.totals.checkpoints })));
  });

  await t.test('recusa checkpoint excedente na auditoria final, na retomada e fora da instalação', async () => {
    const extra = { batchId: randomUUID(), domain: 'alertas-operacionais', batchNumber: 500, transformVersion: 1,
      manifestSha256: report.alertsPlanSha256, expectedCount: 0 };
    let audits = 0;
    const late = { async query(sql, parameters) {
      if (sql.includes("'pins'") && ++audits === 2) await applyImportBatch(pool, absent, extra, () => 0);
      return auditPool.query(sql, parameters);
    } };
    await assert.rejects(run({ auditPool: late }), rejected('reconcile', 'OPERATION_IMPORT_DESTINATION_MISMATCH', absent));
    await assert.rejects(run(), rejected('preflight', 'OPERATION_IMPORT_DESTINATION_MISMATCH', absent));
    await applyImportBatch(pool, randomUUID(), extra, () => 0);
    await assert.rejects(run(), rejected('destination', 'OPERATION_IMPORT_DESTINATION_MISMATCH'));
  });
});
