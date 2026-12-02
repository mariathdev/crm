import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../../src/crm.js';
import { createCalendarEventRepository } from '../../src/db/calendar/events.js';
import { createCalendarSettingsRepository } from '../../src/db/calendar/settings.js';
import { legacyCalendarEventsPlanSha256, planLegacyCalendars } from '../../src/db/legacy/calendars.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { exportInboxContacts } from '../../src/db/inbox/contact-export.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { legacyMeetingTranscriptPlanSha256, planLegacyMeetingTranscripts } from '../../src/db/legacy/meeting-transcripts.js';
import { createMeetingTranscriptRepository } from '../../src/db/meetings/transcripts.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at, edit, owner, select } from '../fixtures/legacy-calendar-fixture.js';
import { createMeetingDestinationKeys as destinationKeys, interceptMeetingQueries as intercept, meetingFixture,
  meetingKeyIds as keyIds, privateMarker, sameEvent, sameSession, secretReceipt } from '../fixtures/legacy-meeting-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_MEETING_TRANSCRIPTS_MISMATCH' };
const historicalAuthor = 'meeting-fixture-unreconciled-author';

test('carrega e restaura as sessões e os trechos cifrados por empresa e compromisso', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({
    host: 'postgres-fixture', database, user, password: secret, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 12000
  });
  const pool = connect('crm_meeting_transcript_fixture');
  const auditPool = connect('crm_meeting_transcript_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_meeting_transcript_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const callbackText = privateMarker + '漢'.repeat(360_000);
  const { directory, peerDirectory, peer, absent, custody, main, other } = await meetingFixture(t, { callbackText });
  const peerInbox = openCrm(join(peerDirectory, 'inbox.sqlite'));
  let unrelatedLead;
  try {
    unrelatedLead = String(peerInbox.captureLead({ channel: 'email', address: 'second-meeting-lead@example.test',
      name: privateMarker, createdAt: at(0, 10) }).id);
  } finally { peerInbox.close(); }
  edit(directory, 'inbox.sqlite', db => db.prepare('UPDATE leads SET created_at=?').run(at(2)));
  edit(directory, 'operations.sqlite', db => {
    db.prepare('INSERT INTO op_transcripts VALUES (?,?,NULL,?,?,?, ?,NULL,?,NULL)')
      .run('meeting-orphan-session', other.earlier.id, privateMarker, 'recording', 'openai', historicalAuthor, at(3));
  });
  edit(peerDirectory, 'operations.sqlite', db => {
    db.prepare('INSERT INTO op_transcript_chunks VALUES (?,0,?,?,NULL,NULL)').run(main.callback.id, privateMarker, 'openai');
    const add= db.prepare('INSERT INTO op_transcript_chunks VALUES (?,?,?,?,NULL,NULL)');
    add.run(sameSession,0,privateMarker+' primeiro trecho','openai');
    add.run(sameSession,4,privateMarker+' terceiro trecho','openai');
  });
  const manifest = await inventoryLegacyCopy(directory);
  const report = await planLegacyMeetingTranscripts(directory, manifest);
  const calendarBatchSize = 2;
  const batchSize = 1;
  const calendar = await planLegacyCalendars(directory, manifest, { batchSize: calendarBatchSize });
  const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendar.planSha256);
  const sourceManifestSha256 = report.manifestSha256;
  const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(sourceManifestSha256, eventsPlanSha256, batchSize);
  const position = (workspaceId, type, batchNumber) => ({
    workspaceId, sourceManifestSha256, transcriptPlanSha256, batchSize, calendarBatchSize, type, batchNumber
  });
  const positions = type => report.workspaces.flatMap(item => {
    const records = type === 'session' ? item.sessions : item.chunks;
    return (records ?? []).map(({ ordinal }) => position(item.workspaceId, type, ordinal));
  });
  const sessionPositions = positions('session');
  const chunkPositions = positions('chunk');
  const keyProvider = destinationKeys();
  const repo = (db = pool) => createMeetingTranscriptRepository({ pool: db, keyProvider });
  const load = (selection, db = pool) => repo(db).importBatch(directory, manifest, selection, custody);
  const counts = async () => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.meeting_transcript_import_sources) AS pins,
    (SELECT count(*)::int FROM crm.meeting_transcript_records WHERE record_type='session') AS sessions,
    (SELECT count(*)::int FROM crm.meeting_transcript_records WHERE record_type='chunk') AS chunks,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain IN ('sessoes-transcricao','trechos-transcricao')) AS batches`)).rows[0];
  const read = async (selections, db = pool) => {
    const records = [];
    for (const selection of selections) records.push(...(await repo(db).readBatch(selection))
      .map(record => ({ workspaceId: selection.workspaceId, ...record })));
    return records;
  };
  const rootCapture = sessionPositions[0];
  const rootCallback = sessionPositions[1];
  const captureChunks = report.workspaces[0].chunks.filter(item => item.sessionOrdinal === 1);
  const chunkPosition = item => position('default', 'chunk', item.ordinal);
  const mutateWrite = (change, expected) => intercept(pool, async (client, sql, args) => {
    if (!sql.includes('INSERT INTO crm.meeting_transcript_records')) return client.query(sql, args);
    const rows = JSON.parse(args[10]);
    change(rows[0]);
    await assert.rejects(() => client.query(sql, [...args.slice(0, 10), JSON.stringify(rows)]), expected);
    throw Object.assign(new Error('Restrição confirmada.'), { code: expected.code });
  });

  await t.test('exige pais da mesma raiz, revalida o evento selecionado e reverte lote interrompido', async () => {
    await assert.rejects(() => load(rootCapture), { code: 'IMPORT_CALENDAR_EVENTS_MISMATCH' });
    await assert.rejects(() => load(chunkPosition(captureChunks[0])), mismatch);
    const options = { pool, auditPool, keyProvider };
    const batchOptions = { batchSize: 4, pageSize: 4, historyBatchSize: 4 };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig34-'));
    await importLegacyInbox({ ...options, store, readLookupKeyIds: keyProvider.readLookupKeyIds }, directory, manifest, batchOptions);
    await importLegacyCommercial(options, directory, manifest, batchOptions);
    const settings = createCalendarSettingsRepository(options);
    const events = createCalendarEventRepository(options);
    for (const workspace of calendar.workspaces) {
      for (const { batchNumber } of workspace.calendars ?? []) await settings.importBatch(directory, manifest,
        select(workspace.workspaceId, calendar, batchNumber), custody);
      for (const { batchNumber } of workspace.events ?? []) await events.importBatch(directory, manifest,
        { ...select(workspace.workspaceId, calendar, batchNumber), eventsPlanSha256 }, custody);
    }
    const invalidEvent = { code: '23503', constraint: 'meeting_transcript_event_fk' };
    await assert.rejects(() => load(rootCapture, mutateWrite(row => { row.eventOrdinal = '99'; }, invalidEvent)), mismatch);
    const wrongLead = { code: '23503', constraint: 'meeting_transcript_event_contact_fk' };
    await assert.rejects(() => load(position(peer, 'session', 1),
      mutateWrite(row => { row.linkedLeadId = unrelatedLead; }, wrongLead)), mismatch);
    const wrongPlan = { code: '23514', constraint: 'meeting_transcript_event_plan_check' };
    const forgedRoot = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.meeting_transcript_import_sources')) return client.query(sql, args);
      const params = [...args];
      params[2] = Buffer.alloc(32, 7);
      params[3] = Buffer.from(legacyMeetingTranscriptPlanSha256(sourceManifestSha256, params[2].toString('hex'), batchSize), 'hex');
      await assert.rejects(() => client.query(sql, params), wrongPlan);
      throw Object.assign(new Error('Raiz recusada.'), { code: wrongPlan.code });
    });
    await assert.rejects(() => load(position('default', 'session', 3), forgedRoot), mismatch);
    let previousReads = 0;
    const changedParent = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('event_ordinal=ANY')) {
        assert.deepEqual(args.at(-1), [2]);
        previousReads += 1;
        if (previousReads === 2) result.rows[0].tag = '00'.repeat(16);
      }
      return result;
    });
    await assert.rejects(() => load(rootCapture, changedParent), { code: 'IMPORT_CALENDAR_EVENTS_MISMATCH' });
    assert.equal(previousReads, 2);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.meeting_transcript_records')) throw new Error('Interrupção sintética da carga.');
      return result;
    });
    await assert.rejects(() => load(rootCapture, interrupted), /Interrupção sintética/);
    assert.deepEqual(await counts(), { sessions: 0, chunks: 0, pins: 0, batches: 0 });
  });

  await t.test('faz replay concorrente, fixa unicidade das sessões e preserva as chaves em rotação', async () => {
    const concurrency = await Promise.all([load(rootCapture), load(rootCapture)]);
    assert.deepEqual(concurrency.map(saved => saved.replayed).sort(), [false, true]);
    assert.equal(concurrency[0].batchId, concurrency[1].batchId);
    const { rows: [saved] } = await auditPool.query(`SELECT pg_catalog.encode(session_id_digest,'hex') AS id,
      pg_catalog.encode(session_key_digest,'hex') AS key FROM crm.meeting_transcript_records WHERE workspace_id='default'`);
    keyProvider.active = 1;
    keyProvider.swapIdentity = true;
    try { await assert.rejects(() => load(rootCallback), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.swapIdentity = false; }
    for (const [field, value, constraint] of [['idDigest', saved.id, 'meeting_transcript_session_id_key'],
      ['sessionKeyDigest', saved.key, 'meeting_transcript_session_key']]) {
      await assert.rejects(() => load(rootCallback, mutateWrite(row => { row[field] = value; }, { code: '23505', constraint })), mismatch);
    }
    const sanitized = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.meeting_transcript_records')) {
        const encoded = JSON.stringify(args);
        for (const value of [privateMarker, secretReceipt, sameEvent, sameSession, historicalAuthor, main.callback.id]) {
          assert.equal(encoded.includes(value), false);
        }
      }
      return client.query(sql, args);
    });
    for (const selection of sessionPositions.slice(1)) await load(selection, sanitized);
    const invalidSession = { code: '23503', constraint: 'meeting_transcript_session_fk' };
    await assert.rejects(() => load(chunkPosition(captureChunks[0]),
      mutateWrite(row => { row.sessionOrdinal = '99'; }, invalidSession)), mismatch);
    assert.equal((await load(chunkPosition(captureChunks[0]), sanitized)).replayed, false);
    const duplicate = { code: '23505', constraint: 'meeting_transcript_sequence_key' };
    await assert.rejects(() => load(chunkPosition(captureChunks[1]),
      mutateWrite(row => { row.sequence = captureChunks[0].sequence; }, duplicate)), mismatch);
    for (const selection of chunkPositions.filter(item => item.workspaceId !== 'default' || item.batchNumber !== captureChunks[0].ordinal)) {
      assert.equal((await load(selection, sanitized)).replayed, false);
    }
    assert.equal((await load(chunkPosition(captureChunks[0]))).replayed, true);
    assert.deepEqual(await counts(), { sessions: 4, chunks: 7, pins: 2, batches: 11 });
    const { rows: pins } = await auditPool.query('SELECT workspace_id, identity_key_id FROM crm.meeting_transcript_import_sources ORDER BY identity_key_id');
    assert.deepEqual(pins, [{ workspace_id: 'default', identity_key_id: keyIds[0] }, { workspace_id: peer, identity_key_id: keyIds[1] }]);
  });

  let expected;
  await t.test('preserva a proveniência incerta e a sequência e recusa adulteração de linha', async () => {
    const sessions = await read(sessionPositions);
    const chunks = await read(chunkPositions);
    const capture = sessions.find(row => row.id === sameSession && row.workspaceId === 'default');
    assert.deepEqual([capture.eventOrdinal, capture.leadId, capture.linkedLeadId, capture.chunkGaps],
      [2, '1', null, [{ from: 1, to: 1 }]]);
    assert.deepEqual([capture.status, capture.effectsPaused, capture.issues.includes('session_lead_newer_than_link')], ['failed', true, true]);
    const peerCapture = sessions.find(row => row.id === sameSession && row.workspaceId === peer);
    assert.deepEqual([peerCapture.status, peerCapture.linkedLeadId, peerCapture.effectsPaused], ['recording', '1', true]);
    const orphan = sessions.find(row => row.id === 'meeting-orphan-session');
    assert.deepEqual([orphan.eventId, orphan.eventOrdinal, orphan.createdBy, orphan.author], [other.earlier.id, null, historicalAuthor, 'outside_scope']);
    const orphanChunk = chunks.find(row => row.workspaceId === peer && row.transcriptId === main.callback.id);
    assert.deepEqual([orphanChunk.sessionOrdinal, orphanChunk.sequence, orphanChunk.issues], [null, 0, ['chunk_session_missing']]);
    assert.equal(chunks.find(row => row.workspaceId === 'default' && row.transcriptId === main.callback.id).text, callbackText);
    assert.ok(chunks.every(item => item.effectsPaused));
    const ownership = await withWorkspaceTransaction(pool, peer, tx => tx.query(`SELECT count(*)::int AS count
      FROM crm.meeting_transcript_records WHERE workspace_id='default'`));
    assert.equal(ownership.rows[0].count, 0);
    const { rows: privileges } = await auditPool.query(`SELECT relforcerowsecurity FROM pg_class
      WHERE oid IN ('crm.meeting_transcript_records'::regclass,'crm.meeting_transcript_import_sources'::regclass)`);
    assert.deepEqual(privileges.map(item => item.relforcerowsecurity), [true, true]);
    await assert.rejects(() => repo().readBatch({ ...rootCapture, workspaceId: absent }), mismatch);
    const altered = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('SELECT record_ordinal::text') && args[7] === 'chunk') result.rows[0].sequence += 1;
      return result;
    });
    await assert.rejects(() => repo(altered).readBatch(chunkPosition(captureChunks[0])), { code: 'RECORD_ENVELOPE_INVALID' });
    expected = { sessions, chunks };
  });

  async function verifyOnlineTranscripts(db) {
    const readArchive = (workspaceId, input, allowed = true, viewer = owner, options, pageBytes = 0) =>
      withWorkspaceTransaction(db, workspaceId, tx => {
        const reader = pageBytes ? {
          async query(sql, params) {
            const result = await tx.query(sql, params);
            if (sql.includes('ORDER BY sequence LIMIT 129')) {
              // Simulate the page boundary while keeping the original authenticated records.
              return { ...result, rows:result.rows.map(row => ({ ...row, bytes:pageBytes })) };
            }
            return result;
          }
        } : tx;
        return repo(db).readArchiveInTransaction(reader, workspaceId, viewer, input, async id => allowed && id === '1', options);
      }, {readOnlySnapshot:options?.exportMaximumBytes!==undefined});
    assert.deepEqual(await readArchive('default', { id: sameSession }), []);
    assert.deepEqual(await readArchive('default', { id: 'meeting-orphan-session' }), []);
    const card = await readArchive(peer, { eventId: sameEvent });
    assert.deepEqual(card.map(value => [value.id,value.leadId,value.text,value.archived]), [[sameSession,'1','',true]]);
    const exportFor = (workspaceId, viewer=owner, options={complete:true}, pageBytes=0) => exportInboxContacts({
      readLeads: async function* () {
        yield {id:1,name:'Contato de validação',address:'meeting@example.test',channel:'email'};
      },
      readTranscripts: leadId => readArchive(workspaceId,{leadId:String(leadId)},true,viewer,options,pageBytes),
      checkAccess: async()=>{}
    });
    const portable=(await exportFor(peer)).rows[0].transcricoes;
    assert.deepEqual(portable.map(item=>[item.id,item.compromisso_id]),[[sameSession,sameEvent]]);
    assert.deepEqual(Object.keys(portable[0]),['id','compromisso_id','titulo','estado','criada_em','concluida_em']);
    assert.equal(portable[0].titulo,card[0].title);
    assert.ok(!(await exportFor('default')).rows[0].transcricoes.some(item=>item.id===sameSession));
    assert.deepEqual((await exportFor(peer,{id:'reader',permissions:['calendar.view']})).rows[0].transcricoes,[]);

    const detail = (await readArchive(peer, { id: sameSession }))[0];
    assert.equal(detail.eventId,sameEvent);
    assert.ok(detail.text.includes(privateMarker));
    let checks=0;
    const simulatedPageBytes=2 * 1024 * 1024;
    const exportOptions={complete:true,exportMaximumBytes:65536,checkAccess:async()=>{checks+=1;}};
    const [textExport]=(await exportFor(peer,owner,exportOptions,simulatedPageBytes)).rows[0].transcricoes;
    assert.deepEqual(textExport,{...portable[0],texto:detail.text,incompleta:detail.incomplete});
    assert.ok(checks>1);
    await assert.rejects(exportFor(peer,owner,{...exportOptions,exportMaximumBytes:8},simulatedPageBytes),{status:409});
    await assert.rejects(exportFor(peer,owner,exportOptions,6 * 1024 * 1024),{status:409});
    checks=0;
    const revoked={...exportOptions,checkAccess:async()=>{
      if (++checks===2) throw Object.assign(new Error('Acesso revogado na segunda página.'),{status:403});
    }};
    await assert.rejects(exportFor(peer,owner,revoked,simulatedPageBytes),{status:403});
    assert.deepEqual(detail.chunks.map(value => value.sequence), expected.chunks
      .filter(chunk => chunk.workspaceId === peer && chunk.transcriptId === sameSession).map(chunk => chunk.sequence).sort((a,b)=>a-b));
    assert.doesNotMatch(JSON.stringify(detail), /sessionKey|sourceProvider|receipt|audioHash/);
    const remaining = (await readArchive(peer, { id: sameSession, after: '0' }))[0];
    assert.deepEqual(remaining.chunks, detail.chunks.filter(value => value.sequence > 0));
    await assert.rejects(() => readArchive(peer, { id: sameSession, after: '5001' }), { status: 400 });
    await assert.rejects(() => readArchive(peer, { eventId: sameEvent }, false), { status: 404 });
    assert.deepEqual(await readArchive(peer, { id: sameSession }, false), []);
    assert.deepEqual(await readArchive(peer, { id: sameSession }, true, { id: 'reader', permissions: ['calendar.view'] }), []);
    return detail;
  }

  let online;
  await t.test('exibe somente sessões autorizadas, carrega trechos por sequência e omite recibos privados', async () => {
    online = await verifyOnlineTranscripts(pool);
  });

  await t.test('restaura as páginas sob suas chaves históricas com todos os efeitos pausados', async () => {
    const receiver = await restored.connect();
    try {
      await receiver.query('LISTEN crm_test_meeting_transcript_restore_complete');
      const complete = once(receiver, 'notification', { signal: AbortSignal.timeout(30_000) });
      console.log('PostgreSQL: transcrições e trechos prontos para exportação.');
      await complete;
    } finally { receiver.release(); }
    assert.deepEqual(await read(sessionPositions, restored), expected.sessions);
    assert.deepEqual(await read(chunkPositions, restored), expected.chunks);
    assert.deepEqual(await verifyOnlineTranscripts(restored), online);
  });
});
