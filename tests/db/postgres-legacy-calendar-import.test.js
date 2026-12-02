import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createOperations } from '../../src/operations/index.js';
import { createCalendarSettingsRepository } from '../../src/db/calendar/settings.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyCalendars } from '../../src/db/legacy/calendar-import.js';
import { legacyCalendarEventsPlanSha256, planLegacyCalendars, prepareLegacyCalendarImport } from '../../src/db/legacy/calendars.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { at, calendarFixture, edit, marker, oauthId, owner, remoteId, sameCalendar, sameEvent, select } from '../fixtures/legacy-calendar-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const sizes = { inboxBatchSize: 4, inboxPageSize: 4, historyBatchSize: 4, batchSize: 2 };
const rejected = (stage, reason, coordinates = {}) => ({
  code: 'LEGACY_CALENDAR_IMPORT_FAILED', position: { stage, ...coordinates }, reason
});
const mismatch = 'CALENDAR_IMPORT_DESTINATION_MISMATCH';

function destinationKeys() {
  const keys = new Map();
  const general = 'calendar-coordination-base';
  function read({ workspaceId, purpose, keyId }) {
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  }
  return {
    active: 'calendar-coordination-first',
    getActiveKey(scope) {
      const id = scope.purpose.startsWith('calendar-') ? this.active : general;
      return { id, key: read({ ...scope, keyId: id }) };
    },
    getKey: read,
    readLookupKeyIds: () => [general]
  };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('confere manifesto antes de tocar a auditoria e a custódia', async t => {
  const { directory, manifest } = await calendarFixture(t);
  edit(directory, 'operations.sqlite', database => database.prepare('UPDATE op_events SET updated_at=?').run(at(9)));
  const ports = {
    get pool() { assert.fail('A auditoria foi acessada antes da origem.'); },
    get legacyCustody() { assert.fail('A custódia foi acessada antes da origem.'); }
  };
  await assert.rejects(() => importLegacyCalendars(ports, directory, manifest, sizes), rejected('source', 'LEGACY_INVENTORY_MISMATCH'));
});

test('coordena, retoma e concilia agendas e compromissos cifrados com sincronização pausada', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({
    host: 'postgres-fixture', database, user, password: secret, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 12000
  });
  const pool = connect('crm_calendar_import_fixture');
  const auditPool = connect('crm_calendar_import_fixture', 'crm_backup', backupPassword);
  const wrongAudit = connect('crm_calendar_import_other_fixture', 'crm_backup', backupPassword);
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), wrongAudit.end()]); });
  const { directory, peer, absent, unprovisioned, keys, root, other } = await calendarFixture(t);
  const markerless = absent;
  const markerlessDirectory = join(directory, 'workspaces', markerless);
  const old = createOperations({ directory: markerlessDirectory, workspaceId: markerless, team: [owner] });
  try { old.createCalendar({ name: marker }, owner); }
  finally { old.close(); }
  edit(markerlessDirectory, 'operations.sqlite', database => database.prepare("DELETE FROM op_meta WHERE key='meeting_webhook'").run());
  edit(directory, 'inbox.sqlite', database => database.prepare('UPDATE leads SET created_at=?').run(at(9)));
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: sizes.batchSize });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A carga tentou chamar rede externa.'));
  const counts = async () => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.calendar_settings) AS calendars, (SELECT count(*)::int FROM crm.calendar_events) AS events,
    (SELECT count(*)::int FROM crm.calendar_import_sources) AS sources, (SELECT count(*)::int FROM crm.calendar_event_import_keys) AS pins,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain IN ('config-agendas','compromissos-agenda')) AS checkpoints`)).rows[0];
  const custodian = t.mock.fn(({ workspaceId }) => keys.get(workspaceId));
  const legacyCustody = { getLegacyKey: custodian };
  const keyProvider = destinationKeys();
  const options = { pool, auditPool, keyProvider };
  const run = overrides => importLegacyCalendars({ ...options, legacyCustody, ...overrides }, directory, manifest, sizes);
  const empty = { calendars: 0, events: 0, sources: 0, pins: 0, checkpoints: 0 };
  const originalCalls = [root.calls.length, other.calls.length];

  await t.test('confere auditor, dependências e chaves de toda a instalação antes da carga', async () => {
    await assert.rejects(() => run({ auditPool: pool }), rejected('destination', 'CALENDAR_IMPORT_AUDIT_REQUIRED'));
    await assert.rejects(() => run({ auditPool: wrongAudit }), rejected('destination', 'CALENDAR_IMPORT_AUDIT_DESTINATION_MISMATCH'));
    await assert.rejects(() => run(), rejected('commercial', 'LEGACY_COMMERCIAL_IMPORT_FAILED'));
    assert.equal(custodian.mock.callCount(), 0);

    const batchOptions = { batchSize: sizes.inboxBatchSize, pageSize: sizes.inboxPageSize, historyBatchSize: sizes.historyBatchSize };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig37-'));
    await importLegacyInbox({ ...options, store, readLookupKeyIds: keyProvider.readLookupKeyIds }, directory, manifest, batchOptions);
    await assert.rejects(() => run(), rejected('commercial', 'LEGACY_COMMERCIAL_IMPORT_FAILED'));
    assert.equal(custodian.mock.callCount(), 0);
    await importLegacyCommercial(options, directory, manifest, batchOptions);
    const wrongKeys = { getLegacyKey: ({ workspaceId }) => keys.get(workspaceId === peer ? 'default' : workspaceId) };
    await assert.rejects(() => run({ legacyCustody: wrongKeys }), rejected('origin', 'LEGACY_CALENDARS_INVALID', { workspaceId: peer }));
    assert.deepEqual(await counts(), empty);

    const samplePreparation = await prepareLegacyCalendarImport(directory, manifest, { batchSize: 2 });
    let earlierFailure;
    await assert.rejects(() => samplePreparation.authorize([peer], wrongKeys, assert.fail), error => {
      earlierFailure = error;
      return samplePreparation.reportedOriginWorkspace(error) === peer;
    });
    const forgedPort = { get getLegacyKey() { throw earlierFailure; } };
    await assert.rejects(() => run({ legacyCustody: forgedPort }), error => {
      assert.deepEqual(error.position, { stage: 'origin' });
      return error.code === 'LEGACY_CALENDAR_IMPORT_FAILED';
    });
    assert.deepEqual(await counts(), empty);
  });

  await t.test('verifica a chave de diretório de todas as empresas antes de gravar a primeira página', async () => {
    const missingDirectoryKey = { ...keyProvider, getActiveKey(scope) {
      if (scope.workspaceId === peer && scope.purpose === 'calendar-directory') return null;
      return keyProvider.getActiveKey(scope);
    } };
    await assert.rejects(() => run({ keyProvider: missingDirectoryKey }),
      rejected('calendars', 'RECORD_KEY_UNAVAILABLE', { workspaceId: peer, batchNumber: 1 }));
    assert.deepEqual(await counts(), empty);
  });

  await t.test('autentica páginas já gravadas em outra empresa antes da primeira nova escrita', async () => {
    const settings = createCalendarSettingsRepository(options);
    await settings.importBatch(directory, manifest, { ...select(peer, plan, 1), sourceManifestSha256: plan.manifestSha256 }, legacyCustody);
    let inspected = 0;
    const altered = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('SELECT calendar_ordinal::text') && args[0] === peer) {
        inspected += 1;
        result.rows[0].tag = '00'.repeat(16);
      }
      return result;
    });
    await assert.rejects(() => run({ pool: altered }), rejected('calendars', 'RECORD_ENVELOPE_INVALID', { workspaceId: peer, batchNumber: 1 }));
    assert.equal(inspected, 1);
    assert.deepEqual(await counts(), { calendars: 1, events: 0, sources: 1, pins: 0, checkpoints: 1 });
  });

  await t.test('interrompe no segundo lote de eventos e mantém os checkpoints anteriores', async () => {
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.calendar_events') && args[0] === 'default' && args[8] === 2) {
        throw Object.assign(new Error(marker), { code: marker, position: { stage: marker }, workspaceId: peer });
      }
      return result;
    });
    await assert.rejects(() => run({ pool: interrupted }), error => {
      assert.equal(error.code, 'LEGACY_CALENDAR_IMPORT_FAILED');
      assert.deepEqual(error.position, { stage: 'events', workspaceId: 'default', batchNumber: 2 });
      assert.equal(error.reason, 'IMPORT_FAILED');
      assert.equal(error.cause, undefined);
      assert.equal(JSON.stringify(error).includes(marker) || error.message.includes(marker), false);
      assert.ok(Object.isFrozen(error) && Object.isFrozen(error.position));
      return true;
    });
    assert.deepEqual(await counts(), { calendars: 5, events: 2, sources: 2, pins: 1, checkpoints: 4 });
  });

  await t.test('retoma com chaves rotacionadas e mantém as referências históricas pendentes', async () => {
    keyProvider.active = 'calendar-coordination-second';
    const mutablePorts = { ...options, legacyCustody };
    const incorrectPool = { connect: t.mock.fn(() => assert.fail('A carga trocou de destino durante a execução.')) };
    mutablePorts.auditPool = { query(sql, args) {
      mutablePorts.pool = incorrectPool;
      return auditPool.query(sql, args);
    } };
    const report = await importLegacyCalendars(mutablePorts, directory, manifest, sizes);
    assert.equal(incorrectPool.connect.mock.callCount(), 0);
    assert.equal(report.manifestSha256, plan.manifestSha256);
    assert.equal(report.calendarPlanSha256, plan.planSha256);
    assert.equal(report.eventsPlanSha256, legacyCalendarEventsPlanSha256(plan.planSha256));
    assert.equal(report.syncPaused, true);
    const byWorkspace = new Map(report.workspaces.map(result => [result.workspaceId, result]));
    assert.deepEqual(byWorkspace.get('default').totals, { calendars: 4, events: 10, checkpoints: 7 });
    assert.deepEqual(byWorkspace.get(peer).totals, { calendars: 1, events: 1, checkpoints: 2 });
    assert.equal(byWorkspace.get('default').replayed, 3);
    assert.equal(byWorkspace.get(peer).replayed, 1);
    assert.equal(byWorkspace.get(unprovisioned).status, 'unprovisioned');
    assert.equal(byWorkspace.get(markerless).status, 'awaiting_origin');
    assert.deepEqual(byWorkspace.get(markerless).sourceTotals, { calendars: 1, events: 0 });
    assert.deepEqual(byWorkspace.get(markerless).diagnostics, [{ code: 'calendar_source_marker_absent', domain: 'source' }]);
    assert.ok(byWorkspace.get('default').diagnostics.some(item => item.code === 'event_lead_newer_than_link' && item.ordinal === 1));
    const privateValues = [sameCalendar, sameEvent, remoteId, oauthId, marker, 'participant@example.test', 'meet.example.test'];
    for (const value of privateValues) assert.equal(JSON.stringify(report).includes(value), false);
    assert.equal(custodian.mock.calls.some(call => call.arguments[0].workspaceId === markerless), false);
    const { rows } = await auditPool.query(`SELECT workspace_id, count(*)::int AS count
      FROM crm.calendar_events WHERE contact_id IS NOT NULL GROUP BY workspace_id`);
    assert.deepEqual(rows, [{ workspace_id: peer, count: 1 }]);
    const { rows: pins } = await auditPool.query('SELECT workspace_id, identity_key_id FROM crm.calendar_event_import_keys ORDER BY identity_key_id');
    assert.deepEqual(pins, [{ workspace_id: 'default', identity_key_id: 'calendar-coordination-first' },
      { workspace_id: peer, identity_key_id: 'calendar-coordination-second' }]);
    assert.deepEqual(await counts(), { calendars: 5, events: 11, sources: 2, pins: 2, checkpoints: 9 });
    assert.deepEqual((await run()).workspaces.map(item => item.replayed), report.workspaces.map(item => item.totals.checkpoints));
    assert.deepEqual([root.calls.length, other.calls.length], originalCalls);
    assert.equal(network.mock.callCount(), 0);
  });

  await t.test('recusa divergência de vínculo na auditoria final e checkpoint excedente na retomada', async () => {
    let calendarAudits = 0;
    const changedAudit = { async query(sql, args) {
      const result = await auditPool.query(sql, args);
      if (sql.includes('crm.calendar_event_import_keys') && ++calendarAudits === 2) {
        result.rows[0].workspaces.events.find(record => record[0] === 'default' && record[4] === '1')[8] = '1';
      }
      return result;
    } };
    await assert.rejects(() => run({ auditPool: changedAudit }), rejected('reconcile', mismatch, { workspaceId: 'default' }));
    assert.equal(calendarAudits, 2);
    await applyImportBatch(pool, peer, { batchId: randomUUID(), domain: 'compromissos-agenda', batchNumber: 99, transformVersion: 1,
      manifestSha256: legacyCalendarEventsPlanSha256(plan.planSha256), expectedCount: 0 }, () => 0);
    await assert.rejects(() => run(), rejected('preflight', mismatch, { workspaceId: peer }));
  });
});
