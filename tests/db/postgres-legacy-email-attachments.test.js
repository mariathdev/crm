import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createArchivedEmailAttachments, createEmailAttachmentRepository } from '../../src/db/email/attachments.js';
import { createEmailMailboxRepository } from '../../src/db/email/mailboxes.js';
import { createArchivedEmailReader, createEmailMessageRepository } from '../../src/db/email/messages.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { legacyEmailAttachmentMaxBytes, planLegacyEmail, withLegacyEmailAttachment } from '../../src/db/legacy/email.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { edit } from '../fixtures/legacy-calendar-fixture.js';
import { attachmentOrdinal, attachmentsFor, filename, legacyEmailFixture, mailboxOrdinal, marker, messageOrdinal } from '../fixtures/legacy-email-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backup = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archive = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const mismatch = { code: 'IMPORT_EMAIL_ATTACHMENT_MISMATCH' };

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('archives original email attachments under exact message proofs and restores the paused files', {
  skip: !(password && backup && archive) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 150_000
}, async t => {
  const database = 'crm_email_attachment_fixture';
  const connect = (db, user = 'crm_runtime', secret = password, max = 3) => new pg.Pool({ host: 'postgres-fixture', database: db, user,
    password: secret, max, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
  const pool = connect(database, 'crm_runtime', password, 1);
  const audit = connect(database, 'crm_backup', backup);
  const platform = connect(database, 'crm_oauth_archive', archive);
  const restored = connect('crm_email_attachment_restore_fixture');
  t.after(() => Promise.all([pool, audit, platform, restored].map(db => db.end())));
  const source = await legacyEmailFixture(t, { attachOutgoing: true });
  const { directory, peerDirectory, peer, member, defaultMail, peerMail } = source;
  const legacyKeys = new Map([['default', directory], [peer, peerDirectory]].map(([id, path]) =>
    [id, readFileSync(join(path, 'email-vault.key'))]));
  const keyHistory = new Map();
  t.after(() => { for (const key of [...legacyKeys.values(), ...keyHistory.values()]) key.fill(0); });
  const getKey = async ({ workspaceId, purpose, keyId }) => {
    assert.ok(['default', peer].includes(workspaceId));
    assert.ok(['email-mailbox', 'email-mailbox-directory', 'email-message', 'email-attachment',
      'email-attachment-directory', 'email-attachment-index'].includes(purpose));
    await pool.query('SELECT 1');
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keyHistory.has(coordinate)) keyHistory.set(coordinate, randomBytes(32));
    return keyHistory.get(coordinate);
  };
  const keyProvider = { active: 'email-file-fixture-first', getKey,
    async getActiveKey(scope) { return { id: this.active, key: await getKey({ ...scope, keyId: this.active }) }; } };
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => legacyKeys.get(workspaceId) };
  const [incomingId] = attachmentsFor(directory, defaultMail.imapReceived.id);
  const [outgoingId] = attachmentsFor(directory, defaultMail.outgoing.id);
  const [unarchivedId] = attachmentsFor(directory, defaultMail.nativeReceived.id);
  const [peerId] = attachmentsFor(peerDirectory, peerMail.nativeReceived.id);
  const largeId = '00000000-0000-0000-0000-000000000001';
  const invalidId = randomUUID();
  const orphanId = randomUUID();
  const folderMarker = 'MIG51_ARQUIVO_PRIVADO';
  const bytesMarker = 'MIG51_BYTES_PRIVADOS';
  const largeName = `${folderMarker} limite.dat`;
  edit(directory, filename, db => {
    db.prepare('UPDATE email_messages SET lead_id=NULL WHERE id=?').run(defaultMail.outgoing.id);
    const insert = db.prepare('INSERT INTO email_attachments VALUES(?,?,?,?,?,?)');
    const large = Buffer.alloc(legacyEmailAttachmentMaxBytes, 41);
    try {
      large.write(bytesMarker);
      insert.run(largeId, defaultMail.imapReceived.id, largeName, 'application/octet-stream', large.length, large);
    } finally { large.fill(0); }
    const truncated = Buffer.from(bytesMarker);
    insert.run(invalidId, defaultMail.imapReceived.id, folderMarker, 'text/plain', truncated.length + 1, truncated);
    insert.run(orphanId, randomUUID(), folderMarker, 'text/plain', truncated.length, truncated);
  });
  edit(peerDirectory, filename, db => db.exec(`
    ALTER TABLE email_attachments RENAME TO old_email_attachments;
    CREATE TABLE email_attachments(id TEXT PRIMARY KEY, message_id TEXT, name TEXT, mime TEXT, size INTEGER, bytes BLOB) WITHOUT ROWID;
    INSERT INTO email_attachments SELECT id,message_id,name,mime,size,bytes FROM old_email_attachments;
    DROP TABLE old_email_attachments;
  `));
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo chamou um provedor de e-mail.'));
  const observed = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const plan = await planLegacyEmail(directory, manifest);
  const select = (workspaceId, ordinal) => ({ workspaceId, ordinal, sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  const main = id => select('default', attachmentOrdinal(directory, id));
  const inbound = main(incomingId);
  const outbound = main(outgoingId);
  const atLimit = main(largeId);
  const native = select(peer, attachmentOrdinal(peerDirectory, peerId));
  const repo = (db = pool, keys = keyProvider) => createEmailAttachmentRepository({ pool: db, keyProvider: keys });
  const load = (selection, db, keys) => repo(db, keys).importAttachment(directory, manifest, selection);
  const counts = async () => (await audit.query(`SELECT (SELECT count(*)::int FROM crm.email_attachments) AS files,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='anexos-email') AS checkpoints`)).rows[0];
  const privateValues = [marker, folderMarker, bytesMarker, largeName, incomingId, outgoingId, peerId, invalidId, orphanId,
    defaultMail.imapReceived.id, defaultMail.outgoing.id, peerMail.nativeReceived.id, 'application/octet-stream'];

  await t.test('requires the authenticated message and leaves invalid or orphaned bytes pending', async () => {
    assert.equal((await load(inbound)).status, 'awaiting_message_archive');
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(pool, identity, workspaceId);
    const mailboxes = createEmailMailboxRepository({ pool, keyProvider });
    for (const [id, path, accountId] of [['default', directory, defaultMail.imap.id], [peer, peerDirectory, peerMail.native.id]]) {
      const selection = select(id, mailboxOrdinal(path, accountId));
      assert.ok((await mailboxes.importMailbox(directory, manifest, selection, legacyCustody)).checkpoint);
    }
    const messages = createEmailMessageRepository({ pool, keyProvider });
    for (const [id, path, messageId] of [['default', directory, defaultMail.imapReceived.id], ['default', directory, defaultMail.outgoing.id],
      [peer, peerDirectory, peerMail.nativeReceived.id]]) {
      const selection = select(id, messageOrdinal(path, messageId));
      assert.ok((await messages.importMessage(directory, manifest, selection)).checkpoint);
    }
    for (const [id, status, issue] of [[unarchivedId, 'awaiting_message_archive', 'attachment_message_archive_missing'],
      [invalidId, 'requires_review', 'attachment_payload_invalid'], [orphanId, 'requires_review', 'attachment_message_unresolved']]) {
      const outcome = await load(main(id));
      assert.deepEqual([outcome.status, outcome.checkpoint, outcome.diagnostics[0].code], [status, null, issue]);
      for (const value of privateValues) assert.ok(!JSON.stringify(outcome).includes(value));
    }
    assert.deepEqual(await counts(), { files: 0, checkpoints: 0 });
  });

  const readKeys = {
    getActiveKey() { assert.fail('A consulta requisitou chave ativa de escrita.'); },
    getKey(scope) {
      assert.notEqual(scope.purpose, 'email-mailbox');
      return keyHistory.get(JSON.stringify([scope.workspaceId, scope.purpose, scope.keyId]));
    }
  };
  const archiveMessages = createArchivedEmailReader(readKeys), archiveAttachments = createArchivedEmailAttachments(readKeys);
  const download = (db, workspaceId, actorId, id) => withWorkspaceTransaction(db, workspaceId, tx =>
    archiveAttachments.downloadInTransaction(tx, workspaceId, id, async (batchId, messageId) =>
      (await archiveMessages.readInTransaction(tx, workspaceId, { id: actorId, permissions: ['email.view'] }, { id: messageId },
        undefined, { messageBatchId: batchId,
          loadAttachments: (parent, parentId) => archiveAttachments.listInTransaction(tx, workspaceId, parent, parentId) }))?.message));

  await t.test('rejects a substituted message hash or attachment position and rolls back interrupted writes', async () => {
    for (const [index, value, expectedCode] of [[13, '00'.repeat(32), '23503'], [14, 4, '23514']]) {
      const substituted = intercept(pool, async (client, sql, args) => {
        if (!sql.includes('INSERT INTO crm.email_attachments')) return client.query(sql, args);
        const changed = [...args];
        changed[index] = value;
        try { return await client.query(sql, changed); }
        catch (error) {
          assert.equal(error.code, expectedCode);
          if (index === 13) assert.equal(error.constraint, 'email_attachment_message_fk');
          throw error;
        }
      });
      await assert.rejects(load(inbound, substituted), mismatch);
    }
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.email_attachments')) throw Object.assign(new Error(folderMarker, { cause: new Error(largeName) }), { detail: bytesMarker });
      return result;
    });
    await assert.rejects(load(inbound, interrupted), error => error.code === 'IMPORT_EMAIL_ATTACHMENT_ARCHIVE_FAILED'
      && error.cause === undefined && error.detail === undefined && !error.message.includes(folderMarker));
    assert.deepEqual(await counts(), { files: 0, checkpoints: 0 });
  });

  const selections = [inbound, atLimit, outbound, native];
  const results = [];
  await t.test('replays competing writers and archives divergence, historical position and limit-sized bytes', async () => {
    const inspected = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.email_attachments')) {
        for (const value of privateValues) {
          assert.ok(args.every(arg => Buffer.isBuffer(arg) ? !arg.includes(Buffer.from(value)) : !String(arg).includes(value)));
        }
      }
      return client.query(sql, args);
    });
    const competing = await Promise.all([load(inbound, inspected), load(inbound, inspected)]);
    assert.deepEqual(competing.map(result => result.checkpoint.replayed).sort(), [false, true]);
    results.push(competing.find(result => !result.checkpoint.replayed));
    keyProvider.active = 'email-file-fixture-second';
    for (const selection of selections.slice(1)) results.push(await load(selection, inspected));
    assert.deepEqual(results.map(result => [result.status, result.partNumber, result.expectedCount, result.partOrder]), [
      ['requires_review', 1, 3, 'recorded'], ['requires_review', 2, 3, 'recorded'],
      ['ready', 1, 1, 'recorded'], ['requires_review', 1, 1, 'unverified']
    ]);
    assert.ok(results[0].diagnostics.some(item => item.code === 'attachment_message_count_requires_review'));
    assert.ok(results[3].diagnostics.some(item => item.code === 'attachment_order_unverified'));
    assert.ok(results.every(result => result.deliveryPaused && result.publicationPaused));
    for (const value of privateValues) assert.ok(!JSON.stringify(results).includes(value));
    assert.deepEqual(await counts(), { files: 4, checkpoints: 4 });
  });

  await t.test('reads only complete parts after mailbox authorization, using both historical lookup keys', async () => {
    const denied = intercept(pool, (client, sql, args) => {
      assert.ok(!sql.includes('a.ciphertext, b.recorded_at'), 'Um ator sem acesso solicitou os bytes do anexo.');
      return client.query(sql, args);
    });
    assert.equal(await download(denied, 'default', member.id, outgoingId), null);
    assert.equal(await download(denied, peer, 'owner', outgoingId), null);
    assert.equal(await download(denied, 'default', 'owner', incomingId), null);
    const olderKeys = Array.from({ length: 8 }, (_, index) => ({ id: `archive-key-${index}` }));
    for (const { id } of olderKeys) keyHistory.set(JSON.stringify(['default', 'email-attachment-index', id]), randomBytes(32));
    const rotated = intercept(pool, (client, sql, args) => {
      if (sql.includes('SELECT DISTINCT lookup_key_id') && args[1] === '') return { rows: olderKeys };
      return client.query(sql, args);
    });
    const file = await download(rotated, 'default', 'owner', outgoingId);
    assert.match(file.name, /saída/);
    assert.equal(file.bytes.toString(), marker + ' saída');
    file.bytes.fill(0);
  });

  await t.test('authenticates both levels, isolates companies and restores original files with historical keys', async () => {
    assert.deepEqual((await pool.query('SELECT ordinal FROM crm.email_attachments')).rows, []);
    await assert.rejects(platform.query('SELECT ordinal FROM crm.email_attachments'), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.email_attachments SET publication_paused=false')), { code: '42501' });
    const scoped = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.email_attachments'));
    assert.deepEqual(scoped.rows, [{ workspace_id: peer }]);
    const changed = (pattern, field, value) => intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes(pattern) && result.rows[0]) result.rows[0][field] = value;
      return result;
    });
    const never = () => assert.fail('O anexo adulterado abriu material privado.');
    await assert.rejects(repo(changed('FROM crm.email_messages m', 'attachmentState', 'matched')).withAttachment(inbound, never),
      { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(repo(changed('FROM crm.email_attachments a', 'partNumber', 2)).withAttachment(inbound, never),
      { code: 'RECORD_ENVELOPE_INVALID' });
    assert.equal(results.length, selections.length);
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_email_attachment_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(65_000) });
      console.log('PostgreSQL: anexos de e-mail prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    const historical = { getKey, getActiveKey() { assert.fail('A leitura histórica requisitou chave para gravar.'); } };
    const recovered = repo(restored, historical);
    const online = await download(restored, 'default', 'owner', outgoingId);
    assert.equal(online.bytes.toString(), marker + ' saída');
    online.bytes.fill(0);
    for (const [index, selection] of selections.entries()) {
      await withLegacyEmailAttachment(directory, manifest, selection, async ({ attachment }) => {
        const borrowed = await recovered.withAttachment(selection, file => {
          assert.deepEqual([file.id, file.messageId, file.name, file.mime, file.expectedCount, file.partOrder],
            [attachment.id, attachment.messageId, attachment.name, attachment.mime, attachment.expectedCount, attachment.partOrder]);
          assert.ok(file.bytes.equals(attachment.bytes));
          if (index === 1) assert.equal(file.bytes.length, legacyEmailAttachmentMaxBytes);
          assert.ok(file.deliveryPaused && file.publicationPaused);
          return file.bytes;
        });
        assert.ok(borrowed.every(byte => byte === 0));
      });
      assert.deepEqual(await load(selection, restored, historical),
        { ...results[index], checkpoint: { ...results[index].checkpoint, replayed: true } });
    }
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], observed);
  });
});
