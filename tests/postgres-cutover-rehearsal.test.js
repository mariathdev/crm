import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../crm.js';
import { importLegacyAiActions } from '../storage/ai-action-archive.js';
import { importLegacyAiActionRuns, withArchivedAiActionRun } from '../storage/ai-action-run-archive.js';
import { createContactMessageRepository } from '../storage/contact-messages.js';
import { createInboxContactAuthority } from '../storage/inbox-contact-authority.js';
import { nativeDemoContactSource } from '../storage/inbox-contact-addresses.js';
import { createPipelineCatalogRepository } from '../storage/pipeline-catalog.js';
import { createLeadPipelineLinkRepository } from '../storage/lead-pipeline-links.js';
import { importLegacyCommercial } from '../storage/legacy-commercial-import.js';
import { importLegacyInbox } from '../storage/legacy-inbox-import.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { createFilesystemAttachmentStore, createMessageAttachmentRepository } from '../storage/message-attachments.js';
import { withWorkspaceTransaction } from '../storage/postgres.js';
import { importLegacyWhatsAppChannels } from '../storage/whatsapp-channels.js';
import { importLegacyWorkflowDefinitions } from '../storage/workflow-definitions.js';
import { importLegacyWorkflowEvents } from '../storage/workflow-events.js';
import { importLegacyWorkflowRuns } from '../storage/workflow-runs.js';
import { keyFile as actionKeyFile, marker as actionMarker, runId as actionRunId, seed as seedActionHistory } from './legacy-ai-action-history-fixture.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { channelsFile, inboxFile, legacyWorkflowFixture } from './legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'CUTOVER_REHEARSAL_PRIVATE';
const nativeMarker = 'CUTOVER_REHEARSAL_NATIVE_PRIVATE';

