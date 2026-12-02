import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createAiActions } from '../../src/ai/actions.js';
import { createAiPlatform } from '../../src/ai/platform.js';
import { importLegacyAiAgents, withArchivedAiAgent } from '../../src/db/ai/agent-archive.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { legacyAiAgentPlanSha256, prepareLegacyAiAgentArchiveSource } from '../../src/db/legacy/ai.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { inboxFile, legacyWorkflowFixture } from '../fixtures/legacy-workflow-fixture.js';

const marker = 'MIG68_AGENTE_PRIVADO';
const primary = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const invalid = '33333333-3333-4333-8333-333333333333';
const localAction = '44444444-4444-4444-8444-444444444444';
const peerAction = '55555555-5555-4555-8555-555555555555';
const legacyInstructions = `Treinamento Follow Leadz (v1)\n${JSON.stringify({ 'Identidade e tom': marker })}`;
const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const noRemote = () => assert.fail('O ensaio acionou um modelo ou conector.');

async function fixture(t) {
  const source = await legacyWorkflowFixture(t);
  const legacyOnly = join(source.directory, 'workspaces', source.absent);
  for (const [directory, workspaceId] of [[source.directory, 'default'], [source.peerDirectory, source.peer]]) {
    const isRoot = workspaceId === 'default';
    const actions = createAiActions({ directory, workspaceId, transport: noRemote, nativeExecutor: noRemote });
    try {
      const action = actions.create({ name: 'archive_fixture', title: marker, url: 'https://example.com/actions-mig68', headers: { Authorization: marker } });
      edit(directory, 'ai-actions.sqlite', database => database.prepare('UPDATE ai_actions SET id=? WHERE id=?')
        .run(isRoot ? localAction : peerAction, action.id));
    } finally { await actions.close(); }
    const platform = createAiPlatform({ directory, allowEnvironmentCredentials: false, fetcher: noRemote, generate: noRemote });
    try {
      const first = platform.createAgent({ name: `${marker}-${isRoot ? 'root' : 'peer'}`, enabled: true, isDefault: true,
        instructions: `${marker} com acentos e \n quebra`, model: 'modelo_privado_mig68', training: { rules: marker, loss: marker },
        description: marker, handoffMessage: marker, responseDelaySeconds: 0, actionIds: isRoot ? [localAction, peerAction] : [peerAction],
        attachmentIds: isRoot ? [1, 9] : [] });
      const additional = isRoot && platform.createAgent({ name: marker, enabled: true, isDefault: false });
      edit(directory, 'ai.sqlite', database => {
        database.prepare('UPDATE agents SET id=?,created_at=?,updated_at=? WHERE id=?').run(primary, at(2), at(3), first.id);
        if (!isRoot) return;
        database.prepare("UPDATE agents SET id=?, config=json_set(config,'$.isDefault',json('true')), created_at=?,updated_at=? WHERE id=?")
          .run(second, at(2), at(3), additional.id);
        database.prepare("INSERT INTO agents SELECT ?,CAST(x'ff' AS TEXT), json_set(config,'$.isDefault',json('false')),created_at,updated_at FROM agents WHERE id=?")
          .run(invalid, primary);
        database.prepare('INSERT INTO credentials(provider,encrypted) VALUES (?,?)').run('openai', JSON.stringify({
          iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'), data: 'YQ=='
        }));
        database.prepare("INSERT INTO knowledge VALUES (?,?,?,'text/plain',1,'text',NULL,?,'[]',?)")
          .run(randomUUID(), primary, marker, marker, at(2));
      });
    } finally { platform.close(); }
    for (const key of ['ai-vault.key', 'action-vault.key']) unlinkSync(join(directory, key));
  }
  edit(source.directory, inboxFile, database => {
    database.prepare('INSERT INTO audio_clips VALUES (?,?)').run(1, Buffer.from(marker));
    database.prepare("INSERT INTO attachment_details VALUES (1,'image',?,'image/png')").run(marker);
    database.prepare('INSERT INTO quick_replies VALUES (1,?,?,1)').run(marker, marker);
    database.prepare('INSERT OR REPLACE INTO auto_configs VALUES (?,?)').run('a-non-ai', '{"welcomeEnabled":true}');
  });
  for (const directory of [source.directory, legacyOnly]) edit(directory, inboxFile, database => {
    database.prepare('INSERT OR REPLACE INTO auto_configs VALUES (?,?)').run('old-route', JSON.stringify({
      ai: { enabled: false, model: null, instructions: legacyInstructions, attachmentIds: [9, 9] }, welcome: 'fora do arquivo de IA'
    }));
  });
  return { ...source, manifest: await inventoryLegacyCopy(source.directory) };
}

