import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { withLegacyHistorySnapshot } from '../../src/db/legacy/history.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyMessageBatches } from '../../src/db/legacy/message-batches.js';
import { importLegacyMessagePage } from '../../src/db/legacy/message-import.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const pgPassword = process.env.CRM_TEST_PG_PASSWORD;
const contactId = '9080801';
const otherContact = '9080802';
const firstId = '9080811';
const secondId = '543210000000000000';
const thirdId = '9080813';
const otherId = '9080814';
const marker = 'MIG08_HISTORICO_PRIVADO';
const mediaName = 'MIG08_DOCUMENTO_PRIVADO.pdf';
const actorName = 'MIG08_AUTORIA_PRIVADA';
const time = '2026-11-28T12:00:00.000Z';
const later = '2026-11-28T12:01:00.000Z';

function seedInbox(filename, label, multiple) {
  openCrm(filename, { externalAutomations: true }).close();
  const db = new DatabaseSync(filename);
  try {
    const lead = db.prepare(`INSERT INTO leads (id, channel, name, address) VALUES (?, 'email', ?, ?)`);
    lead.run(BigInt(contactId), label, `${label.toLowerCase()}@example.test`);
    const message = db.prepare(`INSERT INTO messages (id, lead_id, external_id, direction, body, created_at,
      sender_user_id, sender_user_name, sender_kind, channel_id, audio_id)
      VALUES (?, ?, ?, 'out', ?, ?, 'owner', ?, 'human', 'canal-sintetico', ?)`);
    const insert = (id, leadId, at, attachment = null) =>
      message.run(BigInt(id), BigInt(leadId), `origem-${id}`, `${marker}-${label}-${id}`, at, actorName, attachment);
    if (multiple) {
      db.prepare('INSERT INTO audio_clips (id, bytes) VALUES (11, ?)').run(Buffer.from(`${marker}-bytes`));
      db.prepare("INSERT INTO attachment_details VALUES (11, 'document', ?, 'application/pdf')").run(mediaName);
      lead.run(BigInt(otherContact), 'Mais um contato', 'mais-um@example.test');
      insert(firstId, contactId, time, 11);
      insert(secondId, contactId, time);
      insert(thirdId, contactId, later);
      insert(otherId, otherContact, time);
    } else {
      insert(firstId, contactId, time);
    }
  } finally { db.close(); }
}

