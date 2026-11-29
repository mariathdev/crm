import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAuth } from './auth.js';
import { openCrm } from './crm.js';
import { createMeetingTranscriber } from './meeting-transcriber.js';
import { createOperations } from './operations.js';
import { planLegacyCalendars } from './storage/legacy-calendars.js';
import { inspectAcceptedLegacyMeetingSources, inventoryLegacyCopy } from './storage/legacy-inventory.js';
import { planLegacyMeetingTranscripts } from './storage/legacy-meeting-transcripts.js';
import { at, edit, owner } from './tests/legacy-calendar-fixture.js';
import { temporaryDirectory } from './tests/private-storage-fixture.js';

const privateMarker = 'MIG33_CONTEUDO_PRIVADO';
const sameEvent = 'mig33-shared-legacy-event-id';
const sameSession = 'mig33-shared-legacy-session-id';
const secretReceipt = privateMarker + '-receipt';
const requestsFile = 'meeting-transcriptions.sqlite';
const invalid = { code: 'LEGACY_MEETING_TRANSCRIPTS_INVALID' };

function audio() {
  const bytes = Buffer.alloc(48);
  bytes.write('RIFF');
  bytes.write('WAVE', 8);
  return bytes.toString('base64');
}

async function seed(directory, workspaceId, { full = false } = {}) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let nextMinute = 0;
  let calls = 0;
  let result = privateMarker;
  const op = createOperations({ directory, workspaceId, crm, team: [owner], now: () => Date.parse(at(1, nextMinute++)) });
  const transcriber = createMeetingTranscriber({ directory, operations: op, platform: {
    providers: () => [{ id: 'openai', configured: true }], key: () => privateMarker
  }, fetcher: async () => {
    calls += 1;
    return result === null ? { ok: false, status: 429 } : { ok: true, json: async () => ({ text: result }) };
  } });
  let event, recording, callback;
  try {
    const lead = crm.captureLead({ channel: 'email', name: privateMarker, address: 'audio@example.test', createdAt: at(0) });
    const cal = op.createCalendar({ name: privateMarker }, owner);
    event = await op.createEvent({ calendarId: cal.id, title: privateMarker, leadId: lead.id, start: at(15), end: at(16) }, owner);
    await op.createEvent({ calendarId: cal.id, title: privateMarker, start: at(11), end: at(12) }, owner);
    recording = op.beginTranscriptSession(event.id, owner, { requestId: privateMarker + '-capture' });
    const upload = (sequence, options) => transcriber.transcribe(event.id,
      { data: audio(), sessionId: recording.id, sequence, ...options }, owner);
    await upload(2, { startedAt: '2026-11-29T12:06:00-03:00', endedAt: at(15, 7) });
    if (full) {
      await upload(0);
      assert.equal((await upload(2)).replayed, true);
      result = '';
      assert.equal((await upload(3)).empty, true);
      result = null;
      await assert.rejects(() => upload(4), { status: 429 });
      result = privateMarker;
      await assert.rejects(() => upload(5001), { status: 400 });
      op.finishTranscriptSession(recording.id, { status: 'failed' });
      const payload = { eventId: event.id, idempotencyKey: secretReceipt, title: privateMarker, text: privateMarker,
        provider: privateMarker + '-callback-provider' };
      callback = op.receiveMeetingEvent(payload).transcript;
      assert.equal(op.receiveMeetingEvent(payload).replayed, true);
    }
  } finally {
    transcriber.close();
    op.close();
    crm.close();
  }

  edit(directory, 'operations.sqlite', database => {
    database.prepare('UPDATE op_events SET id=? WHERE id=?').run(sameEvent, event.id);
    database.prepare('UPDATE op_transcripts SET event_id=? WHERE event_id=?').run(sameEvent, event.id);
    database.prepare('UPDATE op_transcripts SET id=?, session_key=? WHERE id=?')
      .run(sameSession, sameEvent + ':' + privateMarker + '-capture', recording.id);
    database.prepare('UPDATE op_transcript_chunks SET transcript_id=? WHERE transcript_id=?').run(sameSession, recording.id);
    if (callback) {
      database.prepare('UPDATE op_transcripts SET session_key=? WHERE id=?').run('callback:' + sameEvent + ':' + secretReceipt, callback.id);
      database.prepare('UPDATE op_meeting_receipts SET event_key=?').run(sameEvent + ':' + secretReceipt);
    }
  });
  const hash = edit(directory, requestsFile, database => {
    database.prepare('UPDATE transcript_requests SET session_id=?').run(sameSession);
    if (full) {
      const insert = database.prepare('INSERT INTO transcript_requests VALUES (?, ?, ?, ?, ?, NULL, NULL)');
      insert.run(sameSession, 5, 'a'.repeat(64), 'openai', 'interrupted');
      insert.run(sameSession, 6, 'b'.repeat(64), 'openai', 'processing');
    }
    return database.prepare('SELECT audio_hash FROM transcript_requests WHERE sequence=2').get().audio_hash;
  });
  return { event, recording, callback, hash, get calls() { return calls; } };
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig33-');
  const email = 'owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, peerDirectory, absent, missing;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const { cookies } = auth.setup({ email, token, password: 'Senha sintética de transcrição' }, client);
    const request = { ...client, headers: { cookie: cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    const workspace = name => auth.createWorkspace({ name }, request).workspace.id;
    peer = workspace('Segunda empresa');
    absent = workspace('Empresa sem transcrições');
    missing = workspace('Empresa sem cópia');
    peerDirectory = auth.workspaceDirectory(peer);
    const absentDirectory = auth.workspaceDirectory(absent);
    for (const path of [peerDirectory, absentDirectory]) mkdirSync(path, { recursive: true });
    openCrm(join(absentDirectory, 'inbox.sqlite')).close();
  } finally { auth.close(); }

  const main = await seed(directory, 'default', { full: true });
  const other = await seed(peerDirectory, peer);
  // Keep raw key material unavailable to the planner.
  for (const path of [directory, peerDirectory]) renameSync(join(path, 'operations-vault.key'), join(path, 'fixture-key'));
  return { directory, peerDirectory, peer, absent, missing, main, other, manifest: await inventoryLegacyCopy(directory) };
}

