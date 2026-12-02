import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { legacyWhatsAppPlanSha256, prepareLegacyWhatsAppArchiveSource } from '../../src/db/legacy/whatsapp.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { importLegacyWhatsAppChannels, readOfflineWhatsAppCatalog, whatsappChannelDefaultPosition, withArchivedWhatsAppChannel, withArchivedWhatsAppDefault } from '../../src/db/whatsapp/channels.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { channelsFile, legacyWorkflowFixture } from '../fixtures/legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG67_CONFIGURACAO_PRIVADA';
const secondary = '11111111-1111-4111-8111-111111111111';
const archived = '22222222-2222-4222-8222-222222222222';
const invalid = '33333333-3333-4333-8333-333333333333';
const mainAccount = '5511987600067@s.whatsapp.net';
const otherAccount = '5511987600167@s.whatsapp.net';

async function fixture(t) {
  const source = await legacyWorkflowFixture(t);
  for (const [directory, account] of [[source.directory, mainAccount], [source.peerDirectory, otherAccount]]) {
    const peer = directory === source.peerDirectory;
    edit(directory, channelsFile, database => {
      database.exec(`ALTER TABLE whatsapp_channels ADD COLUMN name TEXT;
        CREATE TABLE channel_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      database.prepare("UPDATE whatsapp_channels SET name=?,account=?,paused=1 WHERE id='primary'")
        .run(`${marker}-primary`, peer ? account : null);
      const channel = database.prepare('INSERT INTO whatsapp_channels(id,account,archived,paused,created_at,updated_at,name) VALUES (?,?,?,?,?,?,?)');
      channel.run(secondary, account, 0, 0, at(0), at(4), `${marker}-secondary`);
      channel.run(archived, account, 1, 1, at(0), at(4), `${marker}-archived`);
      if (!peer) {
        channel.run(invalid, account, 1, 1, at(0), at(4), null);
        database.prepare("UPDATE whatsapp_channels SET name=CAST(x'ff' AS TEXT) WHERE id=?").run(invalid);
      }
      database.prepare('INSERT INTO channel_settings VALUES (?,?)').run('default', secondary);
    });
    const session = join(directory, 'whatsapp-session');
    mkdirSync(session);
    writeFileSync(join(session, 'creds.json'), `${marker}-SESSION-FORA-DO-ARQUIVO`);
  }
  return { ...source, manifest: await inventoryLegacyCopy(source.directory) };
}

test('borrows only configuration and historical selection for the lifetime of the accepted source', async t => {
  const { directory, peer, manifest } = await fixture(t);
  const source = await prepareLegacyWhatsAppArchiveSource(directory, manifest, 'default');
  assert.throws(() => whatsappChannelDefaultPosition({ ...source.channels.selection, ordinal: 9 }));
  let borrowed, expired;
  await source.channels.withRecords(async scan => {
    expired = scan;
    await scan(async item => {
      if (item.ordinal !== 1) return;
      borrowed = item.bytes;
      const payload = JSON.parse(borrowed);
      assert.equal(payload.name, `${marker}-secondary`);
      assert.equal(payload.account, mainAccount);
      assert.equal(payload.historicalPaused, false);
      assert.equal(item.metadata.pairing, 'pairing_required');
      assert.ok(!borrowed.includes('SESSION-FORA-DO-ARQUIVO'));
      await assert.rejects(scan(() => assert.fail()), { code: 'LEGACY_WHATSAPP_INVALID' });
    });
  });
  assert.ok(borrowed.every(byte => byte === 0));
  await assert.rejects(expired(() => assert.fail()), { code: 'LEGACY_WHATSAPP_INVALID' });
  const peerSource = await prepareLegacyWhatsAppArchiveSource(directory, manifest, peer);
  await peerSource.defaultSelection.withRecords(scan => scan(({ bytes, metadata }) => {
    assert.equal(metadata.state, 'requires_review');
    assert.deepEqual(JSON.parse(bytes), { observedState: 'recorded', candidateOrdinal: 1, channelId: null,
      catalogState: 'present', channelCount: 3 });
  }));
});

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('archives and restores the exact WhatsApp selection and configuration with channels paused', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
      max: 1, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
    return { pool: connect('crm_runtime', password), auditPool: connect('crm_backup', backupPassword) };
  };
  const live = ports('crm_whatsapp_catalog_fixture'), restored = ports('crm_whatsapp_catalog_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peer, absent, unprovisioned, manifest } = await fixture(t);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.equal(keyId, `mig67-history-${purpose}`);
    const coordinate = JSON.stringify([workspaceId, purpose]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  };
  const keyProvider = { getKey, getActiveKey: scope => {
    const id = `mig67-history-${scope.purpose}`;
    return { id, key: getKey({ ...scope, keyId: id }) };
  } };
  const noActive = t.mock.fn(() => assert.fail('O restauro consultou a chave ativa.'));
  const historical = { getKey, getActiveKey: noActive };
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A carga acionou um provedor.'));
  const load = (workspaceId, target = live) => importLegacyWhatsAppChannels({ keyProvider, ...target }, directory, manifest, { workspaceId });
  const scope = workspaceId => ({ workspaceId, sourceManifestSha256: identity.manifestSha256,
    channelPlanSha256: legacyWhatsAppPlanSha256(identity.manifestSha256) });
  const read = (target, workspaceId, ordinal, use) => withArchivedWhatsAppChannel({ ...target, keyProvider: historical },
    { ...scope(workspaceId), ordinal }, use);
  const readDefault = (target, workspaceId, use) => withArchivedWhatsAppDefault({ ...target, keyProvider: historical }, scope(workspaceId), use);
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'WHATSAPP_ARCHIVE_FAILED');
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
  assert.equal((await load(unprovisioned)).catalog.status, 'unprovisioned');

  const interrupted = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('INSERT INTO crm.whatsapp_channels ') && args[3] === 2) throw new Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'channel'));
  const { rows: [partial] } = await live.auditPool.query(`SELECT
    (SELECT count(*) FROM crm.whatsapp_channels)::int AS records,
    (SELECT count(*) FROM crm.import_batches WHERE domain='canais-whatsapp')::int AS checkpoints,
    (SELECT count(*) FROM crm.whatsapp_channel_selections)::int AS selections`);
  assert.deepEqual(partial, { records: 1, checkpoints: 1, selections: 0 });

  const alteredTarget = intercept(live.pool, (client, sql, args) => {
    if (!sql.includes('INSERT INTO crm.whatsapp_channel_selections ')) return client.query(sql, args);
    const changed = [...args];
    changed[13] = '0'.repeat(64);
    return client.query(sql, changed);
  });
  await assert.rejects(load('default', { ...live, pool: alteredTarget }), rejected('23503', 'default'));
  let portsRead = 0;
  const bound = { auditPool: live.auditPool, keyProvider, get pool() {
    portsRead += 1;
    return portsRead === 1 ? live.pool : restored.pool;
  } };
  const [root, other, older] = await Promise.all([
    importLegacyWhatsAppChannels(bound, directory, manifest, { workspaceId: 'default' }), load(peer), load(absent)
  ]);
  assert.equal(portsRead, 1);
  assert.equal(root.catalog.replayed, 3);
  assert.deepEqual(root.catalog.pending, [{ ordinal: 3, codes: ['channel_name_unverified'], code: 'channel_configuration_requires_review' }]);
  assert.deepEqual(root.catalog.archived.map(row => [row.ordinal, row.state, row.pairing]),
    [[1, 'active', 'pairing_required'], [2, 'archived', 'keep_archived'], [4, 'paused', 'pairing_required']]);
  assert.equal(root.selection.archived[0].channelOrdinal, 1);
  assert.equal(other.selection.archived[0].state, 'requires_review');
  assert.equal(other.selection.archived[0].channelOrdinal, undefined);
  assert.equal(older.selection.archived[0].catalogState, 'absent');
  assert.equal(older.selection.archived[0].state, 'unrecorded');
  for (const result of [root, other, older]) {
    assert.ok(result.catalog.connectionsPaused && result.selection.effectsPaused);
    for (const value of [marker, mainAccount, otherAccount, secondary, 'mig67-history']) assert.ok(!JSON.stringify(result).includes(value));
  }

  let borrowed;
  const readPrivate = (target, workspaceId, ordinal) => read(target, workspaceId, ordinal, ({ bytes, ...report }) => {
    borrowed = bytes;
    return { report, payload: JSON.parse(bytes) };
  });
  const original = await readPrivate(live, 'default', 1);
  assert.ok(borrowed.every(byte => byte === 0));
  assert.equal(original.payload.account, mainAccount);
  assert.equal((await readPrivate(live, peer, 1)).payload.account, otherAccount);
  assert.equal((await readPrivate(live, 'default', 2)).payload.historicalArchived, true);
  assert.equal((await readPrivate(live, 'default', 4)).payload.historicalPaused, true);
  assert.equal(await readDefault(live, 'default', ({ bytes }) => JSON.parse(bytes).channelId), secondary);
  assert.equal(await readDefault(live, peer, ({ bytes }) => JSON.parse(bytes).candidateOrdinal), 1);
  const operational=(target,workspaceId,includeArchived=false)=>withWorkspaceTransaction(target.pool,workspaceId,
    tx=>readOfflineWhatsAppCatalog(tx,historical,workspaceId,{includeArchived}),{readOnlySnapshot:true});
  const normal=await operational(live,'default');
  assert.equal(normal.defaultChannelId,null);
  assert.equal(normal.historicalDefaultChannelId,secondary);
  assert.equal(normal.needsReview,true);
  assert.deepEqual(normal.channels.map(channel=>[channel.id,channel.state,channel.number]),
    [[secondary,'offline',mainAccount.split('@')[0]],['primary','offline',null]]);
  const peerCatalog=await operational(live,peer);
  assert.equal(peerCatalog.needsReview,true);
  assert.equal(peerCatalog.historicalDefaultChannelId,null);
  assert.ok(peerCatalog.channels.every(channel=>channel.number===null));
  const inclusive=await operational(live,'default',true);
  assert.equal(inclusive.channels.find(channel=>channel.id===archived).state,'archived');
  assert.deepEqual((await operational(live,absent)).channels,[]);
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    for (const table of ['whatsapp_channels', 'whatsapp_channel_selections']) {
      const { rows } = await tx.query(`SELECT DISTINCT workspace_id FROM crm.${table}`);
      assert.deepEqual(rows, [{ workspace_id: 'default' }]);
    }
  });
  const altered = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('FROM crm.whatsapp_channels w') && result.rows[0]) result.rows[0].tag[0] ^= 1;
    return result;
  });
  await assert.rejects(readDefault({ ...live, pool: altered }, 'default', () => assert.fail()), rejected('RECORD_ENVELOPE_INVALID', 'default'));
  await assert.rejects(operational({...live,pool:altered},'default'),{code:'RECORD_ENVELOPE_INVALID'});

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_whatsapp_catalog_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: canais de WhatsApp prontos para exportação.');
    await ready;
  } finally { listener.release(); }
  for (const result of [root, other, older]) {
    const loaded = await load(result.catalog.workspaceId, { ...restored, keyProvider: historical });
    assert.deepEqual(loaded, { catalog: { ...result.catalog, replayed: result.catalog.archived.length },
      selection: { ...result.selection, replayed: result.selection.archived.length } });
  }
  assert.deepEqual(await readPrivate(restored, 'default', 1), original);
  assert.deepEqual(await operational(restored,'default',true),inclusive);
  assert.equal(await readDefault(restored, 'default', ({ bytes }) => JSON.parse(bytes).channelId), secondary);
  assert.equal(noActive.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