function seedOldInbox(filename) {
  const db = new DatabaseSync(filename);
  try {
    db.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT, name TEXT, address TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER, external_id TEXT, direction TEXT, body TEXT, created_at TEXT);`);
    db.prepare("INSERT INTO leads VALUES (?, 'email', 'Contato antigo', 'antigo@example.test')").run(BigInt(contactId));
    db.prepare("INSERT INTO messages VALUES (?, ?, 'antiga', 'in', ?, ?)").run(BigInt(firstId), BigInt(contactId), marker, time);
  } finally { db.close(); }
}

async function fixture(t, { oldRoot = false } = {}) {
  const { directory } = temporaryDirectory(t, 'follow-crm-import-messages-');
  const email = 'mig08-proprietaria@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let workspace;
  try {
    const peer = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, password: 'Senha sintética da migração de mensagens', token }, peer);
    const request = { ...peer, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    workspace = auth.createWorkspace({ name: 'Outra empresa sintética' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(workspace), { recursive: true });
    seedInbox(join(auth.workspaceDirectory(workspace), 'inbox.sqlite'), 'Secundaria', false);
    if (oldRoot) seedOldInbox(join(directory, 'inbox.sqlite'));
    else seedInbox(join(directory, 'inbox.sqlite'), 'Principal', true);
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const inbox = await planLegacyInboxBatches(directory, inventory, { batchSize: 2 });
  const selection = { workspaceId: 'default', batchNumber: 1, batchSize: 2, planSha256: inbox.planSha256 };
  const otherSelection = { ...selection, workspaceId: workspace };
  async function position(scope) {
    const history = await planLegacyMessageBatches(directory, inventory, scope, { pageSize: 2 });
    return { contactId, pageNumber: 1, historyPlanSha256: history.planSha256, pageSize: 2 };
  }
  return { directory, workspace, inventory, selection, otherSelection, first: await position(selection),
    secondary: await position(otherSelection) };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'mig08-fixture-key';
  return {
    unavailable: false,
    async getActiveKey(scope) { return { id, key: await this.getKey({ ...scope, keyId: id }) }; },
    async getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id || (this.unavailable && purpose === 'message')) return null;
      const scope = `${workspaceId}/${purpose}`;
      if (!keys.has(scope)) keys.set(scope, randomBytes(32));
      return keys.get(scope);
    },
    readLookupKeyIds: () => [id]
  };
}

function afterQuery(pool, marker, effect) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: error => client.release(error),
      async query(sql, args) {
        const result = await client.query(sql, args);
        if (sql.includes(marker)) await effect();
        return result;
      }
    };
  } };
}

test('a página aceita conserva referências de mídia e rejeita posição ou empresa divergente', async t => {
  const { directory, inventory, selection, otherSelection, first } = await fixture(t);
  const reject = { applyMessageImportBatch() { assert.fail('Posição incoerente não pode chegar ao destino.'); } };
  await assert.rejects(importLegacyMessagePage(reject, directory, inventory, otherSelection, first), { code: 'LEGACY_INBOX_INVALID' });
  await assert.rejects(importLegacyMessagePage(reject, directory, inventory, selection, { ...first, pageNumber: 3 }),
    { code: 'LEGACY_INBOX_INVALID' });
  const accept = { applyMessageImportBatch(workspace, page) { assert.equal(workspace, 'default'); return page; } };
  const selected = await importLegacyMessagePage(accept, directory, inventory, selection, first);
  assert.deepEqual(selected.messages.map(message => message.id), [firstId, secondId]);
  const { metadata } = selected.messages[0];
  assert.equal(metadata.senderUserId, 'owner');
  assert.equal(metadata.senderUserName, actorName);
  assert.equal(metadata.legacyAttachmentId, '11');
  assert.equal(metadata.attachmentName, mediaName);
  assert.match(metadata.attachmentId, /^[a-f0-9-]{36}$/);
  assert.equal(JSON.stringify(selected).includes(`${marker}-bytes`), false);
});

test('mantém mensagens antigas sem campos opcionais e exige que a mídia referenciada exista', async t => {
  const { directory, inventory, selection, first } = await fixture(t, { oldRoot: true });
  const filename = join(directory, 'inbox.sqlite');
  const repository = { applyMessageImportBatch(workspace, page) { assert.equal(workspace, 'default'); return page; } };
  const { contact, messages } = await importLegacyMessagePage(repository, directory, inventory, selection, first);
  assert.equal(contact.email, null);
  assert.deepEqual(messages[0].metadata, {
    sourceCreatedAt: time, account: null, channelId: null, rawExternalId: 'antiga', senderUserId: null,
    senderUserName: null, senderKind: 'unknown', receivedKind: 'legacy', pipelineId: 'default'
  });
  const existing = await withLegacyHistorySnapshot({ filename, workspaceId: 'default', contactId }, snapshot => snapshot.listMessages());
  assert.deepEqual(existing.result.messages, [{ ...messages[0], attachment: { status: 'none' } }]);

  const db = new DatabaseSync(filename);
  try { db.exec('ALTER TABLE messages ADD COLUMN audio_id INTEGER; UPDATE messages SET audio_id = 7;'); }
  finally { db.close(); }
  const changed = await inventoryLegacyCopy(directory);
  const inbox = await planLegacyInboxBatches(directory, changed, { batchSize: 2 });
  const scoped = { ...selection, planSha256: inbox.planSha256 };
  const history = await planLegacyMessageBatches(directory, changed, scoped, { pageSize: 2 });
  await assert.rejects(importLegacyMessagePage(repository, directory, changed, scoped, { ...first, historyPlanSha256: history.planSha256 }),
    /mídia que exige reconciliação/);
});

test('carrega envelopes de páginas com checkpoint e valida o contato no PostgreSQL', {
  skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 25_000
}, async t => {
  const pool = new pg.Pool({ host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password: pgPassword,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  t.after(() => pool.end());
  const { directory, workspace, inventory, selection, otherSelection, first, secondary } = await fixture(t);
  const keys = fixtureKeys();
  const repository = (db = pool) => createContactMessageRepository({ pool: db, keyProvider: keys, readLookupKeyIds: keys.readLookupKeyIds });
  const load = (position = first, db = pool, scope = selection) => importLegacyMessagePage(repository(db), directory, inventory, scope, position);
  const counts = () => withWorkspaceTransaction(pool, 'default', async tx => (await tx.query(`
    SELECT (SELECT count(*)::int FROM crm.messages WHERE contact_id IN (9080801, 9080802)) AS messages,
           (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'mensagens') AS batches
  `)).rows[0]);

  await t.test('falha antecipadamente com chave, contato ou checkpoint indisponível e reverte a interrupção depois de inserir', async () => {
    keys.unavailable = true;
    try {
      await assert.rejects(load(first, { connect() { assert.fail('Uma chave indisponível impede abrir transação.'); } }),
        { code: 'RECORD_KEY_UNAVAILABLE' });
    } finally { keys.unavailable = false; }
    await assert.rejects(load(), { code: 'IMPORT_MESSAGE_CONTACT_MISMATCH' });
    await importLegacyContactBatch(repository(), directory, inventory, selection);
    const interrupted = afterQuery(pool, 'INSERT INTO crm.messages', () => { throw new Error('Interrupção sintética após a mensagem.'); });
    await assert.rejects(load(first, interrupted), /Interrupção sintética/);
    assert.deepEqual(await counts(), { messages: 0, batches: 0 });
  });

  await t.test('reverte o checkpoint se o contato muda entre a preparação e o bloqueio', async () => {
    const workspaceId = 'default';
    const crypto = createRecordEncryption(keys);
    const { rows: [original] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(
      'SELECT nonce, tag, ciphertext FROM crm.contacts WHERE id = $1', [contactId]));
    const replacement = await crypto.seal({ workspaceId, purpose: 'contact', recordId: contactId },
      { channel: 'email', name: 'Contato alterado', address: 'principal@example.test', email: null });
    const replace = envelope => withWorkspaceTransaction(pool, workspaceId, tx => tx.query(
      'UPDATE crm.contacts SET nonce=$1, tag=$2, ciphertext=$3 WHERE id=$4',
      [envelope.nonce, envelope.tag, envelope.ciphertext, contactId]));
    const concurrent = afterQuery(pool, 'INSERT INTO crm.import_batches', () => replace(replacement));
    try {
      await assert.rejects(load(first, concurrent), { code: 'IMPORT_MESSAGE_CONTACT_MISMATCH' });
      assert.deepEqual(await counts(), { messages: 0, batches: 0 });
    } finally { await replace(original); }
  });

  await t.test('preserva autoria, ordem, mídia e checkpoints distintos por página, contato e empresa', async () => {
    const start = await load();
    const end = await load({ ...first, pageNumber: 2 });
    const other = await load({ ...first, contactId: otherContact });
    assert.equal(end.manifestSha256, start.manifestSha256);
    assert.notEqual(other.manifestSha256, start.manifestSha256);
    assert.deepEqual(await load(), { ...start, replayed: true });
    const { messages } = await repository().page('default', contactId);
    assert.deepEqual(messages.map(message => message.id), [firstId, secondId, thirdId]);
    assert.equal(messages[0].metadata.attachmentName, mediaName);
    assert.equal(messages[0].metadata.senderUserName, actorName);
    await importLegacyContactBatch(repository(), directory, inventory, otherSelection);
    await load(secondary, pool, otherSelection);
    const foreign = await repository().page(workspace, contactId);
    assert.equal(foreign.messages.length, 1);
    assert.equal(foreign.messages[0].body, `${marker}-Secundaria-${firstId}`);
    assert.deepEqual(await counts(), { messages: 4, batches: 3 });
  });

  await t.test('detecta substituição válida do envelope de mensagem ou do contato sob o mesmo checkpoint', async () => {
    const crypto = createRecordEncryption(keys);
    const repositoryInstance = repository();
    const { contact, message } = await repositoryInstance.getContactWithMessage('default', { contactId, messageId: firstId });
    const changeMessage = async body => {
      const envelope = await crypto.seal({ workspaceId: 'default', purpose: 'message', recordId: firstId,
        contactId, direction: message.direction, createdAt: message.createdAt }, { body, externalId: message.externalId, metadata: message.metadata });
      await withWorkspaceTransaction(pool, 'default', tx => tx.query(`UPDATE crm.messages SET nonce=$1, tag=$2, ciphertext=$3 WHERE id=$4`,
        [envelope.nonce, envelope.tag, envelope.ciphertext, firstId]));
    };
    await changeMessage(`${marker}-divergente`);
    await assert.rejects(load(), { code: 'IMPORT_MESSAGES_MISMATCH' });
    await changeMessage(message.body);
    const changeContact = async name => {
      const { channel, address, email } = contact;
      const envelope = await crypto.seal({ workspaceId: 'default', purpose: 'contact', recordId: contactId }, { channel, name, address, email });
      await withWorkspaceTransaction(pool, 'default', tx => tx.query(`UPDATE crm.contacts SET nonce=$1, tag=$2, ciphertext=$3 WHERE id=$4`,
        [envelope.nonce, envelope.tag, envelope.ciphertext, contactId]));
    };
    await changeContact(`${marker}-contato divergente`);
    await assert.rejects(load(), { code: 'IMPORT_MESSAGE_CONTACT_MISMATCH' });
    await changeContact(contact.name);
    assert.equal((await load()).replayed, true);
  });
});