const byWorkspace = report => new Map(report.workspaces.map(workspace => [workspace.workspaceId, workspace]));

test('inventa estrutura, lacunas e solicitações das duas empresas sem expor conteúdo nem retomar provedores', async t => {
  const { directory, manifest, peer, absent, missing, main, other } = await fixture(t);
  const calls = [main.calls, other.calls];
  assert.deepEqual(calls, [5, 1]);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('O inventário tentou acessar a rede.'));
  const report = await planLegacyMeetingTranscripts(directory, manifest);
  assert.deepEqual(await planLegacyMeetingTranscripts(directory, manifest), report);
  const scope = byWorkspace(report);
  const root = scope.get('default');
  const second = scope.get(peer);
  const calendar = await planLegacyCalendars(directory, manifest);
  assert.equal(report.manifestSha256, calendar.manifestSha256);
  assert.equal(root.origin, 'custody_required');
  assert.deepEqual(root.totals, { sessions: 2, chunks: 3, receipts: 1, requests: 7 });
  assert.deepEqual(second.totals, { sessions: 1, chunks: 1, receipts: 0, requests: 1 });
  assert.equal(scope.get(absent).status, 'absent');
  assert.deepEqual(scope.get(missing), { workspaceId: missing, status: 'unprovisioned' });
  assert.deepEqual(root.sessions.map(({ eventOrdinal, lead, status, author, origin, chunkGaps }) => [
    eventOrdinal, lead, status, author, origin, chunkGaps
  ]), [
    [2, 'verified', 'failed', 'active', 'capture', [{ from: 1, to: 1 }]],
    [2, 'verified', 'complete', 'absent', 'callback', []]
  ]);
  assert.equal(second.sessions[0].status, 'recording');
  assert.deepEqual(second.sessions[0].chunkGaps, [{ from: 0, to: 1 }]);
  const captureChunks = root.chunks.filter(chunk => chunk.sessionOrdinal === 1);
  assert.deepEqual(captureChunks.map(chunk => chunk.sequence), [0, 2]);
  assert.equal(captureChunks[1].startedAt, at(15, 6));
  assert.equal(captureChunks[1].endedAt, at(15, 7));
  assert.deepEqual(root.receipts.map(receipt => [receipt.sessionOrdinal, receipt.state]), [[2, 'matched']]);
  assert.deepEqual(root.requests.map(request => [request.sequence, request.status, request.outcome, request.retry]), [
    [0, 'complete', 'archived', 'paused'],
    [2, 'complete', 'archived', 'paused'],
    [3, 'complete', 'confirmed_empty', 'paused'],
    [4, 'failed', 'failed', 'paused'],
    [5, 'interrupted', 'interrupted', 'paused'],
    [6, 'processing', 'interrupted', 'paused'],
    [5001, 'complete', 'confirmed_unarchived', 'paused']
  ]);
  assert.equal(root.requests[1].chunkOrdinal, captureChunks[1].ordinal);
  assert.equal(root.requests[2].chunkOrdinal, null);
  assert.equal(second.requests[0].outcome, 'archived');
  const serialized = JSON.stringify(report);
  for (const value of [privateMarker, main.hash, secretReceipt, sameEvent, sameSession, main.recording.id, other.event.id,
    'audio@example.test', 'transcription_quota']) {
    assert.equal(serialized.includes(value), false);
  }
  assert.deepEqual([main.calls, other.calls], calls);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});

