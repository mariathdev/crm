import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createAuth } from '../auth.js';
import { openCrm } from '../crm.js';
import { createMeetingTranscriber } from '../meeting-transcriber.js';
import { createOperations } from '../operations.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { at, edit, owner } from './legacy-calendar-fixture.js';
import { temporaryDirectory } from './private-storage-fixture.js';

const privateMarker = 'MIG33_CONTEUDO_PRIVADO';
const sameEvent = 'mig33-shared-legacy-event-id';
const sameSession = 'mig33-shared-legacy-session-id';
const secretReceipt = privateMarker + '-receipt';
const requestsFile = 'meeting-transcriptions.sqlite';

function audio() {
  const bytes = Buffer.alloc(48);
  bytes.write('RIFF');
  bytes.write('WAVE', 8);
  return bytes.toString('base64');
}

async function seed(directory, workspaceId, { full = false, callbackText = privateMarker } = {}) {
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
  let event, earlier, recording, callback;
  try {
    const lead = crm.captureLead({ channel: 'email', name: privateMarker, address: 'audio@example.test', createdAt: at(0) });
    const cal = op.createCalendar({ name: privateMarker }, owner);
    event = await op.createEvent({ calendarId: cal.id, title: privateMarker, leadId: lead.id, start: at(15), end: at(16) }, owner);
    earlier = await op.createEvent({ calendarId: cal.id, title: privateMarker, start: at(11), end: at(12) }, owner);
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
      const payload = { eventId: event.id, idempotencyKey: secretReceipt, title: privateMarker, text: callbackText,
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
  return { event, earlier, recording, callback, hash, get calls() { return calls; } };
}

async function fixture(t, { callbackText } = {}) {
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

  const main = await seed(directory, 'default', { full: true, callbackText });
  const other = await seed(peerDirectory, peer);
  // Keep raw key material unavailable to the planner.
  for (const path of [directory, peerDirectory]) renameSync(join(path, 'operations-vault.key'), join(path, 'fixture-key'));
  const keys = new Map([['default', directory], [peer, peerDirectory]]
    .map(([workspaceId, path]) => [workspaceId, readFileSync(join(path, 'fixture-key'))]));
  const custody = { getLegacyKey: ({ workspaceId }) => keys.get(workspaceId) };
  return { directory, peerDirectory, peer, absent, missing, main, other, keys, custody, manifest: await inventoryLegacyCopy(directory) };
}

export { fixture as meetingFixture, privateMarker, requestsFile, sameEvent, sameSession, secretReceipt };
