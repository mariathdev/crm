import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { legacyWorkflowDefinitionPlanSha256, prepareLegacyWorkflowDefinitionSource } from '../../src/db/legacy/workflows.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { importLegacyWorkflowDefinitions, readArchivedWorkflowDirectory, withArchivedWorkflowDefinition,
  workflowDefinitionPosition } from '../../src/db/workflow/definitions.js';
import { createWorkflowEngine } from '../../src/workflow/index.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG60_DEFINICAO_PRIVADA';
const token = 'MIG60_WEBHOOK_LEGADO';
const account = '5511987600060@s.whatsapp.net';
const file = 'workflows.sqlite';

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig60-');
  const ownerEmail = 'mig60-owner@example.test';
  const auth = createAuth({ directory, ownerEmail });
  let peer, peerDirectory, absent;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const setup = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email: ownerEmail, token: setup, password: 'Senha sintética usada apenas na massa MIG60' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    peer = auth.createWorkspace({ name: 'Empresa par' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    absent = auth.createWorkspace({ name: 'Empresa sem arquivo de automação' }, request).workspace.id;
  } finally { auth.close(); }
  mkdirSync(peerDirectory, { recursive: true });
  for (const path of [directory, peerDirectory]) openCrm(join(path, 'inbox.sqlite')).close();
  const engine = createWorkflowEngine({ directory, now: () => Date.parse(at(1)),
    send: () => assert.fail(), fetcher: () => assert.fail() });
  let enabled, draft, malformed;
  try {
    enabled = engine.create({ name: marker, account, enabled: true, trigger: { type: 'webhook' }, graph: { start: 'callback',
      nodes: [{ id: 'callback', type: 'http', url: 'https://hooks.example.com/mig60', headers: { Authorization: marker },
        body: JSON.stringify({ text: marker }), next: 'end' }, { id: 'end', type: 'stop' }] } });
    draft = engine.create({ name: marker + '-rascunho' });
    malformed = engine.create({ name: marker + '-invalido' });
  } finally { engine.close(); }
  const sequence = edit(directory, file, database => {
    const graph = { ...enabled.graph, nodes: enabled.graph.nodes.map(node => ({ ...node, ignoredLegacyField: token })) };
    database.prepare('UPDATE workflows SET graph_json=?, webhook_token=? WHERE id=?').run(JSON.stringify(graph), token, enabled.id);
    database.prepare('UPDATE workflows SET graph_json=? WHERE id=?').run('{', malformed.id);
    return database.prepare('SELECT id FROM workflows ORDER BY id COLLATE BINARY').all().map(row => row.id);
  });
  copyFileSync(join(directory, file), join(peerDirectory, file));
  edit(peerDirectory, file, database => database.prepare('UPDATE workflows SET name=? WHERE id=?').run(marker + '-par', enabled.id));
  return { directory, peer, absent, enabled, draft, malformed, ordinal: id => sequence.indexOf(id) + 1 };
}

