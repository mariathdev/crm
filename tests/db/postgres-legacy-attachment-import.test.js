import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { mkdtemp, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { importLegacyAttachment } from '../../src/db/legacy/attachment-import.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyMessageBatches } from '../../src/db/legacy/message-batches.js';
import { importLegacyMessagePage } from '../../src/db/legacy/message-import.js';
import { createFilesystemAttachmentStore, createMessageAttachmentRepository } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const contactId = '9090901';
const firstId = '9090911';
const secondId = '9090912';
const missingId = '9090913';
const filename = 'MIG09_ARQUIVO_PRIVADO.pdf';
const marker = 'MIG09_CONTEUDO_PRIVADO';
const time = '2026-11-28T15:00:00.000Z';
const bytesFor = label => Buffer.from(`${marker}-${label}`);

function seedInbox(path, label, full) {
  openCrm(path, { externalAutomations: true }).close();
  const db = new DatabaseSync(path);
  try {
    db.prepare("INSERT INTO leads (id, channel, name, address) VALUES (?, 'email', ?, ?)")
      .run(BigInt(contactId), label, `${label.toLowerCase()}@example.test`);
    db.prepare('INSERT INTO audio_clips (id, bytes) VALUES (14, ?)').run(bytesFor(label));
    db.prepare("INSERT INTO attachment_details VALUES (14, 'document', ?, 'application/pdf')").run(filename);
    const message = db.prepare(`INSERT INTO messages (id, lead_id, external_id, direction, body, created_at, audio_id)
      VALUES (?, ?, ?, 'in', ?, ?, ?)`);
    const insert = (id, media) => message.run(BigInt(id), BigInt(contactId), `midia-${id}`, `${marker}-${id}`, time, media);
    insert(firstId, 14);
    if (full) {
      insert(secondId, 14);
      insert(missingId, null);
    }
  } finally { db.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig09-');
  const email = 'mig09-proprietaria@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let workspace;
  try {
    const peer = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, password: 'Senha sintética da migração de mídia', token }, peer);
    const request = { ...peer, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    workspace = auth.createWorkspace({ name: 'Empresa de mídia sintética' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(workspace), { recursive: true });
    seedInbox(join(directory, 'inbox.sqlite'), 'VolumePrincipal', true);
    seedInbox(join(auth.workspaceDirectory(workspace), 'inbox.sqlite'), 'VolumeSecundario', false);
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const inbox = await planLegacyInboxBatches(directory, inventory);
  async function select(workspaceId) {
    const selection = { workspaceId, batchNumber: 1, planSha256: inbox.planSha256 };
    const history = await planLegacyMessageBatches(directory, inventory, selection, { pageSize: 2 });
    return { selection, position: { contactId, pageNumber: 1, pageSize: 2, historyPlanSha256: history.planSha256 } };
  }
  return { directory, inventory, workspace, primary: await select('default'), secondary: await select(workspace) };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'mig09-fixture-key';
  return {
    async getActiveKey(scope) { return { id, key: await this.getKey({ ...scope, keyId: id }) }; },
    async getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id) return null;
      const scope = `${workspaceId}/${purpose}`;
      if (!keys.has(scope)) keys.set(scope, randomBytes(32));
      return keys.get(scope);
    },
    readLookupKeyIds: () => [id]
  };
}

test('a origem lê um anexo e rejeita mídia ausente, mensagem fora da página e empresa divergente', async t => {
  const { directory, inventory, primary, secondary } = await fixture(t);
  const blocked = { applyAttachmentImport() { assert.fail('Seleção inválida alcançou o repositório.'); } };
  await assert.rejects(importLegacyAttachment(blocked, directory, inventory, primary.selection, primary.position, missingId),
    { code: 'LEGACY_INBOX_INVALID' });
  await assert.rejects(importLegacyAttachment(blocked, directory, inventory, primary.selection, { ...primary.position, pageNumber: 2 }, missingId),
    { code: 'LEGACY_INBOX_INVALID' });
  await assert.rejects(importLegacyAttachment(blocked, directory, inventory, secondary.selection, primary.position, firstId),
    { code: 'LEGACY_INBOX_INVALID' });
  const accepted = { applyAttachmentImport(workspace, { attachment, message, sourcePage, batch }) {
    assert.equal(workspace, 'default');
    assert.equal(sourcePage.domain, 'mensagens');
    assert.deepEqual(attachment.bytes, bytesFor('VolumePrincipal'));
    assert.equal(message.metadata.attachmentId, attachment.id);
    assert.equal(batch.manifestSha256, createHash('sha256').update(JSON.stringify([
      'follow-leadz.crm.import-attachments', 1, sourcePage.batchId, attachment.messageId, attachment.id
    ])).digest('hex'));
    return attachment.id;
  } };
  assert.notEqual(await importLegacyAttachment(accepted, directory, inventory, primary.selection, primary.position, firstId),
    await importLegacyAttachment(accepted, directory, inventory, primary.selection, primary.position, secondId));
});

test('migra mídia com checkpoint e restaura referências e objetos cifrados no PostgreSQL', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connection = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 3, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connection('crm_fixture');
  const restorePool = connection('crm_media_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restorePool.end()]); });
  const { directory, inventory, workspace, primary, secondary } = await fixture(t);
  const keys = fixtureKeys();
  const root = await mkdtemp('/var/lib/crm-attachment-fixture/mig09-source-');
  const restoreRoot = await mkdtemp('/var/lib/crm-attachment-fixture/mig09-restore-');
  const store = await createFilesystemAttachmentStore(root);
  const restoreStore = await createFilesystemAttachmentStore(restoreRoot);
  const repository = createContactMessageRepository({ pool, keyProvider: keys, readLookupKeyIds: keys.readLookupKeyIds });
  const media = (db = pool, backend = store) => createMessageAttachmentRepository({ pool: db, keyProvider: keys, store: backend });
  const load = (messageId = firstId, target = primary, db = pool) =>
    importLegacyAttachment(media(db), directory, inventory, target.selection, target.position, messageId);
  const counts = () => withWorkspaceTransaction(pool, 'default', async tx => (await tx.query(`
    SELECT (SELECT count(*)::int FROM crm.message_attachments WHERE message_id IN (9090911, 9090912)) AS references,
           (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'anexos') AS checkpoints
  `)).rows[0]);

  await t.test('exige a página confirmada e recupera a falha entre publicar o objeto e confirmar a referência', async () => {
    await importLegacyContactBatch(repository, directory, inventory, primary.selection);
    await assert.rejects(load(), { code: 'ATTACHMENT_SOURCE_MISMATCH' });
    await importLegacyMessagePage(repository, directory, inventory, primary.selection, primary.position);

    let orphan;
    const interrupt = { async connect() {
      const client = await pool.connect();
      return {
        release: error => client.release(error),
        async query(statement, args) {
          const result = await client.query(statement, args);
          if (statement.includes('INSERT INTO crm.message_attachments')) {
            orphan = args[3];
            throw new Error('Interrupção sintética depois da publicação.');
          }
          return result;
        }
      };
    } };
    await assert.rejects(load(firstId, primary, interrupt), /Interrupção sintética/);
    assert.deepEqual(await counts(), { references: 0, checkpoints: 0 });
    assert.deepEqual(await media().listOrphanCandidates('default'), []);
    const [first, replay] = await Promise.all([load(), load()]);
    assert.equal(first.objectVersion, replay.objectVersion);
    assert.notEqual(first.objectVersion, orphan);
    assert.deepEqual(new Set([first.checkpoint.replayed, replay.checkpoint.replayed]), new Set([true, false]));
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(join(root, `default.${orphan}.enc`), old, old);
    assert.deepEqual((await media().listOrphanCandidates('default')).map(object => object.objectVersion), [orphan]);
    assert.equal((await store.read({ workspaceId: 'default', objectVersion: orphan })).includes(marker), false);
  });

  await t.test('recusa mídia divergente na mensagem e preserva isolamento e duas referências à mesma origem', async () => {
    const { message } = await repository.getContactWithMessage('default', { contactId, messageId: firstId });
    const encryption = createRecordEncryption(keys);
    const replace = async metadata => {
      const envelope = await encryption.seal({ workspaceId: 'default', purpose: 'message', recordId: firstId,
        contactId, direction: message.direction, createdAt: message.createdAt }, { body: message.body, externalId: message.externalId, metadata });
      return withWorkspaceTransaction(pool, 'default', tx => tx.query('UPDATE crm.messages SET nonce=$1, tag=$2, ciphertext=$3 WHERE id=$4',
        [envelope.nonce, envelope.tag, envelope.ciphertext, firstId]));
    };
    await replace({ ...message.metadata, attachmentName: 'nome-divergente.pdf' });
    try { await assert.rejects(load(), { code: 'ATTACHMENT_SOURCE_MISMATCH' }); }
    finally { await replace(message.metadata); }
    const first = await load();
    const second = await load(secondId);
    assert.notEqual(first.id, second.id);
    assert.notEqual(first.objectVersion, second.objectVersion);
    await importLegacyContactBatch(repository, directory, inventory, secondary.selection);
    await importLegacyMessagePage(repository, directory, inventory, secondary.selection, secondary.position);
    const foreign = await load(firstId, secondary);
    assert.equal(await media().get(workspace, first), null);
    assert.equal(await media().get('default', { ...first, messageId: secondId }), null);
    assert.deepEqual(await counts(), { references: 2, checkpoints: 2 });

    const verified = [['default', first, 'VolumePrincipal'], ['default', second, 'VolumePrincipal'], [workspace, foreign, 'VolumeSecundario']];
    for (const [workspaceId, result] of verified) {
      const scope = { workspaceId, objectVersion: result.objectVersion };
      const ciphertext = await store.read(scope);
      assert.equal(ciphertext.includes(marker), false);
      assert.equal(ciphertext.includes(filename), false);
      await restoreStore.publish(scope, ciphertext);
    }
    const listener = await restorePool.connect();
    try {
      await listener.query('LISTEN crm_test_media_restore_complete');
      const restored = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: cópia da mídia migrada pronta para exportação.');
      await restored;
    } finally { listener.release(); }
    for (const [workspaceId, result, label] of verified) {
      const attachment = await media(restorePool, restoreStore).get(workspaceId, result);
      assert.equal(attachment.name, filename);
      assert.equal(attachment.mime, 'application/pdf');
      assert.deepEqual(attachment.bytes, bytesFor(label));
      const { rows } = await withWorkspaceTransaction(restorePool, workspaceId, tx => tx.query(
        "SELECT record_count FROM crm.import_batches WHERE batch_id = $1 AND domain = 'anexos'", [result.checkpoint.batchId]));
      assert.deepEqual(rows, [{ record_count: 1 }]);
    }
  });
});
