import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../../src/crm.js';
import { createCalendarEventRepository } from '../../src/db/calendar/events.js';
import { createCalendarSettingsRepository } from '../../src/db/calendar/settings.js';
import { legacyCalendarEventsPlanSha256, planLegacyCalendars, readLegacyPrivateCalendarEventBatch } from '../../src/db/legacy/calendars.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at, calendarFixture, edit, marker, owner, remoteId, sameCalendar, sameEvent, select } from '../fixtures/legacy-calendar-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_CALENDAR_EVENTS_MISMATCH' };
const invalid = { code: 'LEGACY_CALENDARS_INVALID' };
const keyIds = ['event-fixture-first', 'event-fixture-second'];
const rawStart = '2026-11-29T07:00:00-03:00';
const rawEnd = '2026-11-29T08:00:00-03:00';

function boards(plan, domain) {
  return plan.workspaces.flatMap(workspace => (workspace[domain] ?? []).map(({ batchNumber }) => ({
    ...select(workspace.workspaceId, plan, batchNumber), sourceManifestSha256: plan.manifestSha256,
    eventsPlanSha256: legacyCalendarEventsPlanSha256(plan.planSha256)
  })));
}

function destinationKeys() {
  const keys = new Map();
  const general = 'calendar-event-fixture';
  const read = ({ workspaceId, purpose, keyId }) => {
    const scope = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(scope)) keys.set(scope, randomBytes(32));
    return keys.get(scope);
  };
  return {
    active: 0,
    swapIdentity: false,
    getActiveKey(scope) {
      const id = scope.purpose.startsWith('calendar-event') ? keyIds[this.active] : general;
      return { id, key: read({ ...scope, keyId: id }) };
    },
    getKey(scope) {
      return read(this.swapIdentity && scope.purpose === 'calendar-event-identity' ? { ...scope, keyId: 'unrecognized-material' } : scope);
    },
    readLookupKeyIds: () => [general]
  };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('abre somente a página de compromissos autorizada e conserva o conteúdo legado', async t => {
  const { directory, manifest, custody, peer, root } = await calendarFixture(t);
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: 2 });
  const positions = boards(plan, 'events');
  const all = [];
  const callCount = root.calls.length;
  for (const position of positions) {
    const read = await readLegacyPrivateCalendarEventBatch(directory, manifest, position, custody);
    assert.equal(read.sourceManifestSha256, plan.manifestSha256);
    all.push(...read.events);
  }
  assert.equal(all.length, 11);
  const [first] = all;
  assert.deepEqual([first.id, first.calendarId, first.requestId, first.start, first.end], [sameEvent, sameCalendar, marker + '-request', at(10), at(11)]);
  assert.equal(first.payload.description, marker);
  assert.deepEqual(first.payload.attendees, [{ name: '', email: 'participant@example.test' }]);
  assert.match(first.payload._requestFingerprint, /^[0-9a-f]{64}$/);
  assert.equal(all.at(-1).id, first.id);
  assert.equal(all.at(-1).calendarId, first.calendarId);
  assert.deepEqual(all.filter(event => event.externalId === remoteId).map(event => event.calendarOrdinal).sort(), [2, 3]);
  assert.equal(all.find(event => event.source === 'ics').externalId, 'ics:' + marker + '-ics');
  assert.equal(all.find(event => event.calendarOrdinal === 3).payload.meetingUrl, 'https://meet.example.test/private');
  assert.equal(root.calls.length, callCount);
  assert.doesNotMatch(JSON.stringify(plan), /MIG29_PRIVADO|participant@example|mig29-provider|mig29-local-event/);
  let custodyCalls = 0;
  await assert.rejects(() => readLegacyPrivateCalendarEventBatch(directory, manifest, { ...positions[0], eventsPlanSha256: '0'.repeat(64) }, {
    getLegacyKey() { custodyCalls += 1; return null; }
  }), invalid);
  assert.equal(custodyCalls, 0);
  assert.equal(positions.at(-1).workspaceId, peer);
});

