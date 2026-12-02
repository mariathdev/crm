import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { importLegacyAiActionRuns, withArchivedAiActionRun } from '../../src/db/ai/action-run-archive.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { actionId, databaseFile, forbidden, keyFile, marker, orphanId, runId, seed } from '../fixtures/legacy-ai-action-history-fixture.js';
import { edit } from '../fixtures/legacy-calendar-fixture.js';
import { legacyWorkflowFixture } from '../fixtures/legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;

function ports(database) {
  const connect = (user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 2, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
  return { pool: connect('crm_runtime', password), auditPool: connect('crm_backup', backupPassword) };
}

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('arquiva e restaura execuções cifradas sem reativar efeitos ou confirmações', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const live = ports('crm_ai_action_run_fixture'), restored = ports('crm_ai_action_run_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, absent } = await legacyWorkflowFixture(t);
  await seed(directory, 'default');
  await seed(peerDirectory, peer, { peer: true });
  edit(directory, databaseFile, db => db.prepare(`UPDATE ai_action_runs SET encrypted='invalidado'
    WHERE id=(SELECT id FROM ai_action_runs WHERE status='confirmation_required' ORDER BY id COLLATE BINARY LIMIT 1)`).run());
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const originKeys = new Map([['default', readFileSync(join(directory, keyFile))], [peer, readFileSync(join(peerDirectory, keyFile))]]);
  const destinationKeys = new Map([['default', randomBytes(32)], [peer, randomBytes(32)]]);
  t.after(() => { for (const key of [...originKeys.values(), ...destinationKeys.values()]) key.fill(0); });
  const legacyCustody = { getLegacyAiActionKey({ workspaceId, sourceManifestSha256 }) {
    assert.equal(sourceManifestSha256, identity.manifestSha256);
    return originKeys.get(workspaceId);
  } };
  const historyKey = 'mig72-history';
  const getKey = ({ keyId, workspaceId, purpose }) => {
    assert.equal(purpose, 'ai-action-run-history');
    return keyId === historyKey ? destinationKeys.get(workspaceId) : undefined;
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: historyKey, key: destinationKeys.get(scope.workspaceId) }) };
  const historical = { getKey, getActiveKey: t.mock.fn(forbidden) };
  const fetcher = t.mock.method(globalThis, 'fetch', forbidden);
  const load = (workspaceId, target = live) => importLegacyAiActionRuns({ keyProvider, legacyCustody, ...target }, directory, manifest, { workspaceId });
  const selection = (workspaceId, ordinal) => ({ workspaceId, ordinal, sourceManifestSha256: identity.manifestSha256,
    aiActionRunPlanSha256: createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ai-action-runs', 1, identity.manifestSha256])).digest('hex') });
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'AI_ACTION_RUN_ARCHIVE_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };
  await assert.rejects(load('default'), rejected('WORKFLOW_IMPORT_IDENTITY_MISMATCH', 'preflight'));
  for (const workspaceId of ['default', peer]) await importLegacyMemberships(live.pool, identity, workspaceId);
  assert.equal((await load(absent)).status, 'absent');
  const interrupted = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('INSERT INTO crm.ai_action_run_history ') && args[3] > 1) throw new Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'action_run'));
  const { rows: [partial] } = await live.auditPool.query(`SELECT
    (SELECT count(*) FROM crm.ai_action_run_history)::int AS records,
    (SELECT count(*) FROM crm.import_batches WHERE domain='execucoes-acoes-ia')::int AS checkpoints`);
  assert.deepEqual(partial, { records: 1, checkpoints: 1 });
  const [left, right, other] = await Promise.all([load('default'), load('default'), load(peer)]);
  assert.deepEqual(left.archived, right.archived);
  assert.deepEqual([left.replayed, right.replayed].sort(), [1, 3]);
  const root = left;
  assert.equal(root.sourceCount, 4);
  assert.deepEqual(root.archived.map(row => row.state).sort(), ['confirmation_required', 'processing', 'succeeded']);
  assert.equal(other.sourceCount, 1);
  assert.equal(root.pending.length, 1);
  assert.deepEqual(root.pending[0].codes, ['action_envelope_invalid']);
  for (const report of [root, other]) {
    assert.ok(report.actionsPaused && report.workersPaused && report.effectsPaused);
    for (const value of [marker, runId, orphanId, actionId, historyKey, 'turnKey']) assert.ok(!JSON.stringify(report).includes(value));
  }
  let borrowed;
  const extract = ({ bytes, ...flags }) => { borrowed = bytes; return { flags, payload: JSON.parse(bytes) }; };
  const take = (target, workspaceId, ordinal, consume = extract) => withArchivedAiActionRun({ ...target, keyProvider: historical },
    selection(workspaceId, ordinal), consume);
  const original = await take(live, 'default', 1);
  assert.ok(borrowed.every(byte => byte === 0));
  assert.equal(original.flags.definitionState, 'definition_updated_after_run');
  assert.equal(original.flags.envelopeBinding, 'workspace_only');
  assert.equal(original.payload.id, runId);
  assert.equal(original.payload.actionId, actionId);
  assert.equal(original.payload.result.reference, marker + '-default');
  assert.match(original.payload.turnKey, /^[a-f0-9]{64}$/);
  const processing = root.archived.find(row => row.state === 'processing').ordinal;
  const orphan = await take(live, 'default', processing);
  assert.equal(orphan.payload.actionId, orphanId);
  assert.equal(orphan.flags.definitionState, 'definition_missing');
  assert.equal(orphan.payload.result.status, 'uncertain');
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT DISTINCT workspace_id FROM crm.ai_action_run_history');
    assert.deepEqual(rows, [{ workspace_id: 'default' }]);
  });
  await assert.rejects(withWorkspaceTransaction(live.pool, 'default', tx => tx.query(
    'UPDATE crm.ai_action_run_history SET actions_paused=false WHERE workspace_id=$1', ['default'])), { code: '42501' });
  const altered = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('FROM crm.ai_action_run_history w') && result.rows[0]) result.rows[0].state = 'uncertain';
    return result;
  });
  await assert.rejects(take({ ...live, pool: altered }, 'default', 1, forbidden), rejected('RECORD_ENVELOPE_INVALID', 'action_run'));
  await assert.rejects(take(live, peer, processing, forbidden), rejected('WORKFLOW_ARCHIVE_MISMATCH', 'action_run'));

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_ai_action_run_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: execuções de ações de IA prontas para exportação.');
    await ready;
  } finally { listener.release(); }
  assert.deepEqual(await take(restored, 'default', 1), original);
  assert.deepEqual(await take(restored, 'default', processing), orphan);
  assert.equal((await take(restored, peer, 1)).payload.result.reference, marker + '-' + peer);
  for (const report of [root, other]) {
    assert.deepEqual(await load(report.workspaceId, { ...restored, keyProvider: historical }), { ...report, replayed: report.archived.length });
  }
  assert.equal(historical.getActiveKey.mock.callCount(), 0);
  assert.equal(fetcher.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
