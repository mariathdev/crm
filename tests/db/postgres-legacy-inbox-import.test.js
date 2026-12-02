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
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const privateMarker = 'MIG10_CONTEUDO_PRIVADO';
const time = '2026-11-28T15:00:00.000Z';

function seedInbox(filename, label, full) {
  openCrm(filename, { externalAutomations: true }).close();
  const db = new DatabaseSync(filename);
  try {
    const contact = db.prepare("INSERT INTO leads (id, channel, name, address) VALUES (?, 'email', ?, ?)");
    const lead = id => contact.run(id, `${privateMarker} ${label}`, `${label}-${id}@example.test`);
    lead(2);
    db.prepare('INSERT INTO audio_clips (id, bytes) VALUES (14, ?)').run(Buffer.from(`${label}-${privateMarker}`));
    db.prepare("INSERT INTO attachment_details VALUES (14, 'document', ?, 'application/pdf')").run(`${privateMarker}.pdf`);
    const write = db.prepare(`INSERT INTO messages (id, lead_id, external_id, direction, body, created_at, audio_id)
      VALUES (?, ?, ?, 'in', ?, ?, ?)`);
    const message = (id, leadId, attachment = null) => write.run(id, leadId, `${label}-${id}`, privateMarker, time, attachment);
    message(20, 2, 14);
    if (full) {
      lead(10);
      lead(12);
      message(21, 2, 14);
      message(22, 2);
      message(33, 10);
    }
  } finally { db.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig10-');
  const email = 'mig10-proprietaria@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let workspace;
  let unprovisioned;
  try {
    const peer = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, password: 'Senha sintética da migração da caixa', token }, peer);
    const request = { ...peer, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    auth.createTeamMember({ name: privateMarker, email: 'mig10-membro@example.test', password: 'Senha de teste de membro',
      permissions: ['inbox.view'] }, request);
    workspace = auth.createWorkspace({ name: 'Empresa secundária sintética' }, request).workspace.id;
    unprovisioned = auth.createWorkspace({ name: 'Empresa sem caixa provisionada' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(workspace), { recursive: true });
    seedInbox(join(auth.workspaceDirectory(workspace), 'inbox.sqlite'), 'secundaria', false);
    seedInbox(join(directory, 'inbox.sqlite'), 'principal', true);
  } finally { auth.close(); }
  return { directory, inventory: await inventoryLegacyCopy(directory), workspace, unprovisioned };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'mig10-fixture-key';
  return {
    getActiveKey(scope) { return { id, key: this.getKey({ ...scope, keyId: id }) }; },
    getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id) return null;
      const scope = `${workspaceId}/${purpose}`;
      if (!keys.has(scope)) keys.set(scope, randomBytes(32));
      return keys.get(scope);
    },
    readLookupKeyIds: () => [id]
  };
}

test('valida a configuração e o manifesto da execução inteira antes de abrir o destino', async t => {
  const { directory, inventory } = await fixture(t);
  const pool = { connect() { assert.fail('A origem inválida alcançou o destino.'); } };
  await assert.rejects(importLegacyInbox({ pool }, directory, inventory, { pageSize: 81 }), TypeError);
  const other = structuredClone(inventory);
  other.workspaces[0].databases[0].sha256 = 'f'.repeat(64);
  await assert.rejects(importLegacyInbox({ pool }, directory, other), {
    code: 'LEGACY_INBOX_IMPORT_FAILED', reason: 'LEGACY_INVENTORY_MISMATCH', position: { stage: 'source' }
  });
});

