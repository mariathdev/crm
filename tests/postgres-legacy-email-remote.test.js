import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { openEmailConfiguration, sealEmailConfiguration } from '../email-vault.js';
import { createIntegrationOAuth } from '../integration-oauth.js';
import { createPlatformOAuthApps } from '../platform-oauth-apps.js';
import { emailCursorCheckpoint, emailCursorPosition } from '../storage/email-cursors.js';
import { createEmailMailboxRepository } from '../storage/email-mailboxes.js';
import { createEmailMessageRepository } from '../storage/email-messages.js';
import { applyImportBatch } from '../storage/import-batches.js';
import { importLegacyMemberships } from '../storage/import-memberships.js';
import { legacyEmailPlanSha256 } from '../storage/legacy-email.js';
import { importLegacyEmail } from '../storage/legacy-email-import.js';
import { reconcileLegacyEmailRemoteCoordinates } from '../storage/legacy-email-remote.js';
import { reconcileLegacyIdentity } from '../storage/legacy-identity.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { importLegacyOAuth } from '../storage/legacy-oauth-import.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { cursorOrdinal, filename, legacyEmailFixture, mailboxOrdinal, marker as mailMarker, messageOrdinal,
  remoteId, sharedAddress } from './legacy-email-fixture.js';
import { app } from './legacy-oauth-fixture.js';

const runtimePassword = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archivePassword = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const marker = 'MIG56_POSICAO_PRIVADA';
const asOf = Date.parse(at(4));
const generation = '3471703518';
const uid = 520321;

test('sanitizes invalid selection before consulting database and key ports', async () => {
  const options = { get workspaceId() { throw new Error(marker, { cause: new Error(marker) }); } };
  await assert.rejects(reconcileLegacyEmailRemoteCoordinates({}, null, null, options), error => {
    assert.equal(error.code, 'EMAIL_REMOTE_RECONCILIATION_FAILED');
    assert.deepEqual(error.position, { stage: 'source' });
    assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes(marker));
    return true;
  });
});

