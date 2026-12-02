import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { createCalendarEventRepository } from '../../src/db/calendar/events.js';
import { createCalendarSettingsRepository } from '../../src/db/calendar/settings.js';
import { legacyCalendarEventsPlanSha256, planLegacyCalendars } from '../../src/db/legacy/calendars.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { legacyMeetingRequestPlanSha256, legacyMeetingTranscriptPlanSha256, planLegacyMeetingTranscripts } from '../../src/db/legacy/meeting-transcripts.js';
import { createMeetingTranscriptRequestRepository } from '../../src/db/meetings/transcript-requests.js';
import { createMeetingTranscriptRepository } from '../../src/db/meetings/transcripts.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { select } from '../fixtures/legacy-calendar-fixture.js';
import { cacheAttestationId, createMeetingDestinationKeys, divergentRequestText, interceptMeetingQueries as intercept,
  invalidRequestHash, meetingKeyIds, meetingRequestFixture, privateMarker, sameSession } from '../fixtures/legacy-meeting-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_MEETING_REQUESTS_MISMATCH' };
const invalidArchive = { code: 'IMPORT_MEETING_TRANSCRIPTS_MISMATCH' };
const noAttestation = { code: 'LEGACY_MEETING_CACHE_ATTESTATION_REQUIRED' };

