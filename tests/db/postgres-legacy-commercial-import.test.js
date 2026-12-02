import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox, planLegacyInboxPrerequisites } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG19_PRIVADO';
const foreign = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const options = { batchSize: 2, pageSize: 1, historyBatchSize: 2 };
const at = minute => `2026-11-28T15:${String(minute).padStart(2, '0')}:00.000Z`;
const failure = (stage, reason, workspaceId) => ({ code: 'LEGACY_COMMERCIAL_IMPORT_FAILED', reason,
  position: workspaceId ? { stage, workspaceId } : { stage } });

function seed(file, label, main) {
  const crm = openCrm(file);
  try {
    const address = '5511890000018@s.whatsapp.net';
    const receive = (id, time) => crm.receive({ channel: 'whatsapp', address, externalId: `${label}-${id}`,
      body: marker, name: marker, createdAt: at(time) });
    const lead = receive(1, 0);
    assert.equal(lead.id, 1);
    if (main) receive(2, 1);
    crm.recordTouch(lead.id, { utm_campaign: marker, eventId: `${label}-${marker}`, occurredAt: at(2) });
    crm.handoff(lead.id, true, { createdAt: at(3), userId: 'owner', userName: marker });
    if (main) {
      const sales = crm.createPipeline({ name: `${marker}_FUNIL` });
      crm.saveRoutingRules([{ id: 'regra-comercial', name: marker, enabled: true, priority: 0, pipelineId: sales.id,
        stageId: sales.stages[0][0], conditions: [{ field: 'source', operator: 'equals', value: 'whatsapp' }] }]);
      crm.moveLeadPipeline(lead.id, sales.id, undefined, { createdAt: at(4), userId: 'owner', userName: marker });
      crm.setOutcome(lead.id, { outcome: 'won', value: 400 }, { createdAt: at(5), userId: 'owner', userName: marker });
    }
  } finally { crm.close(); }
  const database = new DatabaseSync(file);
  try {
    database.prepare('INSERT INTO audio_clips (id, bytes) VALUES (1, ?)').run(Buffer.from(`${marker}_${label}`));
    database.prepare("INSERT INTO attachment_details VALUES (1, 'document', ?, 'application/pdf')").run(`${marker}.pdf`);
    assert.equal(database.prepare('UPDATE messages SET audio_id = 1 WHERE id = 1').run().changes, 1);
  } finally { database.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig19-');
  const email = 'mig19-proprietario@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peerWorkspace, unprovisioned;
  try {
    const peer = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, password: 'Senha sintética do ensaio comercial', token }, peer);
    const request = { ...peer, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    peerWorkspace = auth.createWorkspace({ name: 'Empresa secundária' }, request).workspace.id;
    unprovisioned = auth.createWorkspace({ name: 'Empresa sem caixa' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(peerWorkspace), { recursive: true });
    seed(join(auth.workspaceDirectory(peerWorkspace), 'inbox.sqlite'), 'secundaria', false);
    seed(join(directory, 'inbox.sqlite'), 'principal', true);
  } finally { auth.close(); }
  return { directory, inventory: await inventoryLegacyCopy(directory), peerWorkspace, unprovisioned };
}

function fixtureKeys() {
  const byScope = new Map();
  const id = 'commercial-import-fixture';
  return {
    getActiveKey(scope) { return { id, key: this.getKey({ ...scope, keyId: id }) }; },
    getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id) return null;
      const coordinate = `${workspaceId}/${purpose}`;
      if (!byScope.has(coordinate)) byScope.set(coordinate, randomBytes(32));
      return byScope.get(coordinate);
    },
    readLookupKeyIds: () => [id]
  };
}

function intercept(pool, observe) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), async query(sql, values) {
      return observe(sql, await client.query(sql, values));
    } };
  } };
}

