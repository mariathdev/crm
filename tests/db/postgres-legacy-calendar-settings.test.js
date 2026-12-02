import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createCalendarSettingsRepository } from '../../src/db/calendar/settings.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { planLegacyCalendars, readLegacyCalendarSettingsBatch, readLegacyPrivateCalendarSettingsBatch } from '../../src/db/legacy/calendars.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { calendarFixture, edit, marker, oauthId, remoteCalendar, sameCalendar, select } from '../fixtures/legacy-calendar-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_CALENDAR_SETTINGS_MISMATCH' };
const invalid = { code: 'LEGACY_CALENDARS_INVALID' };
const keyIds = ['calendar-fixture-first', 'calendar-fixture-second'];
const rawCreatedAt = '2026-11-28T22:00:00-03:00';

function destinationKeys() {
  const keys = new Map();
  const read = ({ workspaceId, purpose, keyId }) => {
    const scope = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(scope)) keys.set(scope, randomBytes(32));
    return keys.get(scope);
  };
  return {
    active: 0,
    blocked: false,
    omitHistorical: false,
    getActiveKey(scope) {
      const id = keyIds[this.active];
      return { id, key: this.blocked ? null : read({ ...scope, keyId: id }) };
    },
    getKey(scope) { return this.blocked || (this.omitHistorical && scope.keyId === keyIds[0]) ? null : read(scope); }
  };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('lê detalhes privados somente na página autenticada e mantém a projeção técnica sanitizada', async t => {
  const { directory, manifest, custody, root } = await calendarFixture(t, { largeConnector: true });
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: 2 });
  const [connector, native] = await Promise.all([1, 2].map(async page => {
    const selection = select('default', plan, page);
    const source = await readLegacyPrivateCalendarSettingsBatch(directory, manifest, selection, custody);
    const technical = await readLegacyCalendarSettingsBatch(directory, manifest, selection, custody);
    assert.deepEqual(source.calendars.map(({ id, config, sourceCreatedAt, sourceUpdatedAt, ...metadata }) => metadata), technical.calendars);
    assert.equal(source.sourceManifestSha256, plan.manifestSha256);
    assert.doesNotMatch(JSON.stringify(technical), /MIG29_PRIVADO|provider-calendar-reference|calendar\.example\.com/);
    return source.calendars;
  }));
  assert.equal(connector[0].id, sameCalendar);
  assert.equal(connector[0].config.name, marker);
  assert.equal(connector[1].id, root.connector.id);
  assert.equal(connector[1].config.connector.headers.Authorization, `Bearer ${marker}-connector`);
  assert.equal(Object.values(connector[1].config.connector.headers).filter(value => value.length === 8192).length, 100);
  assert.equal(connector[1].config.lastError, 'O provedor recusou a operação de agenda.');
  assert.deepEqual([native[0].config.oauthAccountId, native[0].config.remoteCalendarId, native[0].config.timezone],
    [oauthId, remoteCalendar, 'Pacific/Auckland']);
  assert.equal(native[0].config.email, 'calendar@example.test');
  assert.equal(native[0].oauth, 'candidate_requires_oauth_verification');
  assert.deepEqual([native[1].active, native[1].writable, native[1].oauth], [false, false, 'account_missing']);
});

test('recusa banco de outra empresa mesmo quando titulares e IDs locais coincidem', async t => {
  const { directory, manifest, peer, peerDirectory, keys } = await calendarFixture(t);
  copyFileSync(join(peerDirectory, 'operations.sqlite'), join(directory, 'operations.sqlite'));
  const repository = createCalendarSettingsRepository({ pool: { connect() { assert.fail('A origem trocada abriu o PostgreSQL.'); } } });
  const before = { ...select('default', await planLegacyCalendars(directory, await inventoryLegacyCopy(directory), { batchSize: 1 }), 1) };
  await assert.rejects(() => repository.importBatch(directory, manifest, before, { getLegacyKey: () => keys.get(peer) }),
    { code: 'LEGACY_INVENTORY_MISMATCH' });
  const moved = await inventoryLegacyCopy(directory);
  const plan = await planLegacyCalendars(directory, moved, { batchSize: 1 });
  assert.equal(plan.workspaces.find(item => item.workspaceId === 'default').totals.calendars, 1);
  await assert.rejects(() => repository.importBatch(directory, moved, select('default', plan, 1), { getLegacyKey: () => keys.get(peer) }), invalid);
});

