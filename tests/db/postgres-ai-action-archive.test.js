import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createAiActions } from '../../src/ai/actions.js';
import { openCrm } from '../../src/crm.js';
import { createOperations } from '../../src/operations/index.js';
import { importLegacyAiActions, withArchivedAiAction } from '../../src/db/ai/action-archive.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { legacyAiActionPlanSha256, prepareLegacyAiActionDefinitionSource } from '../../src/db/legacy/ai-action-definitions.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { inboxFile, legacyWorkflowFixture } from '../fixtures/legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG69_ACAO_PRIVADA';
const actionFile = 'ai-actions.sqlite';
const vaultFile = 'action-vault.key';
const noRemote = () => assert.fail('O ensaio acionou um conector ou modelo.');
const ordinalId = value => `${String(value).repeat(8)}-1111-4111-8111-111111111111`;

function seedCalendar(directory) {
  const owner = { id: 'owner', name: marker, permissions: ['calendar.manage', 'calendar.view_team'] };
  const crm = openCrm(join(directory, inboxFile));
  const operations = createOperations({ directory, workspaceId: 'default', crm, team: () => [owner],
    now: () => Date.parse(at(1)), connectorTransport: noRemote, nativeCalendarAdapter: noRemote });
  try { return operations.createCalendar({ name: marker, timezone: 'America/Sao_Paulo' }, owner).id; }
  finally { operations.close(); crm.close(); }
}

async function fixture(t) {
  const source = await legacyWorkflowFixture(t);
  const originalKey = randomBytes(32);
  t.after(() => originalKey.fill(0));
  const calendarId = seedCalendar(source.directory);
  for (const [directory, workspaceId] of [[source.directory, 'default'], [source.peerDirectory, source.peer]]) {
    // Both fixtures deliberately share key material so the AAD is the deciding boundary.
    writeFileSync(join(directory, vaultFile), originalKey, { mode: 0o600 });
    const actions = createAiActions({ directory, workspaceId, now: () => Date.parse(at(3)),
      transport: noRemote, nativeExecutor: noRemote, resolver: noRemote });
    try {
      const root = workspaceId === 'default';
      const https = actions.create({ name: root ? 'primary_action' : 'peer_action', title: `${marker}-${root ? 'root' : 'peer'}`,
        url: `https://example.com/actions-mig69/${'é'.repeat(400)}`, method: 'POST', effect: 'write', requireConfirmation: true,
        headers: { Authorization: marker, 'X-H': 'fixture', 'X-Ch': 'fixture',
          ...Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`X-Legacy-${index}`, 'fixture'])) },
        fields: [{ name: 'item', type: 'string', required: true }], bodyTemplate: '{"item":"{{args.item}}"}' });
      const compare = String.prototype.localeCompare;
      const writerLocale = t.mock.method(String.prototype, 'localeCompare', function(other) { return compare.call(this, other, 'cs-CZ'); });
      try {
        actions.update(https.id, { headers: Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`X-Extra-${index}`, 'fixture'])) });
      } finally { writerLocale.mock.restore(); }
      const configs = [[ordinalId(1), https]];
      if (root) {
        const native = (name, nativeOwnerUserId) => actions.create({ name, title: marker, nativeKind: 'calendar_book', calendarId, nativeOwnerUserId });
        configs.push([ordinalId(2), native('calendar_action', 'owner')], [ordinalId(3), native('unbound_calendar', ordinalId(8))],
          [ordinalId(5), native('mismatched_action', 'owner')]);
      }
      edit(directory, actionFile, database => {
        const assign = database.prepare('UPDATE ai_actions SET id=? WHERE id=?');
        for (const [id, config] of configs) assign.run(id, config.id);
        if (root) database.prepare('UPDATE ai_actions SET name=? WHERE id=?').run('mismatched_row', ordinalId(5));
      });
    } finally { actions.close(); }
    unlinkSync(join(directory, vaultFile));
  }
  const foreign = edit(source.peerDirectory, actionFile, database => database.prepare('SELECT * FROM ai_actions WHERE id=?').get(ordinalId(1)));
  edit(source.directory, actionFile, database => database.prepare('INSERT INTO ai_actions VALUES (?,?,?,?,?)')
    .run(ordinalId(4), foreign.name, foreign.encrypted, foreign.created_at, foreign.updated_at));
  const manifest = await inventoryLegacyCopy(source.directory);
  const requests = [];
  const legacyCustody = { getLegacyAiActionKey(selection) { requests.push(selection); return originalKey; } };
  return { ...source, manifest, originalKey, requests, legacyCustody, calendarId };
}

