import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { emailAttachmentCheckpoint, emailAttachmentPosition } from '../../src/db/email/attachments.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { prepareLegacyEmailImport, withPreparedLegacyEmail } from '../../src/db/legacy/email.js';
import { importLegacyEmail } from '../../src/db/legacy/email-import.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { edit } from '../fixtures/legacy-calendar-fixture.js';
import { attachmentOrdinal, attachmentsFor, clientAddress, filename, folder, legacyEmailFixture, mailboxOrdinal,
  marker, messageOrdinal, remoteId, rfcId } from '../fixtures/legacy-email-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('bounds the prepared mail reader to its accepted workspace, ordinal and callback lifetime', async t => {
  const { directory, defaultMail, peer } = await legacyEmailFixture(t);
  const key = readFileSync(join(directory, 'email-vault.key'));
  t.after(() => key.fill(0));
  const prepared = await prepareLegacyEmailImport(directory, await inventoryLegacyCopy(directory));
  const { manifestSha256: sourceManifestSha256, emailPlanSha256 } = prepared.plan;
  const selection = { workspaceId: 'default', sourceManifestSha256, emailPlanSha256,
    ordinal: mailboxOrdinal(directory, defaultMail.imap.id) };
  const getLegacyEmailKey = t.mock.fn(() => key);
  let firstToken, expired, pending, borrowed;
  await prepared.authorize({ getLegacyEmailKey }, async open => {
    expired = open;
    await open('default', async token => {
      firstToken = token;
      for (const invalid of [{ ...selection, workspaceId: peer }, { ...selection, ordinal: 999 }]) {
        await assert.rejects(withPreparedLegacyEmail(token, 'mailbox', invalid, () => assert.fail()), { code: 'LEGACY_EMAIL_INVALID' });
      }
      await withPreparedLegacyEmail(token, 'mailbox', selection, async ({ mailbox }) => {
        assert.equal(mailbox.id, defaultMail.imap.id);
        borrowed = mailbox.bytes;
        await assert.rejects(withPreparedLegacyEmail(token, 'mailbox', selection, () => assert.fail()), { code: 'LEGACY_EMAIL_INVALID' });
      });
      assert.ok(borrowed.every(byte => byte === 0));
    });
    await assert.rejects(withPreparedLegacyEmail(firstToken, 'mailbox', selection, () => assert.fail()), { code: 'LEGACY_EMAIL_INVALID' });
    await open('default', token => withPreparedLegacyEmail(token, 'mailbox', selection, ({ mailbox }) => assert.equal(mailbox.id, defaultMail.imap.id)));
  });
  assert.equal(getLegacyEmailKey.mock.callCount(), 1);
  await assert.rejects(expired('default', () => assert.fail()), { code: 'LEGACY_EMAIL_INVALID' });
  let provide;
  const deferredKey = new Promise(resolve => { provide = resolve; });
  await prepared.authorize({ getLegacyEmailKey: () => deferredKey }, open => open('default', token => {
    pending = assert.rejects(withPreparedLegacyEmail(token, 'mailbox', selection, () => assert.fail()), { code: 'LEGACY_EMAIL_INVALID' });
  }));
  provide(key);
  await pending;
  const incorrect = Buffer.alloc(32);
  await prepared.authorize({ getLegacyEmailKey: () => incorrect }, open => open('default', token => {
    pending = assert.rejects(withPreparedLegacyEmail(token, 'mailbox', selection, () => assert.fail()), { code: 'LEGACY_EMAIL_INVALID' });
  }));
  await pending;
  assert.ok(key.some(byte => byte !== 0));
});

