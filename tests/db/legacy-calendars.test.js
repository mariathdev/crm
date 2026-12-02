import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { legacyCalendarEventsPlanSha256, legacyCalendarPlanSha256, planLegacyCalendars, prepareLegacyCalendarImport,
  readLegacyCalendarSettingsBatch, readPreparedLegacyCalendarBatch } from '../../src/db/legacy/calendars.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { at, calendarFixture as fixture, edit, marker, oauthId, owner, records, remoteCalendar, remoteId, sameCalendar,
  sameEvent, select } from '../fixtures/legacy-calendar-fixture.js';

const invalid = { code: 'LEGACY_CALENDARS_INVALID' };

test('reusa a cópia de agendas sob custódia e fecha a autorização ao sair do escopo', async t => {
  const { directory, manifest, peer, keys } = await fixture(t);
  const prepared = await prepareLegacyCalendarImport(directory, manifest, { batchSize: 2 });
  const plan = prepared.plan;
  const selection = { ...select('default', plan, 1), sourceManifestSha256: plan.manifestSha256,
    eventsPlanSha256: legacyCalendarEventsPlanSha256(plan.planSha256) };
  const allowed = t.mock.fn(({ workspaceId }) => keys.get(workspaceId));
  plan.workspaces[0].calendars[0].records[0].provider = 'injetado';
  let savedSource, savedOpen;
  await prepared.authorize(['default'], { getLegacyKey: allowed }, async open => {
    savedOpen = open;
    await assert.rejects(async () => open(peer, () => assert.fail('Empresa não autorizada')), invalid);
    await open('default', source => {
      savedSource = source;
      const { calendars } = readPreparedLegacyCalendarBatch(source, selection, 'calendars');
      assert.equal(calendars[0].provider, 'local');
      assert.equal(calendars[0].config.name, marker);
      assert.equal(readPreparedLegacyCalendarBatch(source, selection, 'events').events[0].id, sameEvent);
      const wrongPages = [{ batchNumber: 8 }, { sourceManifestSha256: '0'.repeat(64) }, { workspaceId: peer }, { batchSize: 3 }];
      for (const overrides of wrongPages) {
        assert.throws(() => readPreparedLegacyCalendarBatch(source, { ...selection, ...overrides }, 'calendars'), invalid);
      }
      assert.equal(allowed.mock.callCount(), 2);
    });
    assert.throws(() => readPreparedLegacyCalendarBatch(savedSource, selection, 'calendars'), invalid);
  });
  await assert.rejects(() => savedOpen('default', () => assert.fail('Autorização encerrada')), invalid);
  assert.throws(() => readPreparedLegacyCalendarBatch({}, selection, 'events'), invalid);
  assert.equal(allowed.mock.callCount(), 2);
});

test('projeta ordem, titularidade, privacidade, fusos e sincronização de duas empresas', async t => {
  const { directory, manifest, peer, absent, unprovisioned, member, root, other } = await fixture(t);
  const requestCount = root.calls.length;
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: 2 });
  assert.deepEqual(await planLegacyCalendars(directory, manifest, { batchSize: 2 }), plan);
  assert.equal(plan.planSha256, legacyCalendarPlanSha256(plan.manifestSha256, 2));
  assert.notEqual((await planLegacyCalendars(directory, manifest)).planSha256, plan.planSha256);
  const workspaces = new Map(plan.workspaces.map(item => [item.workspaceId, item]));
  const main = workspaces.get('default');
  const child = workspaces.get(peer);
  assert.deepEqual(workspaces.get(absent), { workspaceId: absent, status: 'absent' });
  assert.deepEqual(workspaces.get(unprovisioned), { workspaceId: unprovisioned, status: 'unprovisioned' });
  assert.deepEqual(main.totals, { calendars: 4, events: 10 });
  assert.deepEqual(child.totals, { calendars: 1, events: 1 });
  assert.deepEqual(main.calendars.map(batch => batch.records.length), [2, 2]);
  const calendars = records(main.calendars);
  const visibleIds = new Set(calendars.filter(calendar => calendar.shared || calendar.ownerUserId === member.id).map(calendar => calendar.ordinal));
  assert.deepEqual(calendars.filter(calendar => visibleIds.has(calendar.ordinal)).map(calendar => calendar.provider), root.visibleCalendars.map(calendar => calendar.provider));
  const events = records(main.events);
  const timeFields = ({ start, end, status, timezone }) => [start, end, status, timezone];
  assert.deepEqual(events.filter(event => visibleIds.has(event.calendarOrdinal)).map(timeFields), root.visibleEvents.map(timeFields));
  assert.deepEqual(events.map(timeFields), root.teamEvents.map(timeFields));
  assert.equal(calendars[1].ownerActive, false);
  assert.equal(calendars[1].shared, true);
  assert.equal(calendars[3].active, false);
  assert.equal(calendars[0].configuration, 'protected');
  assert.equal(calendars[2].oauth, 'protected_binding');
  assert.equal(calendars[3].oauth, 'account_candidate_missing');
  assert.equal(events[0].leadId, String(root.first.leadId));
  assert.equal(events[0].linkedLeadId, records(child.events)[0].linkedLeadId);
  assert.equal(root.first.leadId, other.first.leadId);
  assert.equal(events[0].hasRequest, true);
  assert.equal(events[0].recordingRequested, true);
  assert.equal(events.find(event => event.source === 'ics').recovery, 'local');
  assert.equal(events.filter(event => event.recovery === 'confirmed').length, 3);
  for (const state of ['uncertain', 'pending']) assert.equal(events.find(event => event.syncStatus === state).recovery, 'requires_reconciliation');
  assert.equal(events.find(event => event.syncStatus === 'failed').recovery, 'requires_review');
  assert.equal(main.overlappingEvents, 2);
  assert.deepEqual(main.diagnostics.filter(({ code }) => code === 'event_overlap').map(({ ordinal }) => events[ordinal - 1].calendarOrdinal), [2, 2]);
  assert.equal(child.overlappingEvents, 0);
  assert.equal(root.calls.length, requestCount);
  const report = JSON.stringify(plan);
  for (const value of [marker, '@example.test', remoteId, oauthId, remoteCalendar, sameCalendar, sameEvent, root.local.id]) assert.equal(report.includes(value), false);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});

