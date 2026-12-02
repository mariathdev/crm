import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { sealEmailConfiguration } from '../../src/email/vault.js';
import { createIntegrationOAuth } from '../../src/oauth/integration.js';
import { requestedScopes } from '../../src/oauth/providers.js';
import { createPlatformOAuthApps } from '../../src/oauth/platform-apps.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyNativeMailboxGrants } from '../../src/db/legacy/email-grants.js';
import { importLegacyEmail } from '../../src/db/legacy/email-import.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { planLegacyIntegrationOAuth } from '../../src/db/legacy/integration-oauth.js';
import { importLegacyOAuth } from '../../src/db/legacy/oauth-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createOAuthGrantRepository, oauthGrantCheckpoint, oauthGrantPosition } from '../../src/db/oauth/grants.js';
import { createOAuthRegistrationRepository } from '../../src/db/oauth/registrations.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { filename, legacyEmailFixture, mailboxOrdinal, marker as mailMarker, sharedAddress } from '../fixtures/legacy-email-fixture.js';
import { app, oauthEdit } from '../fixtures/legacy-oauth-fixture.js';

const runtimePassword = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archivePassword = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const marker = 'MIG53_PRIVADO';
const asOf = Date.parse(at(4));

test('sanitizes failed selection before accessing the database or key ports', async () => {
  const ports = { get pool() { assert.fail('A seleção inválida acessou o destino.'); } };
  const options = { get workspaceId() { throw new Error(marker, { cause: new Error(marker) }); } };
  for (const selection of [null, options, { workspaceId: 'default', asOf: -1 }]) {
    await assert.rejects(reconcileLegacyNativeMailboxGrants(ports, null, null, selection), error => {
      assert.equal(error.code, 'NATIVE_EMAIL_GRANT_RECONCILIATION_FAILED');
      assert.deepEqual(error.position, { stage: 'source' });
      assert.equal(error.cause, undefined);
      assert.ok(!error.message.includes(marker));
      return true;
    });
  }
});

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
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

function insertGrant(db, { workspaceId, key, id, owner = 'owner', provider = 'microsoft', email, mailboxId,
  status = 'connected', service = 'email', origin = 'legacy', expiresAt = Date.parse(at(6)), renewable = true, linkEmail = email }) {
  const value = status === 'disconnected' ? { services: [], links: {}, email }
    : { email, accessToken: marker + '-access', refreshToken: renewable ? marker + '-refresh' : null,
      expiresAt, scopes: requestedScopes(provider, [service]), services: [service], appSource: origin, appRevision: 1,
      links: mailboxId ? { email: { id: mailboxId, remoteId: linkEmail, name: marker } } : {} };
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`follow-leadz-oauth:${workspaceId}`));
  const body = Buffer.concat([nonce, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]).toString('base64');
  db.prepare('INSERT INTO integration_accounts VALUES (?,?,?,?,?,?,?,?)')
    .run(id, provider, marker + '-' + id, owner, body, status, at(2), at(2));
}

