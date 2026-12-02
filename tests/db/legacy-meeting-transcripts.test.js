import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { legacyCalendarEventsPlanSha256, legacyCalendarPlanSha256, planLegacyCalendars } from '../../src/db/legacy/calendars.js';
import { inspectAcceptedLegacyMeetingSources, inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { legacyMeetingReceiptPlanSha256, legacyMeetingRequestPlanSha256, legacyMeetingTranscriptPlanSha256, planLegacyMeetingTranscripts,
  prepareLegacyMeetingImport, readLegacyPrivateMeetingTranscriptBatch, readPreparedLegacyMeetingBatch } from '../../src/db/legacy/meeting-transcripts.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { cacheAttestationId, divergentRequestText, meetingFixture as fixture, meetingRequestFixture, privateMarker,
  requestsFile, sameEvent, sameSession, secretReceipt } from '../fixtures/legacy-meeting-fixture.js';

const invalid = { code: 'LEGACY_MEETING_TRANSCRIPTS_INVALID' };

const byWorkspace = report => new Map(report.workspaces.map(workspace => [workspace.workspaceId, workspace]));

test('fixa custódia e atestado em uma autorização e reaproveita o par de cópias por empresa', async t => {
  const { directory, manifest, absent, peer, keys, attestation } = await meetingRequestFixture(t);
  const prepared = await prepareLegacyMeetingImport(directory, manifest, { batchSize: 2, calendarBatchSize: 2 });
  const { manifestSha256 } = prepared.plan;
  const calendarPlan = legacyCalendarPlanSha256(manifestSha256, 2);
  const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(manifestSha256, legacyCalendarEventsPlanSha256(calendarPlan), 2);
  const selection = { workspaceId: 'default', batchSize: 2, batchNumber: 1, calendarBatchSize: 2, transcriptPlanSha256,
    receiptPlanSha256: legacyMeetingReceiptPlanSha256(transcriptPlanSha256), requestPlanSha256: legacyMeetingRequestPlanSha256(transcriptPlanSha256) };
  const getLegacyKey = t.mock.fn(({ workspaceId }) => keys.get(workspaceId));
  const accepted = { ...attestation };
  const getCacheCollectionAttestation = t.mock.fn(() => accepted);
  prepared.plan.workspaces[0].totals.requests = 0;
  let expired, openLater;
  await prepared.authorize(['default', absent], { getLegacyKey, getCacheCollectionAttestation }, async open => {
    openLater = open;
    accepted.collectionId = 'after-authorization';
    await assert.rejects(() => open(peer, () => assert.fail('Empresa fora do escopo')), invalid);
    await open('default', source => {
      expired = source;
      const read = (type, extra = {}) => readPreparedLegacyMeetingBatch(source, { ...selection, ...extra, type }).records;
      const [session] = read('session');
      assert.deepEqual(session.chunkGaps, [{ from: 1, to: 1 }]);
      session.chunkGaps[0].from = 99;
      assert.deepEqual(read('session')[0].chunkGaps, [{ from: 1, to: 1 }]);
      assert.equal(read('receipt')[0].state, 'matched');
      assert.equal(read('request')[0].outcome, 'archived');
      assert.equal(read('chunk').length, 2);
      assert.throws(() => read('request', { workspaceId: absent }), invalid);
      assert.throws(() => read('request', { batchSize: 3 }), invalid);
    });
    assert.throws(() => readPreparedLegacyMeetingBatch(expired, { ...selection, type: 'session' }), invalid);
    await open(absent, source => {
      const pick = { ...selection, workspaceId: absent, type: 'request' };
      const [record] = readPreparedLegacyMeetingBatch(source, pick).records;
      assert.equal(record.collection.collectionId, cacheAttestationId);
      record.collection.collectionId = 'modified';
      assert.equal(readPreparedLegacyMeetingBatch(source, pick).records[0].collection.collectionId, cacheAttestationId);
      assert.throws(() => readPreparedLegacyMeetingBatch(source, { ...pick, type: 'session' }), invalid);
    });
  });
  await assert.rejects(() => openLater('default', () => assert.fail('Autorização encerrada')), invalid);
  assert.equal(getLegacyKey.mock.callCount(), 1);
  assert.equal(getCacheCollectionAttestation.mock.callCount(), 1);
});