test('authenticates action custody, preserves persisted headers and keeps the legacy workspace binding', async t => {
  const { directory, manifest, legacyCustody, requests, originalKey } = await fixture(t);
  const originalKeyCopy = Buffer.from(originalKey);
  t.after(() => originalKeyCopy.fill(0));
  const source = await prepareLegacyAiActionDefinitionSource(directory, manifest, 'default', legacyCustody);
  const outcomes = [];
  let borrowed, expired;
  await source.withRecords(async scan => {
    expired = scan;
    await scan(async item => {
      outcomes.push([item.ordinal, item.metadata?.targetState ?? item.code]);
      if (item.ordinal !== 1) return;
      borrowed = item.bytes;
      const { config } = JSON.parse(borrowed);
      assert.equal(config.headers.Authorization, marker);
      assert.equal(Object.keys(config.headers).length, 25);
      assert.ok(config.url.length > 2048);
      await assert.rejects(scan(() => assert.fail()), { code: 'LEGACY_AI_ACTION_INVALID' });
    });
  });
  assert.ok(borrowed.every(byte => byte === 0));
  await assert.rejects(expired(() => assert.fail()), { code: 'LEGACY_AI_ACTION_INVALID' });
  assert.deepEqual(originalKey, originalKeyCopy);
  assert.deepEqual(requests, [{ workspaceId: 'default', sourceManifestSha256: source.selection.sourceManifestSha256 }]);
  assert.deepEqual(outcomes, [[1, 'destination_pending'], [2, 'calendar_bound_pending'], [3, 'owner_unverified'],
    [4, 'action_authentication_failed'], [5, 'action_configuration_requires_review']]);
});

test('distinguishes an unauthenticated calendar write from a damaged calendar frame', async t => {
  const { directory, calendarId, legacyCustody } = await fixture(t);
  const states = [];
  for (const [provider, corrupt] of [['google', false], ['google', true]]) {
    edit(directory, 'operations.sqlite', database => {
      database.prepare('UPDATE op_calendars SET provider=? WHERE id=?').run(provider, calendarId);
      if (corrupt) database.prepare("UPDATE op_calendars SET encrypted='damaged' WHERE id=?").run(calendarId);
    });
    const source = await prepareLegacyAiActionDefinitionSource(directory, await inventoryLegacyCopy(directory), 'default', legacyCustody);
    await source.withRecords(scan => scan(item => { if (item.ordinal === 2) states.push(item.metadata.targetState); }));
  }
  assert.deepEqual(states, ['calendar_write_unverified', 'calendar_unverified']);
});

test('invalidates a detached pending scan when the custody lease ends', async t => {
  const { directory, manifest } = await fixture(t);
  const source = await prepareLegacyAiActionDefinitionSource(directory, manifest, 'default');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let rejected;
  await source.withRecords(scan => {
    rejected = assert.rejects(scan(async item => {
      entered.resolve(item.code);
      await release.promise;
    }), { code: 'LEGACY_AI_ACTION_INVALID' });
    return entered.promise;
  });
  assert.equal(await entered.promise, 'action_key_unavailable');
  release.resolve();
  await rejected;
});

function intercept(pool, operation) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => operation(client, sql, args) };
  } };
}

