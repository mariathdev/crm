import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { inventoryLegacyWorkflowEvents, legacyWorkflowDefinitionPlanSha256, prepareLegacyWorkflowEventSource } from '../../src/db/legacy/workflows.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { importLegacyWorkflowDefinitions } from '../../src/db/workflow/definitions.js';
import { importLegacyWorkflowEvents, withArchivedWorkflowEvent } from '../../src/db/workflow/events.js';
import { importLegacyWorkflowRuns } from '../../src/db/workflow/runs.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { legacyWorkflowFixture, workflowsFile } from '../fixtures/legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG63_EVIDENCIA_PRIVADA';

async function fixture(t) {
  const source = await legacyWorkflowFixture(t);
  const { directory, peerDirectory, ids } = source;
  let receiptOrdinal;
  const orphan = edit(directory, workflowsFile, database => {
    const { flow_id: flow } = database.prepare('SELECT flow_id FROM workflow_runs WHERE id=?').get(ids.menu);
    const orphan = `webhook:${flow}:${marker}:orphan`;
    database.prepare('INSERT INTO workflow_events VALUES (?,?)').run(orphan, at(4));
    receiptOrdinal = database.prepare('SELECT event_key FROM workflow_events ORDER BY event_key COLLATE BINARY').all()
      .findIndex(row => row.event_key === orphan) + 1;
    database.prepare("UPDATE workflow_runs SET context='{' WHERE id=?").run(ids.timer);
    database.prepare(`INSERT INTO workflow_logs(flow_id,run_id,status,message,created_at)
      SELECT flow_id,id,'uncertain',?,updated_at FROM workflow_runs WHERE id=?`).run(marker, ids.closed);
    return orphan;
  });
  edit(peerDirectory, workflowsFile, database => {
    database.prepare(`INSERT INTO workflow_logs(flow_id,run_id,status,message,created_at)
      SELECT flow_id,id,'uncertain',?,updated_at FROM workflow_runs WHERE id=?`).run('x'.repeat(65537), ids.closed);
  });
  const manifest = await inventoryLegacyCopy(directory);
  return { ...source, manifest, receiptOrdinal, orphan };
}