test('reconcilia a mesma cópia de duas empresas antes e depois do restauro conjunto', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const { directory, peerDirectory, peer, leads, calls } = await legacyWorkflowFixture(t, { preservePeerLead: true });
  const sourceCount = calls.length;
  const history = new Map();
  const actionKeys = new Map();
  t.after(() => { for (const key of actionKeys.values()) key.fill(0); });
  for (const [workspaceId, path, suffix] of [['default', directory, 'principal'], [peer, peerDirectory, 'secundaria']]) {
    const body = `${marker}-${suffix}`;
    const file = join(path, inboxFile);
    edit(path, inboxFile, db => {
      db.prepare('INSERT INTO audio_clips (id,bytes) VALUES (77,?)').run(Buffer.from(body));
      db.prepare("INSERT INTO attachment_details VALUES (77,'document','rehearsal.pdf','application/pdf')").run();
      db.prepare(`INSERT INTO messages (id,lead_id,external_id,direction,body,created_at,audio_id)
        VALUES (71,?,'rehearsal-inbound','in',?,?,77)`).run(leads.closed, body, at(2));
    });
    edit(path, channelsFile, db => {
      db.exec(`ALTER TABLE whatsapp_channels ADD COLUMN name TEXT;
        CREATE TABLE channel_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO channel_settings VALUES ('default','primary')`);
      db.prepare("UPDATE whatsapp_channels SET name=? WHERE id='primary'").run(body);
    });
    const source = openCrm(file, { externalAutomations: true });
    try {
      source.setOutcome(leads.closed, { outcome: 'won', value: workspaceId === 'default' ? 100 : 200 }, { userId: 'owner', createdAt: at(5) });
    } finally { source.close(); }
    await seedActionHistory(path, workspaceId, { peer: workspaceId !== 'default' });
    actionKeys.set(workspaceId, await readFile(join(path, actionKeyFile)));
    history.set(workspaceId, { body, file });
  }
  const workspaces = ['default', peer];
  const manifest = await inventoryLegacyCopy(directory);
  const connect = (database, user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const databases = ['crm_cutover_fixture', 'crm_cutover_restore_fixture', 'crm_cutover_selective_fixture'].map(database => ({
    pool: connect(database, 'crm_runtime', password), auditPool: connect(database, 'crm_backup', backupPassword)
  }));
  t.after(() => Promise.all(databases.flatMap(({ pool, auditPool }) => [pool.end(), auditPool.end()])));
  const [live, restored, selective] = databases;
  const keyId = 'fixture-cutover-key', keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId: requested }) => {
    if (requested !== keyId) return null;
    const scope = JSON.stringify([workspaceId, purpose]);
    if (!keys.has(scope)) keys.set(scope, randomBytes(32));
    return keys.get(scope);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: keyId, key: getKey({ ...scope, keyId }) }) };
  const legacyCustody = { getLegacyAiActionKey: ({ workspaceId }) => actionKeys.get(workspaceId) };
  const readLookupKeyIds = () => [keyId];
  // Historical recovery can open restored content before an importer obtains an active key.
  const historicalKeys = { getKey, getActiveKey() { assert.fail('O restauro tentou gravar com uma chave ativa.'); } };
  const selectedWorkspace = 'default';
  const selectiveKeys = { ...historicalKeys, getKey({ workspaceId, purpose, keyId: requested }) {
    return workspaceId === selectedWorkspace && requested === keyId
      ? keys.get(JSON.stringify([workspaceId, purpose])) ?? null : null;
  } };
  const assetRoot = await mkdtemp('/var/lib/crm-attachment-fixture/cutover-');
  await mkdir(join(assetRoot, 'live'), { mode: 0o700 });
  live.store = await createFilesystemAttachmentStore(join(assetRoot, 'live'));
  const remote = t.mock.method(globalThis, 'fetch', () => assert.fail('O ensaio alcançou uma integração externa.'));
  const nativeId = '9901';
  const nativeName = nativeMarker + '-CONTATO';
  const nativeBody = workspaceId => workspaceId === selectedWorkspace ? 'CANCELAR INSCRIÇÃO' : nativeMarker + '-ENTRADA';
  const nativeMessages = new Map();

  async function verifyContent(target, workspaceId, custody = historicalKeys) {
    const ports = { ...target, keyProvider: custody, readLookupKeyIds };
    const repository = createContactMessageRepository(ports);
    const media = createMessageAttachmentRepository(ports);
    const { message } = await repository.getContactWithMessage(workspaceId, { contactId: String(leads.closed), messageId: '71' });
    const { rows } = await withWorkspaceTransaction(target.pool, workspaceId,
      tx => tx.query('SELECT id, workspace_id FROM crm.message_attachments WHERE message_id=71'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].workspace_id, workspaceId);
    const [{ id }] = rows;
    const attachment = await media.get(workspaceId, { id, messageId: '71' });
    assert.equal(message.body, history.get(workspaceId).body);
    assert.equal(attachment.bytes.toString(), history.get(workspaceId).body);
    attachment.bytes.fill(0);
  }

  async function verifyNativeEntry(target, workspaceId, custody = historicalKeys) {
    const ports = { ...target, keyProvider: custody, readLookupKeyIds };
    const repository = createContactMessageRepository(ports);
    const authority = createInboxContactAuthority(ports);
    const messageId = nativeMessages.get(workspaceId);
    const pair = await repository.getContactWithMessage(workspaceId, { contactId: nativeId, messageId });
    assert.equal(pair.contact.name, nativeName);
    assert.equal(pair.message.body, nativeBody(workspaceId));
    const access = await withWorkspaceTransaction(target.pool, workspaceId, tx =>
      authority.getInTransaction(tx, workspaceId, nativeId));
    assert.deepEqual(access, { assignedUserId: 'owner', assignedUserName: 'Operador sintético',
      suppressed: workspaceId === selectedWorkspace });
  }

  async function reconcile(target, { replay = false } = {}) {
    const ports = { ...target, keyProvider, readLookupKeyIds, legacyCustody };
    const inbox = await importLegacyInbox(ports, directory, manifest);
    const commercial = await importLegacyCommercial(ports, directory, manifest);
    assert.deepEqual((await target.pool.query('SELECT id FROM crm.message_attachments WHERE message_id=71')).rows, []);
    const archivePorts = replay ? { ...ports, keyProvider: historicalKeys } : ports;
    const reports = [];
    for (const workspaceId of workspaces) {
      const options = { workspaceId };
      const channel = await importLegacyWhatsAppChannels(archivePorts, directory, manifest, options);
      const definitions = await importLegacyWorkflowDefinitions(archivePorts, directory, manifest, options);
      const runs = await importLegacyWorkflowRuns(archivePorts, directory, manifest, options);
      const events = await importLegacyWorkflowEvents(archivePorts, directory, manifest, options);
      const actionDefinitions = await importLegacyAiActions(archivePorts, directory, manifest, options);
      const actionRuns = await importLegacyAiActionRuns(archivePorts, directory, manifest, options);
      assert.equal(inbox.workspaces.find(row => row.workspaceId === workspaceId).totals.attachments, 1);
      assert.ok(commercial.workspaces.find(row => row.workspaceId === workspaceId).totals.events > 0);
      const catalog = await createPipelineCatalogRepository(archivePorts).readOperationalCatalog(workspaceId);
      const links = createLeadPipelineLinkRepository(archivePorts);
      const commercialLead = await withWorkspaceTransaction(target.pool, workspaceId,
        tx => links.readContactInTransaction(tx, workspaceId, leads.closed, catalog));
      assert.equal(commercialLead.outcome, 'won');
      assert.equal(commercialLead.value, workspaceId === 'default' ? 100 : 200);
      assert.ok(catalog.catalog.stages.some(({ id, pipelineId }) => id === commercialLead.stageId && pipelineId === commercialLead.pipelineId));
      await verifyContent(target, workspaceId);
      for (const domain of [definitions, runs, events, channel.catalog, actionDefinitions, actionRuns]) {
        assert.ok(domain.archived.length > 0, 'Cada domínio da amostra precisa de registros arquivados.');
      }
      assert.ok(runs.workersPaused && runs.effectsPaused && events.effectsPaused);
      assert.ok(actionRuns.actionsPaused && actionRuns.workersPaused && actionRuns.effectsPaused);
      const { sourceManifestSha256, aiActionRunPlanSha256 } = actionRuns;
      assert.equal(actionRuns.archived.length, workspaceId === 'default' ? 4 : 1);
      await withArchivedAiActionRun({ ...archivePorts, keyProvider: historicalKeys },
        { workspaceId, sourceManifestSha256, aiActionRunPlanSha256, ordinal: 1 }, ({ bytes, envelopeBinding }) => {
          const opened = JSON.parse(bytes);
          assert.equal(opened.id, actionRunId);
          assert.equal(opened.result.reference, actionMarker + '-' + workspaceId);
          assert.equal(envelopeBinding, 'workspace_only');
        });
      const archives = [channel.catalog, channel.selection, definitions, runs, events, actionDefinitions, actionRuns];
      if (replay) for (const { archived, replayed } of archives) assert.equal(replayed, archived.length);
      reports.push(archives.map(({ archived, pending }) => ({ archived, pending })));
    }
    if (replay) {
      for (const { replayed, totals } of [...inbox.workspaces, ...commercial.workspaces]) assert.equal(replayed, totals.checkpoints);
    }
    const totalsByWorkspace = report => report.workspaces.map(({ workspaceId, totals }) => [workspaceId, totals]);
    return { inbox: totalsByWorkspace(inbox), commercial: totalsByWorkspace(commercial), reports };
  }

  const before = await reconcile(live);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_cutover_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60000) });
    console.log('PostgreSQL: cópia conjunta do ensaio pronta para exportação.');
    await ready;
  } finally { listener.release(); }
  await cp(join(assetRoot, 'live'), join(assetRoot, 'restore'), { recursive: true });
  restored.store = await createFilesystemAttachmentStore(join(assetRoot, 'restore'));
  for (const workspaceId of workspaces) await verifyContent(restored, workspaceId);
  assert.deepEqual(await reconcile(restored, { replay: true }), before);

  const nativePorts = { ...live, keyProvider, readLookupKeyIds };
  const nativeRepository = createContactMessageRepository(nativePorts);
  const nativeAuthority = createInboxContactAuthority(nativePorts);
  for (const workspaceId of workspaces) {
    const messageId = await withWorkspaceTransaction(live.pool, workspaceId, async tx => {
      await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer', 0))");
      await nativeRepository.createContactInTransaction(tx, workspaceId,
        { id: nativeId, channel: 'demo', address: 'recebimento-nativo', name: nativeName });
      await nativeAuthority.registerInTransaction(tx, workspaceId, nativeId,
        { assignedUserId: 'owner', assignedUserName: 'Operador sintético', suppressed: false });
      const body = nativeBody(workspaceId);
      const message = await nativeRepository.appendMessageInTransaction(tx, workspaceId, nativeId, {
        createdAt: at(6), body, externalId: 'entrada-nativa', direction: 'in', metadata: { receivedKind: nativeDemoContactSource }
      }, { nativeInbound: true });
      await nativeAuthority.recordInboundInTransaction(tx, workspaceId, nativeId, message.messageId, body);
      return message.messageId;
    });
    nativeMessages.set(workspaceId, messageId);
    await verifyNativeEntry(live, workspaceId);
  }
  assert.equal(nativeMessages.get(selectedWorkspace), nativeMessages.get(peer));
  const selectiveListener = await selective.pool.connect();
  try {
    await selectiveListener.query('LISTEN crm_test_selective_restore_complete');
    const ready = once(selectiveListener, 'notification', { signal: AbortSignal.timeout(60000) });
    console.log('PostgreSQL: caixa mista pronta para extração seletiva.');
    await ready;
  } finally { selectiveListener.release(); }
  await mkdir(join(assetRoot, 'selective'), { mode: 0o700 });
  selective.store = await createFilesystemAttachmentStore(join(assetRoot, 'selective'));
  await assert.rejects(verifyContent(selective, selectedWorkspace, selectiveKeys), { code: 'ATTACHMENT_OBJECT_MISSING' });
  const { rows } = await withWorkspaceTransaction(selective.pool, selectedWorkspace, tx => tx.query(
    'SELECT object_version AS "objectVersion" FROM crm.message_attachments ORDER BY object_version'));
  assert.equal(rows.length, 1);
  for (const { objectVersion } of rows) {
    const scope = { workspaceId: selectedWorkspace, objectVersion };
    const ciphertext = await live.store.read(scope);
    try { await selective.store.publish(scope, ciphertext); }
    finally { ciphertext.fill(0); }
  }
  await verifyContent(selective, selectedWorkspace, selectiveKeys);
  await verifyNativeEntry(selective, selectedWorkspace, selectiveKeys);
  const selectiveHistory = createContactMessageRepository({ ...selective, keyProvider: selectiveKeys, readLookupKeyIds });
  assert.equal(await selectiveHistory.getContactWithMessage(peer, { contactId: String(leads.closed), messageId: '71' }), null);
  assert.equal(await selectiveHistory.getContactWithMessage(peer, { contactId: nativeId, messageId: nativeMessages.get(peer) }), null);
  const selectiveAuthority = createInboxContactAuthority({ ...selective, keyProvider: selectiveKeys });
  const excluded = await withWorkspaceTransaction(selective.pool, peer, tx => selectiveAuthority.getInTransaction(tx, peer, nativeId));
  assert.equal(excluded, null);
  assert.deepEqual(await selective.store.list(peer), []);
  for (const table of ['contacts', 'contact_identifiers', 'messages', 'message_attachments',
    'inbox_contact_authority', 'inbox_postgres_inbound']) {
    const digest = target => withWorkspaceTransaction(target.pool, selectedWorkspace, async tx => (await tx.query(`
      SELECT count(*)::int AS count,
        pg_catalog.sha256(pg_catalog.convert_to(string_agg(payload, E'\\n' ORDER BY payload COLLATE "C"), 'UTF8')) AS digest
      FROM (SELECT to_jsonb(entry)::text AS payload FROM crm.${table} entry) scoped`)).rows[0]);
    assert.deepEqual(await digest(selective), await digest(live), table);
    const { rowCount } = await selective.auditPool.query(
      `SELECT 1 FROM crm.${table} WHERE workspace_id<>$1 LIMIT 1`, [selectedWorkspace]);
    assert.equal(rowCount, 0, table);
  }
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  for (const { body, file } of history.values()) {
    const sqlite = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(sqlite.prepare('SELECT body FROM messages WHERE id=71 AND lead_id=?').get(leads.closed).body, body); }
    finally { sqlite.close(); }
  }
  assert.equal(remote.mock.callCount(), 0);
  assert.equal(calls.length, sourceCount);
});