test('valida o manifesto comercial e calcula pré-requisitos técnicos sem conectar ao destino', async t => {
  const { directory, inventory, peerWorkspace } = await fixture(t);
  const pool = { connect() { assert.fail('A origem inválida alcançou o destino.'); } };
  await assert.rejects(importLegacyCommercial({ pool }, directory, inventory, { historyBatchSize: 101 }), TypeError);
  const changed = structuredClone(inventory);
  changed.workspaces[0].databases[0].sha256 = 'e'.repeat(64);
  await assert.rejects(importLegacyCommercial({ pool }, directory, changed, options), failure('source', 'LEGACY_INVENTORY_MISMATCH'));
  const { expected } = await planLegacyInboxPrerequisites(directory, inventory, options);
  assert.deepEqual(expected.get('default').messages, [['1', '1'], ['1', '2']]);
  assert.deepEqual(expected.get(peerWorkspace).messages, [['1', '1']]);
  assert.notEqual(expected.get('default').attachments[0][0], expected.get(peerWorkspace).attachments[0][0]);
  assert.doesNotMatch(JSON.stringify([...expected]), /MIG19_PRIVADO|example\.test|application\/pdf/);
});

test('coordena a carga comercial, retoma commits e audita toda a instalação', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = (database, user, credential) => new pg.Pool({ host: 'postgres-fixture', database, user, password: credential,
    max: 3, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const database = 'crm_commercial_import_fixture';
  const pool = connect(database, 'crm_runtime', password);
  const auditPool = connect(database, 'crm_backup', backupPassword);
  const wrongAudit = connect('crm_inbox_wrong_fixture', 'crm_backup', backupPassword);
  const dirty = connect('crm_commercial_dirty_fixture', 'crm_runtime', password);
  const dirtyAudit = connect('crm_commercial_dirty_fixture', 'crm_backup', backupPassword);
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), wrongAudit.end(), dirty.end(), dirtyAudit.end()]); });
  const { directory, inventory, peerWorkspace, unprovisioned } = await fixture(t);
  const keyProvider = fixtureKeys();
  const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig19-'));
  const run = (db = pool, audit = auditPool, selected = options) =>
    importLegacyCommercial({ pool: db, auditPool: audit, keyProvider }, directory, inventory, selected);
  const loadInbox = (db, audit) => importLegacyInbox({ pool: db, auditPool: audit, keyProvider, readLookupKeyIds: keyProvider.readLookupKeyIds, store },
    directory, inventory, options);

  await t.test('recusa auditor de outra base e caixa incompleta antes de gravar', async () => {
    await assert.rejects(run(pool, pool), failure('destination', 'COMMERCIAL_AUDIT_REQUIRED'));
    await assert.rejects(run(pool, wrongAudit), failure('destination', 'COMMERCIAL_AUDIT_DESTINATION_MISMATCH'));
    await assert.rejects(run(), failure('inbox', 'LEGACY_INBOX_DESTINATION_MISMATCH'));
    assert.deepEqual((await auditPool.query('SELECT batch_id FROM crm.import_batches')).rows, []);
    await loadInbox(pool, auditPool);
    await assert.rejects(run(pool, auditPool, { ...options, pageSize: 2 }), failure('inbox', 'LEGACY_INBOX_DESTINATION_MISMATCH', 'default'));
    const incorrectIdentity = intercept(pool, (sql, result) => {
      if (sql.includes('AS memberships')) result.rows[0].memberships[0][1] = foreign;
      return result;
    });
    await assert.rejects(run(incorrectIdentity), failure('inbox', 'LEGACY_INBOX_DESTINATION_MISMATCH', 'default'));
    assert.deepEqual((await auditPool.query('SELECT id FROM crm.pipeline_catalog')).rows, []);
  });

  await t.test('recusa checkpoint de empresa sem caixa antes de carregar as anteriores', async () => {
    await loadInbox(dirty, dirtyAudit);
    const unexpected = { batchId: foreign, domain: 'eventos-comerciais', batchNumber: 500, transformVersion: 1,
      manifestSha256: 'c'.repeat(64), expectedCount: 0 };
    await applyImportBatch(dirty, unprovisioned, unexpected, () => 0);
    await assert.rejects(run(dirty, dirtyAudit), failure('preflight', 'COMMERCIAL_DESTINATION_MISMATCH', unprovisioned));
    assert.deepEqual((await dirtyAudit.query('SELECT id FROM crm.pipeline_catalog')).rows, []);
    await applyImportBatch(dirty, 'default', unexpected, () => 0);
    await assert.rejects(run(dirty, dirtyAudit), failure('preflight', 'COMMERCIAL_DESTINATION_MISMATCH', 'default'));
    assert.deepEqual((await dirtyAudit.query('SELECT id FROM crm.pipeline_catalog')).rows, []);
  });

  await t.test('interrompe o primeiro lote de eventos e mantém os lotes anteriores', async () => {
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.commercial_events')) throw Object.assign(new Error(marker), { code: marker });
      return result;
    });
    await assert.rejects(run(interrupted), error => {
      assert.equal(error.code, 'LEGACY_COMMERCIAL_IMPORT_FAILED');
      assert.equal(error.reason, 'IMPORT_FAILED');
      assert.deepEqual(error.position, { workspaceId: 'default', stage: 'events', batchNumber: 1 });
      assert.doesNotMatch(error.message, /MIG19_PRIVADO/);
      assert.equal(error.cause, undefined);
      return true;
    });
    const { rows: [state] } = await auditPool.query(`SELECT
      (SELECT count(*)::int FROM crm.pipeline_catalog) AS pipelines,
      (SELECT count(*)::int FROM crm.pipeline_routing_rules) AS rules,
      (SELECT count(*)::int FROM crm.lead_pipeline_links) AS links,
      (SELECT count(*)::int FROM crm.commercial_touches) AS touches,
      (SELECT count(*)::int FROM crm.commercial_events) AS events,
      (SELECT count(*)::int FROM crm.handling_sessions) AS sessions,
      (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'eventos-comerciais') AS event_batches`);
    assert.deepEqual(state, { pipelines: 2, rules: 1, links: 1, touches: 1, events: 0, sessions: 0, event_batches: 0 });
  });

  let accepted;
  await t.test('retoma e concilia as empresas com IDs de lead e sessão coincidentes', async () => {
    accepted = await run();
    const found = new Map(accepted.workspaces.map(workspace => [workspace.workspaceId, workspace]));
    const root = found.get('default');
    assert.deepEqual(root, { workspaceId: 'default', status: 'ready', replayed: 4, archivedLinks: 0, reversedSessions: 0,
      totals: { pipelines: 2, stages: 8, rules: 1, links: 1, touches: 1, events: 8, sessions: 2, checkpoints: 9 } });
    assert.deepEqual(found.get(peerWorkspace), { workspaceId: peerWorkspace, status: 'ready', replayed: 0, archivedLinks: 0, reversedSessions: 0,
      totals: { pipelines: 1, stages: 4, rules: 0, links: 1, touches: 1, events: 3, sessions: 1, checkpoints: 7 } });
    assert.deepEqual(found.get(unprovisioned), { workspaceId: unprovisioned, status: 'unprovisioned', replayed: 0, archivedLinks: 0, reversedSessions: 0,
      totals: { pipelines: 0, stages: 0, rules: 0, links: 0, touches: 0, events: 0, sessions: 0, checkpoints: 0 } });
    assert.doesNotMatch(JSON.stringify(accepted), /MIG19_PRIVADO|example\.test|5511890000018/);
    assert.deepEqual((await run()).workspaces, accepted.workspaces.map(item => ({ ...item, replayed: item.totals.checkpoints })));
  });

  await t.test('detecta registro de funil extra e empresa externa', async () => {
    await withWorkspaceTransaction(pool, peerWorkspace, tx => tx.query(`
      INSERT INTO crm.pipeline_catalog (workspace_id, id, batch_id, active, is_default, envelope_version, key_id, nonce, tag, ciphertext)
      SELECT workspace_id, 10, batch_id, active, FALSE, envelope_version, key_id, nonce, tag, ciphertext
      FROM crm.pipeline_catalog WHERE workspace_id = $1 AND id = 1`, [peerWorkspace]));
    await assert.rejects(run(), failure('preflight', 'COMMERCIAL_DESTINATION_MISMATCH', peerWorkspace));

    const unexpected = { batchId: foreign, domain: 'eventos-comerciais', batchNumber: 500, transformVersion: 1,
      manifestSha256: accepted.commercialPlanSha256, expectedCount: 0 };
    // The unknown workspace is detected globally even though the rows could not be seen under runtime scope.
    await applyImportBatch(pool, foreign, unexpected, () => 0);
    await assert.rejects(run(), failure('destination', 'COMMERCIAL_DESTINATION_MISMATCH'));
  });
});