async function seedBindings(t) {
  const fixture = await legacyEmailFixture(t);
  const { directory, peerDirectory, peer, peerMail, member } = fixture;
  const central = join(directory, 'platform-oauth');
  const registry = createPlatformOAuthApps({ directory: central, now: () => Date.parse(at(1)) });
  const transport = () => assert.fail('A conciliação não solicita OAuth ao provedor.');
  const local = createIntegrationOAuth({ directory, now: () => Date.parse(at(1)), transport });
  const other = createIntegrationOAuth({ directory: peerDirectory, workspaceId: peer, appRegistry: registry, transport });
  try {
    registry.configure('microsoft', app('mig53-central'));
    local.configureApp('microsoft', app('mig53-local'));
    local.configureApp('google', app('mig53-google'));
  } finally {
    other.close();
    local.close();
    registry.close();
  }
  const mailKeys = new Map([['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'email-vault.key'))]));
  const oauthKeys = new Map([[null, central], ['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'integration-oauth.key'))]));
  t.after(() => { for (const key of [...mailKeys.values(), ...oauthKeys.values()]) key.fill(0); });
  const peerGrantId = mailMarker + '-oauth';
  const cases = {
    available: {},
    inactive: { mailboxOwner: member.id, grant: { owner: member.id } },
    ownerMismatch: { mailboxOwner: member.id },
    providerMismatch: { grant: { provider: 'google' } },
    removed: { grant: { status: 'disconnected' } },
    absent: { grantId: peerGrantId, skipGrant: true },
    competing: { extra: true },
    scopeMissing: { grant: { service: 'calendar' } },
    reverseMissing: { grant: { mailboxId: null } },
    reverseMismatch: { grant: { mailboxId: randomUUID() } },
    expired: { grant: { expiresAt: asOf, renewable: false } },
    addressMismatch: { grant: { linkEmail: 'other-mig53@example.test' } },
    reconnect: { grant: { status: 'reconnect_required' } },
    sharedGrant: { grantId: marker + '-reused' },
    sharedCompeting: { grantId: marker + '-reused', skipGrant: true }
  };
  edit(directory, filename, db => {
    const insert = db.prepare('INSERT INTO email_accounts VALUES (?,?,?,?,?,?,1,1,?,NULL,NULL,?,?)');
    for (const [label, entry] of Object.entries(cases)) {
      const id = randomUUID(), email = `${label.toLowerCase()}-mig53@example.test`;
      const grantId = entry.grantId ?? `${marker}-${label}`;
      Object.assign(entry, { id, email, grantId });
      const body = { native: true, provider: 'microsoft', oauthAccountId: grantId, email, name: marker,
        shared: false, createLeads: false, syncEnabled: true };
      insert.run(id, marker, email, entry.mailboxOwner ?? 'owner', 0, sealEmailConfiguration('default', mailKeys.get('default'), body),
        at(2), at(2), at(2));
    }
  });
  oauthEdit(directory, db => {
    const salt = { workspaceId: 'default', key: oauthKeys.get('default') };
    for (const { id: mailboxId, email, grantId, grant, extra, skipGrant } of Object.values(cases)) {
      if (!skipGrant) insertGrant(db, { ...salt, id: grantId, email, mailboxId, ...grant });
      if (extra) insertGrant(db, { ...salt, id: marker + '-competing-second', email, mailboxId });
    }
  });
  oauthEdit(peerDirectory, db => insertGrant(db, { workspaceId: peer, key: oauthKeys.get(peer), id: peerGrantId,
    email: sharedAddress, mailboxId: peerMail.native.id, origin: 'platform', expiresAt: asOf }));
  return { ...fixture, cases, mailKeys, oauthKeys };
}

test('proves native email bindings against paused OAuth archives and restores the same evidence', {
  skip: !(runtimePassword && backupPassword && archivePassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, password) => new pg.Pool({ host: 'postgres-fixture', database, user, password, max: 1,
      connectionTimeoutMillis: 5000, statement_timeout: 15000 });
    return { pool: connect('crm_runtime', runtimePassword), auditPool: connect('crm_backup', backupPassword),
      platformPool: connect('crm_oauth_archive', archivePassword) };
  };
  const main = ports('crm_native_email_grant_fixture');
  const restored = ports('crm_native_email_grant_restore_fixture');
  t.after(() => Promise.all([...Object.values(main), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, unprovisioned, member, defaultMail, peerMail, cases, mailKeys, oauthKeys } = await seedBindings(t);
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const oauthPlan = await planLegacyIntegrationOAuth(directory, manifest);
  const keyProvider = keyring(t);
  const platformKeyProvider = keyring(t);
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => mailKeys.get(workspaceId),
    getLegacyOAuthKey: ({ workspaceId }) => oauthKeys.get(workspaceId) };
  const providers = { keyProvider, platformKeyProvider };
  const noActiveKey = t.mock.fn(() => assert.fail('A leitura não solicita chave ativa.'));
  const historical = Object.fromEntries(Object.entries(providers).map(([name, provider]) =>
    [name, { getKey: provider.getKey, getActiveKey: noActiveKey }]));
  const callCounts = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo consultou um provedor.'));
  const load = (workspaceId, target = main, keys = historical) =>
    reconcileLegacyNativeMailboxGrants({ ...target, ...keys }, directory, manifest, { workspaceId, asOf });
  const order = id => mailboxOrdinal(directory, id);
  const match = (report, entry) => report.mailboxes.find(row => row.ordinal === order(entry.id));
  const baseGrant = { workspaceId: 'default', sourceManifestSha256: identity.manifestSha256, oauthPlanSha256: oauthPlan.planSha256 };
  const grantOrdinal = (id, path = directory) => oauthEdit(path, db =>
    db.prepare('SELECT id FROM integration_accounts ORDER BY id COLLATE BINARY').all().findIndex(row => row.id === id) + 1);
  const count = async () => (await main.auditPool.query(`SELECT count(*)::int AS count FROM crm.import_batches`)).rows[0].count;
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'NATIVE_EMAIL_GRANT_RECONCILIATION_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };

  await t.test('attests database and roles and withholds incomplete archive evidence', async () => {
    await assert.rejects(load(randomUUID()), rejected('NATIVE_EMAIL_GRANT_SCOPE_INVALID', 'source'));
    for (const override of [{ pool: restored.pool }, { auditPool: restored.auditPool }, { platformPool: restored.platformPool }]) {
      await assert.rejects(load('default', { ...main, ...override }), rejected('OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
    }
    await assert.rejects(load('default', { ...main, auditPool: { connect: () => main.pool.connect() } }),
      rejected('OAUTH_IMPORT_AUDIT_REQUIRED', 'destination'));
    assert.ok((await load('default')).mailboxes.every(row => row.code === 'mailbox_archive_missing'));
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(main.pool, identity, workspaceId);
    await importLegacyEmail({ ...main, ...providers, legacyCustody }, directory, manifest);
    const registrations = createOAuthRegistrationRepository({ ...main, ...providers });
    const grant = createOAuthGrantRepository({ ...main, ...providers, registrations });
    const { ordinal } = oauthPlan.workspaces.find(row => row.workspaceId === 'default').apps.find(row => row.provider === 'microsoft');
    await registrations.importRegistration(directory, manifest, { ...baseGrant, ordinal }, legacyCustody);
    const partial = await grant.importGrant(directory, manifest, { ...baseGrant, ordinal: grantOrdinal(cases.available.grantId) }, legacyCustody);
    assert.ok(partial.checkpoint);
    assert.equal(match(await load('default'), cases.available).code, 'grant_uniqueness_unverified');
    await importLegacyOAuth({ ...main, ...providers, legacyCustody }, directory, manifest);
  });

  let reports;
  await t.test('matches exact references, backlinks, owners, providers and authorized email scopes', async () => {
    const before = await count();
    reports = await Promise.all(['default', peer, unprovisioned].map(workspaceId => load(workspaceId)));
    const [first, second, empty] = reports;
    assert.deepEqual(first.totals, { mailboxes: 17, mailboxesArchived: 17, grants: 14, grantsArchived: 14 });
    assert.deepEqual(second.totals, { mailboxes: 1, mailboxesArchived: 1, grants: 1, grantsArchived: 1 });
    assert.deepEqual(empty.mailboxes, []);
    assert.deepEqual(match(first, defaultMail.imap), { ordinal: order(defaultMail.imap.id), status: 'not_applicable' });
    assert.deepEqual(match(first, defaultMail.native), { ordinal: order(defaultMail.native.id), status: 'removed', code: 'mailbox_archived' });
    assert.deepEqual(match(first, cases.available), { ordinal: order(cases.available.id), status: 'available',
      grantOrdinal: grantOrdinal(cases.available.grantId), renewalRequired: false });
    assert.deepEqual(second.mailboxes, [{ ordinal: mailboxOrdinal(peerDirectory, peerMail.native.id), status: 'available',
      grantOrdinal: 1, renewalRequired: true }]);
    const expected = [
      ['inactive', 'pending', 'grant_owner_inactive'], ['ownerMismatch', 'divergent', 'grant_owner_mismatch'],
      ['providerMismatch', 'divergent', 'grant_provider_mismatch'], ['removed', 'removed', 'grant_disconnected'],
      ['absent', 'pending', 'grant_reference_missing'], ['competing', 'ambiguous', 'grant_binding_multiple_candidates'],
      ['scopeMissing', 'pending', 'grant_email_scope_missing'], ['reverseMissing', 'pending', 'grant_reverse_binding_missing'],
      ['reverseMismatch', 'divergent', 'grant_reverse_binding_mismatch'], ['expired', 'pending', 'grant_expired_without_renewal'],
      ['addressMismatch', 'divergent', 'grant_mailbox_address_mismatch'], ['reconnect', 'pending', 'grant_reconnection_required'],
      ['sharedGrant', 'ambiguous', 'grant_binding_multiple_candidates'], ['sharedCompeting', 'ambiguous', 'grant_binding_multiple_candidates']
    ];
    for (const [name, status, code] of expected) {
      const result = match(first, cases[name]);
      assert.deepEqual([result.status, result.code], [status, code], name);
    }
    for (const report of reports) assert.ok(report.synchronizationPaused && report.sendPaused && report.nativeActivationPaused
      && report.renewalPaused && report.resourcesPaused);
    for (const value of [mailMarker, marker, member.id, sharedAddress, cases.available.id, cases.available.email,
      peerMail.native.id, cases.available.grantId, 'refreshToken', 'accessToken', 'keyId']) {
      assert.ok(!JSON.stringify(reports).includes(value));
    }
    assert.equal(await count(), before);
  });

  await t.test('rejects substituted envelopes and altered audit evidence', async () => {
    for (const [table, stage] of [['email_mailboxes m', 'mailbox'], ['oauth_grants g', 'grant']]) {
      const pool = intercept(main.pool, async (client, sql, args) => {
        const result = await client.query(sql, args);
        if (sql.includes('FROM crm.' + table) && result.rows[0]?.tag) result.rows[0].tag[0] ^= 1;
        return result;
      });
      await assert.rejects(load('default', { ...main, pool }), rejected('RECORD_ENVELOPE_INVALID', stage));
    }
    for (const [workspaceId, field] of [
      ['default', 'mailboxes'], ['default', 'workspaceApplications'], [peer, 'installationApplications'],
      ['default', 'dependencyCheckpoints'], ['default', 'actorActivity']
    ]) {
      let reads = 0;
      const auditPool = intercept(main.auditPool, async (client, sql, args) => {
        const result = await client.query(sql, args);
        const proof = result.rows[0]?.workspaces;
        if (proof?.mailboxes && ++reads === 2) {
          assert.ok(proof[field]?.length > 0);
          proof[field] = null;
        }
        return result;
      });
      await assert.rejects(load(workspaceId, { ...main, auditPool }), rejected('NATIVE_EMAIL_GRANT_ARCHIVE_MISMATCH', 'destination'));
      assert.equal(reads, 2);
    }
  });

  await t.test('reauthenticates both sides after restore with historical keys and rejects an unmatched checkpoint', async () => {
    assert.ok(reports);
    const listener = await restored.pool.connect();
    try {
      await listener.query('LISTEN crm_test_native_email_grant_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: concessões das caixas nativas prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const report of reports) assert.deepEqual(await load(report.workspaceId, restored), report);
    const extra = oauthGrantCheckpoint(oauthGrantPosition({ ...baseGrant, ordinal: 999 }));
    await applyImportBatch(restored.pool, 'default', extra, () => 1);
    await assert.rejects(load('default', restored), rejected('NATIVE_EMAIL_GRANT_ARCHIVE_MISMATCH', 'destination'));
    assert.equal(noActiveKey.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], callCounts);
  });
});
