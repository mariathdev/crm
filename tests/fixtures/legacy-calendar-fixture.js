import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createOperations } from '../../src/operations/index.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { temporaryDirectory } from './private-storage-fixture.js';

const marker = 'MIG29_PRIVADO';
const remoteId = 'mig29-provider-event-reference';
const oauthId = 'mig29-oauth-local-reference';
const remoteCalendar = 'mig29-provider-calendar-reference';
const sameCalendar = 'mig29-local-calendar-reference';
const sameEvent = 'mig29-local-event-reference';
const owner = { id: 'owner', name: 'Gestor', permissions: ['calendar.view_team', 'calendar.manage'] };
const at = (hour, minute = 0) => `2026-11-29T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const records = batches => batches.flatMap(batch => batch.records);

function edit(directory, file, operation) {
  const database = new DatabaseSync(join(directory, file), { enableForeignKeyConstraints: false });
  try { return operation(database); }
  finally { database.close(); }
}

async function seed(directory, workspaceId, member, largeConnector) {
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
    if (largeConnector) {
      for (let group = 0; group < 10; group += 1) {
        const headers = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`X-Migration-Fixture-${group}-${index}`, 's'.repeat(8192)]));
        op.updateCalendar(connector.id, { connector: { headers } }, control);
      }
    }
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

async function calendarFixture(t, { largeConnector = false } = {}) {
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
    root = await seed(directory, 'default', member, largeConnector);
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

export { at, calendarFixture, edit, marker, oauthId, owner, records, remoteCalendar, remoteId, sameCalendar, sameEvent, select };