test('marca recibo discrepante, material sem sessão local e vínculo de lead com proveniência insuficiente', async t => {
  const { directory, peerDirectory, peer, main } = await fixture(t);
  edit(directory, 'inbox.sqlite', database => database.prepare('UPDATE leads SET created_at = ?').run(at(2)));
  edit(directory, 'operations.sqlite', database => {
    database.prepare('UPDATE op_events SET updated_at = ? WHERE id = ?').run(at(4), sameEvent);
    database.prepare('UPDATE op_transcripts SET lead_id = NULL WHERE id = ?').run(main.callback.id);
    database.prepare('UPDATE op_meeting_receipts SET event_key = ?').run(privateMarker + '-other-receipt');
    database.prepare('INSERT INTO op_transcript_chunks VALUES (?, 0, ?, ?, NULL, NULL)')
      .run(main.recording.id, privateMarker, privateMarker);
  });
  edit(directory, requestsFile, database => {
    // Same text prefix before NUL still differs byte for byte.
    database.prepare('UPDATE transcript_requests SET text = ? WHERE sequence = 2').run(privateMarker + '\0different');
    database.prepare('INSERT INTO transcript_requests VALUES (?,0,?,?,?,NULL,?)')
      .run(main.callback.id, main.hash, 'openai', 'failed', privateMarker);
    database.prepare('UPDATE transcript_requests SET status = ?, provider = ? WHERE sequence = 6').run(privateMarker, privateMarker);
  });
  edit(peerDirectory, requestsFile, database => {
    database.prepare('INSERT INTO transcript_requests VALUES (?,2,?,?,\'complete\',?,NULL)')
      .run(main.recording.id, main.hash, 'openai', privateMarker);
  });
  const report = await planLegacyMeetingTranscripts(directory, await inventoryLegacyCopy(directory));
  const root = byWorkspace(report).get('default');
  const second = byWorkspace(report).get(peer);
  assert.deepEqual(root.sessions.map(session => session.lead), ['requires_reconciliation', 'requires_reconciliation']);
  assert.equal(root.receipts[0].state, 'requires_reconciliation');
  const codes = new Set(root.diagnostics.map(({ code }) => code));
  for (const code of ['session_lead_newer_than_link', 'session_lead_event_mismatch', 'receipt_session_mismatch', 'callback_receipt_unverified',
    'chunk_session_missing', 'request_archive_mismatch', 'request_session_is_callback', 'request_state_unknown', 'request_provider_unknown']) {
    assert.ok(codes.has(code), code);
  }
  const orphan = second.requests.find(request => request.sessionOrdinal === null);
  assert.deepEqual([orphan.chunkOrdinal, orphan.outcome], [null, 'requires_reconciliation']);
  assert.ok(second.diagnostics.some(({ code, domain, ordinal }) => code === 'request_session_missing' && domain === 'requests' && ordinal === orphan.ordinal));
  assert.equal(second.requests.find(request => request.sessionOrdinal === 1).outcome, 'archived');
  assert.equal(JSON.stringify(report).includes(privateMarker), false);
});