test('importa e restaura o cache cifrado de áudio por empresa e manifesto com pedidos pausados', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({
    host: 'postgres-fixture', database, user, password: secret, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 12000
  });
  const pool = connect('crm_meeting_request_fixture');
  const auditPool = connect('crm_meeting_request_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_meeting_request_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const { directory, peer, absent, missing, manifest, custody, attestation, main } = await meetingRequestFixture(t);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A carga tentou chamar rede externa.'));
  const report = await planLegacyMeetingTranscripts(directory, manifest);
  const calendarBatchSize = 2;
  const batchSize = 1;
  const calendar = await planLegacyCalendars(directory, manifest, { batchSize: calendarBatchSize });
  const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendar.planSha256);
  const sourceManifestSha256 = report.manifestSha256;
  const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(sourceManifestSha256, eventsPlanSha256, batchSize);
  const requestPlanSha256 = legacyMeetingRequestPlanSha256(transcriptPlanSha256);
  const position = (workspaceId, batchNumber) => ({
    workspaceId, sourceManifestSha256, transcriptPlanSha256, requestPlanSha256, batchSize, calendarBatchSize, batchNumber
  });
  const all = type => report.workspaces.flatMap(workspace => (workspace[type + 's'] ?? [])
    .map(({ ordinal }) => ({ ...position(workspace.workspaceId, ordinal), type })));
  const positions = all('request');
  const root = report.workspaces.find(item => item.workspaceId === 'default');
  const archived = position('default', 1);
  const divergent = position('default', 2);
  const empty = position('default', 3);
  const cacheOnly = position(absent, 1);
  const keyProvider = createMeetingDestinationKeys();
  const options = { pool, auditPool, keyProvider };
  const repo = (db = pool) => createMeetingTranscriptRequestRepository({ pool: db, keyProvider });
  const load = (selection, db = pool, access = custody) => repo(db).importBatch(directory, manifest, selection, access);
  const archive = createMeetingTranscriptRepository(options);
  const loadArchive = selection => archive.importBatch(directory, manifest, selection, custody);
  const read = async (db = pool) => {
    const records = [];
    for (const selection of positions) records.push(...(await repo(db).readBatch(selection)).map(row => ({ workspaceId: selection.workspaceId, ...row })));
    return records;
  };
  const counts = async () => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.meeting_transcript_requests) AS requests,
    (SELECT count(*)::int FROM crm.meeting_transcript_import_sources) AS pins,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='solicitacoes-transcricao') AS checkpoints`)).rows[0];
  const mutateWrite = (change, expected) => intercept(pool, async (client, sql, args) => {
    if (!sql.includes('INSERT INTO crm.meeting_transcript_requests')) return client.query(sql, args);
    const rows = JSON.parse(args[10]);
    change(rows[0]);
    await assert.rejects(() => client.query(sql, [...args.slice(0, 10), JSON.stringify(rows)]), expected);
    throw Object.assign(new Error('Restrição de solicitação confirmada.'), { code: expected.code });
  });

  await t.test('exige arquivo ou atestado válido e reverte pinagem e checkpoint após falha', async () => {
    await assert.rejects(() => load(archived), invalidArchive);
    await assert.rejects(() => load(cacheOnly, pool, { getLegacyKey: custody.getLegacyKey }), noAttestation);
    const importOptions = { batchSize: 4, pageSize: 4, historyBatchSize: 4 };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig36-'));
    await importLegacyInbox({ ...options, store, readLookupKeyIds: keyProvider.readLookupKeyIds }, directory, manifest, importOptions);
    await importLegacyCommercial(options, directory, manifest, importOptions);
    const settings = createCalendarSettingsRepository(options);
    const events = createCalendarEventRepository(options);
    for (const workspace of calendar.workspaces) {
      for (const { batchNumber } of workspace.calendars ?? []) await settings.importBatch(directory, manifest,
        select(workspace.workspaceId, calendar, batchNumber), custody);
      for (const { batchNumber } of workspace.events ?? []) await events.importBatch(directory, manifest,
        { ...select(workspace.workspaceId, calendar, batchNumber), eventsPlanSha256 }, custody);
    }
    for (const selection of all('session')) await loadArchive(selection);
    await assert.rejects(() => load(archived), invalidArchive);
    for (const selection of all('chunk')) await loadArchive(selection);
    const wrongChunk = { code: '23503', constraint: 'meeting_request_chunk_fk' };
    await assert.rejects(() => load(archived, mutateWrite(row => { row.chunkOrdinal = String(root.requests[1].chunkOrdinal); }, wrongChunk)), mismatch);
    const invalidCollection = { code: '23514', constraint: 'meeting_request_collection_check' };
    await assert.rejects(() => load(cacheOnly, mutateWrite(row => {
      Object.assign(row, { outcome: 'archived', sessionOrdinal: '1', eventOrdinal: '2', chunkOrdinal: '1' });
    }, invalidCollection)), mismatch);
    const unexpectedChunk = intercept(pool, async (client, sql, args) => {
      if (sql.includes('ON r.session_ordinal=p.session_ordinal')) return { rowCount: 1 };
      return client.query(sql, args);
    });
    await assert.rejects(() => load(empty, unexpectedChunk), invalidArchive);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.meeting_transcript_requests')) throw new Error('Interrupção sintética da carga.');
      return result;
    });
    await assert.rejects(() => load(cacheOnly, interrupted), /Interrupção sintética/);
    assert.deepEqual(await counts(), { requests: 0, pins: 2, checkpoints: 0 });
  });

  await t.test('preserva a unicidade de sessão e sequência com repetição concorrente e rotação', async () => {
    const repeated = await Promise.all([load(archived), load(archived)]);
    assert.deepEqual(repeated.map(result => result.replayed).sort(), [false, true]);
    assert.equal(repeated[0].batchId, repeated[1].batchId);
    const { rows: [indexed] } = await auditPool.query(`SELECT pg_catalog.encode(request_digest,'hex') AS digest
      FROM crm.meeting_transcript_requests`);
    keyProvider.active = 1;
    keyProvider.swapIdentity = true;
    try { await assert.rejects(() => load(divergent), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.swapIdentity = false; }
    const duplicate = { code: '23505', constraint: 'meeting_request_identity_unique' };
    await assert.rejects(() => load(divergent, mutateWrite(row => { row.requestDigest = indexed.digest; }, duplicate)), mismatch);
    const sanitized = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.meeting_transcript_requests')) {
        const payload = JSON.stringify(args);
        for (const marker of [sameSession, privateMarker, main.hash, invalidRequestHash, divergentRequestText, cacheAttestationId,
          attestation.cacheSha256, 'transcription_quota']) assert.equal(payload.includes(marker), false);
      }
      return client.query(sql, args);
    });
    for (const selection of positions.filter(item => item.workspaceId !== 'default' || item.batchNumber !== 1)) {
      assert.equal((await load(selection, sanitized)).replayed, false);
    }
    assert.equal((await load(archived)).replayed, true);
    assert.equal((await load(cacheOnly)).replayed, true);
    await assert.rejects(() => load(cacheOnly, pool, { getCacheCollectionAttestation: () => ({ ...attestation, collectionId: 'changed-collection' }) }), mismatch);
    assert.deepEqual(await counts(), { requests: 11, pins: 3, checkpoints: 11 });
    const { rows } = await auditPool.query(`SELECT workspace_id, request_ordinal::int AS ordinal, identity_key_id, key_id,
      pg_catalog.encode(request_digest,'hex') AS digest FROM crm.meeting_transcript_requests`);
    const indexFor = (workspaceId, ordinal) => rows.find(item => item.workspace_id === workspaceId && item.ordinal === ordinal);
    assert.notEqual(indexFor('default', 1).digest, indexFor(peer, 1).digest);
    assert.deepEqual([indexFor('default', 2).identity_key_id, indexFor('default', 2).key_id], meetingKeyIds);
  });

  let expected;
  await t.test('recupera texto e erro, confere ausência e igualdade de trecho e recusa alterações de metadados', async () => {
    expected = await read();
    const rootRows = expected.filter(row => row.workspaceId === 'default');
    assert.deepEqual(rootRows.map(row => [row.sequence, row.status, row.outcome]), [
      [0, 'complete', 'archived'], [2, 'complete', 'requires_reconciliation'], [3, 'complete', 'confirmed_empty'],
      [4, 'failed', 'failed'], [5, 'interrupted', 'interrupted'], [6, 'processing', 'interrupted'],
      [7, 'interrupted', 'requires_reconciliation'], [5001, 'complete', 'confirmed_unarchived']
    ]);
    assert.equal(rootRows[0].audioHash, main.hash);
    assert.equal(rootRows[1].text, divergentRequestText);
    assert.equal(rootRows[1].linkedChunkOrdinal, null);
    assert.equal(rootRows[2].text, '');
    assert.equal(rootRows[3].sourceError, 'transcription_quota');
    assert.equal(rootRows[6].audioHash, invalidRequestHash);
    assert.equal(rootRows[7].text, privateMarker);
    const orphan = expected.find(row => row.workspaceId === absent);
    assert.deepEqual([orphan.collection.collectionId, orphan.collection.cacheSha256, orphan.linkedSessionOrdinal, orphan.outcome],
      [cacheAttestationId, attestation.cacheSha256, null, 'requires_reconciliation']);
    assert.ok(expected.every(row => row.retryPaused && row.retry === 'paused'));
    const { rows: [isolated] } = await withWorkspaceTransaction(pool, peer, tx => tx.query(`SELECT count(*)::int AS count
      FROM crm.meeting_transcript_requests WHERE workspace_id='default'`));
    assert.equal(isolated.count, 0);
    await assert.rejects(() => repo().readBatch({ ...archived, workspaceId: missing }), invalidArchive);
    const altered = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('SELECT request_ordinal::text')) result.rows[0].sequence = 99;
      return result;
    });
    await assert.rejects(() => repo(altered).readBatch(archived), { code: 'RECORD_ENVELOPE_INVALID' });
    const malformedChunk = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('record_ordinal=ANY') && args[7] === 'chunk') result.rows[0].tag = '00'.repeat(16);
      return result;
    });
    await assert.rejects(() => repo(malformedChunk).readBatch(archived), { code: 'RECORD_ENVELOPE_INVALID' });
    assert.equal(network.mock.callCount(), 0);
  });

  await t.test('restaura o cache e recupera todos os pedidos com as chaves históricas', async () => {
    const receiver = await restored.connect();
    try {
      await receiver.query('LISTEN crm_test_meeting_request_restore_complete');
      const complete = once(receiver, 'notification', { signal: AbortSignal.timeout(30_000) });
      console.log('PostgreSQL: solicitações de transcrição prontas para exportação.');
      await complete;
    } finally { receiver.release(); }
    assert.deepEqual(await read(restored), expected);
  });
});
