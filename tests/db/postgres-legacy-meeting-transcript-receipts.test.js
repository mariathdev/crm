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
import { legacyMeetingReceiptPlanSha256, legacyMeetingTranscriptPlanSha256, planLegacyMeetingTranscripts } from '../../src/db/legacy/meeting-transcripts.js';
import { createMeetingTranscriptReceiptRepository } from '../../src/db/meetings/transcript-receipts.js';
import { createMeetingTranscriptRepository } from '../../src/db/meetings/transcripts.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at, select } from '../fixtures/legacy-calendar-fixture.js';
import { createMeetingDestinationKeys, interceptMeetingQueries as intercept, meetingFixture, meetingKeyIds,
  privateMarker, sameEvent, secretReceipt } from '../fixtures/legacy-meeting-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_MEETING_RECEIPTS_MISMATCH' };
const invalidArchive = { code: 'IMPORT_MEETING_TRANSCRIPTS_MISMATCH' };

test('importa e restaura os recibos cifrados de callback com os efeitos pausados', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({
    host: 'postgres-fixture', database, user, password: secret, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 12000
  });
  const pool = connect('crm_meeting_receipt_fixture');
  const auditPool = connect('crm_meeting_receipt_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_meeting_receipt_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const { directory, peer, absent, missing, manifest, custody, main, other } = await meetingFixture(t, { callbackCases: true });
  const report = await planLegacyMeetingTranscripts(directory, manifest);
  const calendarBatchSize = 2;
  const batchSize = 1;
  const calendar = await planLegacyCalendars(directory, manifest, { batchSize: calendarBatchSize });
  const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendar.planSha256);
  const sourceManifestSha256 = report.manifestSha256;
  const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(sourceManifestSha256, eventsPlanSha256, batchSize);
  const receiptPlanSha256 = legacyMeetingReceiptPlanSha256(transcriptPlanSha256);
  const position = (workspaceId, batchNumber) => ({
    workspaceId, sourceManifestSha256, transcriptPlanSha256, receiptPlanSha256, batchSize, calendarBatchSize, batchNumber
  });
  const all = type => report.workspaces.flatMap(workspace => (workspace[type + 's'] ?? [])
    .map(({ ordinal }) => ({ ...position(workspace.workspaceId, ordinal), type })));
  const receiptPositions = all('receipt');
  const root = report.workspaces.find(workspace => workspace.workspaceId === 'default');
  const primary = position('default', 1);
  const secondary = position('default', 2);
  const pendingOnly = position(absent, 1);
  const chunkFor = sessionOrdinal => root.chunks.find(item => item.sessionOrdinal === sessionOrdinal && item.sequence === 0).ordinal;
  const primaryChunk = chunkFor(root.receipts[0].sessionOrdinal);
  const secondaryChunk = chunkFor(root.receipts[1].sessionOrdinal);
  const keyProvider = createMeetingDestinationKeys();
  const options = { pool, auditPool, keyProvider };
  const receipts = (db = pool) => createMeetingTranscriptReceiptRepository({ pool: db, keyProvider });
  const loadReceipt = (selection, db = pool) => receipts(db).importBatch(directory, manifest, selection, custody);
  const archive = createMeetingTranscriptRepository(options);
  const loadArchive = selection => archive.importBatch(directory, manifest, selection, custody);
  const read = async (db = pool) => {
    const rows = [];
    for (const selection of receiptPositions) rows.push(...(await receipts(db).readBatch(selection))
      .map(row => ({ workspaceId: selection.workspaceId, ...row })));
    return rows;
  };
  const counts = async () => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.meeting_transcript_receipts) AS receipts,
    (SELECT count(*)::int FROM crm.meeting_transcript_import_sources) AS pins,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='recibos-transcricao') AS checkpoints`)).rows[0];
  const mutateWrite = (change, expected) => intercept(pool, async (client, sql, args) => {
    if (!sql.includes('INSERT INTO crm.meeting_transcript_receipts')) return client.query(sql, args);
    const rows = JSON.parse(args[10]);
    change(rows[0]);
    await assert.rejects(() => client.query(sql, [...args.slice(0, 10), JSON.stringify(rows)]), expected);
    throw Object.assign(new Error('Restrição de recibo confirmada.'), { code: expected.code });
  });

  await t.test('exige arquivo autenticado e reverte recibo, pinagem e checkpoint após interrupção', async () => {
    await assert.rejects(() => loadReceipt(primary), invalidArchive);
    const importOptions = { batchSize: 4, pageSize: 4, historyBatchSize: 4 };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig35-'));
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
    const chunks = all('chunk');
    const held = chunks.find(item => item.workspaceId === 'default' && item.batchNumber === primaryChunk);
    for (const selection of chunks.filter(item => item !== held)) await loadArchive(selection);
    await assert.rejects(() => loadReceipt(primary), invalidArchive);
    await loadArchive(held);
    const wrongChunk = { code: '23503', constraint: 'meeting_receipt_chunk_fk' };
    await assert.rejects(() => loadReceipt(primary, mutateWrite(row => { row.chunkOrdinal = String(secondaryChunk); }, wrongChunk)), mismatch);
    const authored = { code: '23503', constraint: 'meeting_receipt_session_fk' };
    await assert.rejects(() => loadReceipt(primary, mutateWrite(row => {
      Object.assign(row, { sessionOrdinal: '1', chunkOrdinal: String(chunkFor(1)) });
    }, authored)), mismatch);
    const changedCount = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('GROUP BY session_ordinal')) result.rows[0].count = 2;
      return result;
    });
    await assert.rejects(() => loadReceipt(primary, changedCount), invalidArchive);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.meeting_transcript_receipts')) throw new Error('Interrupção sintética do lote.');
      return result;
    });
    await assert.rejects(() => loadReceipt(pendingOnly, interrupted), /Interrupção sintética/);
    assert.deepEqual(await counts(), { receipts: 0, pins: 2, checkpoints: 0 });
  });

  await t.test('mantém unicidade por raiz na reexecução concorrente e durante a rotação', async () => {
    const repeated = await Promise.all([loadReceipt(primary), loadReceipt(primary)]);
    assert.deepEqual(repeated.map(saved => saved.replayed).sort(), [false, true]);
    assert.equal(repeated[0].batchId, repeated[1].batchId);
    const { rows: [initial] } = await auditPool.query(`SELECT pg_catalog.encode(receipt_key_digest,'hex') AS digest, key_id
      FROM crm.meeting_transcript_receipts`);
    assert.equal(initial.key_id, meetingKeyIds[0]);
    keyProvider.active = 1;
    keyProvider.swapIdentity = true;
    try { await assert.rejects(() => loadReceipt(secondary), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.swapIdentity = false; }
    const duplicate = { code: '23505', constraint: 'meeting_receipt_key_unique' };
    await assert.rejects(() => loadReceipt(secondary, mutateWrite(row => { row.receiptDigest = initial.digest; }, duplicate)), mismatch);
    const sanitized = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.meeting_transcript_receipts')) {
        for (const marker of [privateMarker, secretReceipt, sameEvent, main.callback.id, other.callback.id]) {
          assert.equal(JSON.stringify(args).includes(marker), false);
        }
      }
      return client.query(sql, args);
    });
    for (const selection of receiptPositions.filter(item => item.workspaceId !== 'default' || item.batchNumber !== 1)) {
      assert.equal((await loadReceipt(selection, sanitized)).replayed, false);
    }
    assert.equal((await loadReceipt(primary)).replayed, true);
    assert.deepEqual(await counts(), { receipts: 6, pins: 3, checkpoints: 6 });
    const { rows } = await auditPool.query(`SELECT workspace_id, receipt_ordinal::int AS ordinal, identity_key_id, key_id,
      pg_catalog.encode(receipt_key_digest,'hex') AS digest FROM crm.meeting_transcript_receipts`);
    const digestFor = (workspaceId, ordinal) => rows.find(item => item.workspace_id === workspaceId && item.ordinal === ordinal).digest;
    assert.notEqual(digestFor('default', 1), digestFor('default', 2));
    assert.notEqual(digestFor('default', 1), digestFor(peer, 1));
    const later = rows.find(item => item.workspace_id === 'default' && item.ordinal === 2);
    assert.deepEqual([later.identity_key_id, later.key_id], meetingKeyIds);
    await assert.rejects(() => receipts().readBatch({ ...primary, workspaceId: missing }), invalidArchive);
  });

  let expected;
  await t.test('recupera chaves, horários e estados e verifica novamente a integridade', async () => {
    expected = await read();
    const rootRows = expected.filter(item => item.workspaceId === 'default');
    assert.deepEqual(rootRows.map(value => value.state), ['matched', 'matched', 'requires_reconciliation', 'requires_reconciliation']);
    assert.deepEqual(rootRows.slice(0, 2).map(value => [value.eventKey, value.linkedEventOrdinal, value.linkedChunkOrdinal]), [
      [sameEvent + ':' + secretReceipt, 2, primaryChunk], [main.earlier.id + ':' + secretReceipt, 1, secondaryChunk]
    ]);
    assert.deepEqual([rootRows[2].transcriptId, rootRows[2].linkedSessionOrdinal, rootRows[2].linkedChunkOrdinal],
      [main.invalidCallback.id, null, null]);
    assert.deepEqual([rootRows[3].eventKey, rootRows[3].transcriptId, rootRows[3].sourceCreatedAt], [null, other.callback.id, at(2)]);
    const orphan = expected.find(item => item.workspaceId === absent);
    assert.deepEqual([orphan.eventKey, orphan.transcriptId, orphan.linkedEventOrdinal], [privateMarker + '-unlinked-archive', null, null]);
    assert.ok(expected.every(value => value.effectsPaused));
    const { rows: [isolated] } = await withWorkspaceTransaction(pool, peer, tx => tx.query(`SELECT count(*)::int AS count
      FROM crm.meeting_transcript_receipts WHERE workspace_id='default'`));
    assert.equal(isolated.count, 0);
    const modified = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('SELECT receipt_ordinal::text')) result.rows[0].eventOrdinal = '1';
      return result;
    });
    await assert.rejects(() => receipts(modified).readBatch(primary), { code: 'RECORD_ENVELOPE_INVALID' });
    for (const fn of ['readBatch', 'importBatch']) {
      let checked = 0;
      const recheck = fn === 'readBatch' ? 2 : 3;
      const changedChunk = intercept(pool, async (client, sql, args) => {
        const result = await client.query(sql, args);
        if (sql.includes('record_ordinal=ANY') && args[7] === 'chunk') {
          checked += 1;
          if (checked === recheck) result.rows[0].tag = '00'.repeat(16);
        }
        return result;
      });
      const params = fn === 'readBatch' ? [primary] : [directory, manifest, primary, custody];
      await assert.rejects(() => receipts(changedChunk)[fn](...params), invalidArchive);
      assert.equal(checked, recheck);
    }
  });

  await t.test('restaura a cópia lógica e abre todos os recibos com as chaves históricas', async () => {
    const receiver = await restored.connect();
    try {
      await receiver.query('LISTEN crm_test_meeting_receipt_restore_complete');
      const complete = once(receiver, 'notification', { signal: AbortSignal.timeout(30_000) });
      console.log('PostgreSQL: recibos de transcrição prontos para exportação.');
      await complete;
    } finally { receiver.release(); }
    assert.deepEqual(await read(restored), expected);
  });
});