test('lê cache privado por página e exige atestado da coleta para fonte sem operações', async t => {
  const { directory, manifest, absent, peer, peerDirectory, keys, custody, attestation, main } = await meetingRequestFixture(t);
  const report = await planLegacyMeetingTranscripts(directory, manifest);
  const eventsPlan = legacyCalendarEventsPlanSha256(legacyCalendarPlanSha256(report.manifestSha256, 2));
  const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(report.manifestSha256, eventsPlan, 2);
  const requestPlanSha256 = legacyMeetingRequestPlanSha256(transcriptPlanSha256);
  const position = { workspaceId: 'default', type: 'request', batchSize: 2, batchNumber: 1,
    calendarBatchSize: 2, transcriptPlanSha256, requestPlanSha256 };
  const read = (overrides = {}, access = custody) => readLegacyPrivateMeetingTranscriptBatch(directory, manifest, { ...position, ...overrides }, access);
  const { records: [archived, divergent] } = await read();
  assert.deepEqual([archived.sequence, archived.text, archived.audioHash, archived.outcome, archived.linkedSessionOrdinal, archived.linkedEventOrdinal],
    [0, privateMarker, main.hash, 'archived', 1, 2]);
  assert.equal(archived.collection.kind, 'operations_marker');
  assert.equal(archived.collection.collectionId, null);
  assert.deepEqual([divergent.sourceSequence, divergent.text, divergent.outcome, divergent.linkedSessionOrdinal, divergent.linkedChunkOrdinal],
    ['2', divergentRequestText, 'requires_reconciliation', null, null]);
  const { records: [empty, failed] } = await read({ batchNumber: 2 });
  assert.deepEqual([empty.text, empty.outcome, failed.sourceError, failed.outcome],
    ['', 'confirmed_empty', 'transcription_quota', 'failed']);
  const fakeCustody = t.mock.fn();
  await assert.rejects(() => read({}, { getLegacyKey: () => keys.get(peer), getCacheCollectionAttestation: fakeCustody }), invalid);
  assert.equal(fakeCustody.mock.callCount(), 0);
  const onlyCache = { workspaceId: absent };
  const absentAttestation = { code: 'LEGACY_MEETING_CACHE_ATTESTATION_REQUIRED' };
  await assert.rejects(() => read(onlyCache, { getLegacyKey: custody.getLegacyKey }), absentAttestation);
  for (const evidence of [{ workspaceId: peer }, { cacheSha256: '0'.repeat(64) }, { sourceManifestSha256: '0'.repeat(64) },
    { collectionId: cacheAttestationId + '\n' }]) {
    await assert.rejects(() => read(onlyCache, { getCacheCollectionAttestation: () => ({ ...attestation, ...evidence }) }), absentAttestation);
  }
  await assert.rejects(() => read(onlyCache, { getCacheCollectionAttestation() { throw new Error(privateMarker); } }),
    error => error.code === absentAttestation.code && !error.message.includes(privateMarker) && !error.cause);
  const lookup = t.mock.fn(custody.getCacheCollectionAttestation);
  const { records: [orphan] } = await read(onlyCache, { getCacheCollectionAttestation: lookup });
  assert.deepEqual(lookup.mock.calls[0].arguments, [{ workspaceId: absent, sourceManifestSha256: report.manifestSha256 }]);
  assert.deepEqual(orphan.collection, { kind: 'collection_attested', cacheSha256: attestation.cacheSha256, collectionId: cacheAttestationId });
  assert.deepEqual([orphan.sessionId, orphan.outcome, orphan.linkedSessionOrdinal, orphan.linkedChunkOrdinal],
    [sameSession, 'requires_reconciliation', null, null]);
  const publicProjection = JSON.stringify(report);
  for (const marker of [main.hash, divergentRequestText, cacheAttestationId, 'transcription_quota', sameSession]) {
    assert.equal(publicProjection.includes(marker), false);
  }
  copyFileSync(join(peerDirectory, requestsFile), join(directory, requestsFile));
  await assert.rejects(() => read(), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('usa o mesmo limite UTF-16 do cache no inventário e na página privada, inclusive com NUL', async t => {
  const { directory, custody } = await fixture(t);
  for (const [text, outcome] of [['😀'.repeat(25_000), 'confirmed_unarchived'], ['😀'.repeat(25_001), 'requires_reconciliation'],
    ['\0' + 'x'.repeat(49_999), 'confirmed_unarchived'], ['\0' + 'x'.repeat(50_000), 'requires_reconciliation']]) {
    edit(directory, requestsFile, db => db.prepare('UPDATE transcript_requests SET text=? WHERE sequence=5001').run(text));
    const manifest = await inventoryLegacyCopy(directory);
    const report = await planLegacyMeetingTranscripts(directory, manifest);
    const projected = byWorkspace(report).get('default').requests.find(request => request.sequence === 5001);
    assert.equal(projected.outcome, outcome);
    const eventsPlan = legacyCalendarEventsPlanSha256(legacyCalendarPlanSha256(report.manifestSha256, 2));
    const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(report.manifestSha256, eventsPlan, 1);
    const requestPlanSha256 = legacyMeetingRequestPlanSha256(transcriptPlanSha256);
    const { records: [request] } = await readLegacyPrivateMeetingTranscriptBatch(directory, manifest, {
      workspaceId: 'default', type: 'request', batchSize: 1, batchNumber: projected.ordinal, calendarBatchSize: 2, transcriptPlanSha256, requestPlanSha256
    }, custody);
    assert.deepEqual([request.text === text, request.outcome], [true, outcome]);
  }
});

test('abre a página de recibos somente sob custódia e mantém os vínculos pendentes fora do destino', async t => {
  const { directory, manifest, peer, absent, main, other, keys, custody } = await fixture(t, { callbackCases: true });
  const projection = await planLegacyMeetingTranscripts(directory, manifest);
  const { manifestSha256 } = projection;
  const eventsPlan = legacyCalendarEventsPlanSha256(legacyCalendarPlanSha256(manifestSha256, 2));
  const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(manifestSha256, eventsPlan, 1);
  const receiptPlanSha256 = legacyMeetingReceiptPlanSha256(transcriptPlanSha256);
  const selection = { workspaceId: 'default', type: 'receipt', batchSize: 1, calendarBatchSize: 2, batchNumber: 1, transcriptPlanSha256, receiptPlanSha256 };
  const page = (overrides = {}, access = custody) => readLegacyPrivateMeetingTranscriptBatch(directory, manifest, { ...selection, ...overrides }, access);
  const scope = byWorkspace(projection);
  const root = scope.get('default');
  assert.deepEqual(root.receipts.map(item => item.state), ['matched', 'matched', 'requires_reconciliation', 'requires_reconciliation']);
  assert.deepEqual(scope.get(absent).totals, { sessions: 0, chunks: 0, receipts: 1, requests: 0 });
  const { records: [confirmed] } = await page();
  const chunk = root.chunks.find(item => item.sessionOrdinal === confirmed.sessionOrdinal);
  assert.deepEqual([confirmed.eventKey, confirmed.transcriptId, confirmed.linkedSessionOrdinal, confirmed.linkedEventOrdinal, confirmed.linkedChunkOrdinal],
    [sameEvent + ':' + secretReceipt, main.callback.id, 2, 2, chunk.ordinal]);
  const { records: [ambiguous] } = await page({ batchNumber: 3 });
  assert.equal(ambiguous.eventKey, main.earlier.id + ':' + secretReceipt + '-invalid');
  assert.deepEqual([ambiguous.sessionOrdinal, ambiguous.linkedSessionOrdinal, ambiguous.linkedChunkOrdinal, ambiguous.linkedEventOrdinal], [4, null, null, null]);
  const { records: [orphan] } = await page({ batchNumber: 4 });
  assert.deepEqual([orphan.eventKey, orphan.transcriptId, orphan.sessionOrdinal, orphan.state],
    [null, other.callback.id, null, 'requires_reconciliation']);
  await assert.rejects(() => page({}, { getLegacyKey: () => keys.get(peer) }), invalid);
  const deniedCustody = t.mock.fn();
  await assert.rejects(() => page({ receiptPlanSha256: '0'.repeat(64) }, { getLegacyKey: deniedCustody }), invalid);
  assert.equal(deniedCustody.mock.callCount(), 0);
  const serialized = JSON.stringify(projection);
  for (const privateValue of [secretReceipt, main.callback.id, other.callback.id, privateMarker, sameEvent]) {
    assert.equal(serialized.includes(privateValue), false);
  }

  edit(directory, 'operations.sqlite', db => db.prepare('INSERT INTO op_meeting_receipts VALUES (?,?,?)')
    .run(privateMarker + '-duplicate-claim', main.callback.id, at(4)));
  const refreshed = byWorkspace(await planLegacyMeetingTranscripts(directory, await inventoryLegacyCopy(directory))).get('default');
  assert.equal(refreshed.receipts[0].state, 'requires_reconciliation');
  assert.ok(refreshed.diagnostics.some(item => item.code === 'receipt_session_conflict' && item.ordinal === 1));
});

test('valida o limite original da chave de callback em unidades UTF-16', async t => {
  const { directory, main, custody } = await fixture(t);
  for (const [key, expected] of [['x'.repeat(300), 'matched'], ['x'.repeat(301), 'requires_reconciliation'],
    ['😀'.repeat(150), 'matched'], ['😀'.repeat(151), 'requires_reconciliation']]) {
    const eventKey = sameEvent + ':' + key;
    edit(directory, 'operations.sqlite', db => {
      db.prepare('UPDATE op_transcripts SET session_key=? WHERE id=?').run('callback:' + eventKey, main.callback.id);
      db.prepare('UPDATE op_meeting_receipts SET event_key=?').run(eventKey);
    });
    const manifest = await inventoryLegacyCopy(directory);
    const report = await planLegacyMeetingTranscripts(directory, manifest);
    const root = byWorkspace(report).get('default');
    assert.equal(root.receipts[0].state, expected);
    const eventsPlan = legacyCalendarEventsPlanSha256(legacyCalendarPlanSha256(report.manifestSha256, 2));
    const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(report.manifestSha256, eventsPlan, 1);
    const receiptPlanSha256 = legacyMeetingReceiptPlanSha256(transcriptPlanSha256);
    const { records: [receipt] } = await readLegacyPrivateMeetingTranscriptBatch(directory, manifest, {
      workspaceId: 'default', type: 'receipt', batchSize: 1, calendarBatchSize: 2, batchNumber: 1, transcriptPlanSha256, receiptPlanSha256
    }, custody);
    assert.deepEqual([receipt.eventKey, receipt.state], [eventKey, expected]);
  }
});

test('abre só a página privada autorizada e mantém a cópia verificada durante a custódia', async t => {
  const { directory, manifest, peer, keys, custody } = await fixture(t);
  const { manifestSha256 } = await planLegacyMeetingTranscripts(directory, manifest);
  const eventsPlan = legacyCalendarEventsPlanSha256(legacyCalendarPlanSha256(manifestSha256, 2));
  const selection = { workspaceId: 'default', batchSize: 1, calendarBatchSize: 2, type: 'session', batchNumber: 1,
    transcriptPlanSha256: legacyMeetingTranscriptPlanSha256(manifestSha256, eventsPlan, 1) };
  const page = (chosen = selection, access = custody) => readLegacyPrivateMeetingTranscriptBatch(directory, manifest, chosen, access);
  const { records: [session] } = await page();
  assert.deepEqual([session.id, session.eventId, session.leadId, session.linkedLeadId, session.title, session.sessionKey],
    [sameSession, sameEvent, '1', '1', privateMarker, sameEvent + ':' + privateMarker + '-capture']);
  assert.deepEqual(session.chunkGaps, [{ from: 1, to: 1 }]);
  assert.equal((await page({ ...selection, batchNumber: 2 })).records[0].origin, 'callback');
  await assert.rejects(() => page(selection, { getLegacyKey: () => keys.get(peer) }), invalid);
  const unexpectedCustody = { getLegacyKey: t.mock.fn() };
  for (const change of [{ batchNumber: 3 }, { calendarBatchSize: 3 }, { sourceManifestSha256: '0'.repeat(64) }]) {
    await assert.rejects(() => page({ ...selection, ...change }, unexpectedCustody), invalid);
  }
  assert.equal(unexpectedCustody.getLegacyKey.mock.callCount(), 0);
  await assert.rejects(() => page({ ...selection, batchSize: 17 }), TypeError);
  const chunkSelection = { ...selection, type: 'chunk', batchNumber: 3 };
  const { records: [chunk] } = await page(chunkSelection, { getLegacyKey(scope) {
    assert.deepEqual(scope, { workspaceId: 'default', sourceManifestSha256: manifestSha256 });
    edit(directory, 'operations.sqlite', database => database.prepare('UPDATE op_transcript_chunks SET text = ?').run('Revisão posterior'));
    return custody.getLegacyKey(scope);
  } });
  assert.deepEqual([chunk.transcriptId, chunk.sequence, chunk.sourceSequence, chunk.text, chunk.startedAt, chunk.endedAt],
    [sameSession, 2, '2', privateMarker, at(15, 6), at(15, 7)]);
  await assert.rejects(() => page(chunkSelection), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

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
