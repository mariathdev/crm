import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createAiPlatform } from '../../src/ai/platform.js';
import { importLegacyAiProviders, withArchivedAiProvider } from '../../src/db/ai/provider-archive.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { legacyAiProviderPlanSha256, prepareLegacyAiProviderSource } from '../../src/db/legacy/ai-provider-config.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { edit } from '../fixtures/legacy-calendar-fixture.js';
import { legacyWorkflowFixture } from '../fixtures/legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG70_CREDENCIAL_PRIVADA';
const file = 'ai.sqlite', keyFile = 'ai-vault.key';
const peerCredential = '界'.repeat(8192);
const blocked = () => assert.fail('O arquivo iniciou um provedor.');

async function fixture(t, { conversation = false } = {}) {
  const source = await legacyWorkflowFixture(t);
  const keys = new Map(), calls = [];
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  for (const [directory, workspaceId] of [[source.directory, 'default'], [source.peerDirectory, source.peer]]) {
    const root = workspaceId === 'default';
    const fetcher = (url, { method }) => {
      assert.equal(new URL(url).hostname, root ? 'api.openai.com' : 'api.anthropic.com');
      const payload = method === 'GET' ? { data: [{ id: root ? 'gpt-4.1-mini' : 'claude-sonnet-4-6' }] }
        : root ? { output: [{ content: [{ type: 'output_text', text: 'OK' }] }] } : { content: [{ type: 'text', text: 'OK' }] };
      return { ok: true, json: async () => payload };
    };
    const platform = createAiPlatform({ directory, fetcher, allowEnvironmentCredentials: false,
      generate: async () => ({ reply: 'OK' }) });
    try {
      await platform.saveCredential(root ? 'openai' : 'claude', root ? marker : peerCredential);
      platform.removeCredential(root ? 'claude' : 'gemini');
      if (root && conversation) {
        const agent = platform.createAgent({ name: 'Fixture local', provider: 'openai' });
        await platform.testAgent(agent.id, marker);
      }
    } finally { platform.close(); }
    const path = join(directory, keyFile);
    keys.set(workspaceId, readFileSync(path));
    unlinkSync(path);
  }
  const foreignEnvelope = edit(source.directory, file, db => {
    db.prepare("INSERT INTO credentials (provider,encrypted,last_error) VALUES ('claude',?,?)").run('damaged', marker);
    return db.prepare("SELECT encrypted FROM credentials WHERE provider='openai'").get().encrypted;
  });
  edit(source.peerDirectory, file, db => db.prepare("INSERT INTO credentials (provider,encrypted) VALUES ('openai',?)").run(foreignEnvelope));
  const manifest = await inventoryLegacyCopy(source.directory);
  const legacyCustody = { async getLegacyAiProviderKey(scope) { calls.push(scope); return keys.get(scope.workspaceId); } };
  return { ...source, keys, calls, legacyCustody, manifest, foreignEnvelope };
}

async function collect(source, use = () => {}) {
  const data = [];
  await source.withRecords(scan => scan(async item => {
    data.push([item.ordinal, item.metadata?.provenance ?? item.code, item.codes ?? JSON.parse(item.bytes).issues]);
    await use(item, scan);
  }));
  return data;
}

