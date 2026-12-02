import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createEmailMailboxRepository } from '../../src/db/email/mailboxes.js';
import { createArchivedEmailReader, createEmailMessageRepository } from '../../src/db/email/messages.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { planLegacyEmail, withLegacyEmailMessage } from '../../src/db/legacy/email.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { edit } from '../fixtures/legacy-calendar-fixture.js';
import { clientAddress, filename, legacyEmailFixture, mailbox, mailboxOrdinal, marker, messageOrdinal, rfcId } from '../fixtures/legacy-email-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backup = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archive = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const mismatch = { code: 'IMPORT_EMAIL_MESSAGE_MISMATCH' };

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('archives private mail history with exact mailbox proofs and restores it with delivery paused', {
  skip: !(password && backup && archive) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const database = 'crm_email_message_fixture';
  const connect = (db, user = 'crm_runtime', secret = password, max = 3) => new pg.Pool({ host: 'postgres-fixture', database: db, user,
    password: secret, max, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const pool = connect(database, 'crm_runtime', password, 1);
  const audit = connect(database, 'crm_backup', backup);
  const platform = connect(database, 'crm_oauth_archive', archive);
  const restored = connect('crm_email_message_restore_fixture');
  t.after(() => Promise.all([pool, audit, platform, restored].map(db => db.end())));
  const source = await legacyEmailFixture(t, { reuseLeadId: true });
  const { directory, peerDirectory, peer, member, defaultMail, peerMail } = source;
  const legacyKeys = new Map([['default', directory], [peer, peerDirectory]].map(([id, path]) =>
    [id, readFileSync(join(path, 'email-vault.key'))]));
  const keyHistory = new Map();
  t.after(() => { for (const key of [...legacyKeys.values(), ...keyHistory.values()]) key.fill(0); });
  const getKey = async ({ workspaceId, purpose, keyId }) => {
    assert.ok(['default', peer].includes(workspaceId));
    assert.ok(['email-mailbox', 'email-mailbox-directory', 'email-message'].includes(purpose));
    // Exercise a key catalog using the same pool with a single available connection.
    await pool.query('SELECT 1');
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keyHistory.has(coordinate)) keyHistory.set(coordinate, randomBytes(32));
    return keyHistory.get(coordinate);
  };
  const keyProvider = { active: 'email-history-fixture-first', getKey,
    async getActiveKey(scope) { return { id: this.active, key: await getKey({ ...scope, keyId: this.active }) }; } };
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => legacyKeys.get(workspaceId) };
  const duplicate = randomUUID();
  const oversized = randomUUID();
  const wrongProvider = randomUUID();
  const foreignAuthor = randomUUID();
  const largeMarker = 'MIG50_METADADOS_PRIVADOS';
  const fakeRemote = 'MIG50_ID_REMOTO_PRIVADO';
  edit(directory, filename, db => {
    db.prepare("UPDATE email_messages SET status='uncertain', sent_copy_status=NULL WHERE id=?").run(defaultMail.pending.id);
    db.prepare("UPDATE email_messages SET sent_copy_status='pending' WHERE id=?").run(defaultMail.outgoing.id);
    db.prepare('UPDATE email_messages SET attachment_count=5 WHERE id=?').run(defaultMail.imapReceived.id);
    db.exec('DROP INDEX email_message_uid');
    db.prepare(`INSERT INTO email_messages SELECT ?,account_id,NULL,direction,from_json,to_json,cc_json,subject,text,date,
      message_id,in_reply_to,folder,uidvalidity,uid,status,0,import_status,sent_copy_status,actor_user_id,actor_user_name,created_at
      FROM email_messages WHERE id=?`).run(duplicate, defaultMail.imapReceived.id);
    db.prepare(`INSERT INTO email_messages SELECT ?,account_id,lead_id,direction,from_json,to_json,cc_json,subject,?,date,
      ?,NULL,folder,uidvalidity,520322,status,0,'oversized',sent_copy_status,actor_user_id,actor_user_name,created_at
      FROM email_messages WHERE id=?`).run(oversized, largeMarker, `<${largeMarker}@example.test>`, defaultMail.imapReceived.id);
  });
  edit(peerDirectory, filename, db => {
    const copy = db.prepare(`INSERT INTO email_messages SELECT ?,account_id,lead_id,direction,from_json,to_json,cc_json,subject,text,date,
      message_id,in_reply_to,folder,?,1,status,0,import_status,sent_copy_status,?,actor_user_name,created_at FROM email_messages WHERE id=?`);
    copy.run(wrongProvider, `google:${fakeRemote}`, null, peerMail.nativeReceived.id);
    copy.run(foreignAuthor, `microsoft:${fakeRemote}`, member.id, peerMail.nativeReceived.id);
  });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo chamou um provedor de e-mail.'));
  const observed = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const plan = await planLegacyEmail(directory, manifest);
  const select = (workspaceId, ordinal) => ({ workspaceId, ordinal, sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  const main = id => select('default', messageOrdinal(directory, id));
  const other = id => select(peer, messageOrdinal(peerDirectory, id));
  const inbound = main(defaultMail.imapReceived.id);
  const accepted = main(defaultMail.outgoing.id);
  const uncertain = main(defaultMail.pending.id);
  const reused = main(defaultMail.reusedLink.id);
  const native = other(peerMail.nativeReceived.id);
  const repo = (db = pool, keys = keyProvider) => createEmailMessageRepository({ pool: db, keyProvider: keys });
  const load = (selection, db, keys) => repo(db, keys).importMessage(directory, manifest, selection);
  const counts = async () => (await audit.query(`SELECT (SELECT count(*)::int FROM crm.email_messages) AS messages,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='mensagens-email') AS checkpoints`)).rows[0];
  const privateValues = [marker, largeMarker, fakeRemote, rfcId, clientAddress, mailbox, defaultMail.imap.id, defaultMail.imapReceived.id,
    defaultMail.native.id, defaultMail.pending.id, peerMail.native.id, peerMail.nativeReceived.id, member.id, duplicate, oversized, '3471703518', '520321'];

  await t.test('requires the archived mailbox and withholds foreign authors and incompatible provider coordinates', async () => {
    assert.equal((await load(inbound)).status, 'awaiting_mailbox_archive');
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(pool, identity, workspaceId);
    const mailboxes = createEmailMailboxRepository({ pool, keyProvider });
    for (const [id, path, accountId] of [['default', directory, defaultMail.imap.id], ['default', directory, defaultMail.native.id],
      [peer, peerDirectory, peerMail.native.id]]) {
      const selection = select(id, mailboxOrdinal(path, accountId));
      assert.ok((await mailboxes.importMailbox(directory, manifest, selection, legacyCustody)).checkpoint);
    }
    for (const [selection, issue] of [[other(wrongProvider), 'message_mailbox_origin_mismatch'], [other(foreignAuthor), 'message_author_outside_scope']]) {
      const outcome = await load(selection);
      assert.deepEqual([outcome.status, outcome.checkpoint, outcome.diagnostics[0].code], ['requires_review', null, issue]);
      for (const value of privateValues) assert.ok(!JSON.stringify(outcome).includes(value));
    }
    assert.deepEqual(await counts(), { messages: 0, checkpoints: 0 });
  });

  await t.test('enforces the exact mailbox hash and the recorded author, rolling back a post-insert failure', async () => {
    const wrongProof = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.email_messages')) return client.query(sql, args);
      const substituted = [...args];
      substituted[11] = '00'.repeat(32);
      try { return await client.query(sql, substituted); }
      catch (error) {
        assert.equal(error.constraint, 'email_message_mailbox_fk');
        throw error;
      }
    });
    await assert.rejects(load(inbound, wrongProof), mismatch);
    let confirmations = 0;
    const inactive = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('SELECT user_id AS id, active AND user_active') && result.rows[0]?.id === member.id && ++confirmations === 3) {
        result.rows[0].active = true;
      }
      return result;
    });
    await assert.rejects(load(uncertain, inactive), mismatch);
    assert.equal(confirmations, 3);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.email_messages')) throw Object.assign(new Error(marker, { cause: new Error(clientAddress) }), { detail: marker });
      return result;
    });
    await assert.rejects(load(inbound, interrupted), error => error.code === 'IMPORT_EMAIL_MESSAGE_ARCHIVE_FAILED'
      && error.cause === undefined && error.detail === undefined && !error.message.includes(marker));
    assert.deepEqual(await counts(), { messages: 0, checkpoints: 0 });
  });

  const selections = [inbound, accepted, uncertain, reused, native, main(oversized), main(duplicate)];
  const results = [];
  await t.test('replays a competing writer and preserves states without using private SQL values', async () => {
    const inspected = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.email_messages')) {
        for (const value of privateValues) {
          assert.ok(args.every(arg => Buffer.isBuffer(arg) ? !arg.includes(Buffer.from(value)) : !String(arg).includes(value)));
        }
      }
      return client.query(sql, args);
    });
    const competing = await Promise.all([load(inbound, inspected), load(inbound, inspected)]);
    assert.deepEqual(competing.map(result => result.checkpoint.replayed).sort(), [false, true]);
    results.push(competing.find(result => !result.checkpoint.replayed));
    keyProvider.active = 'email-history-fixture-second';
    for (const selection of selections.slice(1)) results.push(await load(selection, inspected));
    assert.deepEqual(results.map(result => [result.delivery, result.sentCopy, result.origin, result.authorState, result.leadState,
      result.replyState, result.content, result.remoteState, result.attachmentCount, result.attachmentState]), [
      ['received', 'none', 'imap', 'none', 'candidate', 'none', 'ready', 'ambiguous', 1, 'requires_review'],
      ['accepted', 'pending', 'local', 'active', 'candidate', 'candidate', 'ready', 'not_applicable', 0, 'matched'],
      ['uncertain', 'none', 'local', 'inactive', 'candidate', 'none', 'ready', 'not_applicable', 0, 'matched'],
      ['accepted', 'stored', 'local', 'active', 'requires_review', 'none', 'ready', 'not_applicable', 0, 'matched'],
      ['received', 'none', 'native', 'none', 'candidate', 'none', 'ready', 'candidate', 1, 'matched'],
      ['received', 'none', 'imap', 'none', 'candidate', 'none', 'oversized', 'candidate', 0, 'matched'],
      ['received', 'none', 'imap', 'none', 'none', 'none', 'ready', 'ambiguous', 0, 'matched']
    ]);
    assert.ok(results.every(result => result.deliveryPaused));
    for (const value of privateValues) assert.ok(!JSON.stringify(results).includes(value));
    assert.deepEqual(await counts(), { messages: 7, checkpoints: 7 });
  });

  const readKeys = {
    getActiveKey() { assert.fail('A consulta histórica solicitou uma chave ativa.'); },
    getKey(scope) {
      assert.ok(['email-mailbox-directory', 'email-message'].includes(scope.purpose));
      return keyHistory.get(JSON.stringify([scope.workspaceId, scope.purpose, scope.keyId]));
    }
  };
  const archivedReader = createArchivedEmailReader(readKeys);
  const readArchived = (db, workspaceId, id, query, permissions = ['email.view'], reader = archivedReader) =>
    withWorkspaceTransaction(db, workspaceId, tx => reader.readInTransaction(tx, workspaceId, { id, permissions }, query));

  await t.test('opens unlinked mail only for the authorized mailbox and checks the cipher size before reading', async () => {
    const list = await readArchived(pool, 'default', 'owner', { direction: 'in' });
    assert.equal(list.archiveOnly, true);
    assert.deepEqual(list.messages.map(message => message.id), [duplicate]);
    assert.equal(list.messages[0].text, undefined);
    assert.equal((await readArchived(pool, 'default', 'owner', { search: list.messages[0].subject })).total, 1);
    assert.equal((await readArchived(pool, 'default', 'owner', { direction: 'out' })).total, 0);
    const read = await readArchived(pool, 'default', 'owner', { id: duplicate });
    assert.equal(read.message.id, duplicate);
    assert.equal(read.message.leadId, null);
    assert.equal(read.message.accountId, defaultMail.imap.id);
    assert.ok(read.message.text);
    assert.equal(read.message.uidValidity, undefined);
    assert.equal(read.message.folder, undefined);
    assert.equal(await readArchived(pool, 'default', 'owner', { id: defaultMail.imapReceived.id }), null);
    assert.equal(await readArchived(pool, 'default', member.id, { id: duplicate }), null);
    assert.equal(await readArchived(pool, peer, 'owner', { id: duplicate }), null);
    await assert.rejects(readArchived(pool, 'default', 'owner', {}, ['leads.view']), { status: 403 });
    await assert.rejects(readArchived(pool, 'default', 'owner', {}, ['email.view'], createArchivedEmailReader(readKeys, { maximumBytes: 0 })),
      { status: 409, code: 'EMAIL_ARCHIVE_LIMIT' });
  });

  await t.test('isolates workspaces, authenticates delivery state and restores exact private bytes', async () => {
    assert.deepEqual((await pool.query('SELECT ordinal FROM crm.email_messages')).rows, []);
    await assert.rejects(platform.query('SELECT ordinal FROM crm.email_messages'), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.email_messages SET delivery_paused=false')), { code: '42501' });
    const scoped = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.email_messages'));
    assert.deepEqual(scoped.rows, [{ workspace_id: peer }]);
    const tampered = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.email_messages m') && result.rows[0]) result.rows[0].deliveryPaused = false;
      return result;
    });
    const never = () => assert.fail('A mensagem adulterada abriu material privado.');
    await assert.rejects(repo(tampered).withMessage(inbound, never), { code: 'RECORD_ENVELOPE_INVALID' });
    assert.equal(results.length, selections.length);
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_email_message_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: mensagens de e-mail prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    const historical = { getKey, getActiveKey() { assert.fail('A leitura histórica requisitou uma chave para gravar.'); } };
    const recovered = repo(restored, historical);
    assert.deepEqual(await readArchived(restored, 'default', 'owner'), await readArchived(pool, 'default', 'owner'));
    for (const [index, selection] of selections.entries()) {
      await withLegacyEmailMessage(directory, manifest, selection, async ({ message }) => {
        const borrowed = await recovered.withMessage(selection, reader => {
          assert.deepEqual([reader.mailboxOrdinal, reader.delivery, reader.authorState, reader.bytes],
            [message.mailboxOrdinal, message.delivery, message.authorState, message.bytes]);
          assert.ok(reader.deliveryPaused);
          return reader.bytes;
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