test('carrega e restaura configurações cifradas de agendas em duas empresas', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 100_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  const pool = connect('crm_calendar_settings_fixture');
  const auditPool = connect('crm_calendar_settings_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_calendar_settings_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const { directory, custody, peer, member, root, other } = await calendarFixture(t, { largeConnector: true });
  const initialCalls = [root.calls.length, other.calls.length];
  edit(directory, 'operations.sqlite', db => db.prepare('UPDATE op_calendars SET created_at=? WHERE id=?').run(rawCreatedAt, sameCalendar));
  edit(directory, 'integration-oauth.sqlite', db => db.prepare("UPDATE integration_accounts SET status='reconnect_required'").run());
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: 1 });
  const positions = plan.workspaces.flatMap(workspace => (workspace.calendars ?? []).map(({ batchNumber }) => ({
    ...select(workspace.workspaceId, plan, batchNumber), sourceManifestSha256: plan.manifestSha256
  })));
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createCalendarSettingsRepository({ pool: db, keyProvider });
  const importPage = (position = positions[0], db = pool) => repository(db).importBatch(directory, manifest, position, custody);
  const checkpoints = [];
  const counts = async () => (await auditPool.query(`SELECT (SELECT count(*)::int FROM crm.calendar_settings) AS calendars,
    (SELECT count(*)::int FROM crm.calendar_import_sources) AS sources,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='config-agendas') AS batches`)).rows[0];

  await t.test('exige identidade da raiz e reverte checkpoint, origem e páginas após erro', async () => {
    await assert.rejects(() => importPage(), mismatch);
    const identity = await reconcileLegacyIdentity(directory, manifest);
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(pool, identity, workspaceId);
    keyProvider.blocked = true;
    try { await assert.rejects(() => importPage(), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.blocked = false; }
    const wrongOwner = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.calendar_settings')) return client.query(sql, args);
      const rows = JSON.parse(args[7]);
      const changed = [{ ...rows[0], ownerUserId: member.id }];
      await assert.rejects(() => client.query(sql, [...args.slice(0, 7), JSON.stringify(changed)]),
        { code: '23503', constraint: 'calendar_settings_owner_fk' });
      throw Object.assign(new Error('Restrição de titular confirmada.'), { code: '23503' });
    });
    await assert.rejects(() => importPage(positions.at(-1), wrongOwner), mismatch);
    const wrongPage = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.calendar_settings')) return client.query(sql, args);
      const changed = [{ ...JSON.parse(args[7])[0], ordinal: '2' }];
      await assert.rejects(() => client.query(sql, [...args.slice(0, 6), 2, JSON.stringify(changed)]),
        { code: '23503', constraint: 'calendar_settings_batch_fk' });
      throw Object.assign(new Error('Restrição de página confirmada.'), { code: '23503' });
    });
    await assert.rejects(() => importPage(positions[0], wrongPage), mismatch);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.calendar_settings')) throw new Error('Falha sintética depois da gravação.');
      return result;
    });
    await assert.rejects(() => importPage(positions[0], interrupted), /Falha sintética/);
    assert.deepEqual(await counts(), { calendars: 0, sources: 0, batches: 0 });
  });

  await t.test('repete em concorrência, fixa a paginação e conserva a leitura após rotação', async () => {
    const results = await Promise.all([importPage(), importPage()]);
    assert.deepEqual(results.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(results.find(result => !result.replayed));
    keyProvider.active = 1;
    const alternative = await planLegacyCalendars(directory, manifest, { batchSize: 2 });
    await assert.rejects(() => importPage(select('default', alternative, 2)), mismatch);
    const inspectSql = intercept(pool, async (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.calendar_settings')) {
        assert.doesNotMatch(JSON.stringify(args), /MIG29_PRIVADO|@example\.test|Pacific\/Auckland|provider-calendar-reference|calendar\.example\.com/);
      }
      return client.query(sql, args);
    });
    for (const position of positions.slice(1)) checkpoints.push(await importPage(position, inspectSql));
    assert.deepEqual(await counts(), { calendars: 5, sources: 2, batches: 5 });
    const rows = (await auditPool.query(`SELECT provider, key_id, shared, original_active, original_sync_enabled, original_writable, oauth_state, sync_paused
      FROM crm.calendar_settings WHERE workspace_id='default' ORDER BY calendar_ordinal`)).rows;
    assert.deepEqual(rows.map(row => row.key_id), [keyIds[0], keyIds[1], keyIds[1], keyIds[1]]);
    assert.equal(rows[1].shared, true);
    assert.equal(rows[1].original_sync_enabled, false);
    assert.equal(rows[2].oauth_state, 'reconnect_required');
    assert.equal(rows[3].original_writable, false);
    assert.equal(rows[3].original_active, false);
    assert.ok(rows.every(row => row.sync_paused));
    const [local] = await repository().readBatch(positions[0]);
    assert.equal(local.sourceCreatedAt, rawCreatedAt);
    assert.equal(local.id, (await repository().readBatch(positions.at(-1)))[0].id);
    keyProvider.omitHistorical = true;
    try { await assert.rejects(() => repository().readBatch(positions[0]), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.omitHistorical = false; }
  });

  await t.test('detecta adulteração de metadados e separa a visibilidade por empresa', async () => {
    assert.deepEqual((await pool.query('SELECT calendar_ordinal FROM crm.calendar_settings')).rows, []);
    const found = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id, shared FROM crm.calendar_settings'));
    assert.deepEqual(found.rows, [{ workspace_id: peer, shared: false }]);
    await assert.rejects(() => withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.calendar_settings SET sync_paused=false')),
      { code: '42501' });
    const changed = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.calendar_settings WHERE') && result.rows.length) result.rows[0].shared = true;
      return result;
    });
    await assert.rejects(() => repository(changed).readBatch(positions[0]), { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(() => importPage(positions[0], changed), { code: 'RECORD_ENVELOPE_INVALID' });
  });

  await t.test('restaura cinco configurações com chaves históricas e conserva todos os checkpoints', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_calendar_settings_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: configurações de agenda prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    const directoryCount = () => withWorkspaceTransaction(restored, positions[0].workspaceId, async tx =>
      (await tx.query('SELECT count(*)::int AS count FROM crm.calendar_directory')).rows[0].count);
    assert.equal(await directoryCount(), 0);
    const parallel = await Promise.all([importPage(positions[0], restored), importPage(positions[0], restored)]);
    assert.deepEqual(parallel, Array(2).fill({ ...checkpoints[0], replayed: true }));
    assert.equal(await directoryCount(), 1);
    for (const [index, position] of positions.entries()) {
      const { calendars } = await readLegacyPrivateCalendarSettingsBatch(directory, manifest, position, custody);
      assert.deepEqual(await repository(restored).readBatch(position), calendars.map(calendar => ({ ...calendar, syncPaused: true })));
      assert.deepEqual(await importPage(position, restored), { ...checkpoints[index], replayed: true });
    }
    assert.deepEqual([root.calls.length, other.calls.length], initialCalls);
  });
});
