import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const pgPassword = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG06_PRIVADO';
const email = 'mig06-contato@example.test';
const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const contactId = '9090601';
const contactWithoutHistory = '9090602';

function inbox(filename, primaryAddress, withHistory) {
  const db = new DatabaseSync(filename);
  try {
    db.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT, name TEXT, address TEXT, email TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER, body TEXT);`);
    const lead = db.prepare("INSERT INTO leads VALUES (?, 'email', ?, ?, NULL)");
    lead.run(BigInt(contactId), marker, primaryAddress);
    if (withHistory) {
      lead.run(BigInt(contactWithoutHistory), `${marker} sem mensagens`, 'mig06-vazio@example.test');
      db.prepare('INSERT INTO messages (lead_id, body) VALUES (?, ?)').run(BigInt(contactId), marker);
    }
  } finally { db.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-import-contacts-');
  const ownerEmail = 'mig06-proprietaria@example.test';
  const auth = createAuth({ directory, ownerEmail });
  let workspace;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email: ownerEmail, password: 'Senha sintética MIG-06 segura', token }, peer);
    const request = { ...peer, headers: { cookie: session.cookies.map(value => value.split(';')[0]).join('; ') } };
    workspace = auth.createWorkspace({ name: 'Empresa secundária sintética' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(workspace), { recursive: true });
    inbox(join(auth.workspaceDirectory(workspace), 'inbox.sqlite'), 'mig06-outra@example.test', false);
    inbox(join(directory, 'inbox.sqlite'), email, true);
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const plan = await planLegacyInboxBatches(directory, inventory, { batchSize: 2 });
  return { directory, inventory, workspace, selection: { workspaceId: 'default', batchNumber: 1,
    planSha256: plan.planSha256, batchSize: 2 } };
}

function keyProvider() {
  const keys = new Map();
  const id = 'mig06-test-key';
  return {
    unavailable: false,
    async getActiveKey(scope) { return { id, key: await this.getKey({ ...scope, keyId: id }) }; },
    async getKey({ workspaceId, purpose, keyId }) {
      if (this.unavailable || keyId !== id) return null;
      const index = `${workspaceId}/${purpose}`;
      if (!keys.has(index)) keys.set(index, randomBytes(32));
      return keys.get(index);
    },
    readLookupKeyIds: () => [id]
  };
}

function interruptAfterIndexes(pool) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: error => client.release(error),
      async query(sql, parameters) {
        const result = await client.query(sql, parameters);
        if (sql.includes('INSERT INTO crm.contact_identifiers')) throw new Error('Interrupção sintética depois dos índices.');
        return result;
      }
    };
  } };
}

test('liga a seleção da origem ao SHA-256 do plano e ao seu tamanho', async t => {
  const { directory, inventory, selection } = await fixture(t);
  const repository = { applyContactImportBatch() { assert.fail('Seleção inválida não pode chegar ao destino.'); } };
  await assert.rejects(importLegacyContactBatch(repository, directory, inventory, { ...selection, batchSize: 1 }),
    { code: 'LEGACY_INBOX_INVALID' });
  await assert.rejects(importLegacyContactBatch(repository, directory, inventory, { ...selection, batchNumber: 2 }),
    { code: 'LEGACY_INBOX_INVALID' });
});

test('carrega contatos cifrados junto com checkpoint PostgreSQL por empresa', {
  skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 25_000
}, async t => {
  const pool = new pg.Pool({ host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password: pgPassword,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  t.after(() => pool.end());
  const { directory, inventory, workspace, selection } = await fixture(t);
  const keys = keyProvider();
  const repository = (database = pool) => createContactMessageRepository({
    pool: database, keyProvider: keys, readLookupKeyIds: keys.readLookupKeyIds
  });
  const apply = (port = repository(), chosen = selection) => importLegacyContactBatch(port, directory, inventory, chosen);
  const counts = workspaceId => withWorkspaceTransaction(pool, workspaceId, async tx => (await tx.query(`
    SELECT (SELECT count(*)::integer FROM crm.contacts WHERE id IN (9090601, 9090602)) AS contacts,
           (SELECT count(*)::integer FROM crm.contact_identifiers WHERE contact_id IN (9090601, 9090602)) AS indexes,
           (SELECT count(*)::integer FROM crm.import_batches WHERE domain = 'contatos') AS batches
  `)).rows[0]);
  const search = (workspaceId, value) => repository().findContactIdsByIdentifier(workspaceId,
    { kind: 'email', value, allowedContactIds: null });

  await t.test('falha de chave antes da transação e rollback após gravar contato e índice', async () => {
    const noConnection = { connect() { assert.fail('A preparação falhou antes da transação.'); } };
    keys.unavailable = true;
    try {
      await assert.rejects(apply(repository(noConnection)), { code: 'RECORD_KEY_UNAVAILABLE' });
    } finally { keys.unavailable = false; }
    const unreadableIndex = createContactMessageRepository({ pool: noConnection, keyProvider: keys, readLookupKeyIds: () => [] });
    await assert.rejects(apply(unreadableIndex), { code: 'RECORD_KEY_UNAVAILABLE' });
    await assert.rejects(apply(repository(interruptAfterIndexes(pool))), /Interrupção sintética/);
    assert.deepEqual(await counts('default'), { contacts: 0, indexes: 0, batches: 0 });
  });

  await t.test('importa contato sem mensagem e reaplica com o mesmo checkpoint', async () => {
    const first = await apply();
    assert.equal(first.expectedCount, 2);
    assert.equal(first.manifestSha256, selection.planSha256);
    assert.deepEqual(await apply(), { ...first, replayed: true });
    assert.deepEqual(await counts('default'), { contacts: 2, indexes: 2, batches: 1 });
    assert.deepEqual((await search('default', 'mig06-vazio@example.test')).contactIds, [contactWithoutHistory]);
    assert.equal(await repository().countMessages('default', contactWithoutHistory), 0);
  });

  await t.test('preserva os mesmos IDs em empresas diferentes e detecta índice divergente', async () => {
    await apply(repository(), { ...selection, workspaceId: workspace });
    assert.deepEqual((await search(workspace, email)).contactIds, []);
    assert.deepEqual((await search(workspace, 'mig06-outra@example.test')).contactIds, [contactId]);
    await withWorkspaceTransaction(pool, 'default', tx => tx.query('DELETE FROM crm.contact_identifiers WHERE contact_id = $1', [contactId]));
    await assert.rejects(apply(), { code: 'IMPORT_CONTACTS_MISMATCH' });
    await repository().reindexContactIdentifiers('default', contactId);
    assert.equal((await apply()).replayed, true);
  });
});
