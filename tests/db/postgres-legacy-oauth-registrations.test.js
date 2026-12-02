import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createIntegrationOAuth } from '../../src/oauth/integration.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { planLegacyIntegrationOAuth, withLegacyOAuthRegistration } from '../../src/db/legacy/integration-oauth.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createOAuthRegistrationRepository } from '../../src/db/oauth/registrations.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { app, legacyOAuthFixture, marker, oauthEdit, privateUrl } from '../fixtures/legacy-oauth-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archivePassword = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;
const mismatch = { code: 'IMPORT_OAUTH_REGISTRATION_MISMATCH' };
const first = 'oauth-fixture-first';
const second = 'oauth-fixture-second';

function keysFor(scopeMatches) {
  const keys = new Map();
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.ok(scopeMatches(workspaceId) && purpose === 'oauth-registration');
    const coordinate = JSON.stringify([workspaceId, keyId]);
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

test('archives OAuth registrations with independent installation and workspace roles and keys', {
  skip: !(password && backupPassword && archivePassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const database = 'crm_oauth_registration_fixture';
  const restoreDatabase = 'crm_oauth_registration_restore_fixture';
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user,
    password: secret, max: 4, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const pool = connect(database);
  const platformPool = connect(database, 'crm_oauth_archive', archivePassword);
  const auditPool = connect(database, 'crm_backup', backupPassword);
  const restored = connect(restoreDatabase);
  const restoredPlatform = connect(restoreDatabase, 'crm_oauth_archive', archivePassword);
  t.after(() => Promise.all([pool, platformPool, auditPool, restored, restoredPlatform].map(item => item.end())));
  const { directory, central, peerDirectory, peer, absent, unprovisioned } = await legacyOAuthFixture(t);
  const peerOAuth = createIntegrationOAuth({ directory: peerDirectory, workspaceId: peer });
  try {
    peerOAuth.configureApp('google', app('peer-google'));
    peerOAuth.configureApp('microsoft', app('peer-invalid'));
  } finally { peerOAuth.close(); }
  oauthEdit(peerDirectory, db => db.exec("UPDATE integration_apps SET revision=0 WHERE provider='microsoft'"));
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivamento chamou um provedor OAuth.'));
  const sourceKeys = new Map([[null, central], ['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'integration-oauth.key'))]));
  const custody = { getLegacyOAuthKey: ({ workspaceId }) => sourceKeys.get(workspaceId) };
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyIntegrationOAuth(directory, manifest);
  const select = (workspaceId, ordinal = 1) => ({ workspaceId, ordinal, sourceManifestSha256: plan.manifestSha256, oauthPlanSha256: plan.planSha256 });
  const selections = [select(null), select('default'), select(null, 2), select('default', 2), select(peer)];
  const keyProvider = keysFor(workspaceId => workspaceId === 'default' || workspaceId === peer);
  const platformKeyProvider = keysFor(workspaceId => workspaceId === 'platform');
  const repo = (options = {}) => createOAuthRegistrationRepository({ pool, platformPool, keyProvider, platformKeyProvider, ...options });
  const load = (chosen, options = {}) => repo(options).importRegistration(directory, manifest, chosen, custody);
  const counts = async () => (await auditPool.query(`SELECT (SELECT count(*)::int FROM crm.oauth_installation_registrations) AS central,
    (SELECT count(*)::int FROM crm.oauth_workspace_registrations) AS workspaces,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='aplicativos-oauth') AS checkpoints`)).rows[0];
  const saved = [];

  await t.test('requires exclusive installation ports and the correct workspace identity before writing', async () => {
    const absentStatus = await load(select(absent));
    assert.deepEqual(absentStatus, { status: 'absent', ordinal: 1, diagnostics: [], checkpoint: null });
    assert.equal((await load(select(unprovisioned))).status, 'unprovisioned');
    assert.deepEqual(await load(select(peer, 2)), { status: 'requires_review', ordinal: 2,
      diagnostics: [{ code: 'app_revision_invalid', domain: 'apps', ordinal: 2 }], checkpoint: null });
    await assert.rejects(load(selections[0], { platformPool: pool }), { code: 'OAUTH_INSTALLATION_CUSTODY_REQUIRED' });
    await assert.rejects(load(selections[0], { platformKeyProvider: keyProvider }), { code: 'OAUTH_INSTALLATION_CUSTODY_REQUIRED' });
    await assert.rejects(repo().readRegistration(selections[0]), mismatch);
    await assert.rejects(load(selections[1]), mismatch);
    const identity = await reconcileLegacyIdentity(directory, manifest);
    for (const id of ['default', peer]) await importLegacyMemberships(pool, identity, id);
    assert.deepEqual(await counts(), { central: 0, workspaces: 0, checkpoints: 0 });
  });

  await t.test('rolls back both archive types and replays concurrent imports after rotation', async () => {
    const interceptWrite = role => intercept(role, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.oauth_')) throw Object.assign(new Error(marker, { cause: new Error(privateUrl) }), { detail: marker });
      return result;
    });
    const sanitized = error => error.code === 'IMPORT_OAUTH_ARCHIVE_FAILED' && !error.message.includes(marker)
      && error.cause === undefined && error.detail === undefined;
    await assert.rejects(load(selections[0], { platformPool: interceptWrite(platformPool) }), sanitized);
    await assert.rejects(load(selections[1], { pool: interceptWrite(pool) }), sanitized);
    await assert.rejects(repo({ platformPool: { connect() { throw Object.assign(new Error(marker), { detail: privateUrl }); } } })
      .readRegistration(selections[0]), sanitized);
    assert.deepEqual(await counts(), { central: 0, workspaces: 0, checkpoints: 0 });
    const observe = (role, table) => intercept(role, (client, sql, args) => {
      if (sql.includes(`INSERT INTO crm.${table}`)) {
        for (const value of [marker, privateUrl, 'clientSecret', 'developerToken']) {
          assert.ok(args.every(arg => Buffer.isBuffer(arg) ? !arg.includes(Buffer.from(value)) : !String(arg).includes(value)));
        }
      }
      return client.query(sql, args);
    });
    const options = { pool: observe(pool, 'oauth_workspace_registrations'), platformPool: observe(platformPool, 'oauth_installation_registrations') };
    for (const chosen of selections.slice(0, 2)) {
      const attempts = await Promise.all([load(chosen, options), load(chosen, options)]);
      assert.deepEqual(attempts.map(attempt => attempt.checkpoint.replayed).sort(), [false, true]);
      saved.push(attempts.find(attempt => !attempt.checkpoint.replayed));
    }
    keyProvider.active = platformKeyProvider.active = second;
    for (const chosen of selections.slice(2)) saved.push(await load(chosen, options));
    assert.ok(saved.every(result => result.configurationPaused && result.checkpoint.expectedCount === 1));
    assert.doesNotMatch(JSON.stringify(saved), /MIG43_PRIVADO|clientSecret|mig43-private\.example/);
    assert.deepEqual(await counts(), { central: 2, workspaces: 3, checkpoints: 3 });
    const { rows } = await auditPool.query(`SELECT key_id FROM crm.oauth_installation_registrations ORDER BY ordinal`);
    assert.deepEqual(rows.map(row => row.key_id), [first, second]);
  });

  await t.test('enforces role separation and authenticates the paused flag and revision', async () => {
    await assert.rejects(pool.query('SELECT * FROM crm.oauth_installation_registrations'), { code: '42501' });
    await assert.rejects(platformPool.query('SELECT * FROM crm.oauth_workspace_registrations'), { code: '42501' });
    await assert.rejects(platformPool.query('UPDATE crm.oauth_installation_registrations SET configuration_paused=false'), { code: '42501' });
    await assert.rejects(auditPool.query('DELETE FROM crm.oauth_installation_registrations'), { code: '42501' });
    assert.deepEqual((await pool.query('SELECT provider FROM crm.oauth_workspace_registrations')).rows, []);
    const other = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT provider, revision FROM crm.oauth_workspace_registrations'));
    assert.deepEqual(other.rows, [{ provider: 'google', revision: '1' }]);
    const configuration = await Promise.all(selections.map(chosen => repo().readRegistration(chosen)));
    assert.deepEqual(configuration.map(item => [item.provider, item.revision]), [['google', 1], ['google', 1], ['meta', 1], ['microsoft', 2], ['google', 1]]);
    assert.deepEqual(configuration.map(item => JSON.parse(item.bytes.toString()).clientId),
      ['central-google', 'local-google', 'central-meta', 'local-microsoft-revised', 'peer-google'].map(suffix => marker + '-id-' + suffix));
    configuration.forEach(item => item.bytes.fill(0));
    const changed = (role, table, column, value) => intercept(role, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes(`FROM crm.${table} r`) && result.rows[0]) result.rows[0][column] = value;
      return result;
    });
    const wrongCentral = { platformPool: changed(platformPool, 'oauth_installation_registrations', 'configurationPaused', false) };
    const wrongWorkspace = { pool: changed(pool, 'oauth_workspace_registrations', 'revision', '3') };
    for (const [chosen, options] of [[selections[0], wrongCentral], [selections[1], wrongWorkspace]]) {
      await assert.rejects(repo(options).readRegistration(chosen), { code: 'RECORD_ENVELOPE_INVALID' });
      await assert.rejects(load(chosen, options), { code: 'RECORD_ENVELOPE_INVALID' });
    }
  });

  await t.test('restores configuration bytes, revisions and checkpoints with historical keys', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_oauth_registration_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: aplicativos OAuth prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    const options = { pool: restored, platformPool: restoredPlatform };
    for (const [index, chosen] of selections.entries()) {
      await withLegacyOAuthRegistration(directory, manifest, chosen, custody, async ({ registration }) => {
        const restoredApp = await repo(options).readRegistration(chosen);
        assert.equal(restoredApp.configurationPaused, true);
        assert.equal(restoredApp.revision, registration.revision);
        assert.deepEqual(restoredApp.bytes, registration.bytes);
        restoredApp.bytes.fill(0);
      });
      assert.deepEqual(await load(chosen, options), { ...saved[index], checkpoint: { ...saved[index].checkpoint, replayed: true } });
    }
    assert.equal(network.mock.callCount(), 0);
  });
});