test('distingue cache opcional ausente, cache órfão e troca de uma cópia após o manifesto', async t => {
  const { directory, peerDirectory, peer, manifest } = await fixture(t);
  const mainCache = join(directory, requestsFile);
  const peerCache = join(peerDirectory, requestsFile);
  const sameSize = readFileSync(mainCache).length === readFileSync(peerCache).length;
  assert.equal(sameSize, true);
  copyFileSync(peerCache, mainCache);
  await assert.rejects(() => planLegacyMeetingTranscripts(directory, manifest), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const defaultDatabases = manifest.workspaces.find(workspace => workspace.id === 'default').databases;
  const oldSource = file => defaultDatabases.find(source => source.file === file);
  await assert.rejects(() => inspectAcceptedLegacyMeetingSources(directory, 'default',
    { operations: oldSource('operations.sqlite'), requests: oldSource(requestsFile) }, () => assert.fail('Cópia não conferida')),
  { code: 'LEGACY_COPY_CHANGED' });
  unlinkSync(peerCache);
  unlinkSync(join(directory, 'operations.sqlite'));
  const scopes = byWorkspace(await planLegacyMeetingTranscripts(directory, await inventoryLegacyCopy(directory)));
  const root = scopes.get('default');
  assert.deepEqual(root.sources, { archive: 'absent', requests: 'present' });
  assert.deepEqual(root.totals, { sessions: 0, chunks: 0, receipts: 0, requests: 1 });
  assert.equal(root.requests[0].outcome, 'requires_reconciliation');
  const second = scopes.get(peer);
  assert.deepEqual(second.sources, { archive: 'present', requests: 'absent' });
  assert.deepEqual(second.totals, { sessions: 1, chunks: 1, receipts: 0, requests: 0 });
});

test('exige evento no escopo, hash de áudio válido e arquivo coerente para declarar a recuperação', async t => {
  const { directory, peerDirectory, peer, main } = await fixture(t);
  edit(directory, requestsFile, database => {
    database.prepare('UPDATE transcript_requests SET audio_hash = ? WHERE sequence=0').run('a'.repeat(63) + '\0');
    database.prepare('UPDATE transcript_requests SET text = ? WHERE sequence=2').run(privateMarker + '\0');
    database.prepare('UPDATE transcript_requests SET error = NULL WHERE sequence=4').run();
    database.prepare('UPDATE transcript_requests SET error = ? WHERE sequence=5').run(privateMarker);
  });
  edit(directory, 'operations.sqlite', database => {
    database.prepare('UPDATE op_transcript_chunks SET text = ? WHERE transcript_id = ?').run(' \t\u00a0', main.callback.id);
    database.prepare('UPDATE op_transcript_chunks SET text = ? WHERE transcript_id = ? AND sequence = 2').run(privateMarker + '\0', sameSession);
  });
  edit(peerDirectory, 'operations.sqlite', database => {
    database.prepare('UPDATE op_calendars SET owner_user_id = ?').run(privateMarker);
  });
  const scopes = byWorkspace(await planLegacyMeetingTranscripts(directory, await inventoryLegacyCopy(directory)));
  const root = scopes.get('default');
  assert.equal(root.receipts[0].state, 'requires_reconciliation');
  assert.equal(root.requests.find(item => item.sequence === 0).outcome, 'requires_reconciliation');
  assert.equal(root.requests.find(item => item.sequence === 2).outcome, 'requires_reconciliation');
  assert.deepEqual(root.requests.filter(item => [4, 5].includes(item.sequence)).map(item => item.outcome),
    ['requires_reconciliation', 'requires_reconciliation']);
  assert.ok(root.diagnostics.some(item => item.code === 'request_audio_fingerprint_invalid'));
  assert.equal(root.diagnostics.filter(item => item.code === 'request_error_state_mismatch').length, 2);
  assert.ok(root.diagnostics.some(item => item.code === 'callback_receipt_unverified'));
  assert.ok(root.diagnostics.some(item => item.code === 'chunk_content_invalid'));
  const second = scopes.get(peer);
  assert.equal(second.sessions[0].eventOrdinal, null);
  assert.equal(second.requests[0].outcome, 'requires_reconciliation');
  assert.ok(second.diagnostics.some(item => item.code === 'session_event_unavailable'));
  assert.equal(JSON.stringify([...scopes.values()]).includes(privateMarker), false);
});

test('recusa a estrutura SQLite incompatível sem incluir detalhes da origem no erro', async t => {
  const { directory } = await fixture(t);
  edit(directory, requestsFile, database => database.exec('ALTER TABLE transcript_requests RENAME COLUMN text TO fixture_private_column'));
  const manifest = await inventoryLegacyCopy(directory);
  await assert.rejects(() => planLegacyMeetingTranscripts(directory, manifest), error => {
    assert.equal(error.code, invalid.code);
    assert.equal(error.cause, undefined);
    assert.equal(error.message.includes('fixture_private_column'), false);
    return true;
  });
});

test('recusa identidades de solicitação duplicadas sem escolher uma linha arbitrária', async t => {
  const { directory } = await fixture(t);
  edit(directory, requestsFile, database => database.exec(`
    ALTER TABLE transcript_requests RENAME TO previous_requests;
    CREATE TABLE transcript_requests AS SELECT * FROM previous_requests;
    INSERT INTO transcript_requests SELECT * FROM previous_requests LIMIT 1;
    DROP TABLE previous_requests;
  `));
  await assert.rejects(async () => planLegacyMeetingTranscripts(directory, await inventoryLegacyCopy(directory)), invalid);
});
