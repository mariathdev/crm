import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createMeetingTranscriber } from '../../src/meetings/transcriber.js';
import { createOperations } from '../../src/operations/index.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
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

async function seed(directory, workspaceId, { full = false, callbackText = privateMarker, callbackCases = false } = {}) {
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
  let event, earlier, recording, callback, earlierCallback, invalidCallback;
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
      op.finishTranscriptSession(recording.id, { status: callbackCases ? 'complete' : 'failed' });
    }
    if (full || callbackCases) {
      const payload = { eventId: event.id, idempotencyKey: secretReceipt, title: privateMarker, text: callbackText,
        provider: privateMarker + '-callback-provider' };
      callback = op.receiveMeetingEvent(payload).transcript;
      assert.equal(op.receiveMeetingEvent(payload).replayed, true);
      if (full && callbackCases) {
        earlierCallback = op.receiveMeetingEvent({ ...payload, eventId: earlier.id }).transcript;
        invalidCallback = op.receiveMeetingEvent({ ...payload, eventId: earlier.id, idempotencyKey: secretReceipt + '-invalid' }).transcript;
      }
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
      database.prepare('UPDATE op_meeting_receipts SET event_key=? WHERE transcript_id=?').run(sameEvent + ':' + secretReceipt, callback.id);
    }
    if (invalidCallback) database.prepare('UPDATE op_transcript_chunks SET provider=? WHERE transcript_id=?')
      .run(privateMarker + '-other-provider', invalidCallback.id);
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
  return { event, earlier, recording, callback, earlierCallback, invalidCallback, hash, get calls() { return calls; } };
}

async function fixture(t, { callbackText, callbackCases = false, alternateAuthor = false } = {}) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig33-');
  const email = 'owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, peerDirectory, absent, absentDirectory, missing, member;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const { cookies } = auth.setup({ email, token, password: 'Senha sintética de transcrição' }, client);
    const request = { ...client, headers: { cookie: cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    if (alternateAuthor) member = auth.createTeamMember({ name: 'Autoria alternativa', email: 'alternate-author@example.test',
      password: 'Senha sintética de autoria', jobRole: 'sdr' }, request).member;
    const workspace = name => auth.createWorkspace({ name }, request).workspace.id;
    peer = workspace('Segunda empresa');
    absent = workspace('Empresa sem transcrições');
    missing = workspace('Empresa sem cópia');
    peerDirectory = auth.workspaceDirectory(peer);
    absentDirectory = auth.workspaceDirectory(absent);
    for (const path of [peerDirectory, absentDirectory]) mkdirSync(path, { recursive: true });
    openCrm(join(absentDirectory, 'inbox.sqlite')).close();
  } finally { auth.close(); }

  const main = await seed(directory, 'default', { full: true, callbackText, callbackCases });
  const other = await seed(peerDirectory, peer, { callbackCases });
  const sources = [['default', directory], [peer, peerDirectory]];
  if (callbackCases) {
    createOperations({ directory: absentDirectory, workspaceId: absent, team: [owner] }).close();
    edit(absentDirectory, 'operations.sqlite', db => db.prepare('INSERT INTO op_meeting_receipts VALUES (?,NULL,?)')
      .run(privateMarker + '-unlinked-archive', at(3)));
    edit(directory, 'operations.sqlite', db => db.prepare('INSERT INTO op_meeting_receipts VALUES (NULL,?,?)')
      .run(other.callback.id, at(2)));
    sources.push([absent, absentDirectory]);
  }
  // Keep raw key material unavailable to the planner.
  for (const [, path] of sources) renameSync(join(path, 'operations-vault.key'), join(path, 'fixture-key'));
  const keys = new Map(sources.map(([workspaceId, path]) => [workspaceId, readFileSync(join(path, 'fixture-key'))]));
  const custody = { getLegacyKey: ({ workspaceId }) => keys.get(workspaceId) };
  return { directory, peerDirectory, peer, absent, absentDirectory, missing, member, main, other, keys, custody, manifest: await inventoryLegacyCopy(directory) };
}

export const meetingKeyIds = ['meeting-fixture-first', 'meeting-fixture-second'];

export function createMeetingDestinationKeys() {
  const keys = new Map();
  const general = 'meeting-general-fixture';
  function read({ workspaceId, purpose, keyId }) {
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  }
  return {
    active: 0,
    swapIdentity: false,
    getActiveKey(scope) {
      const id = scope.purpose.startsWith('meeting-transcript-') ? meetingKeyIds[this.active] : general;
      return { id, key: read({ ...scope, keyId: id }) };
    },
    getKey(scope) {
      if (this.swapIdentity && scope.purpose === 'meeting-transcript-identity') return read({ ...scope, keyId: 'invalid-fixture-key' });
      return read(scope);
    },
    readLookupKeyIds: () => [general]
  };
}

export function interceptMeetingQueries(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

export const cacheAttestationId = 'fixture-meeting-cache-collection';
export const divergentRequestText = privateMarker + '-resultado-divergente';
export const invalidRequestHash = privateMarker + '-hash-invalido';

export async function meetingRequestFixture(t, options) {
  const input = await fixture(t, options);
  const { directory, peerDirectory, absentDirectory, absent } = input;
  edit(directory, requestsFile, db => {
    db.prepare('UPDATE transcript_requests SET text=? WHERE sequence=2').run(divergentRequestText);
    db.prepare("INSERT INTO transcript_requests VALUES (?,7,?,'openai','interrupted',NULL,NULL)").run(sameSession, invalidRequestHash);
  });
  edit(peerDirectory, requestsFile, db => {
    db.prepare("INSERT INTO transcript_requests VALUES (?,0,?,'openai','interrupted',NULL,NULL)").run(sameSession, input.other.hash);
  });
  copyFileSync(join(peerDirectory, requestsFile), join(absentDirectory, requestsFile));
  edit(absentDirectory, requestsFile, db => db.prepare('DELETE FROM transcript_requests WHERE sequence=0').run());
  const manifest = await inventoryLegacyCopy(directory);
  const cacheSha256 = manifest.workspaces.find(item => item.id === absent).databases.find(item => item.file.endsWith(requestsFile)).sha256;
  const sourceManifestSha256 = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  const attestation = { workspaceId: absent, sourceManifestSha256, cacheSha256, collectionId: cacheAttestationId };
  const custody = { ...input.custody, getCacheCollectionAttestation: ({ workspaceId }) => workspaceId === absent ? { ...attestation } : null };
  return { ...input, manifest, attestation, custody };
}

export { fixture as meetingFixture, privateMarker, requestsFile, sameEvent, sameSession, secretReceipt };
