import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { inventoryLegacyWorkflows, legacyWorkflowDefinitionPlanSha256, prepareLegacyWorkflowRunSource } from '../../src/db/legacy/workflows.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { importLegacyWorkflowDefinitions, workflowDefinitionPosition } from '../../src/db/workflow/definitions.js';
import { importLegacyWorkflowRuns, readArchivedWorkflowHistory, withArchivedWorkflowRun, workflowRunPosition } from '../../src/db/workflow/runs.js';
import { edit } from '../fixtures/legacy-calendar-fixture.js';
import { legacyWorkflowFixture, marker, mailbox, workflowRunOrdinal, workflowsFile } from '../fixtures/legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;

test('borrows only classified run payloads from the inventory source lease', async t => {
  const { directory, ids } = await legacyWorkflowFixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const inventory = (await inventoryLegacyWorkflows(directory, manifest)).workspaces[0];
  const source = await prepareLegacyWorkflowRunSource(directory, manifest, 'default');
  const target = workflowRunOrdinal(directory, ids.cancelledDuringSend);
  let saved, expired, borrowed;
  await source.withRuns(async scan => {
    expired = scan;
    await scan(async item => {
      if (item.ordinal !== target) return;
      saved = item.metadata;
      borrowed = item.bytes;
      assert.equal(JSON.parse(borrowed).id, ids.cancelledDuringSend);
      assert.ok(JSON.parse(borrowed).codes.includes('run_cancelled_effect_unconfirmed'));
      await assert.rejects(scan(() => assert.fail()), { code: 'LEGACY_WORKFLOW_INVALID' });
    });
  });
  assert.equal(saved.disposition, inventory.runs[target - 1].disposition);
  assert.ok(borrowed.every(byte => byte === 0));
  await assert.rejects(expired(() => assert.fail()), { code: 'LEGACY_WORKFLOW_INVALID' });
});

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('archives private runs against exact definition envelopes and restores paused outcomes', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
      max: 1, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
    return { pool: connect('crm_runtime', password), auditPool: connect('crm_backup', backupPassword) };
  };
  const live = ports('crm_workflow_runs_fixture'), restored = ports('crm_workflow_runs_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, ids, calls } = await legacyWorkflowFixture(t);
  const paired = workflowRunOrdinal(directory, ids.timer);
  const invalid = workflowRunOrdinal(peerDirectory, ids.ai);
  const cancelled = workflowRunOrdinal(directory, ids.cancelledDuringSend);
  const changed = workflowRunOrdinal(directory, ids.changed);
  const missingDefinition = workflowRunOrdinal(directory, ids.optout);
  edit(directory, workflowsFile, database =>
    database.prepare('DELETE FROM workflows WHERE id=(SELECT flow_id FROM workflow_runs WHERE id=?)').run(ids.optout));
  edit(peerDirectory, workflowsFile, database => database.prepare("UPDATE workflow_runs SET snapshot='{' WHERE id=?").run(ids.ai));
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const history = new Map();
  t.after(() => { for (const key of history.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.ok(['workflow-run', 'workflow-run-directory', 'workflow-definition', 'workflow-definition-directory'].includes(purpose));
    assert.equal(keyId, 'mig61-history');
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!history.has(coordinate)) history.set(coordinate, randomBytes(32));
    return history.get(coordinate);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: 'mig61-history', key: getKey({ ...scope, keyId: 'mig61-history' }) }) };
  const noActive = t.mock.fn(() => assert.fail('O restauro consultou a chave ativa.'));
  const historical = { getKey, getActiveKey: noActive };
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A carga consultou um provedor.'));
  const transportCount = calls.length;
  const load = (workspaceId, target = live) => importLegacyWorkflowRuns({ keyProvider, ...target }, directory, manifest, { workspaceId });
  const coordinate = (workspaceId, ordinal) => ({ workspaceId, sourceManifestSha256: identity.manifestSha256,
    workflowPlanSha256: legacyWorkflowDefinitionPlanSha256(identity.manifestSha256), ordinal });
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'WORKFLOW_ARCHIVE_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };

  await assert.rejects(load('default', { ...live, auditPool: restored.auditPool }),
    rejected('WORKFLOW_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
  const before = await load('default', { ...live, keyProvider: historical });
  assert.equal(before.archived.length, 0);
  assert.equal(before.pending.find(row => row.ordinal === paired).code, 'workflow_definition_archive_missing');
  assert.equal(before.pending.find(row => row.ordinal === missingDefinition).code, 'workflow_run_definition_source_unverified');

  for (const workspaceId of ['default', peer]) {
    await importLegacyMemberships(live.pool, identity, workspaceId);
    await importLegacyWorkflowDefinitions({ ...live, keyProvider }, directory, manifest, { workspaceId });
  }

  const parentOrdinal = (await inventoryLegacyWorkflows(directory, manifest)).workspaces[0].runs[paired - 1].workflowOrdinal;
  const parentScope = workflowDefinitionPosition(coordinate('default', parentOrdinal));
  const encryption = createRecordEncryption(keyProvider);
  const parentContext = row => ({ workspaceId: 'default', purpose: 'workflow-definition',
    recordId: JSON.stringify([1, parentScope.sourceManifestSha256, parentScope.workflowPlanSha256, parentScope.identityBatchId,
      parentScope.batchId, parentOrdinal, row.historicalEnabled, row.graphState, row.webhookBinding, row.triggersPaused, row.effectsPaused]) });
  const changedDefinition = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    const row = result.rows[0];
    if (sql.includes('FROM crm.workflow_definitions w') && row && args[3] === parentOrdinal) {
      const bytes = await encryption.openBytes(parentContext(row), row);
      try {
        row.historicalEnabled = false;
        Object.assign(row, await encryption.sealBytes(parentContext(row), bytes));
      } finally { bytes.fill(0); }
    }
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: changedDefinition }), rejected('WORKFLOW_ARCHIVE_MISMATCH', 'run'));

  const replacedDuringInsert = intercept(live.pool, (client, sql, args) => {
    if (!sql.includes('INSERT INTO crm.workflow_runs') || args[3] !== paired) return client.query(sql, args);
    const substituted = [...args];
    substituted[10] = '0'.repeat(64);
    return client.query(sql, substituted);
  });
  await assert.rejects(load('default', { ...live, pool: replacedDuringInsert }), rejected('23503', 'run'));

  const interrupted = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('INSERT INTO crm.workflow_runs') && args[3] === paired) throw Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'run'));
  const { rows } = await live.auditPool.query("SELECT batch_number FROM crm.import_batches WHERE domain='execucoes-automacao' ORDER BY batch_number");
  assert.ok(rows.every(row => row.batch_number < paired));
  const [root, duplicate, other] = await Promise.all([load('default'), load('default'), load(peer)]);
  assert.deepEqual([root.replayed, duplicate.replayed].sort((a, b) => a - b), [rows.length, 13]);
  assert.deepEqual(root.pending.map(item => item.ordinal), [missingDefinition]);
  assert.deepEqual(other.pending.map(item => item.ordinal), [invalid]);
  assert.equal(root.archived.length, 13);
  assert.equal(other.archived.length, 13);
  assert.equal(root.archived.find(row => row.ordinal === paired).disposition, 'wait_corroborated');
  assert.equal(other.archived.find(row => row.ordinal === paired).disposition, 'requires_review');
  assert.equal(root.archived.find(row => row.ordinal === changed).disposition, 'requires_review');
  assert.ok(root.archived.find(row => row.ordinal === changed).codes.includes('run_definition_changed'));
  assert.deepEqual(root.archived.find(row => row.ordinal === cancelled).state, 'cancelled');
  assert.equal(root.archived.find(row => row.ordinal === cancelled).disposition, 'effect_uncertain');
  for (const report of [root, duplicate, other]) {
    assert.ok(report.workersPaused && report.effectsPaused);
    for (const item of [marker, mailbox, ...Object.values(ids), 'mig61-history']) assert.ok(!JSON.stringify(report).includes(item));
  }

  const read = (target, workspaceId, ordinal, use) =>
    withArchivedWorkflowRun({ ...target, keyProvider: historical }, coordinate(workspaceId, ordinal), use);
  let borrowed;
  const payload = await read(live, 'default', paired, ({ bytes, ...report }) => {
    borrowed = bytes;
    assert.equal(report.disposition, 'wait_corroborated');
    assert.ok(report.workersPaused && report.effectsPaused);
    return JSON.parse(bytes);
  });
  assert.ok(borrowed.every(byte => byte === 0));
  assert.equal(payload.id, ids.timer);
  assert.equal(payload.context.incoming, marker);
  assert.ok(payload.graph.nodes.some(node => node.type === 'delay'));
  const definitionOrdinal = root.archived.find(row => row.ordinal === paired).workflowOrdinal;
  const historyFor = (target, workspaceId, canReadLead, options = {}) => withWorkspaceTransaction(target.pool, workspaceId, tx =>
    readArchivedWorkflowHistory(tx, historical, workspaceId, { id: payload.flowId, ordinal: definitionOrdinal, after: 0, ...options }, canReadLead));
  const expectedHistory = { runs: [{ id: ids.timer, createdAt: payload.createdAt, updatedAt: payload.updatedAt,
    state: 'waiting_delay', disposition: 'wait_corroborated' }], nextAfter: null };
  assert.deepEqual(await historyFor(live, 'default', id => id === payload.leadId), expectedHistory);
  assert.deepEqual(await historyFor(live, 'default', () => false), { runs: [], nextAfter: null });
  await assert.rejects(historyFor(live, 'default', () => true, { id: '00000000-0000-0000-0000-000000000000' }), { status: 404 });
  assert.deepEqual(await historyFor(live, 'default', () => true, { after: paired }), { runs: [], nextAfter: null });
  const peerOrdinal = other.archived.find(row => row.ordinal === paired).workflowOrdinal;
  const scopedToPeer = await historyFor(live, peer, () => true, { ordinal: peerOrdinal });
  assert.equal(scopedToPeer.runs[0].disposition, 'requires_review');
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT DISTINCT workspace_id FROM crm.workflow_runs');
    assert.deepEqual(rows, [{ workspace_id: 'default' }]);
  });
  await assert.rejects(withWorkspaceTransaction(live.pool, 'default',
    tx => tx.query('UPDATE crm.workflow_runs SET effects_paused=false')), { code: '42501' });
  const changedParent = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('FROM crm.workflow_definitions w') && result.rows[0]) result.rows[0].tag[0] ^= 1;
    return result;
  });
  await assert.rejects(read({ ...live, pool: changedParent }, 'default', paired, () => assert.fail()),
    rejected('RECORD_ENVELOPE_INVALID', 'run'));

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_workflow_runs_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: execuções de automação prontas para exportação.');
    await ready;
  } finally { listener.release(); }
  for (const report of [root, other]) {
    await assert.rejects(historyFor(restored, report.workspaceId, () => true,
      report.workspaceId === peer ? { ordinal: peerOrdinal } : {}), { status: 409 });
    assert.deepEqual(await load(report.workspaceId, restored), { ...report, replayed: 13 });
    assert.deepEqual(await load(report.workspaceId, { ...restored, keyProvider: historical }), { ...report, replayed: 13 });
  }
  assert.deepEqual(await read(restored, 'default', paired, ({ bytes }) => JSON.parse(bytes)), payload);
  assert.deepEqual(await historyFor(restored, 'default', () => true), expectedHistory);
  const extra = workflowRunPosition(coordinate('default', 999));
  const extraCheckpoint = { batchId: extra.batchId, domain: 'execucoes-automacao',
    manifestSha256: extra.workflowPlanSha256, transformVersion: 1, batchNumber: 999, expectedCount: 1 };
  await assert.rejects(applyImportBatch(restored.pool, 'default', { ...extraCheckpoint, expectedCount: 2 }, () => 2), { code: '23514' });
  await applyImportBatch(restored.pool, 'default', extraCheckpoint, () => 1);
  await assert.rejects(load('default', { ...restored, keyProvider: historical }), rejected('WORKFLOW_ARCHIVE_MISMATCH', 'preflight'));
  assert.equal(noActive.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(calls.length, transportCount);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