test('abre somente configurações técnicas da página mediante custódia e concilia metadados OAuth', async t => {
  const { directory, manifest, peer, root, keys, custody, member } = await fixture(t);
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: 2 });
  const first = await readLegacyCalendarSettingsBatch(directory, manifest, select('default', plan, 1), custody);
  const second = await readLegacyCalendarSettingsBatch(directory, manifest, select('default', plan, 2), custody);
  assert.deepEqual(first.calendars.map(calendar => calendar.timezone), root.teamCalendars.slice(0, 2).map(calendar => calendar.timezone));
  assert.equal(first.calendars[1].syncEnabled, false);
  assert.equal(first.calendars[1].lastSyncAt !== null, true);
  assert.equal(first.calendars[1].hasSyncError, true);
  assert.deepEqual(second.calendars.map(calendar => [calendar.provider, calendar.timezone, calendar.oauth, calendar.writable]), [
    ['google', 'Pacific/Auckland', 'candidate_requires_oauth_verification', true],
    ['microsoft', 'Europe/Lisbon', 'account_missing', false]
  ]);
  const report = JSON.stringify([first, second]);
  for (const value of [marker, '@example.test', 'calendar.example.com', remoteId, oauthId, remoteCalendar]) assert.equal(report.includes(value), false);
  await assert.rejects(() => readLegacyCalendarSettingsBatch(directory, manifest, select('default', plan, 1), { getLegacyKey: () => keys.get(peer) }), invalid);
  await assert.rejects(() => readLegacyCalendarSettingsBatch(directory, manifest, select('default', plan, 1), { getLegacyKey: () => null }),
    { code: 'LEGACY_OPERATION_KEY_UNAVAILABLE' });
  assert.deepEqual(keys.get('default'), readFileSync(join(directory, 'mig29-synthetic-operations.key')));

  edit(directory, 'integration-oauth.sqlite', database => database.prepare("UPDATE integration_accounts SET owner_id=?").run(member.id));
  const changed = await inventoryLegacyCopy(directory);
  const changedPlan = await planLegacyCalendars(directory, changed, { batchSize: 2 });
  await assert.rejects(() => readLegacyCalendarSettingsBatch(directory, changed, select('default', changedPlan, 2), custody),
    error => error.code === invalid.code && /outro titular/.test(error.message));
  edit(directory, 'integration-oauth.sqlite', database => database.prepare("UPDATE integration_accounts SET owner_id=?, provider='meta'").run(owner.id));
  const foreignProvider = await inventoryLegacyCopy(directory);
  const foreignPlan = await planLegacyCalendars(directory, foreignProvider, { batchSize: 2 });
  await assert.rejects(() => readLegacyCalendarSettingsBatch(directory, foreignProvider, select('default', foreignPlan, 2), custody), invalid);
});