test('keeps a positive fallback block with no usable key and authenticates the credential only under scoped custody', async t => {
  const { directory, manifest, legacyCustody, keys, calls, peer } = await fixture(t);
  const fetcher = t.mock.method(globalThis, 'fetch', blocked);
  const previous = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = marker;
  t.after(() => { if (previous === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous; });
  const [root, other] = await Promise.all(['default', peer].map(id => prepareLegacyAiProviderSource(directory, manifest, id, legacyCustody)));
  const rootKey = Buffer.from(keys.get('default'));
  t.after(() => rootKey.fill(0));
  let borrowed, expired;
  const rootData = await collect(root, async ({ ordinal, bytes }, scan) => {
    if (ordinal !== 1) return;
    borrowed = bytes;
    expired = scan;
    assert.equal(JSON.parse(bytes).credential, marker);
    await assert.rejects(scan(blocked), { code: 'LEGACY_AI_PROVIDER_INVALID' });
  });
  assert.ok(borrowed.every(byte => byte === 0));
  await assert.rejects(expired(blocked), { code: 'LEGACY_AI_PROVIDER_INVALID' });
  assert.deepEqual(rootKey, keys.get('default'));
  assert.deepEqual(rootData, [[1, 'vault_unbound', []],
    [2, 'recorded_disable', ['provider_envelope_invalid', 'provider_disabled_with_credential']], [3, 'provider_environment_unverified', []]]);
  assert.deepEqual(await collect(other, ({ ordinal, bytes }) => {
    if (ordinal === 2) assert.equal(JSON.parse(bytes).credential, peerCredential);
  }), [[1, 'provider_authentication_failed', []], [2, 'vault_unbound', []], [3, 'recorded_disable', []]]);
  assert.deepEqual(calls, [
    { workspaceId: 'default', sourceManifestSha256: root.selection.sourceManifestSha256 },
    { workspaceId: peer, sourceManifestSha256: other.selection.sourceManifestSha256 }
  ]);
  const noKey = await prepareLegacyAiProviderSource(directory, manifest, 'default', { getLegacyAiProviderKey() { throw new Error(marker); } });
  assert.deepEqual(await collect(noKey), [[1, 'provider_key_unavailable', []], rootData[1], rootData[2]]);
  assert.equal(fetcher.mock.callCount(), 0);
});

test('holds duplicated credentials and known conversation ciphertext, preserving only limited provenance after a move', async t => {
  const { directory, manifest, legacyCustody, foreignEnvelope } = await fixture(t, { conversation: true });
  const frozen = await prepareLegacyAiProviderSource(directory, manifest, 'default', legacyCustody);
  const read = async () => collect(await prepareLegacyAiProviderSource(directory, await inventoryLegacyCopy(directory), 'default', legacyCustody));
  edit(directory, file, db => db.prepare("INSERT INTO credentials (provider,encrypted) VALUES ('gemini',?)").run(foreignEnvelope));
  await assert.rejects(collect(frozen), { code: 'LEGACY_COPY_CHANGED' });
  const repeated = await read();
  for (const index of [0, 2]) assert.deepEqual(repeated[index], [index + 1, 'provider_configuration_requires_review', ['provider_envelope_reused']]);
  edit(directory, file, db => db.prepare("DELETE FROM credentials WHERE provider='openai'").run());
  assert.deepEqual((await read())[2], [3, 'vault_unbound', []]);
  edit(directory, file, db => {
    const { iv, tag, data } = JSON.parse(db.prepare('SELECT encrypted FROM agent_test_conversations').get().encrypted);
    db.prepare("UPDATE credentials SET encrypted=? WHERE provider='gemini'").run(JSON.stringify({ data, tag, iv }, null, 2));
  });
  assert.deepEqual((await read())[2], [3, 'provider_configuration_requires_review', ['provider_envelope_other_purpose']]);
  edit(directory, file, db => {
    db.exec('ALTER TABLE credentials RENAME TO original_credentials; CREATE TABLE credentials(provider TEXT, encrypted TEXT)');
    const insert = db.prepare('INSERT INTO credentials VALUES (?,?)');
    insert.run('openai', 'damaged');
    insert.run('openai', foreignEnvelope);
    insert.run('gemini', foreignEnvelope);
  });
  assert.deepEqual((await read())[2], [3, 'provider_configuration_requires_review', ['provider_envelope_reused']]);
  edit(directory, file, db => db.exec('ALTER TABLE credentials RENAME TO incomplete_credentials'));
  const incomplete = await read();
  assert.deepEqual(incomplete, [[1, 'provider_configuration_requires_review', ['provider_schema_incomplete']],
    [2, 'recorded_disable', ['provider_schema_incomplete']], [3, 'provider_configuration_requires_review', ['provider_schema_incomplete']]]);
  unlinkSync(join(directory, file));
  const missing = await prepareLegacyAiProviderSource(directory, await inventoryLegacyCopy(directory), 'default', legacyCustody);
  assert.equal(missing.status, 'unrecorded');
  assert.deepEqual((await collect(missing)).map(([, code]) => code), Array(3).fill('provider_source_missing'));
});

test('rejects a detached scan after custody yields and preserves the supplied key', async t => {
  const { directory, manifest, keys } = await fixture(t);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const key = keys.get('default'), before = Buffer.from(key);
  t.after(() => before.fill(0));
  const source = await prepareLegacyAiProviderSource(directory, manifest, 'default', {
    async getLegacyAiProviderKey() { started.resolve(); await release.promise; return key; }
  });
  let rejected;
  await source.withRecords(scan => {
    rejected = assert.rejects(scan(blocked), { code: 'LEGACY_AI_PROVIDER_INVALID' });
    return started.promise;
  });
  release.resolve();
  await rejected;
  assert.deepEqual(key, before);
});

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('archives provider credentials and fallback blocks and restores both with historical destination keys', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
      max: 1, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
    return { pool: connect('crm_runtime', password), auditPool: connect('crm_backup', backupPassword) };
  };
  const live = ports('crm_ai_provider_archive_fixture'), restored = ports('crm_ai_provider_archive_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peer, absent, manifest, legacyCustody } = await fixture(t);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.equal(keyId, 'mig70-history');
    assert.equal(purpose, 'ai-provider-configuration');
    if (!keys.has(workspaceId)) keys.set(workspaceId, randomBytes(32));
    return keys.get(workspaceId);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: 'mig70-history', key: getKey({ ...scope, keyId: 'mig70-history' }) }) };
  const active = t.mock.fn(() => assert.fail('O restauro consultou a chave ativa.'));
  const historical = { getKey, getActiveKey: active };
  const network = t.mock.method(globalThis, 'fetch', blocked);
  const load = (workspaceId, ports = live) => importLegacyAiProviders({ keyProvider, legacyCustody, ...ports }, directory, manifest, { workspaceId });
  const selection = (workspaceId, ordinal) => ({ workspaceId, ordinal, sourceManifestSha256: identity.manifestSha256,
    aiProviderPlanSha256: legacyAiProviderPlanSha256(identity.manifestSha256) });
  const read = (target, workspaceId, ordinal, use) => withArchivedAiProvider({ ...target, keyProvider: historical }, selection(workspaceId, ordinal), use);
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'AI_PROVIDER_ARCHIVE_FAILED');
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
    if (sql.includes('INSERT INTO crm.ai_provider_configurations ') && args[3] === 2) throw new Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'provider'));
  const { rows: [partial] } = await live.auditPool.query(`SELECT
    (SELECT count(*) FROM crm.ai_provider_configurations)::int AS records,
    (SELECT count(*) FROM crm.import_batches WHERE domain='configuracoes-provedores-ia')::int AS checkpoints`);
  assert.deepEqual(partial, { records: 1, checkpoints: 1 });
  const [root, other] = await Promise.all([load('default'), load(peer)]);
  const summary = report => report.archived.map(row => [row.ordinal, row.state, row.provenance, row.reviewRequired]);
  assert.equal(root.replayed, 1);
  assert.deepEqual(summary(root), [[1, 'stored', 'vault_unbound', true], [2, 'disabled', 'recorded_disable', true]]);
  assert.deepEqual(summary(other), [[2, 'stored', 'vault_unbound', true], [3, 'disabled', 'recorded_disable', false]]);
  assert.deepEqual(root.pending, [{ ordinal: 3, codes: [], code: 'provider_environment_unverified' }]);
  assert.deepEqual(other.pending, [{ ordinal: 1, codes: [], code: 'provider_authentication_failed' }]);
  for (const report of [root, other]) {
    assert.ok(report.providersPaused && report.generationPaused && report.effectsPaused);
    for (const value of [marker, 'mig70-history', 'claude', 'openai', 'gemini', 'damaged']) assert.ok(!JSON.stringify(report).includes(value));
  }
  let borrowed;
  const take = (target, workspaceId, ordinal) => read(target, workspaceId, ordinal, ({ bytes, ...flags }) => {
    borrowed = bytes;
    return { flags, payload: JSON.parse(bytes) };
  });
  const original = await take(live, 'default', 1);
  assert.ok(borrowed.every(byte => byte === 0));
  assert.deepEqual(original.payload, { provider: 'openai', state: 'stored', credential: marker, issues: [] });
  assert.deepEqual((await take(live, 'default', 2)).payload, { provider: 'claude', state: 'disabled',
    issues: ['provider_envelope_invalid', 'provider_disabled_with_credential'] });
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT DISTINCT workspace_id FROM crm.ai_provider_configurations');
    assert.deepEqual(rows, [{ workspace_id: 'default' }]);
  });
  const altered = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('FROM crm.ai_provider_configurations w') && result.rows[0]) result.rows[0].reviewRequired = false;
    return result;
  });
  await assert.rejects(read({ ...live, pool: altered }, 'default', 1, blocked), rejected('RECORD_ENVELOPE_INVALID', 'provider'));

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_ai_provider_archive_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: configurações de provedores de IA prontas para exportação.');
    await ready;
  } finally { listener.release(); }
  assert.deepEqual(await take(restored, 'default', 1), original);
  assert.equal((await take(restored, peer, 2)).payload.credential, peerCredential);
  assert.equal((await take(restored, peer, 3)).payload.state, 'disabled');
  for (const report of [root, other]) {
    assert.deepEqual(await load(report.workspaceId, { ...restored, keyProvider: historical }), { ...report, replayed: report.archived.length });
  }
  assert.equal(active.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