test('coordinates the paused email archive across workspaces and reauthenticates the restored batches', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user, secret, max) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const ports = database => ({
    pool: connect(database, 'crm_runtime', password, 1),
    auditPool: connect(database, 'crm_backup', backupPassword, 2)
  });
  const live = ports('crm_email_import_fixture');
  const restored = ports('crm_email_import_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, absent, unprovisioned, member, defaultMail, peerMail } =
    await legacyEmailFixture(t, { finishBackfill: true, attachOutgoing: true });
  const providerCallCounts = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo chamou um provedor de e-mail.'));
  const [brokenAttachment] = attachmentsFor(directory, defaultMail.outgoing.id);
  edit(directory, filename, db => {
    db.prepare('UPDATE email_attachments SET name=? WHERE id=?').run('../MIG52_NOME_PRIVADO.txt', brokenAttachment);
    db.prepare('UPDATE email_messages SET attachment_count=9 WHERE id=?').run(defaultMail.nativeReceived.id);
  });
  const brokenOrdinal = attachmentOrdinal(directory, brokenAttachment);
  const fewerParts = messageOrdinal(directory, defaultMail.outgoing.id);
  const badDeclared = messageOrdinal(directory, defaultMail.nativeReceived.id);
  const sourceKeys = new Map([['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'email-vault.key'))]));
  const history = new Map();
  t.after(() => { for (const key of [...sourceKeys.values(), ...history.values()]) key.fill(0); });
  const getKey = async ({ workspaceId, purpose, keyId }) => {
    assert.ok(['default', peer].includes(workspaceId));
    assert.match(purpose, /^email-(mailbox|mailbox-directory|cursor|message|attachment|attachment-directory|attachment-index)$/);
    await live.pool.query('SELECT 1');
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!history.has(coordinate)) history.set(coordinate, randomBytes(32));
    return history.get(coordinate);
  };
  const keyProvider = { active: 'mig52-test-first', getKey,
    async getActiveKey(scope) { return { id: this.active, key: await getKey({ ...scope, keyId: this.active }) }; } };
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => sourceKeys.get(workspaceId) };
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const load = override => importLegacyEmail({ ...live, keyProvider, legacyCustody, ...override }, directory, manifest);
  const counts = async ({ auditPool } = live) => (await auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.email_mailboxes) AS mailbox, (SELECT count(*)::int FROM crm.email_cursors) AS cursor,
    (SELECT count(*)::int FROM crm.email_messages) AS message, (SELECT count(*)::int FROM crm.email_attachments) AS attachment,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain IN ('caixas-email','cursores-email','mensagens-email','anexos-email'))
      AS checkpoints`)).rows[0];
  const workspace = (report, workspaceId) => report.workspaces.find(scope => scope.workspaceId === workspaceId);
  const replayed = report => report.workspaces.reduce((count, scope) => count + scope.replayed, 0);
  const rejected = (reason, position) => error => {
    assert.equal(error.code, 'LEGACY_EMAIL_IMPORT_FAILED');
    assert.equal(error.reason, reason);
    if (position) assert.deepEqual(error.position, position);
    assert.equal(error.cause, undefined);
    assert.equal(error.detail, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };

  await t.test('rejects a foreign database, wrong roles, incomplete identity and unusable keys before any email write', async () => {
    const unused = t.mock.fn(() => { throw new Error(marker); });
    for (const override of [{ auditPool: restored.auditPool }, { pool: restored.pool }]) {
      await assert.rejects(load({ ...override, legacyCustody: { getLegacyEmailKey: unused } }),
        rejected('EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH', { stage: 'destination' }));
    }
    await assert.rejects(load({ auditPool: { connect: () => live.pool.connect() } }),
      rejected('EMAIL_IMPORT_AUDIT_REQUIRED', { stage: 'destination' }));
    await assert.rejects(load({ pool: { connect: () => live.auditPool.connect() } }),
      rejected('EMAIL_IMPORT_WRITER_REQUIRED', { stage: 'destination' }));
    assert.equal(unused.mock.callCount(), 0);
    await importLegacyMemberships(live.pool, identity, 'default');
    await assert.rejects(load(), rejected('EMAIL_IMPORT_IDENTITY_MISMATCH', { workspaceId: peer, stage: 'identity' }));
    await importLegacyMemberships(live.pool, identity, peer);
    await assert.rejects(load({ legacyCustody: { getLegacyEmailKey: () => sourceKeys.get('default') } }),
      rejected('LEGACY_EMAIL_AUTHENTICATION_FAILED', { workspaceId: peer, stage: 'mailbox', ordinal: 1 }));
    const unavailable = { getKey, getActiveKey: scope => scope.workspaceId !== peer && keyProvider.getActiveKey(scope) };
    await assert.rejects(load({ keyProvider: unavailable }),
      rejected('RECORD_KEY_UNAVAILABLE', { workspaceId: peer, stage: 'encryption', kind: 'mailbox' }));
    let checkout = 0;
    await assert.rejects(load({ pool: { connect: () => (++checkout === 1 ? live.pool : restored.pool).connect() } }),
      rejected('EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH', { workspaceId: 'default', stage: 'identity' }));
    let disconnect;
    const auditPool = { async connect() {
      const client = await live.auditPool.connect();
      const events = new EventEmitter();
      let released = false;
      disconnect = () => {
        released = true;
        client.release(true);
        events.emit('error', new Error(marker));
      };
      return Object.assign(events, { query: (sql, args) => client.query(sql, args),
        release: discard => { if (!released) client.release(discard); } });
    } };
    const pool = intercept(live.pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.email_mailboxes')) disconnect();
      return result;
    });
    await assert.rejects(load({ auditPool, pool }),
      rejected('EMAIL_IMPORT_AUDIT_SESSION_LOST', { workspaceId: 'default', stage: 'mailbox', ordinal: 1 }));
    const empty = { mailbox: 0, cursor: 0, message: 0, attachment: 0, checkpoints: 0 };
    assert.deepEqual(await counts(), empty);
    assert.deepEqual(await counts(restored), empty);
  });

  await t.test('archives the accessible workspace and reports custody and attachment gaps using technical coordinates', async () => {
    const getLegacyEmailKey = t.mock.fn(({ workspaceId }) => workspaceId === 'default' ? sourceKeys.get(workspaceId) : null);
    const report = await load({ legacyCustody: { getLegacyEmailKey } });
    assert.deepEqual(getLegacyEmailKey.mock.calls.map(call => call.arguments[0].workspaceId), ['default', peer]);
    assert.equal(replayed(report), 0);
    const main = workspace(report, 'default');
    assert.deepEqual(main.sourceTotals, { mailbox: 2, cursor: 3, message: 4, attachment: 3 });
    assert.deepEqual(main.totals, { mailbox: 2, cursor: 3, message: 4, attachment: 2, checkpoints: 11 });
    assert.deepEqual(main.pending, [{ kind: 'attachment', ordinal: brokenOrdinal, status: 'requires_review' }]);
    assert.deepEqual(main.attachmentGaps.sort((a, b) => a.declared - b.declared), [
      { messageOrdinal: fewerParts, declared: 1, observed: 1, archived: 0, countState: 'matched' },
      { messageOrdinal: badDeclared, declared: 9, observed: 1, archived: 1, countState: 'requires_review' }
    ]);
    assert.equal(workspace(report, absent).status, 'absent');
    assert.equal(workspace(report, unprovisioned).status, 'unprovisioned');
    assert.deepEqual(workspace(report, peer).pending, [
      { kind: 'mailbox', ordinal: 1, status: 'awaiting_custody' },
      { kind: 'cursor', ordinal: 1, status: 'awaiting_mailbox_archive' },
      { kind: 'message', ordinal: 1, status: 'awaiting_mailbox_archive' },
      { kind: 'attachment', ordinal: 1, status: 'awaiting_message_archive' }
    ]);
    assert.deepEqual(await counts(), main.totals);
  });

  let report;
  await t.test('authenticates existing envelopes before adding new batches and resumes an interrupted writer concurrently', async () => {
    const corrupt = intercept(live.pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.email_attachments a') && result.rows[0]?.tag) result.rows[0].tag[0] ^= 1;
      return result;
    });
    await assert.rejects(load({ pool: corrupt }), rejected('RECORD_ENVELOPE_INVALID'));
    assert.equal((await counts()).checkpoints, 11);
    const interrupted = intercept(live.pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.email_messages')) throw Object.assign(new Error(marker), { detail: clientAddress });
      return result;
    });
    await assert.rejects(load({ pool: interrupted }),
      rejected('IMPORT_EMAIL_MESSAGE_ARCHIVE_FAILED', { workspaceId: peer, stage: 'message', ordinal: 1 }));
    assert.deepEqual(await counts(), { mailbox: 3, cursor: 4, message: 4, attachment: 2, checkpoints: 13 });
    keyProvider.active = 'second';
    const competing = await Promise.all([load(), load()]);
    assert.deepEqual(competing.map(replayed).sort((a, b) => a - b), [13, 15]);
    [report] = competing;
    assert.deepEqual(await counts(), { mailbox: 3, cursor: 4, message: 5, attachment: 3, checkpoints: 15 });
    assert.ok(report.synchronizationPaused && report.sendPaused && report.nativeActivationPaused && report.deliveryPaused && report.publicationPaused);
    assert.deepEqual(workspace(report, peer).pending, []);
    assert.ok(workspace(report, peer).diagnostics.some(({ code }) => code === 'account_native_grant_unverified'));
    for (const value of [marker, folder, remoteId, rfcId, clientAddress, member.id, peerMail.native.id, brokenAttachment, 'mig52-test-first']) {
      assert.ok(!JSON.stringify(report).includes(value));
    }
  });

  await t.test('reauthenticates every restored checkpoint and rejects an extra checkpoint', async () => {
    assert.ok(report);
    const listener = await restored.pool.connect();
    try {
      await listener.query('LISTEN crm_test_email_import_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: arquivo de e-mail coordenado pronto para exportação.');
      await ready;
    } finally { listener.release(); }
    assert.equal((await restored.auditPool.query('SELECT count(*) FROM crm.email_mailbox_directory')).rows[0].count, '0');
    assert.equal((await restored.auditPool.query('SELECT count(*) FROM crm.email_attachment_directory')).rows[0].count, '0');
    const replay = await load(restored);
    assert.equal((await restored.auditPool.query('SELECT count(*) FROM crm.email_mailbox_directory')).rows[0].count, '3');
    assert.equal((await restored.auditPool.query('SELECT count(*) FROM crm.email_attachment_directory')).rows[0].count, '3');
    assert.equal(replayed(replay), 15);
    const reconciled = ({ workspaces }) => workspaces.map(({ replayed: _replayed, ...scope }) => scope);
    assert.deepEqual(reconciled(replay), reconciled(report));
    const extra = emailAttachmentPosition({ workspaceId: peer, sourceManifestSha256: report.manifestSha256,
      emailPlanSha256: report.emailPlanSha256, ordinal: 999 });
    await applyImportBatch(restored.pool, peer, emailAttachmentCheckpoint(extra), () => 1);
    await assert.rejects(load(restored), rejected('EMAIL_IMPORT_DESTINATION_MISMATCH', { workspaceId: peer, stage: 'preflight' }));
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], providerCallCounts);
  });
});
