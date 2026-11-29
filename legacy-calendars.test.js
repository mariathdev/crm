import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from './auth.js';
import { openCrm } from './crm.js';
import { createOperations } from './operations.js';
import { legacyCalendarPlanSha256, planLegacyCalendars, readLegacyCalendarSettingsBatch } from './storage/legacy-calendars.js';
import { inventoryLegacyCopy } from './storage/legacy-inventory.js';
import { temporaryDirectory } from './tests/private-storage-fixture.js';

const marker = 'MIG29_PRIVADO';
const remoteId = 'mig29-provider-event-reference';
const oauthId = 'mig29-oauth-local-reference';
const remoteCalendar = 'mig29-provider-calendar-reference';
const sameCalendar = 'mig29-local-calendar-reference';
const sameEvent = 'mig29-local-event-reference';
const invalid = { code: 'LEGACY_CALENDARS_INVALID' };
const owner = { id: 'owner', name: 'Gestor', permissions: ['calendar.view_team', 'calendar.manage'] };
const at = (hour, minute = 0) => `2026-11-29T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const records = batches => batches.flatMap(batch => batch.records);

function edit(directory, file, operation) {
  const database = new DatabaseSync(join(directory, file), { enableForeignKeyConstraints: false });
  try { return operation(database); }
  finally { database.close(); }
}

async function seed(directory, workspaceId, member) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let time = 0;
  let failList = false;
  const calls = [];
  const control = member ? { id: member.id, name: member.name } : null;
  let op;
  try {
    const lead = crm.captureLead({ channel: 'email', name: marker, address: 'lead@example.test', createdAt: at(0) });
    op = createOperations({ directory, workspaceId, crm, team: () => control ? [owner, control] : [owner],
      now: () => Date.parse(at(1, time++)), async connectorTransport(url, request) {
        calls.push(request.method);
        if (request.method === 'GET') {
          if (failList) return { ok: false, status: 400, data: { message: marker } };
          return { ok: true, status: 200, data: { events: [
            { id: remoteId, title: marker, start: at(14), end: at(15), timezone: 'Europe/Lisbon' },
            { id: remoteId + '-overlap', title: marker, start: at(14, 30), end: at(15, 30), timezone: 'Europe/Lisbon' }
          ] } };
        }
        const { event } = JSON.parse(request.body);
        return { ok: true, status: event.start === at(16) ? 202 : 400, data: { message: marker } };
      }, nativeCalendarAdapter() {
        return { async call(verb) {
          calls.push(verb);
          return { event: { meetingUrl: 'https://meet.example.test/private' }, externalId: remoteId };
        } };
      }
    });
    const local = op.createCalendar({ name: marker, timezone: 'America/Sao_Paulo' }, owner);
    const input = (calendarId, start, end, extra = {}) => ({ calendarId, start, end, title: marker,
      description: marker, attendees: ['participant@example.test'], ...extra });
    const first = await op.createEvent(input(local.id, '2026-11-29T07:00:00-03:00', '2026-11-29T08:00:00-03:00',
      { leadId: lead.id, requestId: marker + '-request', recordingRequested: true }), owner);
    if (!control) return { local, first, calls };

    const adjacent = await op.createEvent(input(local.id, at(11), at(12), { status: 'tentative' }), owner);
    assert.equal(op.availability(local.id, { start: at(11), end: at(12), excludeId: adjacent.id }).available, true);
    await assert.rejects(() => op.createEvent(input(local.id, at(10, 30), at(11, 30)), owner), { code: 'calendar_conflict' });
    const later = await op.createEvent(input(local.id, at(12), at(13)), owner);
    await op.cancelEvent(later.id, owner);
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', `UID:${marker}-ics`,
      'DTSTART:20261129T130000Z', 'DTEND:20261129T140000Z', `SUMMARY:${marker}`, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    assert.equal(op.importIcs(local.id, ics, owner).imported, 1);
    assert.equal(op.importIcs(local.id, ics, owner).imported, 1);

    const connector = op.createCalendar({ name: marker, provider: 'connector', shared: true, connector: {
      listUrl: 'https://calendar.example.com/list', createUrl: 'https://calendar.example.com/create',
      headers: { Authorization: `Bearer ${marker}-connector` }
    } }, control);
    op.updateCalendar(connector.id, { syncEnabled: false }, control);
    assert.equal((await op.syncCalendar(connector.id, control)).synced, 2);
    failList = true;
    await assert.rejects(() => op.syncCalendar(connector.id, control), { code: 'calendar_rejected' });
    const uncertain = await op.createEvent(input(connector.id, at(16), at(17)), owner);
    assert.equal(uncertain.syncStatus, 'uncertain');
    const failed = await op.createEvent(input(connector.id, at(17), at(18)), control);
    assert.equal(failed.syncStatus, 'failed');
    const pending = await op.createEvent(input(connector.id, at(18), at(19)), control);
    assert.equal(pending.syncStatus, 'failed');
    const google = op.createNativeCalendar({ name: marker, provider: 'google', oauthAccountId: oauthId,
      remoteCalendarId: remoteCalendar, timezone: 'Pacific/Auckland', email: 'calendar@example.test' }, owner);
    const confirmed = await op.createEvent(input(google.id, at(14), at(15), { leadId: lead.id }), owner);
    assert.equal(confirmed.syncStatus, 'synced');
    const microsoft = op.createNativeCalendar({ name: marker, provider: 'microsoft', oauthAccountId: oauthId + '-missing',
      remoteCalendarId: remoteCalendar + '-microsoft', writable: false, timezone: 'Europe/Lisbon' }, control);
    op.removeCalendar(microsoft.id, control);
    const visibleCalendars = op.calendars(control);
    const visibleEvents = op.events({}, control);
    assert.equal(visibleCalendars.some(calendar => calendar.id === local.id), false);
    assert.ok(visibleEvents.some(event => event.id === uncertain.id && event.ownerUserId === owner.id));
    const teamEvents = op.events({}, owner);
    const teamCalendars = op.calendars(owner);
    return { local, first, connector, google, pending, confirmed, calls, visibleCalendars, visibleEvents, teamEvents, teamCalendars };
  } finally { op?.close(); crm.close(); }
}

function alignLocalIds(directory, source) {
  edit(directory, 'operations.sqlite', database => {
    database.prepare('UPDATE op_calendars SET id=? WHERE id=?').run(sameCalendar, source.local.id);
    database.prepare('UPDATE op_events SET calendar_id=? WHERE calendar_id=?').run(sameCalendar, source.local.id);
    database.prepare('UPDATE op_events SET id=? WHERE id=?').run(sameEvent, source.first.id);
    if (source.pending) database.prepare("UPDATE op_events SET payload=json_set(payload,'$.syncStatus','pending') WHERE id=?").run(source.pending.id);
  });
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig29-');
  const email = 'owner@example.test';
  const password = 'Senha sintética de calendário';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, member, absent, unprovisioned, peerDirectory, root, other;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    member = auth.createTeamMember({ name: marker, email: 'member@example.test', password, jobRole: 'sdr' }, request).member;
    const workspace = name => auth.createWorkspace({ name }, request).workspace.id;
    peer = workspace('Segunda empresa');
    absent = workspace('Empresa sem operações');
    unprovisioned = workspace('Empresa sem caixa');
    peerDirectory = auth.workspaceDirectory(peer);
    mkdirSync(peerDirectory, { recursive: true });
    const empty = auth.workspaceDirectory(absent);
    mkdirSync(empty, { recursive: true });
    openCrm(join(empty, 'inbox.sqlite')).close();
    root = await seed(directory, 'default', member);
    other = await seed(peerDirectory, peer);
    alignLocalIds(directory, root);
    alignLocalIds(peerDirectory, other);
    auth.updateTeamMember(member.id, { active: false }, request);
  } finally { auth.close(); }
  edit(directory, 'integration-oauth.sqlite', database => {
    database.exec(`CREATE TABLE integration_apps(provider TEXT PRIMARY KEY, encrypted TEXT);
      CREATE TABLE integration_accounts(id TEXT PRIMARY KEY, provider TEXT, provider_id TEXT, owner_id TEXT, encrypted TEXT, status TEXT)`);
    database.prepare('INSERT INTO integration_accounts VALUES (?,?,?,?,?,?)').run(oauthId, 'google', remoteCalendar, owner.id,
      marker + '-oauth-value', 'connected');
  });
  const keys = new Map();
  for (const [id, path] of [['default', directory], [peer, peerDirectory]]) {
    const filename = join(path, 'operations-vault.key');
    keys.set(id, readFileSync(filename));
    renameSync(filename, join(path, 'mig29-synthetic-operations.key'));
  }
  const manifest = await inventoryLegacyCopy(directory);
  const custody = { getLegacyKey: ({ workspaceId }) => keys.get(workspaceId) };
  return { directory, manifest, peer, peerDirectory, absent, unprovisioned, member, root, other, custody, keys };
}

function select(workspaceId, plan, batchNumber) {
  return { workspaceId, calendarPlanSha256: plan.planSha256, batchNumber, batchSize: plan.batchSize };
}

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
  edit(directory, 'operations.sqlite', database => database.prepare("UPDATE op_events SET payload=json_set(payload,'$.syncStatus','synced'), external_id=? WHERE id=?")
    .run('  \t\u00a0', sameEvent));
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