test('borrows approved current and legacy definitions only while the frozen source lease is active', async t => {
  const { directory, manifest } = await fixture(t);
  const source = await prepareLegacyAiAgentArchiveSource(directory, manifest, 'default');
  const kinds = [];
  let borrowed, expired;
  await source.withRecords(async scan => {
    expired = scan;
    await scan(async item => {
      kinds.push([item.ordinal, item.metadata?.kind, item.code]);
      if (item.ordinal !== 1) return;
      borrowed = item.bytes;
      const payload = JSON.parse(borrowed);
      assert.equal(payload.definition.config.training.rules, marker);
      assert.equal(item.metadata.defaultState, 'ambiguous');
      assert.equal(payload.evidence.knowledgeCount, 1);
      assert.deepEqual(payload.evidence.attachments, [{ position: 1, state: 'present_unverified' }, { position: 2, state: 'missing' }]);
      assert.deepEqual(payload.evidence.actions.links.map(link => link.state), ['protected_unverified', 'missing']);
      await assert.rejects(scan(() => assert.fail()), { code: 'LEGACY_AI_INVALID' });
    });
  });
  assert.ok(borrowed.every(byte => byte === 0));
  await assert.rejects(expired(() => assert.fail()), { code: 'LEGACY_AI_INVALID' });
  assert.deepEqual(kinds, [[1, 'agent', undefined], [2, 'agent', undefined], [3, undefined, 'agent_configuration_requires_review'],
    [5, 'legacy', undefined]]);
});