test('borrows reservations and logs from the same accepted lease while preserving their source ordinals', async t => {
  const { directory, manifest, peer, receiptOrdinal, orphan } = await fixture(t);
  const inventory = await inventoryLegacyWorkflowEvents(directory, manifest);
  const [local] = inventory.workspaces;
  const source = await prepareLegacyWorkflowEventSource(directory, manifest, 'default');
  let borrowed, expired;
  const seen = [];
  await source.withEvents(async scan => {
    expired = scan;
    await scan(async item => {
      seen.push(item.assessment);
      if (item.ordinal !== receiptOrdinal) return;
      borrowed = item.bytes;
      assert.deepEqual(JSON.parse(borrowed), { assessment: local.reservations[receiptOrdinal - 1],
        source: { event_key: orphan, created_at: at(4) } });
      await assert.rejects(scan(() => assert.fail()), { code: 'LEGACY_WORKFLOW_INVALID' });
    });
  });
  assert.ok(borrowed.every(value => value === 0));
  assert.deepEqual(seen, [...local.reservations, ...local.logs]);
  await assert.rejects(expired(() => assert.fail()), { code: 'LEGACY_WORKFLOW_INVALID' });
  const peerSource = await prepareLegacyWorkflowEventSource(directory, manifest, peer);
  const pending = [];
  await peerSource.withEvents(scan => scan(item => { if (!item.bytes) pending.push(item); }));
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ordinal, peerSource.count);
  assert.equal(pending[0].code, 'workflow_event_payload_requires_review');
});

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('archives exact legacy reservation and effect evidence, retries batches and restores by workspace', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
      max: 1, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
    return { pool: connect('crm_runtime', password), auditPool: connect('crm_backup', backupPassword) };
  };
  const live = ports('crm_workflow_events_fixture'), restored = ports('crm_workflow_events_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, manifest, peer, absent, receiptOrdinal, orphan, ids, calls } = await fixture(t);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const workflowPlanSha256 = legacyWorkflowDefinitionPlanSha256(identity.manifestSha256);
  const keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.equal(keyId, `mig63-history-${purpose}`);
    const coordinate = JSON.stringify([workspaceId, purpose]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  };
  const keyProvider = { getKey, getActiveKey: scope => {
    const id = `mig63-history-${scope.purpose}`;
    return { id, key: getKey({ ...scope, keyId: id }) };
  } };
  const noActive = t.mock.fn(() => assert.fail('A leitura consultou a chave ativa.'));
  const historical = { getKey, getActiveKey: noActive };
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A carga consultou um provedor.'));
  const transportCount = calls.length;
  const load = (workspaceId, target = live) => importLegacyWorkflowEvents({ keyProvider, ...target }, directory, manifest, { workspaceId });
  const read = (target, workspaceId, ordinal, use) => withArchivedWorkflowEvent({ ...target, keyProvider: historical },
    { workspaceId, ordinal, workflowPlanSha256, sourceManifestSha256: identity.manifestSha256 }, use);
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
  assert.equal((await load(absent)).status, 'absent');
  for (const workspaceId of ['default', peer]) {
    await importLegacyMemberships(live.pool, identity, workspaceId);
    await importLegacyWorkflowDefinitions({ ...live, keyProvider }, directory, manifest, { workspaceId });
  }
  const before = await load('default');
  assert.ok(before.pending.some(row => row.code === 'workflow_run_archive_missing' && row.kind === 'reservation'));
  assert.equal(before.archived.find(row => row.ordinal === receiptOrdinal).assessment.status, 'requires_review');
  assert.ok(before.archived.some(row => row.runBinding === 'source_only' && row.kind === 'reservation'));
  for (const workspaceId of ['default', peer]) {
    await importLegacyWorkflowRuns({ ...live, keyProvider }, directory, manifest, { workspaceId });
  }
  const paired = before.pending.find(row => row.code === 'workflow_run_archive_missing' && row.kind === 'reservation').ordinal;
  const misbound = intercept(live.pool, (client, sql, args) => {
    if (!sql.includes('INSERT INTO crm.workflow_event_evidence') || args[3] !== paired) return client.query(sql, args);
    const substituted = [...args];
    substituted[14] = '0'.repeat(64);
    return client.query(sql, substituted);
  });
  await assert.rejects(load('default', { ...live, pool: misbound }), rejected('23503', 'event'));
  const interrupted = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('INSERT INTO crm.workflow_event_evidence') && args[3] === paired) throw Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'event'));
  const { rows: [counts] } = await live.auditPool.query(`SELECT
    (SELECT count(*) FROM crm.workflow_event_evidence WHERE workspace_id='default')::int AS records,
    (SELECT count(*) FROM crm.import_batches WHERE workspace_id='default' AND domain='evidencias-automacao')::int AS checkpoints`);
  assert.deepEqual(counts, { records: before.archived.length, checkpoints: before.archived.length });

  const [root, duplicate, other] = await Promise.all([load('default'), load('default'), load(peer)]);
  assert.deepEqual([root.replayed, duplicate.replayed].sort((a, b) => a - b), [counts.records, root.sourceCount]);
  assert.equal(root.pending.length, 0);
  assert.equal(other.pending.length, 1);
  assert.equal(other.pending[0].code, 'workflow_event_payload_requires_review');
  assert.equal(root.archived.length, root.sourceCount);
  assert.equal(other.archived.length + other.pending.length, other.sourceCount);
  assert.ok(root.archived.some(row => row.assessment.code === 'log_provider_confirmation_unverified'));
  assert.ok(other.archived.some(row => row.assessment.code === 'log_effect_without_run' && row.runBinding === 'unlinked'));
  for (const report of [root, duplicate, other]) {
    assert.ok(report.workersPaused && report.inputsPaused && report.effectsPaused);
    for (const privateValue of [marker, orphan, ids.closed, 'mig63-history']) assert.ok(!JSON.stringify(report).includes(privateValue));
  }

  let borrowed;
  const inspect = target => read(target, 'default', receiptOrdinal, ({ bytes, ...report }) => {
    borrowed = bytes;
    return { report, payload: JSON.parse(bytes) };
  });
  const expected = await inspect(live);
  assert.ok(borrowed.every(byte => byte === 0));
  assert.equal(expected.payload.source.event_key, orphan);
  assert.equal(expected.report.assessment.code, 'event_webhook_run_unverified');
  const uncertain = root.archived.find(row => row.assessment.code === 'log_effect_unconfirmed' && row.ordinal === root.sourceCount);
  assert.equal(uncertain.runBinding, 'archived');
  assert.equal(await read(live, 'default', uncertain.ordinal, ({ bytes }) => JSON.parse(bytes).source.message), marker);
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT DISTINCT workspace_id FROM crm.workflow_event_evidence');
    assert.deepEqual(rows, [{ workspace_id: 'default' }]);
  });
  await assert.rejects(withWorkspaceTransaction(live.pool, 'default',
    tx => tx.query('UPDATE crm.workflow_event_evidence SET inputs_paused=false')), { code: '42501' });
  const altered = table => intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes(`FROM crm.${table} w`) && result.rows[0]) result.rows[0].tag[0] ^= 1;
    return result;
  });
  await assert.rejects(read({ ...live, pool: altered('workflow_event_evidence') }, 'default', receiptOrdinal, () => assert.fail()),
    rejected('RECORD_ENVELOPE_INVALID', 'event'));
  await assert.rejects(read({ ...live, pool: altered('workflow_runs') }, 'default', paired, () => assert.fail()),
    rejected('RECORD_ENVELOPE_INVALID', 'event'));

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_workflow_events_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: evidências de automação prontas para exportação.');
    await ready;
  } finally { listener.release(); }
  for (const report of [root, other]) {
    assert.deepEqual(await load(report.workspaceId, { ...restored, keyProvider: historical }), { ...report, replayed: report.archived.length });
  }
  assert.deepEqual(await inspect(restored), expected);
  assert.equal(await read(restored, 'default', uncertain.ordinal, ({ bytes }) => JSON.parse(bytes).source.message), marker);
  assert.equal(noActive.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(calls.length, transportCount);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