test('conserva referência histórica de lead ausente ou reaproveitado e recusa outro titular', async t => {
  const { directory, manifest, peerDirectory, member, root } = await fixture(t);
  edit(directory, 'inbox.sqlite', database => database.prepare('UPDATE leads SET created_at=?').run(at(9)));
  edit(directory, 'operations.sqlite', database => database.prepare('UPDATE op_events SET lead_id=42 WHERE id=?').run(root.confirmed.id));
  edit(directory, 'operations.sqlite', database => database.prepare("UPDATE op_events SET payload=json_set(payload,'$.syncStatus','synced'), external_id=?, updated_at=? WHERE id=?")
    .run('  \t\u00a0', at(11), sameEvent));
  edit(peerDirectory, 'inbox.sqlite', database => database.prepare('UPDATE leads SET created_at=NULL').run());
  await assert.rejects(() => planLegacyCalendars(directory, manifest), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const plan = await planLegacyCalendars(directory, await inventoryLegacyCopy(directory));
  const workspace = plan.workspaces.find(item => item.workspaceId === 'default');
  assert.deepEqual(records(workspace.events).filter(event => event.leadId !== null).map(event => [event.leadId, event.linkedLeadId]), [
    ['1', null], ['42', null]
  ]);
  assert.ok(workspace.diagnostics.some(item => item.code === 'event_lead_newer_than_link'));
  assert.ok(workspace.diagnostics.some(item => item.code === 'event_lead_missing'));
  assert.ok(workspace.diagnostics.some(item => item.code === 'synced_event_without_external_reference'));
  assert.equal(records(workspace.events)[0].syncStatus, 'synced');
  assert.equal(records(workspace.events)[0].recovery, 'requires_reconciliation');
  const peerProjection = plan.workspaces.find(item => item.workspaceId !== 'default' && item.status === 'ready');
  assert.equal(records(peerProjection.events)[0].linkedLeadId, null);
  assert.ok(peerProjection.diagnostics.some(item => item.code === 'event_lead_creation_unknown'));
  edit(peerDirectory, 'operations.sqlite', database => database.prepare('UPDATE op_events SET owner_user_id=?').run(member.id));
  await assert.rejects(async () => planLegacyCalendars(directory, await inventoryLegacyCopy(directory)), invalid);
  edit(peerDirectory, 'operations.sqlite', database => {
    database.prepare('UPDATE op_events SET owner_user_id=?,calendar_id=?').run(owner.id, root.google.id);
  });
  await assert.rejects(async () => planLegacyCalendars(directory, await inventoryLegacyCopy(directory)), invalid);
});

test('rejeita duplicatas técnicas e impede abrir configurações de outra página ou sem marcador', async t => {
  const { directory, peer, peerDirectory, custody } = await fixture(t);
  edit(peerDirectory, 'operations.sqlite', database => {
    database.exec(String.raw`UPDATE op_events SET payload='{"timezone":"UTC","timez\u006fne":"Europe/Lisbon"}'`);
  });
  await assert.rejects(async () => planLegacyCalendars(directory, await inventoryLegacyCopy(directory)), invalid);
  edit(peerDirectory, 'operations.sqlite', database => {
    database.exec("UPDATE op_events SET payload='{}'; DROP TABLE op_meta");
  });
  edit(directory, 'operations.sqlite', database => database.prepare("UPDATE op_calendars SET encrypted=? WHERE provider='google'").run(marker));
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyCalendars(directory, manifest, { batchSize: 2 });
  assert.equal(plan.workspaces.find(workspace => workspace.workspaceId === peer).origin, 'marker_absent');
  assert.equal((await readLegacyCalendarSettingsBatch(directory, manifest, select('default', plan, 1), custody)).calendars.length, 2);
  await assert.rejects(() => readLegacyCalendarSettingsBatch(directory, manifest, select('default', plan, 2), custody), invalid);
  let keyCalls = 0;
  await assert.rejects(() => readLegacyCalendarSettingsBatch(directory, manifest, select(peer, plan, 1), {
    getLegacyKey() { keyCalls += 1; return null; }
  }), invalid);
  assert.equal(keyCalls, 0);
  edit(directory, 'operations.sqlite', database => database.prepare("UPDATE op_calendars SET owner_user_id=? WHERE provider='connector'").run(owner.id));
  const relabeled = await inventoryLegacyCopy(directory);
  const relabeledPlan = await planLegacyCalendars(directory, relabeled, { batchSize: 2 });
  await assert.rejects(() => readLegacyCalendarSettingsBatch(directory, relabeled, select('default', relabeledPlan, 1), custody), invalid);
});