test('keeps conflicting historical mappings and holds source ordinals with incomplete schemas', async t => {
  const { directory, peerDirectory, peer } = await fixture(t);
  edit(peerDirectory, 'ai.sqlite', database => database.exec('ALTER TABLE agents RENAME COLUMN config TO previous_config'));
  edit(directory, 'ai.sqlite', database => {
    database.prepare('INSERT INTO migrations VALUES (?,?),(?,?)').run('old-route', primary, 'second-route', primary);
    database.prepare("INSERT INTO migrations VALUES (CAST(x'ff' AS TEXT),?)").run(second);
  });
  edit(directory, inboxFile, database => database.prepare('INSERT INTO auto_configs VALUES (?,?),(?,?)')
    .run('second-route', '{"ai":{"enabled":false}}', '\ufffd', '{"ai":{"enabled":false}}'));
  const manifest = await inventoryLegacyCopy(directory);
  const source = await prepareLegacyAiAgentArchiveSource(directory, manifest, 'default');
  const mappings = [];
  await source.withRecords(scan => scan(item => {
    if (item.metadata?.kind !== 'legacy') return;
    const { account, mappedAgentId } = JSON.parse(item.bytes).definition;
    assert.equal(item.metadata.legacyState, account === '\ufffd' ? 'legacy_only' : 'requires_review');
    mappings.push(mappedAgentId);
  }));
  assert.deepEqual(mappings, [primary, primary, null]);
  const incomplete = await prepareLegacyAiAgentArchiveSource(directory, manifest, peer);
  let pending;
  await incomplete.withRecords(scan => scan(item => { pending = item; }));
  assert.deepEqual(pending, { ordinal: 1, code: 'agent_configuration_requires_review', codes: ['agent_configuration_schema_unrecorded'] });
});

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('archives private AI configuration in PostgreSQL and restores under historical keys', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
      max: 1, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
    return { pool: connect('crm_runtime', password), auditPool: connect('crm_backup', backupPassword) };
  };
  const live = ports('crm_ai_agent_archive_fixture'), restored = ports('crm_ai_agent_archive_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peer, absent, unprovisioned, manifest } = await fixture(t);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.equal(keyId, 'mig68-history');
    assert.equal(purpose, 'ai-agent-configuration');
    if (!keys.has(workspaceId)) keys.set(workspaceId, randomBytes(32));
    return keys.get(workspaceId);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: 'mig68-history', key: getKey({ ...scope, keyId: 'mig68-history' }) }) };
  const noActive = t.mock.fn(() => assert.fail('O restauro consultou a chave ativa.'));
  const historical = { getKey, getActiveKey: noActive };
  const network = t.mock.method(globalThis, 'fetch', noRemote);
  const load = (workspaceId, ports = live) => importLegacyAiAgents({ keyProvider, ...ports }, directory, manifest, { workspaceId });
  const read = (target, workspaceId, ordinal, use) => withArchivedAiAgent({ ...target, keyProvider: historical }, {
    workspaceId, ordinal, sourceManifestSha256: identity.manifestSha256, aiAgentPlanSha256: legacyAiAgentPlanSha256(identity.manifestSha256)
  }, use);
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'AI_AGENT_ARCHIVE_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };

  await assert.rejects(load('default', { ...live, auditPool: restored.auditPool }),
    rejected('WORKFLOW_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
  await assert.rejects(load('default'), rejected('WORKFLOW_IMPORT_IDENTITY_MISMATCH', 'preflight'));
  for (const workspaceId of ['default', peer, absent]) await importLegacyMemberships(live.pool, identity, workspaceId);
  assert.equal((await load(unprovisioned)).status, 'unprovisioned');

  const interrupted = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('INSERT INTO crm.ai_agent_configurations ') && args[3] === 2) throw new Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'agent'));
  const { rows: [partial] } = await live.auditPool.query(`SELECT
    (SELECT count(*) FROM crm.ai_agent_configurations)::int AS records,
    (SELECT count(*) FROM crm.import_batches WHERE domain='configuracoes-agentes-ia')::int AS checkpoints`);
  assert.deepEqual(partial, { records: 1, checkpoints: 1 });
  const [root, other, older] = await Promise.all([load('default'), load(peer), load(absent)]);
  assert.equal(root.replayed, 1);
  assert.deepEqual(root.archived.map(row => [row.ordinal, row.kind, row.defaultState]), [[1, 'agent', 'ambiguous'], [2, 'agent', 'ambiguous'], [5, 'legacy', 'unrecorded']]);
  assert.deepEqual(root.pending.map(row => row.ordinal), [3]);
  assert.equal(root.archived[0].providerState, 'protected_unverified');
  assert.equal(other.archived[0].defaultState, 'selected');
  assert.equal(other.archived[0].providerState, 'unconfigured');
  assert.equal(older.archived[0].legacyState, 'legacy_only');
  for (const report of [root, other, older]) {
    assert.ok(report.generationPaused && report.actionsPaused && report.effectsPaused);
    for (const value of [marker, primary, 'old-route', 'openai', localAction, 'mig68-history']) assert.ok(!JSON.stringify(report).includes(value));
  }

  let borrowed;
  const take = (target, workspaceId, ordinal) => read(target, workspaceId, ordinal, ({ bytes, ...report }) => {
    borrowed = bytes;
    return { report, payload: JSON.parse(bytes) };
  });
  const original = await take(live, 'default', 1);
  assert.ok(borrowed.every(byte => byte === 0));
  assert.equal(original.payload.definition.id, primary);
  assert.equal(original.payload.definition.config.instructions, `${marker} com acentos e \n quebra`);
  assert.equal((await take(live, peer, 1)).payload.definition.name, `${marker}-peer`);
  assert.equal((await take(live, absent, 1)).payload.definition.config.instructions, legacyInstructions);
  assert.deepEqual((await take(live, absent, 1)).payload.definition.config.attachmentIds, [9, 9]);
  assert.equal((await take(live, absent, 1)).payload.definition.config.model, null);
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT DISTINCT workspace_id FROM crm.ai_agent_configurations');
    assert.deepEqual(rows, [{ workspace_id: 'default' }]);
  });
  const altered = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('FROM crm.ai_agent_configurations w') && result.rows[0]) result.rows[0].tag[0] ^= 1;
    return result;
  });
  await assert.rejects(read({ ...live, pool: altered }, 'default', 1, noRemote), rejected('RECORD_ENVELOPE_INVALID', 'agent'));

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_ai_agent_archive_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: agentes de IA prontos para exportação.');
    await ready;
  } finally { listener.release(); }
  for (const report of [root, other, older]) {
    assert.deepEqual(await load(report.workspaceId, { ...restored, keyProvider: historical }), { ...report, replayed: report.archived.length });
  }
  assert.deepEqual(await take(restored, 'default', 1), original);
  assert.equal((await take(restored, absent, 1)).payload.definition.config.instructions, legacyInstructions);
  assert.equal(noActive.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
