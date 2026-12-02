import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { planLegacyIntegrationOAuth, withLegacyOAuthGrant } from '../../src/db/legacy/integration-oauth.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createOAuthGrantRepository } from '../../src/db/oauth/grants.js';
import { createOAuthRegistrationRepository } from '../../src/db/oauth/registrations.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at } from '../fixtures/legacy-calendar-fixture.js';
import { legacyOAuthFixture, marker, oauthEdit, privateEmail } from '../fixtures/legacy-oauth-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archivePassword = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const mismatch = { code: 'IMPORT_OAUTH_GRANT_MISMATCH' };
const first = 'oauth-grant-fixture-first';
const second = 'oauth-grant-fixture-second';

function keyring(isAllowed) {
  const keys = new Map();
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.ok(isAllowed(workspaceId, purpose));
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  };
  return { active: first, getKey, getActiveKey(scope) { return { id: this.active, key: getKey({ ...scope, keyId: this.active }) }; } };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('archives personal OAuth grants with verified applications and paused renewal and resources', {
  skip: !(password && backupPassword && archivePassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const database = 'crm_oauth_grant_fixture';
  const restoreDatabase = 'crm_oauth_grant_restore_fixture';
  const connect = (db, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database: db, user,
    password: secret, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const pool = connect(database);
  const platformPool = connect(database, 'crm_oauth_archive', archivePassword);
  const auditPool = connect(database, 'crm_backup', backupPassword);
  const restored = connect(restoreDatabase);
  const restoredPlatform = connect(restoreDatabase, 'crm_oauth_archive', archivePassword);
  const alternatePlatform = connect('crm_oauth_grant_alternate_fixture', 'crm_oauth_archive', archivePassword);
  t.after(() => Promise.all([pool, platformPool, auditPool, restored, restoredPlatform, alternatePlatform].map(item => item.end())));
  const { directory, central, peerDirectory, peer, otherMember, member, connected, historicalGoogle, historicalMicrosoft, removed } =
    await legacyOAuthFixture(t);
  const outsiderId = 'MIG45_CONCESSAO_FORA_DE_ESCOPO';
  const incompleteId = 'MIG45_CONCESSAO_INCOMPLETA_PRIVADA';
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo chamou um provedor OAuth.'));
  const sourceKeys = new Map([[null, central], ['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'integration-oauth.key'))]));
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sourceKeys.get(peer), nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from('follow-leadz-oauth:' + peer));
  const incomplete = Buffer.concat([nonce, cipher.update('{"appSource":"platform","appRevision":1}'), cipher.final(), cipher.getAuthTag()])
    .toString('base64');
  oauthEdit(peerDirectory, db => {
    db.prepare(`INSERT INTO integration_accounts SELECT ?, provider, provider_id, ?, encrypted, status,
      created_at, updated_at FROM integration_accounts WHERE id=?`).run(outsiderId, otherMember.id, connected.id);
    db.prepare('INSERT INTO integration_accounts VALUES (?,?,?,?,?,?,?,?)')
      .run(incompleteId, 'meta', 'MIG45_ID_EXTERNO_INCOMPLETO', 'owner', incomplete, 'connected', at(2), at(2));
  });
  const custody = { getLegacyOAuthKey: ({ workspaceId }) => sourceKeys.get(workspaceId) };
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyIntegrationOAuth(directory, manifest);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const select = (workspaceId, ordinal) => ({ workspaceId, ordinal, sourceManifestSha256: plan.manifestSha256, oauthPlanSha256: plan.planSha256 });
  const choose = (id, provider, owner) => select(id, plan.workspaces.find(item => item.workspaceId === id).accounts
    .find(item => item.provider === provider && item.owner === owner).ordinal);
  const metaRows = plan.workspaces.find(item => item.workspaceId === peer).accounts.filter(item => item.provider === 'meta' && item.owner === 'active');
  const completeMeta = metaRows.find(item => item.createdAt !== at(2));
  const incompleteMeta = metaRows.find(item => item.createdAt === at(2));
  const choices = [choose('default', 'google', 'inactive'), choose('default', 'microsoft', 'active'),
    select(peer, completeMeta.ordinal), choose(peer, 'google', 'active'), select(peer, incompleteMeta.ordinal)];
  const outside = choose(peer, 'meta', 'outside_scope');
  const keyProvider = keyring((workspaceId, purpose) => ['default', peer].includes(workspaceId) && ['oauth-registration', 'oauth-grant'].includes(purpose));
  const platformKeyProvider = keyring((workspaceId, purpose) => workspaceId === 'platform' && purpose === 'oauth-registration');
  const apps = (db = pool, centralDb = platformPool) => createOAuthRegistrationRepository({
    pool: db, platformPool: centralDb, keyProvider, platformKeyProvider
  });
  const repository = (db = pool, configurations = apps()) => createOAuthGrantRepository({ pool: db, keyProvider, registrations: configurations });
  const load = (selection, db = pool, configurations = apps()) => repository(db, configurations).importGrant(directory, manifest, selection, custody);
  const counts = async () => (await auditPool.query(`SELECT (SELECT count(*)::int FROM crm.oauth_grants) AS grants,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='concessoes-oauth') AS checkpoints`)).rows[0];
  const results = [];

  await t.test('distinguishes missing archived configuration, foreign ownership and the matching identity root', async () => {
    for (const selection of [choices[0], choices[2]]) {
      const outcome = await load(selection);
      assert.equal(outcome.status, 'awaiting_app_archive');
      assert.equal(outcome.checkpoint, null);
    }
    const unused = { connect() { assert.fail('O titular de outra empresa abriu o destino.'); } };
    assert.deepEqual(await load(outside, unused), { status: 'requires_review', ordinal: outside.ordinal, checkpoint: null,
      diagnostics: [{ code: 'account_owner_outside_scope', domain: 'accounts', ordinal: outside.ordinal }] });
    await assert.rejects(load(choices[1]), mismatch);
    for (const id of ['default', peer]) await importLegacyMemberships(pool, identity, id);
    for (const choice of [select('default', 1), select(null, 2)]) assert.equal((await apps().importRegistration(directory, manifest, choice, custody)).status, 'ready');
    const alternate = apps(pool, alternatePlatform);
    await alternate.importRegistration(directory, manifest, select(null, 2), custody);
    await assert.rejects(load(choices[2], pool, alternate), mismatch);
    const registered = apps();
    const wrongDate = { async verifyRegistration(selection) {
      const proof = await registered.verifyRegistration(selection);
      return { ...proof, updatedAt: at(3) };
    } };
    await assert.rejects(load(choices[2], pool, wrongDate), mismatch);
    assert.deepEqual(await counts(), { grants: 0, checkpoints: 0 });
  });

  await t.test('rolls back a divergent app constraint and interrupted import, then replays under competing workers', async () => {
    const wrongLink = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.oauth_grants')) return client.query(sql, args);
      const wrong = [...args];
      wrong[15] = 1; // The Meta registration is central ordinal 2 under this manifest.
      await assert.rejects(client.query(sql, wrong), { code: '23503', constraint: 'oauth_grant_platform_app_fk' });
      throw Object.assign(new Error(marker), { code: '23503' });
    });
    await assert.rejects(load(choices[2], wrongLink), mismatch);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.oauth_grants')) throw Object.assign(new Error(privateEmail, { cause: new Error(marker) }), { detail: marker });
      return result;
    });
    await assert.rejects(load(choices[0], interrupted), error => error.code === 'IMPORT_OAUTH_GRANT_ARCHIVE_FAILED'
      && error.cause === undefined && error.detail === undefined && !error.message.includes(privateEmail));
    assert.deepEqual(await counts(), { grants: 0, checkpoints: 0 });
    const inspected = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.oauth_grants')) {
        for (const value of [marker, historicalGoogle.id, historicalMicrosoft.id, member.id, connected.id, privateEmail, 'accessToken', 'refreshToken']) {
          assert.ok(args.every(arg => Buffer.isBuffer(arg) ? !arg.includes(Buffer.from(value)) : !String(arg).includes(value)));
        }
      }
      return client.query(sql, args);
    });
    const competing = await Promise.all([load(choices[0], inspected), load(choices[0], inspected)]);
    assert.deepEqual(competing.map(result => result.checkpoint.replayed).sort(), [false, true]);
    results.push(competing.find(result => !result.checkpoint.replayed));
    keyProvider.active = second;
    for (const choice of choices.slice(1)) results.push(await load(choice, inspected));
    assert.deepEqual(await counts(), { grants: 5, checkpoints: 5 });
    assert.deepEqual(results.map(item => [item.status, item.sourceStatus, item.ownerState, item.appState, item.contentState]), [
      ['requires_review', 'connected', 'inactive', 'verified', 'consistent'],
      ['requires_review', 'reconnect_required', 'active', 'revision_mismatch', 'consistent'],
      ['ready', 'connected', 'active', 'verified', 'consistent'], ['ready', 'disconnected', 'active', 'not_required', 'consistent'],
      ['requires_review', 'connected', 'active', 'verified', 'requires_review']
    ]);
    assert.ok(results.every(item => item.renewalPaused && item.resourcesPaused));
    for (const id of [historicalGoogle.id, historicalMicrosoft.id, connected.id, removed.id, outsiderId, incompleteId, otherMember.id, marker, privateEmail]) {
      assert.ok(!JSON.stringify(results).includes(id));
    }
  });

  await t.test('restricts grant visibility and rejects substitution of an authenticated pause or app', async () => {
    assert.deepEqual((await pool.query('SELECT provider FROM crm.oauth_grants')).rows, []);
    await assert.rejects(platformPool.query('SELECT provider FROM crm.oauth_grants'), { code: '42501' });
    await assert.rejects(pool.query('SELECT provider FROM crm.oauth_installation_registrations'), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.oauth_grants SET renewal_paused=false')), { code: '42501' });
    const peerRows = await withWorkspaceTransaction(pool, peer, tx =>
      tx.query('SELECT provider, platform_app_ordinal FROM crm.oauth_grants ORDER BY provider'));
    assert.deepEqual(peerRows.rows, [{ provider: 'google', platform_app_ordinal: null },
      { provider: 'meta', platform_app_ordinal: 2 }, { provider: 'meta', platform_app_ordinal: 2 }]);
    const changed = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.oauth_grants g') && result.rows[0]) result.rows[0].resourcesPaused = false;
      return result;
    });
    await assert.rejects(repository(changed).readGrant(choices[0]), { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(load(choices[0], changed), { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(repository(pool, { async verifyRegistration() { return { provider: 'google', ordinal: 2, revision: 1, configurationPaused: true }; } })
      .readGrant(choices[2]), mismatch);
    await assert.rejects(repository(pool, apps(pool, alternatePlatform)).readGrant(choices[2]), mismatch);
  });

  await t.test('restores credentials byte for byte and keeps revoked history inactive with historical keys', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_oauth_grant_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: concessões OAuth prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    const destination = apps(restored, restoredPlatform);
    for (const [index, choice] of choices.entries()) {
      await withLegacyOAuthGrant(directory, manifest, choice, custody, async ({ grant }) => {
        const recovered = await repository(restored, destination).readGrant(choice);
        assert.deepEqual([recovered.id, recovered.ownerId, recovered.providerId], [grant.id, grant.ownerId, grant.providerId]);
        assert.deepEqual(recovered.bytes, grant.bytes);
        assert.ok(recovered.renewalPaused && recovered.resourcesPaused);
        assert.equal(recovered.contentState, grant.contentState);
        if (recovered.sourceStatus === 'disconnected') {
          const raw = JSON.parse(recovered.bytes.toString());
          assert.equal(raw.accessToken, null);
          assert.equal(raw.refreshToken, null);
        }
        recovered.bytes.fill(0);
      });
      assert.deepEqual(await load(choice, restored, destination),
        { ...results[index], checkpoint: { ...results[index].checkpoint, replayed: true } });
    }
    assert.equal(network.mock.callCount(), 0);
  });
});
