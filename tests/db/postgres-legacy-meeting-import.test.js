import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyCalendars, verifyLegacyCalendarPrerequisites } from '../../src/db/legacy/calendar-import.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { importLegacyMeetings } from '../../src/db/legacy/meeting-import.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { cacheAttestationId, createMeetingDestinationKeys, divergentRequestText, interceptMeetingQueries as intercept,
  meetingRequestFixture, privateMarker, sameEvent, sameSession, secretReceipt } from '../fixtures/legacy-meeting-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const sizes = { inboxBatchSize: 4, inboxPageSize: 4, historyBatchSize: 4, calendarBatchSize: 2, batchSize: 1 };
const rejected = (stage, reason, coordinates = {}) => ({
  code: 'LEGACY_MEETING_IMPORT_FAILED', position: { stage, ...coordinates }, reason
});
const mismatch = 'MEETING_IMPORT_DESTINATION_MISMATCH';

test('valida manifesto antes de consultar auditoria ou custódia de reuniões', async t => {
  const { directory, manifest } = await meetingRequestFixture(t);
  manifest.workspaces[0].databases.find(item => item.file === 'meeting-transcriptions.sqlite').sha256 = '0'.repeat(64);
  const ports = {
    get pool() { assert.fail('A auditoria foi acessada antes da origem.'); },
    get legacyCustody() { assert.fail('A custódia foi acessada antes da origem.'); }
  };
  await assert.rejects(() => importLegacyMeetings(ports, directory, manifest, sizes), rejected('source', 'LEGACY_INVENTORY_MISMATCH'));
});

