import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createEmailMailboxRepository } from '../../src/db/email/mailboxes.js';
import { createEmailMailboxDirectory } from '../../src/db/email/mailbox-directory.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { planLegacyEmail, withLegacyEmailMailbox } from '../../src/db/legacy/email.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { legacyEmailFixture, mailbox, mailboxOrdinal, marker, sharedAddress } from '../fixtures/legacy-email-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backup = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archive = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const mismatch = { code: 'IMPORT_EMAIL_MAILBOX_MISMATCH' };

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('archives mailbox configuration and historical custody by workspace and restores it with historical keys', {
  skip: !(password && backup && archive) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const database = 'crm_email_mailbox_fixture';
  const restoreDatabase = 'crm_email_mailbox_restore_fixture';
  const connect = (db, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database: db, user,
    password: secret, max: 3, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const pool = connect(database);
  const audit = connect(database, 'crm_backup', backup);
  const platform = connect(database, 'crm_oauth_archive', archive);
  const restored = connect(restoreDatabase);
  t.after(() => Promise.all([pool, audit, platform, restored].map(item => item.end())));
  const source = await legacyEmailFixture(t, { archiveCustom: true });
  const { directory, peerDirectory, peer, member, defaultMail, peerMail } = source;
  const keyHistory = new Map();
  const first = 'mailbox-fixture-first';
  const second = 'mailbox-fixture-second';
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.ok(['default', peer].includes(workspaceId));
    assert.ok(['email-mailbox', 'email-mailbox-directory'].includes(purpose));
    const id = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keyHistory.has(id)) keyHistory.set(id, randomBytes(32));
    return keyHistory.get(id);
  };
  const keyProvider = { active: first, getKey, getActiveKey(scope) { return { id: this.active, key: getKey({ ...scope, keyId: this.active }) }; } };
  const legacyKeys = new Map([['default', directory], [peer, peerDirectory]].map(([id, path]) =>
    [id, readFileSync(join(path, 'email-vault.key'))]));
  t.after(() => { for (const key of [...legacyKeys.values(), ...keyHistory.values()]) key.fill(0); });
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => legacyKeys.get(workspaceId) };
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo chamou um provedor de e-mail.'));
  const observed = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const plan = await planLegacyEmail(directory, manifest);
  const select = (workspaceId, path, id) => ({ workspaceId, ordinal: mailboxOrdinal(path, id),
    sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  const active = select('default', directory, defaultMail.imap.id);
  const revoked = select('default', directory, defaultMail.native.id);
  const disconnected = select('default', directory, defaultMail.archived.id);
  const native = select(peer, peerDirectory, peerMail.native.id);
  const repo = (db = pool, keys = keyProvider) => createEmailMailboxRepository({ pool: db, keyProvider: keys });
  const load = (selection, db = pool, keys = keyProvider, custody = legacyCustody) =>
    repo(db, keys).importMailbox(directory, manifest, selection, custody);
  const counts = async () => (await audit.query(`SELECT (SELECT count(*)::int FROM crm.email_mailboxes) AS mailboxes,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='caixas-email') AS checkpoints`)).rows[0];
  const privateValues = [marker, mailbox, sharedAddress, defaultMail.imap.id, defaultMail.native.id, defaultMail.archived.id,
    peerMail.native.id, member.id, 'lastError', 'oauthAccountId', 'accessToken', 'password'];

  await t.test('requires the same identity and rolls back the envelope and checkpoint together', async () => {
    await assert.rejects(load(active), mismatch);
    assert.equal((await load(active, pool, keyProvider, {})).status, 'awaiting_custody');
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(pool, identity, workspaceId);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.email_mailboxes')) throw Object.assign(new Error(marker, { cause: new Error(mailbox) }), { detail: marker });
      return result;
    });
    await assert.rejects(load(active, interrupted), error => error.code === 'IMPORT_EMAIL_MAILBOX_ARCHIVE_FAILED'
      && error.cause === undefined && error.detail === undefined && !error.message.includes(marker));
    const unpaused = intercept(pool, (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.email_mailboxes')) return client.query(sql, args);
      const changed = [...args];
      changed[12] = false;
      return client.query(sql, changed);
    });
    await assert.rejects(load(active, unpaused), mismatch);
    const directoryInterrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.email_mailbox_directory')) throw new Error('Interrupção sintética do cadastro.');
      return result;
    });
    await assert.rejects(load(active, directoryInterrupted), { code: 'IMPORT_EMAIL_MAILBOX_ARCHIVE_FAILED' });
    const withoutDirectoryReadKey = {
      getActiveKey: scope => keyProvider.getActiveKey(scope),
      getKey(scope) {
        if (scope.purpose === 'email-mailbox-directory') return null;
        return getKey(scope);
      }
    };
    await assert.rejects(load(active, pool, withoutDirectoryReadKey), { code: 'RECORD_KEY_UNAVAILABLE' });
    assert.deepEqual(await counts(), { mailboxes: 0, checkpoints: 0 });
    assert.equal((await audit.query('SELECT count(*) FROM crm.email_mailbox_directory')).rows[0].count, '0');
  });

  const selections = [active, revoked, disconnected, native];
  const results = [];
  await t.test('replays one concurrent writer, preserves archived states and leaves native references unverified', async () => {
    const inspected = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.email_mailboxes')) {
        for (const value of privateValues) {
          assert.ok(args.every(arg => Buffer.isBuffer(arg) ? !arg.includes(Buffer.from(value)) : !String(arg).includes(value)));
        }
      }
      return client.query(sql, args);
    });
    const competing = await Promise.all([load(active, inspected), load(active, inspected)]);
    assert.deepEqual(competing.map(result => result.checkpoint.replayed).sort(), [false, true]);
    results.push(competing.find(result => !result.checkpoint.replayed));
    keyProvider.active = second;
    const withoutDirectory = intercept(pool, (client, sql, args) =>
      sql.includes('INSERT INTO crm.email_mailbox_directory') ? { rowCount: 1 } : client.query(sql, args));
    for (const selection of selections.slice(1)) {
      results.push(await load(selection, selection === disconnected ? withoutDirectory : inspected));
    }
    assert.deepEqual(results.map(result => [result.status, result.visibility, result.lifecycle, result.ownerState, result.connectionKind, result.nativeGrant]), [
      ['ready', 'private', 'active', 'active', 'imap_smtp', 'none'],
      ['requires_review', 'shared', 'archived', 'inactive', 'native', 'removed'],
      ['ready', 'private', 'archived', 'active', 'imap_smtp', 'none'],
      ['requires_review', 'shared', 'active', 'active', 'native', 'awaiting_verification']
    ]);
    assert.ok(results.every(result => result.synchronizationPaused && result.sendPaused && result.nativeActivationPaused));
    for (const value of privateValues) assert.ok(!JSON.stringify(results).includes(value));
    assert.deepEqual(await counts(), { mailboxes: 4, checkpoints: 4 });
    assert.deepEqual((await audit.query('SELECT count(*)::int AS count FROM crm.email_mailboxes GROUP BY key_id ORDER BY count')).rows,
      [{ count: 1 }, { count: 3 }]);
  });

  await t.test('denies cross-workspace and platform access and rejects archived metadata tampering', async () => {
    assert.deepEqual((await pool.query('SELECT ordinal FROM crm.email_mailboxes')).rows, []);
    await assert.rejects(platform.query('SELECT ordinal FROM crm.email_mailboxes'), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.email_mailboxes SET send_paused=false')), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('DELETE FROM crm.email_mailboxes')), { code: '42501' });
    const scoped = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.email_mailboxes'));
    assert.deepEqual(scoped.rows, [{ workspace_id: peer }]);
    const changed = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.email_mailboxes m') && result.rows[0]) result.rows[0].visibility = 'shared';
      return result;
    });
    const never = () => assert.fail('O arquivo alterado abriu material privado.');
    await assert.rejects(repo(changed).withMailbox(active, never), { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(load(active, changed), { code: 'RECORD_ENVELOPE_INVALID' });
  });

  const directoryKeys = {
    getActiveKey() { assert.fail('O cadastro das caixas é somente leitura.'); },
    getKey(scope) {
      assert.equal(scope.purpose, 'email-mailbox-directory');
      return getKey(scope);
    }
  };
  await t.test('reauthenticates the winning envelope when two writers backfill the same historical mailbox', async () => {
    assert.equal((await audit.query('SELECT count(*) FROM crm.email_mailbox_directory')).rows[0].count, '3');
    let writes = 0;
    let release;
    const bothWriting = new Promise(resolve => { release = resolve; });
    const concurrent = intercept(pool, async (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.email_mailbox_directory')) {
        writes += 1;
        if (writes === 2) release();
        await bothWriting;
      }
      return client.query(sql, args);
    });
    const replayed = await Promise.all([load(disconnected, concurrent), load(disconnected, concurrent)]);
    assert.equal(writes, 2);
    assert.ok(replayed.every(result => result.checkpoint.replayed));
  });
  const directoryReader = createEmailMailboxDirectory(directoryKeys);
  const list = (db, workspaceId, id, options) => withWorkspaceTransaction(db, workspaceId, tx =>
    directoryReader.listInTransaction(tx, workspaceId, { id, permissions: ['email.view'] }, options));

  await t.test('reads only the encrypted directory and scopes private and shared mailboxes', async () => {
    assert.deepEqual((await pool.query('SELECT mailbox_batch_id FROM crm.email_mailbox_directory')).rows, []);
    const own = await list(pool, 'default', 'owner');
    assert.deepEqual(own.map(entry => entry.id), [defaultMail.imap.id]);
    assert.equal(own[0].email, mailbox);
    assert.equal(own[0].verified, false);
    assert.equal(own[0].syncEnabled, false);
    assert.deepEqual(await list(pool, 'default', member.id), []);
    assert.deepEqual(await list(pool, 'default', member.id, { accountId: defaultMail.archived.id }), []);
    assert.deepEqual((await list(pool, 'default', 'owner', { accountId: defaultMail.archived.id })).map(entry => entry.active), [false]);
    const shared = await list(pool, peer, member.id);
    assert.deepEqual(shared.map(entry => entry.id), [peerMail.native.id]);
    for (const name of ['imap', 'smtp', 'oauthAccountId', 'accessToken', 'password', 'lastError']) {
      assert.ok(!JSON.stringify([...own, ...shared]).includes(name));
    }
  });

  await t.test('reopens exact bytes and source metadata after backup without requiring the current write key', async () => {
    assert.equal(results.length, selections.length);
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_email_mailbox_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: caixas de e-mail prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    const historical = { getKey, getActiveKey() { assert.fail('A leitura histórica requisitou uma chave para gravar.'); } };
    const recovered = repo(restored, historical);
    assert.deepEqual(await list(restored, 'default', 'owner'), await list(pool, 'default', 'owner'));
    assert.deepEqual(await list(restored, peer, member.id), await list(pool, peer, member.id));
    for (const [index, selection] of selections.entries()) {
      await withLegacyEmailMailbox(directory, manifest, selection, legacyCustody, async ({ mailbox: original }) => {
        const borrowed = await recovered.withMailbox(selection, async entry => {
          assert.deepEqual([entry.id, entry.ownerId, entry.source, entry.bytes], [original.id, original.ownerId, original.source, original.bytes]);
          assert.ok(entry.synchronizationPaused && entry.sendPaused && entry.nativeActivationPaused);
          const config = JSON.parse(entry.bytes.toString());
          if (entry.nativeGrant === 'awaiting_verification') assert.equal(config.oauthAccountId, `${marker}-oauth`);
          if (entry.lifecycle === 'archived' && entry.connectionKind === 'imap_smtp') {
            for (const protocol of [config.imap, config.smtp]) assert.deepEqual([protocol.password, protocol.accessToken], ['', '']);
          }
          return entry.bytes;
        });
        assert.ok(borrowed.every(byte => byte === 0));
      });
      assert.deepEqual(await load(selection, restored, historical),
        { ...results[index], checkpoint: { ...results[index].checkpoint, replayed: true } });
    }
    assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], observed);
    assert.equal(network.mock.callCount(), 0);
  });
});
