import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../crm.js';
import { createContactMessageRepository } from '../storage/contact-messages.js';
import { importLegacyCommercial } from '../storage/legacy-commercial-import.js';
import { importLegacyInbox } from '../storage/legacy-inbox-import.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { createFilesystemAttachmentStore, createMessageAttachmentRepository } from '../storage/message-attachments.js';
import { withWorkspaceTransaction } from '../storage/postgres.js';
import { importLegacyWhatsAppChannels } from '../storage/whatsapp-channels.js';
import { importLegacyWorkflowDefinitions } from '../storage/workflow-definitions.js';
import { importLegacyWorkflowEvents } from '../storage/workflow-events.js';
import { importLegacyWorkflowRuns } from '../storage/workflow-runs.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { channelsFile, inboxFile, legacyWorkflowFixture } from './legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'CUTOVER_REHEARSAL_PRIVATE';

test('reconcilia a mesma cópia de duas empresas antes e depois do restauro conjunto', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const { directory, peerDirectory, peer, leads, calls } = await legacyWorkflowFixture(t, { preservePeerLead: true });
  const sourceCount = calls.length;
  const history = new Map();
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
    history.set(workspaceId, { body, file });
  }
  const workspaces = ['default', peer];
  const manifest = await inventoryLegacyCopy(directory);
  const connect = (database, user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const databases = ['crm_cutover_fixture', 'crm_cutover_restore_fixture'].map(database => ({
    pool: connect(database, 'crm_runtime', password), auditPool: connect(database, 'crm_backup', backupPassword)
  }));
  t.after(() => Promise.all(databases.flatMap(({ pool, auditPool }) => [pool.end(), auditPool.end()])));
  const [live, restored] = databases;
  const keyId = 'fixture-cutover-key', keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId: requested }) => {
    if (requested !== keyId) return null;
    const scope = JSON.stringify([workspaceId, purpose]);
    if (!keys.has(scope)) keys.set(scope, randomBytes(32));
    return keys.get(scope);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: keyId, key: getKey({ ...scope, keyId }) }) };
  const readLookupKeyIds = () => [keyId];
  // Historical recovery can open restored content before an importer obtains an active key.
  const historicalKeys = { getKey, getActiveKey() { assert.fail('O restauro tentou gravar com uma chave ativa.'); } };
  const assetRoot = await mkdtemp('/var/lib/crm-attachment-fixture/cutover-');
  await mkdir(join(assetRoot, 'live'), { mode: 0o700 });
  live.store = await createFilesystemAttachmentStore(join(assetRoot, 'live'));
  const remote = t.mock.method(globalThis, 'fetch', () => assert.fail('O ensaio alcançou uma integração externa.'));

  async function verifyContent(target, workspaceId) {
    const ports = { ...target, keyProvider: historicalKeys, readLookupKeyIds };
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

  async function reconcile(target, { replay = false } = {}) {
    const ports = { ...target, keyProvider, readLookupKeyIds };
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
      assert.equal(inbox.workspaces.find(row => row.workspaceId === workspaceId).totals.attachments, 1);
      assert.ok(commercial.workspaces.find(row => row.workspaceId === workspaceId).totals.events > 0);
      await verifyContent(target, workspaceId);
      for (const domain of [definitions, runs, events, channel.catalog]) {
        assert.ok(domain.archived.length > 0, 'Cada domínio da amostra precisa de registros arquivados.');
      }
      assert.ok(runs.workersPaused && runs.effectsPaused && events.effectsPaused);
      const archives = [channel.catalog, channel.selection, definitions, runs, events];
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
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  for (const { body, file } of history.values()) {
    const sqlite = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(sqlite.prepare('SELECT body FROM messages WHERE id=71 AND lead_id=?').get(leads.closed).body, body); }
    finally { sqlite.close(); }
  }
  assert.equal(remote.mock.callCount(), 0);
  assert.equal(calls.length, sourceCount);
});