test('coordena e retoma toda a carga cifrada de reuniões sem executar efeitos', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({
    host: 'postgres-fixture', database, user, password: secret, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 12000
  });
  const pool = connect('crm_meeting_import_fixture');
  const auditPool = connect('crm_meeting_import_fixture', 'crm_backup', backupPassword);
  const wrongAudit = connect('crm_calendar_import_other_fixture', 'crm_backup', backupPassword);
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), wrongAudit.end()]); });
  const { directory, peer, absent, missing, manifest, custody, attestation, member, main, other } = await meetingRequestFixture(t, { alternateAuthor: true });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A carga tentou chamar rede externa.'));
  const keyProvider = createMeetingDestinationKeys();
  const queryAttestation = t.mock.fn(custody.getCacheCollectionAttestation);
  const legacyCustody = { ...custody, getCacheCollectionAttestation: queryAttestation };
  const ports = { pool, auditPool, keyProvider, legacyCustody };
  const run = overrides => importLegacyMeetings({ ...ports, ...overrides }, directory, manifest, sizes);
  const calendarSizes = { ...sizes, batchSize: sizes.calendarBatchSize };
  const empty = { sessions: 0, chunks: 0, receipts: 0, requests: 0, sources: 0, checkpoints: 0 };
  const counts = async () => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.meeting_transcript_records WHERE record_type='session') AS sessions,
    (SELECT count(*)::int FROM crm.meeting_transcript_records WHERE record_type='chunk') AS chunks,
    (SELECT count(*)::int FROM crm.meeting_transcript_receipts) AS receipts,
    (SELECT count(*)::int FROM crm.meeting_transcript_requests) AS requests,
    (SELECT count(*)::int FROM crm.meeting_transcript_import_sources) AS sources,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain IN
      ('sessoes-transcricao','trechos-transcricao','recibos-transcricao','solicitacoes-transcricao')) AS checkpoints`)).rows[0];

  await t.test('exige auditor da mesma base, agenda completa e atestado do cache antes de gravar', async () => {
    await assert.rejects(() => run({ auditPool: pool }), rejected('destination', 'MEETING_IMPORT_AUDIT_REQUIRED'));
    await assert.rejects(() => run({ auditPool: wrongAudit }), rejected('destination', 'MEETING_IMPORT_AUDIT_DESTINATION_MISMATCH'));
    await assert.rejects(() => run(), rejected('calendar', 'LEGACY_CALENDAR_IMPORT_FAILED'));
    assert.equal(queryAttestation.mock.callCount(), 0);
    const importOptions = { batchSize: sizes.inboxBatchSize, pageSize: sizes.inboxPageSize, historyBatchSize: sizes.historyBatchSize };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig38-'));
    await importLegacyInbox({ ...ports, store, readLookupKeyIds: keyProvider.readLookupKeyIds }, directory, manifest, importOptions);
    await importLegacyCommercial(ports, directory, manifest, importOptions);
    await assert.rejects(() => verifyLegacyCalendarPrerequisites(ports, directory, manifest, calendarSizes),
      { code: 'LEGACY_CALENDAR_IMPORT_FAILED', reason: 'CALENDAR_IMPORT_DESTINATION_MISMATCH' });
    const countAgenda = async () => (await auditPool.query('SELECT count(*)::int AS count FROM crm.calendar_events')).rows[0].count;
    assert.equal(await countAgenda(), 0);
    const calendar = await importLegacyCalendars(ports, directory, manifest, calendarSizes);
    const verified = await verifyLegacyCalendarPrerequisites(ports, directory, manifest, calendarSizes);
    assert.equal(verified.eventsPlanSha256, calendar.eventsPlanSha256);
    assert.equal(await countAgenda(), 4);
    const bad = { ...legacyCustody, getCacheCollectionAttestation: () => ({ ...attestation, workspaceId: peer }) };
    await assert.rejects(() => run({ legacyCustody: bad }), rejected('origin', 'LEGACY_MEETING_CACHE_ATTESTATION_REQUIRED', { workspaceId: absent }));
    assert.deepEqual(await counts(), empty);
  });

  await t.test('retoma após interrupções nos recibos e no cache com troca de chave ativa', async () => {
    function interrupted(table, batchNumber) {
      return intercept(pool, async (client, sql, args) => {
        const result = await client.query(sql, args);
        if (sql.includes('INSERT INTO crm.' + table) && args[0] === 'default' && args[9] === batchNumber) {
          throw Object.assign(new Error(privateMarker), { code: privateMarker, workspaceId: peer });
        }
        return result;
      });
    }
    await assert.rejects(() => run({ pool: interrupted('meeting_transcript_receipts', 1) }), error => {
      assert.deepEqual({ code: error.code, reason: error.reason, position: error.position },
        rejected('receipts', 'IMPORT_FAILED', { workspaceId: 'default', batchNumber: 1 }));
      assert.equal(error.cause, undefined);
      assert.equal(JSON.stringify(error).includes(privateMarker) || error.message.includes(privateMarker), false);
      return true;
    });
    assert.deepEqual(await counts(), { sessions: 2, chunks: 3, receipts: 0, requests: 0, sources: 1, checkpoints: 5 });
    keyProvider.active = 1;
    await assert.rejects(() => run({ pool: interrupted('meeting_transcript_requests', 2) }),
      rejected('requests', 'IMPORT_FAILED', { workspaceId: 'default', batchNumber: 2 }));
    assert.deepEqual(await counts(), { sessions: 2, chunks: 3, receipts: 1, requests: 1, sources: 1, checkpoints: 7 });
  });

  let done;
  await t.test('concilia estados e vínculos e reaproveita todas as páginas existentes', async () => {
    done = await run();
    const workspaces = new Map(done.workspaces.map(item => [item.workspaceId, item]));
    assert.equal(done.effectsPaused, true);
    assert.deepEqual(workspaces.get('default').totals, { sessions: 2, chunks: 3, receipts: 1, requests: 8, checkpoints: 14 });
    assert.equal(workspaces.get('default').replayed, 7);
    assert.deepEqual(workspaces.get(peer).totals, { sessions: 1, chunks: 1, receipts: 0, requests: 2, checkpoints: 4 });
    assert.deepEqual(workspaces.get(absent).totals, { sessions: 0, chunks: 0, receipts: 0, requests: 1, checkpoints: 1 });
    assert.equal(workspaces.get(missing).status, 'unprovisioned');
    assert.deepEqual(workspaces.get(absent).recoveries.requests, { requires_reconciliation: 1 });
    assert.deepEqual(workspaces.get('default').recoveries.receipts, { matched: 1 });
    assert.deepEqual(workspaces.get('default').recoveries.requests,
      { archived: 1, requires_reconciliation: 2, confirmed_empty: 1, failed: 1, interrupted: 2, confirmed_unarchived: 1 });
    assert.ok(workspaces.get('default').diagnostics.some(item => item.code === 'request_archive_mismatch' && item.ordinal === 2));
    assert.deepEqual(await counts(), { sessions: 3, chunks: 4, receipts: 1, requests: 11, sources: 3, checkpoints: 19 });
    assert.deepEqual((await run()).workspaces.map(item => item.replayed), done.workspaces.map(item => item.totals.checkpoints));
    for (const marker of [privateMarker, divergentRequestText, cacheAttestationId, main.hash, other.hash, sameSession, sameEvent,
      secretReceipt, member.id, member.email]) assert.equal(JSON.stringify(done).includes(marker), false);
    assert.equal(network.mock.callCount(), 0);
  });

  await t.test('recusa atestado alterado, vínculo adulterado e checkpoint excedente', async () => {
    const latest = { ...custody, getCacheCollectionAttestation: () => ({ ...attestation, collectionId: 'changed-collection' }) };
    await assert.rejects(() => run({ legacyCustody: latest }), rejected('requests', mismatch, { workspaceId: absent, batchNumber: 1 }));
    for (const changedType of ['request', 'session']) {
      let reviewed = 0;
      const changedAudit = { async query(sql, args) {
        const result = await auditPool.query(sql, args);
        if (sql.includes("'meetingPages'") && ++reviewed === 2) {
          const destination = result.rows[0].workspaces.meetingPages.find(record =>
            record[0] === 'default' && record[2] === changedType && record[7] === '1');
          const links = destination[9];
          if (changedType === 'request') links[6] = '999';
          else links[2] = member.id;
        }
        return result;
      } };
      await assert.rejects(() => run({ auditPool: changedAudit }), rejected('reconcile', mismatch, { workspaceId: 'default' }));
      assert.equal(reviewed, 2);
    }
    await applyImportBatch(pool, peer, { batchId: randomUUID(), domain: 'solicitacoes-transcricao', batchNumber: 99, transformVersion: 1,
      manifestSha256: done.requestPlanSha256, expectedCount: 0 }, () => 0);
    await assert.rejects(() => run(), rejected('preflight', mismatch, { workspaceId: peer }));
  });
});