function insert(db, table, row) {
  const fields = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`).run(...Object.values(row));
}

function copyMessage(db, row, changes) {
  const id = randomUUID();
  insert(db, 'email_messages', { ...row, id, subject: marker, text: marker, message_id: null, in_reply_to: null,
    attachment_count: 0, ...changes });
  return id;
}

function copyImap(db, row, key, workspaceId, config) {
  const id = randomUUID();
  const name = `${marker}-${workspaceId}`, email = `mig56-${workspaceId}@example.test`;
  const bytes = sealEmailConfiguration(workspaceId, key, { ...config, name, email });
  insert(db, 'email_accounts', { ...row, id, name, email, encrypted: bytes });
  db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(id, 'INBOX', generation, uid, 0);
  return id;
}

async function connectSyntheticGrant(fixture, mailKeys) {
  const { directory, peerDirectory, peer, peerMail } = fixture;
  const central = join(directory, 'platform-oauth');
  const registry = createPlatformOAuthApps({ directory: central, now: () => Date.parse(at(1)) });
  const transport = async value => ({ ok: true, status: 200, data: new URL(value).pathname.endsWith('/token')
    ? { access_token: marker + '-access', refresh_token: marker + '-refresh', expires_in: 21600 }
    : { id: marker + '-profile', displayName: marker, mail: sharedAddress } });
  const service = createIntegrationOAuth({ directory: peerDirectory, workspaceId: peer, appRegistry: registry,
    now: () => Date.parse(at(1)), transport, emailService: { createNativeAccount: () => peerMail.native } });
  try {
    registry.configure('microsoft', app('mig56'));
    const actor = { id: 'owner', workspaceId: peer, permissions: ['integrations.manage', 'email.manage'] };
    const sessionId = 'fixture-browser';
    const { url } = service.start({ provider: 'microsoft', services: ['email'] }, actor, sessionId);
    const state = new URL(url).searchParams.get('state');
    const { ticket } = service.stageCallback({ provider: 'microsoft', state, code: 'fixture-code' });
    const { account } = await service.finishCallback({ ticket, actor, sessionId });
    await service.connect(account.id, { service: 'email' }, actor);
    edit(peerDirectory, filename, db => {
      const { encrypted } = db.prepare('SELECT encrypted FROM email_accounts WHERE id=?').get(peerMail.native.id);
      const plaintext = openEmailConfiguration(peer, mailKeys.get(peer), encrypted);
      try {
        const config = { ...JSON.parse(plaintext.toString('utf8')), oauthAccountId: account.id };
        db.prepare('UPDATE email_accounts SET encrypted=? WHERE id=?')
          .run(sealEmailConfiguration(peer, mailKeys.get(peer), config), peerMail.native.id);
      } finally { plaintext.fill(0); }
    });
  } finally {
    service.close();
    registry.close();
  }
  return { central, paths: [[null, central], [peer, peerDirectory]] };
}

async function fixture(t) {
  const source = await legacyEmailFixture(t);
  const { directory, peerDirectory, peer, defaultMail, peerMail } = source;
  const mailKeys = new Map([['default', directory], [peer, peerDirectory]].map(([id, path]) =>
    [id, readFileSync(join(path, 'email-vault.key'))]));
  const { paths } = await connectSyntheticGrant(source, mailKeys);
  const oauthKeys = new Map(paths.map(([id, path]) => [id, readFileSync(join(path, 'integration-oauth.key'))]));
  t.after(() => { for (const key of [...mailKeys.values(), ...oauthKeys.values()]) key.fill(0); });
  const { account, config, imapMessage } = edit(directory, filename, db => {
    const account = db.prepare('SELECT * FROM email_accounts WHERE id=?').get(defaultMail.imap.id);
    const imapMessage = db.prepare('SELECT * FROM email_messages WHERE id=?').get(defaultMail.imapReceived.id);
    const bytes = openEmailConfiguration('default', mailKeys.get('default'), account.encrypted);
    try { return { account, config: JSON.parse(bytes.toString('utf8')), imapMessage }; }
    finally { bytes.fill(0); }
  });
  const sourceFolders = Object.fromEntries(['Duplicate', 'Unknown', 'Stale', 'Generation', 'Missing', 'Case']
    .map(label => [label, `${marker}-${label}`]));
  const cases = edit(directory, filename, db => {
    const second = copyImap(db, account, mailKeys.get('default'), 'default', config);
    const setCursor = (folder, validity, lastUid = 100) => db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)')
      .run(defaultMail.imap.id, folder, validity, lastUid, 0);
    for (const [name, value] of [['Duplicate', '17'], ['Unknown', 'unknown'], ['Stale', '9'], ['Generation', '17']]) {
      setCursor(sourceFolders[name], value);
    }
    setCursor(sourceFolders.Case.toLowerCase(), '17');
    const copy = (folder, validity, uid, changes) => copyMessage(db, imapMessage, { folder, uidvalidity: validity, uid, ...changes });
    const native = db.prepare('SELECT * FROM email_messages WHERE id=?').get(defaultMail.nativeReceived.id);
    return {
      sameBoxPosition: copy('INBOX', generation, uid, { account_id: second }),
      updated: copy('INBOX', generation, uid - 1, { account_id: second, created_at: at(2) }),
      inboxAlias: copy('inbox', generation, uid - 1),
      duplicate: copy(sourceFolders.Duplicate, '17', 19),
      withheldDuplicate: copy(sourceFolders.Duplicate, '00017', 19, { status: 'unknown-source-state' }),
      knownConflict: copy(sourceFolders.Duplicate, '17', 40),
      unknownMessage: copy(sourceFolders.Duplicate, 'unknown', 40),
      unknownCursor: copy(sourceFolders.Unknown, '17', 37),
      stale: copy(sourceFolders.Stale, '8', 83),
      normalized: copy(sourceFolders.Generation, '0000000017', 61),
      beyond: copy(sourceFolders.Generation, '17', 101),
      missing: copy(sourceFolders.Missing, '17', 12), caseSensitive: copy(sourceFolders.Case, '17', 12),
      wrongNative: copyMessage(db, native, { uidvalidity: 'google:' + marker })
    };
  });
  const peerCases = edit(peerDirectory, filename, db => {
    const imap = copyImap(db, account, mailKeys.get(peer), peer, config);
    const native = db.prepare('SELECT * FROM email_messages WHERE id=?').get(peerMail.nativeReceived.id);
    const validity = 'microsoft:' + marker;
    const duplicate = copyMessage(db, native, { uidvalidity: validity });
    copyMessage(db, native, { uidvalidity: validity, uid: 2 });
    return { imap: copyMessage(db, imapMessage, { account_id: imap, lead_id: peerMail.lead.id }), duplicate };
  });
  return { ...source, mailKeys, oauthKeys, cases, peerCases, sourceFolders };
}

function keyring(t) {
  const keys = new Map();
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  };
  return { getKey, getActiveKey: scope => ({ id: 'first', key: getKey({ ...scope, keyId: 'first' }) }) };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => query(client, sql, args) };
  } };
}

test('reconciles IMAP and native coordinates against a single paused archive snapshot', {
  skip: !(runtimePassword && backupPassword && archivePassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, password) => new pg.Pool({ host: 'postgres-fixture', database, user, password, max: 1,
      connectionTimeoutMillis: 5000, statement_timeout: 15000 });
    return { pool: connect('crm_runtime', runtimePassword), auditPool: connect('crm_backup', backupPassword),
      platformPool: connect('crm_oauth_archive', archivePassword) };
  };
  const main = ports('crm_email_remote_fixture');
  const restored = ports('crm_email_remote_restore_fixture');
  t.after(() => Promise.all([...Object.values(main), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, unprovisioned, defaultMail, peerMail, mailKeys, oauthKeys, cases, peerCases, sourceFolders } =
    await fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const keyProvider = keyring(t), platformKeyProvider = keyring(t);
  const noActive = t.mock.fn(() => assert.fail('A prova consultou a chave ativa.'));
  const keys = { keyProvider: { getKey: keyProvider.getKey, getActiveKey: noActive },
    platformKeyProvider: { getKey: platformKeyProvider.getKey, getActiveKey: noActive } };
  const providers = { keyProvider, platformKeyProvider };
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => mailKeys.get(workspaceId),
    getLegacyOAuthKey: ({ workspaceId }) => oauthKeys.get(workspaceId) };
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A prova consultou um provedor.'));
  const callCounts = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const load = (workspaceId, target = main) =>
    reconcileLegacyEmailRemoteCoordinates({ ...target, ...keys }, directory, manifest, { workspaceId, asOf });
  const order = id => messageOrdinal(directory, id);
  const result = (report, id, path = directory) => report.messages.find(row => row.ordinal === messageOrdinal(path, id));
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'EMAIL_REMOTE_RECONCILIATION_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };
  let reports;

  await t.test('attests both database roles and leaves evidence pending until the cursor and grant are archived', async () => {
    for (const different of [{ auditPool: restored.auditPool }, { platformPool: restored.platformPool }]) {
      await assert.rejects(load('default', { ...main, ...different }), rejected('EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
    }
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(main.pool, identity, workspaceId);
    const base = { workspaceId: 'default', sourceManifestSha256: identity.manifestSha256,
      emailPlanSha256: legacyEmailPlanSha256(identity.manifestSha256) };
    await createEmailMailboxRepository({ ...main, keyProvider }).importMailbox(directory, manifest,
      { ...base, ordinal: mailboxOrdinal(directory, defaultMail.imap.id) }, legacyCustody);
    await createEmailMessageRepository({ ...main, keyProvider }).importMessage(directory, manifest,
      { ...base, ordinal: order(defaultMail.imapReceived.id) });
    const incomplete = await load('default', { ...main, platformPool: undefined });
    assert.equal(result(incomplete, defaultMail.imapReceived.id).code, 'remote_cursor_archive_missing');
    await importLegacyEmail({ ...main, keyProvider, legacyCustody }, directory, manifest);
    assert.equal(result(await load(peer), peerMail.nativeReceived.id, peerDirectory).code, 'native_grant_unverified');
    await importLegacyOAuth({ ...main, ...providers, legacyCustody }, directory, manifest);
  });

  await t.test('reconciles private cursors and preserves collisions, UID generation and endpoint problems', async () => {
    reports = await Promise.all(['default', peer, unprovisioned].map(workspaceId => load(workspaceId)));
    const [root, other, empty] = reports;
    assert.deepEqual(root.totals, { source: 18, archived: 16, cursors: 9, cursorsArchived: 9, corroborated: 4, pending: 12, not_applicable: 2 });
    assert.deepEqual(other.totals, { source: 4, archived: 3, cursors: 2, cursorsArchived: 2, corroborated: 2, pending: 2, not_applicable: 0 });
    assert.deepEqual(empty.messages, []);
    const sourceCursor = cursorOrdinal(directory, defaultMail.imap.id, 'INBOX');
    for (const id of [defaultMail.imapReceived.id, cases.inboxAlias]) {
      assert.deepEqual(result(root, id), { ordinal: order(id), status: 'corroborated',
        kind: 'imap', cursorOrdinal: sourceCursor, historicalEndpoint: 'unrecorded' });
    }
    assert.equal(result(root, cases.normalized).status, 'corroborated');
    assert.equal(result(root, cases.sameBoxPosition).status, 'corroborated');
    assert.equal(result(other, peerCases.imap, peerDirectory).status, 'corroborated');
    assert.equal(result(other, peerMail.nativeReceived.id, peerDirectory).kind, 'native');
    assert.equal(result(other, peerCases.duplicate, peerDirectory).code, 'remote_coordinate_ambiguous');
    assert.equal(result(root, defaultMail.nativeReceived.id).code, 'native_mailbox_archived');
    const reasons = {
      updated: 'imap_mailbox_updated_after_message', duplicate: 'remote_coordinate_ambiguous',
      withheldDuplicate: 'remote_coordinate_ambiguous', knownConflict: 'remote_coordinate_conflict_unresolved',
      unknownMessage: 'imap_message_uidvalidity_unknown', unknownCursor: 'imap_cursor_uidvalidity_unknown',
      stale: 'imap_uidvalidity_mismatch', beyond: 'imap_uid_beyond_cursor', missing: 'remote_cursor_missing',
      caseSensitive: 'remote_cursor_missing', wrongNative: 'native_provider_mismatch'
    };
    for (const [label, code] of Object.entries(reasons)) assert.equal(result(root, cases[label]).code, code, label);
    assert.ok(reports.every(report => report.synchronizationPaused && report.sendPaused && report.nativeActivationPaused));
    for (const field of [marker, mailMarker, generation, remoteId, '520321', sourceFolders.Duplicate, 'nextCursor',
      defaultMail.imap.id, peerMail.native.id, 'keyId']) assert.ok(!JSON.stringify(reports).includes(field));
  });

  await t.test('rejects substitutions in a cursor or the final OAuth snapshot', async () => {
    const pool = intercept(main.pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.email_cursors c') && result.rows[0]?.tag) result.rows[0].tag[0] ^= 1;
      return result;
    });
    await assert.rejects(load('default', { ...main, pool }), rejected('RECORD_ENVELOPE_INVALID', 'cursor'));
    let reads = 0;
    const auditPool = intercept(main.auditPool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      const proof = result.rows[0]?.workspaces;
      if (proof?.bindings && ++reads === 2) proof.bindings.installationApplications = [];
      return result;
    });
    await assert.rejects(load(peer, { ...main, auditPool }), rejected('EMAIL_REMOTE_ARCHIVE_MISMATCH', 'destination'));
    assert.equal(reads, 2);
  });

  await t.test('restores message, cursor and native proofs with historical keys', async () => {
    assert.ok(reports);
    const listener = await restored.pool.connect();
    try {
      await listener.query('LISTEN crm_test_email_remote_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: coordenadas remotas de e-mail prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const report of reports) assert.deepEqual(await load(report.workspaceId, restored), report);
    const extra = emailCursorCheckpoint(emailCursorPosition({ ...reports[0], ordinal: 999 }));
    await applyImportBatch(restored.pool, 'default', extra, () => 1);
    await assert.rejects(load('default', restored), rejected('EMAIL_REMOTE_ARCHIVE_MISMATCH', 'destination'));
    assert.equal(noActive.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], callCounts);
  });
});