test('reads only private definition fields for the lifetime of the accepted source lease', async t => {
  const { directory, enabled, ordinal } = await fixture(t);
  const source = await prepareLegacyWorkflowDefinitionSource(directory, await inventoryLegacyCopy(directory), 'default');
  let expired, borrowed;
  await source.withDefinitions(async scan => {
    expired = scan;
    await scan(async row => {
      if (row.ordinal !== ordinal(enabled.id)) return;
      borrowed = row.bytes;
      const payload = JSON.parse(borrowed);
      assert.deepEqual(payload.graph, enabled.graph);
      assert.equal(payload.trigger.type, 'webhook');
      assert.ok(!borrowed.includes(token));
      await assert.rejects(scan(() => assert.fail()), { code: 'LEGACY_WORKFLOW_INVALID' });
    });
  });
  assert.ok(borrowed.every(byte => byte === 0));
  await assert.rejects(expired(() => assert.fail()), { code: 'LEGACY_WORKFLOW_INVALID' });
  const selection = { ...source.selection, ordinal: ordinal(enabled.id) };
  await assert.rejects(withArchivedWorkflowDefinition({ get pool() { throw new Error(marker); } }, selection, () => assert.fail()),
    error => error.code === 'WORKFLOW_ARCHIVE_FAILED' && error.position.stage === 'definition' && error.cause === undefined
      && !JSON.stringify(error).includes(marker));
});

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('archives workflow definitions, replays partial commits and restores by workspace with historical keys', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 1, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
  const ports = database => ({ pool: connect(database, 'crm_runtime', password), auditPool: connect(database, 'crm_backup', backupPassword) });
  const live = ports('crm_workflow_definitions_fixture'), restored = ports('crm_workflow_definitions_restore_fixture');
  const wrongRole = connect('crm_workflow_definitions_fixture', 'crm_backup', backupPassword);
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored), wrongRole].map(pool => pool.end())));
  const { directory, peer, absent, enabled, draft, malformed, ordinal } = await fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const approved = [ordinal(enabled.id), ordinal(draft.id)].sort((a, b) => a - b);
  const purposes=['workflow-definition','workflow-definition-directory'];
  const keys = new Map(['default',peer].flatMap(workspaceId=>purposes.map(purpose=>[workspaceId+':'+purpose,randomBytes(32)])));
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.equal(keyId, 'mig60-history-a');
    assert.ok(purposes.includes(purpose));
    return keys.get(workspaceId+':'+purpose);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: 'mig60-history-a', key: getKey({ ...scope, keyId: 'mig60-history-a' }) }) };
  const noActive = t.mock.fn(() => assert.fail('A leitura consultou a chave ativa.'));
  const history = { getKey, getActiveKey: noActive };
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A carga consultou o provedor.'));
  const load = (workspaceId, target = live) => importLegacyWorkflowDefinitions({ keyProvider, ...target }, directory, manifest, { workspaceId });
  const coordinate = (workspaceId, item) => ({ workspaceId, sourceManifestSha256: identity.manifestSha256,
    workflowPlanSha256: legacyWorkflowDefinitionPlanSha256(identity.manifestSha256), ordinal: item });
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'WORKFLOW_ARCHIVE_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };

  for (const misplaced of [{ pool: restored.pool }, { auditPool: restored.auditPool }]) {
    await assert.rejects(load('default', { ...live, ...misplaced }), rejected('WORKFLOW_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
  }
  await assert.rejects(load('default', { ...live, pool: wrongRole }),
    rejected('WORKFLOW_IMPORT_WRITER_REQUIRED', 'destination'));
  await assert.rejects(load('default'), rejected('WORKFLOW_IMPORT_IDENTITY_MISMATCH', 'preflight'));
  assert.equal((await load(absent, { ...live, keyProvider: history })).status, 'unprovisioned');
  for (const workspaceId of ['default', peer]) await importLegacyMemberships(live.pool, identity, workspaceId);

  const interrupted = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('INSERT INTO crm.workflow_definitions') && args[3] === approved[1]) throw Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'definition'));
  const partial = (await live.auditPool.query(`SELECT w.ordinal, b.batch_number
    FROM crm.workflow_definitions w JOIN crm.import_batches b USING(workspace_id,batch_id)`)).rows;
  assert.deepEqual(partial, [{ ordinal: approved[0], batch_number: approved[0] }]);
  const checkpoints = (await live.auditPool.query("SELECT batch_number FROM crm.import_batches WHERE domain='definicoes-automacao'")).rows;
  assert.deepEqual(checkpoints, [{ batch_number: approved[0] }]);

  const [root, duplicate, other] = await Promise.all([load('default'), load('default'), load(peer)]);
  assert.deepEqual([root.replayed, duplicate.replayed].sort(), [1, 2]);
  for (const report of [root, duplicate, other]) {
    assert.equal(report.sourceCount, 3);
    assert.deepEqual(report.pending, [{ ordinal: ordinal(malformed.id), code: 'workflow_definition_requires_review' }]);
    assert.deepEqual(report.archived.map(row => row.ordinal), approved);
    assert.deepEqual(report.archived.find(row => row.ordinal === ordinal(draft.id)), {
      ordinal: ordinal(draft.id), historicalEnabled: false, graphState: 'draft', webhookBinding: 'not_applicable',
      triggersPaused: true, effectsPaused: true
    });
    assert.deepEqual(report.archived.find(row => row.ordinal === ordinal(enabled.id)), {
      ordinal: ordinal(enabled.id), historicalEnabled: true, graphState: 'configured', webhookBinding: 'rotation_required',
      triggersPaused: true, effectsPaused: true
    });
    assert.ok(report.triggersPaused && report.effectsPaused);
    for (const privateValue of [marker, token, account, enabled.id, enabled.graph.nodes[0].url, 'mig60-history-a']) {
      assert.ok(!JSON.stringify(report).includes(privateValue));
    }
  }

  const read = (target, workspaceId, use) => withArchivedWorkflowDefinition({ ...target, keyProvider: history },
    coordinate(workspaceId, ordinal(enabled.id)), use);
  const names = new Map([['default', marker], [peer, marker + '-par']]);
  const readCatalog=(target,workspaceId,filters={})=>withWorkspaceTransaction(target.pool,workspaceId,tx=>
    readArchivedWorkflowDirectory(tx,history,workspaceId,filters));
  for (const workspaceId of ['default', peer]) {
    let borrowed;
    await read(live, workspaceId, ({ bytes, triggersPaused, effectsPaused }) => {
      borrowed = bytes;
      const payload = JSON.parse(bytes);
      assert.equal(payload.id, enabled.id);
      assert.equal(payload.name, names.get(workspaceId));
      assert.deepEqual(payload.trigger, enabled.trigger);
      assert.deepEqual(payload.graph, enabled.graph);
      assert.equal(payload.account, account);
      assert.ok(triggersPaused && effectsPaused);
      assert.ok(!bytes.includes(token));
    });
    assert.ok(borrowed.every(byte => byte === 0));
    const catalog=await readCatalog(live,workspaceId);
    assert.equal(catalog.flows.length,2);
    const listed=catalog.flows.find(flow=>flow.id===enabled.id);
    assert.equal(listed.name,names.get(workspaceId));
    assert.equal(listed.enabled,false);
    assert.equal(listed.historicalEnabled,true);
    assert.equal(listed.nodes,undefined);
    const detail=(await readCatalog(live,workspaceId,{id:enabled.id,ordinal:listed.ordinal})).flows[0];
    assert.deepEqual(detail.nodes.map(node=>node.type),['http','stop']);
    assert.doesNotMatch(JSON.stringify(detail),/hooks\.example|Authorization|webhook_token|credentialsHidden|userId/);
  }
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT workspace_id FROM crm.workflow_definitions ORDER BY ordinal');
    assert.deepEqual(rows, [{ workspace_id: 'default' }, { workspace_id: 'default' }]);
  });
  await assert.rejects(withWorkspaceTransaction(live.pool, 'default',
    tx => tx.query('UPDATE crm.workflow_definitions SET historical_enabled=false')), { code: '42501' });
  const changed = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('FROM crm.workflow_definitions w') && result.rows[0]) result.rows[0].effectsPaused = false;
    return result;
  });
  await assert.rejects(read({ ...live, pool: changed }, 'default', () => assert.fail()), rejected('RECORD_ENVELOPE_INVALID', 'definition'));

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_workflow_definitions_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: definições de automação prontas para exportação.');
    await ready;
  } finally { listener.release(); }
  for (const report of [root, other]) {
    assert.deepEqual(await load(report.workspaceId,restored),{...report,replayed:2});
    assert.deepEqual(await load(report.workspaceId, { ...restored, keyProvider: history }), { ...report, replayed: 2 });
    assert.deepEqual(await readCatalog(restored,report.workspaceId),await readCatalog(live,report.workspaceId));
    const payload = await read(restored, report.workspaceId, ({ bytes }) => JSON.parse(bytes));
    assert.equal(payload.name, names.get(report.workspaceId));
    assert.deepEqual(payload.graph, enabled.graph);
  }
  const extra = workflowDefinitionPosition(coordinate('default', 999));
  await applyImportBatch(restored.pool, 'default', { batchId: extra.batchId, domain: 'definicoes-automacao',
    manifestSha256: extra.workflowPlanSha256, transformVersion: 1, batchNumber: 999, expectedCount: 1 }, () => 1);
  await assert.rejects(load('default', { ...restored, keyProvider: history }), rejected('WORKFLOW_ARCHIVE_MISMATCH', 'preflight'));
  assert.equal(noActive.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