test('recusa a troca da cópia antes da leitura e preserva referência em branco como pendência', async t => {
  const { directory, manifest, custody, peer, peerDirectory, keys } = await calendarFixture(t);
  const initial = boards(await planLegacyCalendars(directory, manifest, { batchSize: 1 }), 'events')[0];
  edit(directory, 'operations.sqlite', database => database.prepare(`UPDATE op_events
    SET payload=json_set(payload,'$.syncStatus','synced'), external_id=? WHERE id=?`).run(' \t\u00a0', sameEvent));
  await assert.rejects(() => readLegacyPrivateCalendarEventBatch(directory, manifest, initial, custody), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const changed = await inventoryLegacyCopy(directory);
  const selection = boards(await planLegacyCalendars(directory, changed, { batchSize: 1 }), 'events')[0];
  const { events: [event] } = await readLegacyPrivateCalendarEventBatch(directory, changed, selection, custody);
  assert.deepEqual([event.externalId, event.syncStatus, event.recovery], [' \t\u00a0', 'synced', 'requires_reconciliation']);
  edit(directory, 'operations.sqlite', database => database.prepare('UPDATE op_events SET external_id=? WHERE id=?').run('\0opaque', sameEvent));
  const nulCopy = await inventoryLegacyCopy(directory);
  const nulPosition = boards(await planLegacyCalendars(directory, nulCopy, { batchSize: 1 }), 'events')[0];
  const nulPage = await readLegacyPrivateCalendarEventBatch(directory, nulCopy, nulPosition, custody);
  assert.deepEqual([nulPage.events[0].externalId, nulPage.events[0].recovery], ['\0opaque', 'requires_reconciliation']);
  copyFileSync(join(peerDirectory, 'operations.sqlite'), join(directory, 'operations.sqlite'));
  const swapped = await inventoryLegacyCopy(directory);
  const wrong = boards(await planLegacyCalendars(directory, swapped, { batchSize: 1 }), 'events')[0];
  await assert.rejects(() => readLegacyPrivateCalendarEventBatch(directory, swapped, wrong, { getLegacyKey: () => keys.get(peer) }), invalid);
});

test('carrega e restaura compromissos cifrados por agenda, autor e lead', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 110_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  const pool = connect('crm_calendar_events_fixture');
  const auditPool = connect('crm_calendar_events_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_calendar_events_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const { directory, custody, peer, member, root, other } = await calendarFixture(t);
  const initialCalls = [root.calls.length, other.calls.length];
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let newer;
  try {
    newer = crm.captureLead({ channel: 'email', address: 'mig31-reaproveitado@example.test', name: marker, createdAt: at(9) });
  } finally { crm.close(); }
  edit(directory, 'operations.sqlite', database => {
    database.prepare('UPDATE op_events SET start_at=?,end_at=? WHERE id=?').run(rawStart, rawEnd, sameEvent);
    database.prepare("UPDATE op_events SET lead_id=?, updated_at=? WHERE status='tentative'").run(newer.id, at(11));
    database.prepare('UPDATE op_events SET lead_id=42 WHERE id=?').run(root.confirmed.id);
  });
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: 2 });
  const calendars = boards(plan, 'calendars');
  const positions = boards(plan, 'events');
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createCalendarEventRepository({ pool: db, keyProvider });
  const importPage = (position = positions[0], db = pool) => repository(db).importBatch(directory, manifest, position, custody);
  const checkpoints = [];
  const counts = async () => (await auditPool.query(`SELECT (SELECT count(*)::int FROM crm.calendar_events) AS events,
    (SELECT count(*)::int FROM crm.calendar_event_import_keys) AS pins,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='compromissos-agenda') AS batches`)).rows[0];
  const mutateInsert = (mutate, expected) => intercept(pool, async (client, sql, args) => {
    if (!sql.includes('INSERT INTO crm.calendar_events')) return client.query(sql, args);
    const rows = JSON.parse(args[9]);
    mutate(rows[0]);
    await assert.rejects(() => client.query(sql, [...args.slice(0, 9), JSON.stringify(rows)]), expected);
    throw Object.assign(new Error('Restrição de compromisso confirmada.'), { code: expected.code });
  });

  await t.test('exige agenda e caixa da mesma raiz e reverte registros, pinagem e checkpoint', async () => {
    const options = { pool, auditPool, keyProvider };
    const batchOptions = { batchSize: 4, pageSize: 4, historyBatchSize: 4 };
    await assert.rejects(() => importPage(), { code: 'IMPORT_CALENDAR_SETTINGS_MISMATCH' });
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig31-'));
    await importLegacyInbox({ ...options, store, readLookupKeyIds: keyProvider.readLookupKeyIds }, directory, manifest, batchOptions);
    const settings = createCalendarSettingsRepository(options);
    for (const selection of calendars) await settings.importBatch(directory, manifest, selection, custody);
    await assert.rejects(() => importPage(), mismatch);
    await importLegacyCommercial(options, directory, manifest, batchOptions);
    const references = [
      [positions[0], 'calendarOrdinal', '99', 'calendar_event_calendar_fk'],
      [positions[0], 'linkedLeadId', '42', 'calendar_event_lead_fk'],
      [positions.at(-1), 'ownerUserId', member.id, 'calendar_event_owner_fk']
    ];
    for (const [selection, field, value, constraint] of references) {
      await assert.rejects(() => importPage(selection, mutateInsert(row => { row[field] = value; }, { code: '23503', constraint })), mismatch);
    }
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.calendar_events')) throw new Error('Interrupção sintética após gravar.');
      return result;
    });
    await assert.rejects(() => importPage(positions[0], interrupted), /Interrupção sintética/);
    assert.deepEqual(await counts(), { events: 0, pins: 0, batches: 0 });
  });

  await t.test('deduplica entre páginas, mantém a chave pinada e permite referências iguais em agendas distintas', async () => {
    const parallel = await Promise.all([importPage(), importPage()]);
    assert.deepEqual(parallel.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(parallel.find(result => !result.replayed));
    const { rows: [first] } = await auditPool.query(`SELECT pg_catalog.encode(event_id_digest,'hex') AS id,
      pg_catalog.encode(request_digest,'hex') AS request FROM crm.calendar_events WHERE event_ordinal=1`);
    keyProvider.active = 1;
    keyProvider.swapIdentity = true;
    try { await assert.rejects(() => importPage(positions[1]), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.swapIdentity = false; }
    const duplicate = [
      ['idDigest', first.id, 'calendar_event_id_key'],
      ['requestDigest', first.request, 'calendar_event_request_key']
    ];
    for (const [field, value, constraint] of duplicate) {
      await assert.rejects(() => importPage(positions[1], mutateInsert(row => { row[field] = value; }, { code: '23505', constraint })), mismatch);
    }
    checkpoints.push(await importPage(positions[1]), await importPage(positions[2]));
    const { rows: [anchor] } = await auditPool.query(`SELECT pg_catalog.encode(external_digest,'hex') AS digest FROM crm.calendar_events
      WHERE calendar_ordinal=2 AND start_at_ms=$1`, [Date.parse(at(14))]);
    await assert.rejects(() => importPage(positions[3], mutateInsert(row => { row.externalDigest = anchor.digest; },
      { code: '23505', constraint: 'calendar_event_external_key' })), mismatch);
    const inspectSql = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.calendar_events')) {
        assert.doesNotMatch(JSON.stringify(args), /MIG29_PRIVADO|@example\.test|mig29-provider|Pacific\/Auckland|ics:MIG29/);
      }
      return client.query(sql, args);
    });
    for (const position of positions.slice(3)) checkpoints.push(await importPage(position, inspectSql));
    assert.deepEqual(await counts(), { events: 11, pins: 2, batches: 6 });
    const { rows: pins } = await auditPool.query('SELECT workspace_id, identity_key_id FROM crm.calendar_event_import_keys ORDER BY identity_key_id');
    assert.deepEqual(pins, [{ workspace_id: 'default', identity_key_id: keyIds[0] }, { workspace_id: peer, identity_key_id: keyIds[1] }]);
    const { rows: external } = await auditPool.query(`SELECT pg_catalog.encode(external_digest,'hex') AS digest FROM crm.calendar_events
      WHERE workspace_id='default' AND start_at_ms=$1 ORDER BY calendar_ordinal`, [Date.parse(at(14))]);
    assert.equal(external.length, 2);
    assert.notEqual(external[0].digest, external[1].digest);
  });

  await t.test('reconcilia horários e leads históricos e recusa adulteração do vínculo', async () => {
    const [first, reused] = await repository().readBatch(positions[0]);
    assert.deepEqual([first.sourceStart, first.start, first.linkedLeadId], [rawStart, at(10), '1']);
    assert.deepEqual([reused.leadId, reused.linkedLeadId, reused.leadIssue], [String(newer.id), null, 'event_lead_newer_than_link']);
    const missing = (await repository().readBatch(positions[2])).find(event => event.id === root.confirmed.id);
    assert.deepEqual([missing.leadId, missing.linkedLeadId, missing.leadIssue], ['42', null, 'event_lead_missing']);
    const [failed, pending] = await repository().readBatch(positions[4]);
    assert.deepEqual([failed.syncStatus, failed.recovery, pending.syncStatus, pending.recovery],
      ['failed', 'requires_review', 'pending', 'requires_reconciliation']);
    assert.deepEqual((await pool.query('SELECT event_ordinal FROM crm.calendar_events')).rows, []);
    assert.deepEqual((await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.calendar_events'))).rows, [{ workspace_id: peer }]);
    await assert.rejects(() => withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.calendar_events SET sync_paused=false')), { code: '42501' });
    const altered = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.calendar_events WHERE') && result.rows.length) result.rows[0].calendarOrdinal = '2';
      return result;
    });
    await assert.rejects(() => repository(altered).readBatch(positions[0]), { code: 'RECORD_ENVELOPE_INVALID' });
    const selected = new Set();
    const selective = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.calendar_settings WHERE') && sql.includes('AS ciphertext')) {
        for (const row of result.rows) selected.add(row.ordinal);
      }
      return result;
    });
    await repository(selective).readBatch(positions[0]);
    assert.deepEqual([...selected], ['1']);
  });

  async function verifyOnlineArchive(db) {
    const repo = repository(db);
    const viewer = { id: 'reader', permissions: ['calendar.view'] };
    const list = (member, workspace = 'default') => withWorkspaceTransaction(db, workspace, tx =>
      repo.listCalendarsInTransaction(tx, workspace, member));
    const read = (member, filters, allowed, workspace = 'default', options) => withWorkspaceTransaction(db, workspace, tx =>
      repo.readArchivedInTransaction(tx, workspace, member, filters, async id => allowed.has(id), options));
    const calendars = await list(owner);
    assert.equal(calendars.length, 4);
    assert.equal(calendars.find(item => item.id === sameCalendar).name, marker);
    assert.ok(calendars.every(item => item.archived && !item.writable && !item.syncEnabled));
    assert.doesNotMatch(JSON.stringify(calendars), /calendar\.example\.com|oauthAccountId|remoteCalendarId|Authorization|X-Migration/);
    const shared = await list(viewer);
    assert.equal(shared.length, 1);
    assert.equal(shared[0].shared, true);
    const allowed = new Set(['1']);
    const [first] = await read(owner, { id: sameEvent }, allowed);
    assert.deepEqual([first.id, first.calendarId, first.leadId, first.start, first.end], [sameEvent, sameCalendar, '1', at(10), at(11)]);
    assert.equal(first.description, marker);
    assert.deepEqual(first.attendees, [{ name: '', email: 'participant@example.test' }]);
    assert.doesNotMatch(JSON.stringify(first), /_requestFingerprint|externalId|syncError|requestId/);
    assert.deepEqual(await read(owner, { id: sameEvent }, new Set()), []);
    assert.deepEqual(await read(viewer, { id: sameEvent }, allowed), []);
    assert.deepEqual(await read(owner, { calendarId: sameCalendar, from: at(9), to: at(11), status: 'scheduled' }, allowed), [first]);
    const contactSelection={calendarId:sameCalendar,leadId:'1',from:at(9),to:at(11),status:'scheduled'};
    assert.deepEqual(await read(owner, contactSelection, allowed, 'default', {complete:true}), [first]);
    assert.deepEqual(await read(viewer, contactSelection, allowed, 'default', {complete:true}), []);
    assert.deepEqual(await read(owner, { id: root.confirmed.id }, allowed), []);
    assert.deepEqual(await list(viewer, peer), []);
    assert.equal((await read(owner, { id: sameEvent }, allowed, peer))[0].id, sameEvent);
    await assert.rejects(() => read(owner, { leadId: '1' }, new Set()), { status: 404 });
    await assert.rejects(() => read(owner, { from: at(12), to: at(11) }, allowed), { status: 400 });
    return first;
  }

  let original;
  await t.test('consulta calendários e compromissos autorizados por agenda, carteira e período', async () => {
    original = await verifyOnlineArchive(pool);
  });

  await t.test('restaura conteúdo, deduplicação, ordem e checkpoints com as chaves históricas', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_calendar_events_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: compromissos de agenda prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    assert.deepEqual(await verifyOnlineArchive(restored), original);
    for (const [index, position] of positions.entries()) {
      const { events } = await readLegacyPrivateCalendarEventBatch(directory, manifest, position, custody);
      assert.deepEqual(await repository(restored).readBatch(position), events.map(event => ({ ...event, syncPaused: true })));
      assert.deepEqual(await importPage(position, restored), { ...checkpoints[index], replayed: true });
    }
    assert.deepEqual([root.calls.length, other.calls.length], initialCalls);
  });
});