test('coordena a caixa inteira, retoma commits parciais e reconcilia o PostgreSQL por empresa', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 50_000
}, async t => {
  const connect = (database, user, credential) => new pg.Pool({ host: 'postgres-fixture', database, user, password: credential,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_inbox_import_fixture', 'crm_runtime', password);
  const auditPool = connect('crm_inbox_import_fixture', 'crm_backup', backupPassword);
  const wrongAudit = connect('crm_inbox_wrong_fixture', 'crm_backup', backupPassword);
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), wrongAudit.end()]); });
  const keyProvider = fixtureKeys();
  const readLookupKeyIds = keyProvider.readLookupKeyIds;
  const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig10-'));
  const { directory, inventory, workspace, unprovisioned } = await fixture(t);
  const run = (db = pool, audit = auditPool) => importLegacyInbox({ pool: db, auditPool: audit, keyProvider, readLookupKeyIds, store },
    directory, inventory, { batchSize: 2, pageSize: 2 });
  const interrupted = { async connect() {
    const client = await pool.connect();
    return {
      release: error => client.release(error),
      async query(sql, parameters) {
        const result = await client.query(sql, parameters);
        if (sql.includes('INSERT INTO crm.messages') && parameters[1] === '22') {
          throw Object.assign(new Error(privateMarker), { code: privateMarker });
        }
        return result;
      }
    };
  } };

  await t.test('exige a credencial de auditoria da mesma base antes de escrever', async () => {
    await assert.rejects(run(pool, { query: (...args) => pool.query(...args) }), {
      code: 'LEGACY_INBOX_IMPORT_FAILED', reason: 'LEGACY_INBOX_AUDIT_REQUIRED', position: { stage: 'destination' }
    });
    await assert.rejects(run(pool, wrongAudit), {
      code: 'LEGACY_INBOX_IMPORT_FAILED', reason: 'LEGACY_INBOX_AUDIT_DESTINATION_MISMATCH', position: { stage: 'destination' }
    });
    assert.deepEqual((await auditPool.query('SELECT batch_id FROM crm.import_batches')).rows, []);
  });

  await t.test('registra a coordenada da falha sem a mensagem original e preserva os commits anteriores', async () => {
    await assert.rejects(run(interrupted), error => {
      assert.equal(error.code, 'LEGACY_INBOX_IMPORT_FAILED');
      assert.equal(error.reason, 'IMPORT_FAILED');
      assert.deepEqual(error.position, { workspaceId: 'default', batchNumber: 1, contactId: '2', pageNumber: 2, stage: 'messages' });
      assert.equal(error.message.includes(privateMarker), false);
      assert.equal(error.cause, undefined);
      return true;
    });
    const { rows: [state] } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      SELECT (SELECT count(*)::int FROM crm.messages) AS messages,
             (SELECT count(*)::int FROM crm.message_attachments) AS attachments,
             (SELECT count(*)::int FROM crm.import_batches) AS checkpoints`));
    assert.deepEqual(state, { messages: 2, attachments: 2, checkpoints: 5 });
  });

  await t.test('retoma sem duplicar e compara IDs e quantidades em empresas com os mesmos IDs locais', async () => {
    const result = await run();
    const found = new Map(result.workspaces.map(item => [item.workspaceId, item]));
    assert.deepEqual(found.get('default'), { workspaceId: 'default', status: 'ready', replayed: 5,
      totals: { memberships: 2, contacts: 3, messages: 4, attachments: 2, checkpoints: 8 } });
    assert.deepEqual(found.get(workspace), { workspaceId: workspace, status: 'ready', replayed: 0,
      totals: { memberships: 1, contacts: 1, messages: 1, attachments: 1, checkpoints: 4 } });
    assert.deepEqual(found.get(unprovisioned), { workspaceId: unprovisioned, status: 'unprovisioned', replayed: 0,
      totals: { memberships: 1, contacts: 0, messages: 0, attachments: 0, checkpoints: 1 } });
    const again = await run();
    assert.deepEqual(again.workspaces, result.workspaces.map(item => ({ ...item, replayed: item.totals.checkpoints })));
    assert.equal(JSON.stringify(result).includes(privateMarker), false);
    assert.equal(JSON.stringify(result).includes('@example.test'), false);
  });

  await t.test('recusa registros extras mesmo com todos os checkpoints do manifesto presentes', async () => {
    const repository = createContactMessageRepository({ pool, keyProvider, readLookupKeyIds });
    await repository.createContactWithMessage('default', {
      contact: { id: '50', channel: 'email', name: 'Extra sintético', address: 'extra@example.test' },
      message: { id: '50', direction: 'in', body: 'Extra sintético', createdAt: time, externalId: 'extra' }
    });
    await assert.rejects(run(), {
      code: 'LEGACY_INBOX_IMPORT_FAILED', reason: 'LEGACY_INBOX_DESTINATION_MISMATCH',
      position: { workspaceId: 'default', stage: 'reconcile' }
    });
    await repository.createContactWithMessage('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', {
      contact: { id: '50', channel: 'email', name: 'Empresa extra', address: 'extra@example.test' },
      message: { id: '50', direction: 'in', body: 'Extra de outra empresa', createdAt: time, externalId: 'extra' }
    });
    await assert.rejects(run(), {
      code: 'LEGACY_INBOX_IMPORT_FAILED', reason: 'LEGACY_INBOX_DESTINATION_MISMATCH', position: { stage: 'destination' }
    });
  });
});
