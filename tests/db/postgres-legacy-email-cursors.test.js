import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { sealEmailConfiguration } from '../../src/email/vault.js';
import { createEmailCursorRepository } from '../../src/db/email/cursors.js';
import { createEmailMailboxRepository } from '../../src/db/email/mailboxes.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { planLegacyEmail, withLegacyEmailCursor } from '../../src/db/legacy/email.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { edit } from '../fixtures/legacy-calendar-fixture.js';
import { cursorOrdinal, filename, folder, legacyEmailFixture, mailboxOrdinal, marker } from '../fixtures/legacy-email-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backup = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archive = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const mismatch = { code: 'IMPORT_EMAIL_CURSOR_MISMATCH' };

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('archives exact cursor positions with authenticated mailboxes and restores them without resuming synchronization', {
  skip: !(password && backup && archive) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const database = 'crm_email_cursor_fixture';
  const connect = (db, user = 'crm_runtime', secret = password, max = 3) => new pg.Pool({ host: 'postgres-fixture', database: db, user,
    password: secret, max, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const pool = connect(database, 'crm_runtime', password, 1);
  const audit = connect(database, 'crm_backup', backup);
  const platform = connect(database, 'crm_oauth_archive', archive);
  const alternate = connect('crm_email_cursor_other_fixture');
  const restored = connect('crm_email_cursor_restore_fixture');
  t.after(() => Promise.all([pool, audit, platform, alternate, restored].map(db => db.end())));
  const source = await legacyEmailFixture(t, { finishBackfill: true, sentFolder: '$native' });
  const { directory, peerDirectory, peer, defaultMail, peerMail } = source;
  const legacyKeys = new Map([['default', directory], [peer, peerDirectory]].map(([id, path]) =>
    [id, readFileSync(join(path, 'email-vault.key'))]));
  const keyHistory = new Map();
  t.after(() => { for (const key of [...legacyKeys.values(), ...keyHistory.values()]) key.fill(0); });
  const getKey = async ({ workspaceId, purpose, keyId }) => {
    assert.ok(['default', peer].includes(workspaceId));
    assert.ok(['email-cursor', 'email-mailbox', 'email-mailbox-directory'].includes(purpose));
    // A real key catalog can use the same pool. No writer transaction may hold its only connection.
    await pool.query('SELECT 1');
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keyHistory.has(coordinate)) keyHistory.set(coordinate, randomBytes(32));
    return keyHistory.get(coordinate);
  };
  const keyProvider = { active: 'cursor-fixture-first', getKey,
    async getActiveKey(scope) { return { id: this.active, key: await getKey({ ...scope, keyId: this.active }) }; } };
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => legacyKeys.get(workspaceId) };
  const unknownFolder = `${marker}-UID-inconclusivo`;
  const incompatibleFolder = `${marker}-incompativel`;
  const invalidCursor = `https://mail-invalid.example.test/v1.0/me/messages?resume=${marker}`;
  const invalidNative = randomUUID();
  const orphan = randomUUID();
  edit(directory, filename, db => {
    db.prepare("UPDATE email_cursors SET backfill_before=130 WHERE account_id=? AND folder='INBOX'").run(defaultMail.imap.id);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(defaultMail.imap.id, unknownFolder, 'unknown', 520321, 5);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(defaultMail.native.id, incompatibleFolder, '10', 0, 0);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(orphan, folder, '10', 0, 0);
  });
  edit(peerDirectory, filename, db => {
    const config = { native: true, provider: 'microsoft', oauthAccountId: `${marker}-second-grant`, name: `${marker} alternativa`,
      email: 'mig49-private@example.test', shared: false, syncEnabled: true, createLeads: false };
    db.prepare(`INSERT INTO email_accounts SELECT ?,?,?,owner_user_id,0,?,active,verified,verified_at,last_sync_at,last_error,created_at,updated_at
      FROM email_accounts WHERE id=?`).run(invalidNative, config.name, config.email,
      sealEmailConfiguration(peer, legacyKeys.get(peer), config), peerMail.native.id);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)')
      .run(invalidNative, '$native', JSON.stringify({ nextCursor: invalidCursor, initialized: true }), 0, 0);
  });
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo chamou um provedor de e-mail.'));
  const observed = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const plan = await planLegacyEmail(directory, manifest);
  const select = (workspaceId, ordinal) => ({ workspaceId, ordinal, sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  const locate = (workspaceId, path, accountId, selectedFolder) => select(workspaceId, cursorOrdinal(path, accountId, selectedFolder));
  const active = locate('default', directory, defaultMail.imap.id, 'INBOX');
  const imapMarker = locate('default', directory, defaultMail.imap.id, '$native');
  const imapUnknown = locate('default', directory, defaultMail.imap.id, unknownFolder);
  const terminal = locate('default', directory, defaultMail.native.id, '$native');
  const native = locate(peer, peerDirectory, peerMail.native.id, '$native');
  const misplaced = locate('default', directory, defaultMail.native.id, incompatibleFolder);
  const orphaned = locate('default', directory, orphan, folder);
  const malformed = locate(peer, peerDirectory, invalidNative, '$native');
  const repo = (db = pool, keys = keyProvider) => createEmailCursorRepository({ pool: db, keyProvider: keys });
  const load = (selection, db, keys) => repo(db, keys).importCursor(directory, manifest, selection);
  const counts = async () => (await audit.query(`SELECT (SELECT count(*)::int FROM crm.email_cursors) AS cursors,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='cursores-email') AS checkpoints`)).rows[0];
  const privateValues = [marker, folder, unknownFolder, incompatibleFolder, invalidCursor, defaultMail.imap.id,
    defaultMail.native.id, peerMail.native.id, invalidNative, orphan, '3471703518', '520321', 'nextCursor'];

  await t.test('requires an archived mailbox and preserves incompatible, orphaned and invalid-provider evidence', async () => {
    assert.equal((await load(active)).status, 'awaiting_mailbox_archive');
    assert.equal((await load(orphaned)).diagnostics[0].code, 'cursor_account_unresolved');
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(pool, identity, workspaceId);
    const mailboxes = createEmailMailboxRepository({ pool, keyProvider });
    for (const [id, path, accountId] of [['default', directory, defaultMail.imap.id], ['default', directory, defaultMail.native.id],
      [peer, peerDirectory, peerMail.native.id], [peer, peerDirectory, invalidNative]]) {
      const selection = select(id, mailboxOrdinal(path, accountId));
      assert.ok((await mailboxes.importMailbox(directory, manifest, selection, legacyCustody)).checkpoint);
    }
    for (const [selection, issue] of [[misplaced, 'cursor_mailbox_kind_mismatch'], [malformed, 'cursor_provider_value_invalid']]) {
      const outcome = await load(selection);
      assert.deepEqual([outcome.status, outcome.checkpoint, outcome.diagnostics[0].code], ['requires_review', null, issue]);
      for (const value of privateValues) assert.ok(!JSON.stringify(outcome).includes(value));
    }
    assert.equal((await load(active, alternate)).status, 'awaiting_mailbox_archive');
    let checkout = 0;
    const routed = { connect: () => (++checkout <= 2 ? pool : alternate).connect() };
    await assert.rejects(load(active, routed), mismatch);
    assert.deepEqual(await counts(), { cursors: 0, checkpoints: 0 });
  });

  await t.test('rejects a different archive hash and rolls back a post-insert interruption', async () => {
    const wrongProof = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.email_cursors')) return client.query(sql, args);
      const substituted = [...args];
      substituted[11] = '00'.repeat(32);
      try { return await client.query(sql, substituted); }
      catch (error) {
        assert.equal(error.constraint, 'email_cursor_mailbox_fk');
        throw error;
      }
    });
    await assert.rejects(load(active, wrongProof), mismatch);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.email_cursors')) throw Object.assign(new Error(marker, { cause: new Error(unknownFolder) }), { detail: marker });
      return result;
    });
    await assert.rejects(load(active, interrupted), error => error.code === 'IMPORT_EMAIL_CURSOR_ARCHIVE_FAILED'
      && error.cause === undefined && error.detail === undefined && !error.message.includes(marker));
    assert.deepEqual(await counts(), { cursors: 0, checkpoints: 0 });
  });

  const selections = [active, imapMarker, imapUnknown, terminal, native];
  const results = [];
  await t.test('replays concurrent loads and preserves pending, terminal and unverified URI validity states', async () => {
    const inspected = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.email_cursors')) {
        for (const value of privateValues) {
          assert.ok(args.every(arg => Buffer.isBuffer(arg) ? !arg.includes(Buffer.from(value)) : !String(arg).includes(value)));
        }
      }
      return client.query(sql, args);
    });
    const competing = await Promise.all([load(active, inspected), load(active, inspected)]);
    assert.deepEqual(competing.map(result => result.checkpoint.replayed).sort(), [false, true]);
    results.push(competing.find(result => !result.checkpoint.replayed));
    keyProvider.active = 'cursor-fixture-second';
    for (const selection of selections.slice(1)) results.push(await load(selection, inspected));
    assert.deepEqual(results.map(result => [result.kind, result.backfill, result.status, result.mailboxLifecycle, result.mailboxOwnerState]), [
      ['imap', 'pending', 'ready', 'active', 'active'], ['imap', 'caught_up', 'ready', 'active', 'active'],
      ['imap', 'requires_review', 'requires_review', 'active', 'active'], ['native', 'caught_up', 'ready', 'archived', 'inactive'],
      ['native', 'pending', 'ready', 'active', 'active']
    ]);
    assert.ok(results.every(result => result.synchronizationPaused));
    for (const value of privateValues) assert.ok(!JSON.stringify(results).includes(value));
    assert.deepEqual(await counts(), { cursors: 5, checkpoints: 5 });
  });

  await t.test('isolates companies and authenticates both paused envelopes before restoring cursor values', async () => {
    assert.deepEqual((await pool.query('SELECT ordinal FROM crm.email_cursors')).rows, []);
    await assert.rejects(platform.query('SELECT ordinal FROM crm.email_cursors'), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.email_cursors SET synchronization_paused=false')), { code: '42501' });
    const scoped = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.email_cursors'));
    assert.deepEqual(scoped.rows, [{ workspace_id: peer }]);
    const corrupt = (table, field, value) => intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes(table) && result.rows[0]) result.rows[0][field] = value;
      return result;
    });
    const never = () => assert.fail('O cursor alterado abriu material privado.');
    await assert.rejects(repo(corrupt('FROM crm.email_cursors c', 'synchronizationPaused', false)).withCursor(active, never),
      { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(repo(corrupt('FROM crm.email_mailboxes m', 'lifecycle', 'archived')).withCursor(active, never),
      { code: 'RECORD_ENVELOPE_INVALID' });
  });

  await t.test('restores the exact cursor bytes and checkpoint under historical keys', async () => {
    assert.equal(results.length, selections.length);
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_email_cursor_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: cursores de e-mail prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    const historical = { getKey, getActiveKey() { assert.fail('O replay histórico requisitou uma chave para gravar.'); } };
    const recovered = repo(restored, historical);
    for (const [index, selection] of selections.entries()) {
      await withLegacyEmailCursor(directory, manifest, selection, async ({ cursor }) => {
        const borrowed = await recovered.withCursor(selection, reader => {
          assert.deepEqual([reader.mailboxOrdinal, reader.kind, reader.backfill, reader.bytes],
            [cursor.mailboxOrdinal, cursor.kind, cursor.backfill, cursor.bytes]);
          assert.ok(reader.synchronizationPaused);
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