test('archives and restores private HTTPS and native definitions with execution paused', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
      max: 1, statement_timeout: 15000, connectionTimeoutMillis: 5000 });
    return { pool: connect('crm_runtime', password), auditPool: connect('crm_backup', backupPassword) };
  };
  const live = ports('crm_ai_action_archive_fixture'), restored = ports('crm_ai_action_archive_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peer, absent, manifest, legacyCustody, calendarId } = await fixture(t);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.equal(keyId, 'mig69-history');
    assert.equal(purpose, 'ai-action-definition');
    if (!keys.has(workspaceId)) keys.set(workspaceId, randomBytes(32));
    return keys.get(workspaceId);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: 'mig69-history', key: getKey({ ...scope, keyId: 'mig69-history' }) }) };
  const noActive = t.mock.fn(() => assert.fail('O restauro consultou a chave ativa.'));
  const historical = { getKey, getActiveKey: noActive };
  const network = t.mock.method(globalThis, 'fetch', noRemote);
  const load = (workspaceId, ports = live) => importLegacyAiActions({ keyProvider, legacyCustody, ...ports }, directory, manifest, { workspaceId });
  const read = (target, workspaceId, ordinal, use) => withArchivedAiAction({ ...target, keyProvider: historical }, {
    workspaceId, ordinal, sourceManifestSha256: identity.manifestSha256, aiActionPlanSha256: legacyAiActionPlanSha256(identity.manifestSha256)
  }, use);
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'AI_ACTION_ARCHIVE_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };
  await assert.rejects(load('default', { ...live, auditPool: restored.auditPool }), rejected('WORKFLOW_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
  await assert.rejects(load('default'), rejected('WORKFLOW_IMPORT_IDENTITY_MISMATCH', 'preflight'));
  for (const workspaceId of ['default', peer]) await importLegacyMemberships(live.pool, identity, workspaceId);
  assert.equal((await load(absent)).status, 'absent');
  const beforeCustody = await load('default', { ...live, keyProvider: historical,
    legacyCustody: { getLegacyAiActionKey() { throw new Error(marker); } } });
  assert.equal(beforeCustody.archived.length, 0);
  assert.equal(beforeCustody.pending.length, 5);
  assert.ok(beforeCustody.pending.every(item => item.code === 'action_key_unavailable'));

  const interrupted = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('INSERT INTO crm.ai_action_definitions ') && args[3] === 2) throw new Error(marker);
    return result;
  });
  await assert.rejects(load('default', { ...live, pool: interrupted }), rejected('WORKFLOW_ARCHIVE_FAILED', 'action'));
  const { rows: [partial] } = await live.auditPool.query(`SELECT
    (SELECT count(*) FROM crm.ai_action_definitions)::int AS records,
    (SELECT count(*) FROM crm.import_batches WHERE domain='definicoes-acoes-ia')::int AS checkpoints`);
  assert.deepEqual(partial, { records: 1, checkpoints: 1 });
  const [root, other] = await Promise.all([load('default'), load(peer)]);
  assert.equal(root.replayed, 1);
  assert.deepEqual(root.archived.map(row => [row.ordinal, row.kind, row.targetState]), [[1, 'https', 'destination_pending'],
    [2, 'native', 'calendar_bound_pending'], [3, 'native', 'owner_unverified']]);
  assert.deepEqual(root.pending.map(row => [row.ordinal, row.code]), [[4, 'action_authentication_failed'], [5, 'action_configuration_requires_review']]);
  for (const report of [root, other]) {
    assert.ok(report.actionsPaused && report.connectorsPaused && report.effectsPaused);
    for (const value of [marker, ordinalId(1), calendarId, 'example.com', 'mig69-history']) assert.ok(!JSON.stringify(report).includes(value));
  }
  let borrowed;
  const take = (target, workspaceId, ordinal) => read(target, workspaceId, ordinal, ({ bytes, ...report }) => {
    borrowed = bytes;
    return { report, payload: JSON.parse(bytes) };
  });
  const original = await take(live, 'default', 1);
  assert.ok(borrowed.every(byte => byte === 0));
  assert.equal(original.payload.config.headers.Authorization, marker);
  assert.equal(original.payload.config.requireConfirmation, true);
  assert.equal((await take(live, 'default', 2)).payload.config.calendarId, calendarId);
  assert.equal((await take(live, peer, 1)).payload.config.title, `${marker}-peer`);
  await withWorkspaceTransaction(live.pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT DISTINCT workspace_id FROM crm.ai_action_definitions');
    assert.deepEqual(rows, [{ workspace_id: 'default' }]);
  });
  const altered = intercept(live.pool, async (client, sql, args) => {
    const result = await client.query(sql, args);
    if (sql.includes('FROM crm.ai_action_definitions w') && result.rows[0]) result.rows[0].tag[0] ^= 1;
    return result;
  });
  await assert.rejects(read({ ...live, pool: altered }, 'default', 1, noRemote), rejected('RECORD_ENVELOPE_INVALID', 'action'));

  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_ai_action_archive_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: definições de ações de IA prontas para exportação.');
    await ready;
  } finally { listener.release(); }
  for (const report of [root, other]) {
    assert.deepEqual(await load(report.workspaceId, { ...restored, keyProvider: historical }), { ...report, replayed: report.archived.length });
  }
  assert.deepEqual(await take(restored, 'default', 1), original);
  assert.equal(noActive.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});
