import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { importLegacyOAuth } from '../../src/db/legacy/oauth-import.js';
import { oauthGrantCheckpoint, oauthGrantPosition } from '../../src/db/oauth/grants.js';
import { legacyOAuthFixture, marker, privateEmail, privateUrl } from '../fixtures/legacy-oauth-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backup = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const archive = process.env.CRM_TEST_PG_OAUTH_ARCHIVE_PASSWORD;

function keyring(validScope) {
  const keys = new Map();
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.ok(validScope(workspaceId, purpose));
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  };
  return { active: 'migration-first', getKey, getActiveKey(scope) { return { id: this.active, key: getKey({ ...scope, keyId: this.active }) }; } };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('coordinates OAuth preflight, interruption, concurrent replay and restore across installation and workspaces', {
  skip: !(password && backup && archive) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret, max: 3,
    connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const connectPorts = database => ({
    pool: connect(database, 'crm_runtime', password),
    auditPool: connect(database, 'crm_backup', backup),
    platformPool: connect(database, 'crm_oauth_archive', archive)
  });
  const live = connectPorts('crm_oauth_import_fixture');
  const restore = connectPorts('crm_oauth_import_restore_fixture');
  t.after(() => Promise.all([...Object.values(live), ...Object.values(restore)].map(pool => pool.end())));
  const { directory, central, peerDirectory, peer, absent, unprovisioned, member, historicalGoogle,
    historicalMicrosoft, connected, removed, pending, staged } = await legacyOAuthFixture(t);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O arquivo chamou um provedor OAuth.'));
  const sourceKeys = new Map([[null, central], ['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'integration-oauth.key'))]));
  t.after(() => { for (const key of sourceKeys.values()) key.fill(0); });
  const keyProvider = keyring((id, purpose) => ['default', peer].includes(id) && ['oauth-registration', 'oauth-grant'].includes(purpose));
  const platformKeyProvider = keyring((id, purpose) => id === 'platform' && purpose === 'oauth-registration');
  const legacyCustody = { getLegacyOAuthKey: ({ workspaceId }) => sourceKeys.get(workspaceId) };
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const load = override => importLegacyOAuth({ ...live, keyProvider, platformKeyProvider, legacyCustody, ...override }, directory, manifest);
  const counts = async () => (await live.auditPool.query(`SELECT
    (SELECT count(*)::int FROM crm.oauth_installation_registrations) AS central,
    (SELECT count(*)::int FROM crm.oauth_workspace_registrations) AS local,
    (SELECT count(*)::int FROM crm.oauth_grants) AS grants,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain IN ('aplicativos-oauth','concessoes-oauth')) AS checkpoints`)).rows[0];
  const rejected = (reason, position) => error => {
    assert.equal(error.code, 'LEGACY_OAUTH_IMPORT_FAILED');
    assert.equal(error.reason, reason);
    assert.deepEqual(error.position, position);
    assert.equal(error.cause, undefined);
    assert.equal(error.detail, undefined);
    assert.ok(!error.message.includes(marker));
    return true;
  };
  const total = report => [report.platform, ...report.workspaces].reduce((sum, scope) => sum + scope.totals.checkpoints, 0);
  const replayed = report => [report.platform, ...report.workspaces].reduce((sum, scope) => sum + scope.replayed, 0);
  const workspace = (report, workspaceId) => report.workspaces.find(scope => scope.workspaceId === workspaceId);

  await t.test('checks roles, both databases, owner membership and writable encryption material before the first write', async () => {
    const unused = { getLegacyOAuthKey: () => assert.fail('Uma base divergente abriu a custódia.') };
    for (const override of [{ auditPool: restore.auditPool }, { platformPool: restore.platformPool }, { pool: restore.pool }]) {
      await assert.rejects(load({ ...override, legacyCustody: unused }),
        rejected('OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH', { stage: 'destination' }));
    }
    await assert.rejects(load({ platformPool: intercept(live.pool, (client, sql, args) => client.query(sql, args)), legacyCustody: unused }),
      rejected('OAUTH_IMPORT_WRITER_REQUIRED', { stage: 'destination' }));
    await assert.rejects(load({ auditPool: { connect: () => live.platformPool.connect() }, legacyCustody: unused }),
      rejected('OAUTH_IMPORT_AUDIT_REQUIRED', { stage: 'destination' }));
    await importLegacyMemberships(live.pool, identity, 'default');
    await assert.rejects(load(), error => error.reason === 'IMPORT_OAUTH_GRANT_MISMATCH' && error.position.workspaceId === peer);
    await importLegacyMemberships(live.pool, identity, peer);
    await assert.rejects(load({ legacyCustody: { getLegacyOAuthKey: ({ workspaceId }) =>
      sourceKeys.get(workspaceId === peer ? 'default' : workspaceId) } }),
    error => error.reason === 'LEGACY_OAUTH_AUTHENTICATION_FAILED' && error.position.workspaceId === peer);
    const unavailable = { getKey: keyProvider.getKey,
      getActiveKey: coordinate => coordinate.workspaceId !== peer && keyProvider.getActiveKey(coordinate) };
    await assert.rejects(load({ keyProvider: unavailable }), rejected('RECORD_KEY_UNAVAILABLE', { workspaceId: peer, stage: 'encryption', kind: 'grant' }));
    let checkout = 0;
    const routed = { connect: () => (++checkout === 1 ? live.platformPool : restore.platformPool).connect() };
    await assert.rejects(load({ platformPool: routed }),
      rejected('OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH', { workspaceId: null, stage: 'registration', ordinal: 1 }));
    assert.equal((await restore.auditPool.query('SELECT count(*)::int AS total FROM crm.oauth_installation_registrations')).rows[0].total, 0);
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
    const platformPool = intercept(live.platformPool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.oauth_installation_registrations')) disconnect();
      return result;
    });
    await assert.rejects(load({ auditPool, platformPool }),
      rejected('OAUTH_IMPORT_AUDIT_SESSION_LOST', { workspaceId: null, stage: 'registration', ordinal: 1 }));
    assert.deepEqual(await counts(), { central: 0, local: 0, grants: 0, checkpoints: 0 });
  });

  await t.test('keeps missing custody and its dependent grant pending with one key lookup per vault', async () => {
    const getLegacyOAuthKey = t.mock.fn(({ workspaceId }) => workspaceId === null ? null : sourceKeys.get(workspaceId));
    const report = await load({ legacyCustody: { getLegacyOAuthKey } });
    assert.deepEqual(getLegacyOAuthKey.mock.calls.map(call => call.arguments[0].workspaceId), [null, 'default', peer]);
    assert.deepEqual(report.platform.pending, [1, 2].map(ordinal => ({ kind: 'registration', ordinal, status: 'awaiting_custody' })));
    assert.equal(workspace(report, peer).pending[0].status, 'awaiting_app_archive');
    assert.equal(workspace(report, absent).status, 'absent');
    assert.equal(workspace(report, unprovisioned).status, 'unprovisioned');
    assert.equal(total(report), 5);
    assert.equal(replayed(report), 0);
    assert.deepEqual(await counts(), { central: 0, local: 2, grants: 3, checkpoints: 5 });
  });

  let report;
  await t.test('resumes partial state and serializes the competing attempts at the same checkpoint', async () => {
    const interrupted = intercept(live.pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.oauth_grants')) throw Object.assign(new Error(marker), { cause: new Error(privateUrl), detail: privateEmail });
      return result;
    });
    await assert.rejects(load({ pool: interrupted }),
      error => error.position.workspaceId === peer && rejected('IMPORT_OAUTH_GRANT_ARCHIVE_FAILED', error.position)(error));
    assert.deepEqual(await counts(), { central: 2, local: 2, grants: 3, checkpoints: 5 });
    keyProvider.active = 'migration-rotated';
    platformKeyProvider.active = 'migration-rotated';
    const competing = await Promise.all([load(), load()]);
    assert.deepEqual(competing.map(replayed).sort((a, b) => a - b), [7, 8]);
    [report] = competing;
    assert.ok(report.configurationPaused && report.renewalPaused && report.resourcesPaused);
    assert.equal(report.workspaces.reduce((sum, scope) => sum + (scope.states?.total ?? 0), 0), 5);
    assert.equal(workspace(report, 'default').states.disposition, 'discard_at_cutover');
    assert.deepEqual(workspace(report, 'default').grants.map(grant => [grant.provider, grant.ownerState, grant.appState]).sort(),
      [['google', 'inactive', 'verified'], ['microsoft', 'active', 'revision_mismatch']]);
    assert.deepEqual(workspace(report, peer).grants.map(grant => [grant.provider, grant.sourceStatus, grant.appState]).sort(),
      [['google', 'disconnected', 'not_required'], ['meta', 'connected', 'verified']]);
    assert.deepEqual(await counts(), { central: 2, local: 2, grants: 4, checkpoints: 6 });
    assert.equal(total(report), 8);
    for (const field of [historicalGoogle.id, historicalMicrosoft.id, member.id, connected.id, removed.id, pending.state,
      staged.ticket, marker, privateEmail, privateUrl, 'accessToken', 'migration-first', 'migration-rotated']) {
      assert.ok(!JSON.stringify(report).includes(field));
    }
  });

  await t.test('authenticates existing archive content before writing or returning a replay', async () => {
    const corrupt = intercept(live.pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.oauth_grants g') && result.rows[0]) result.rows[0].tag = Buffer.alloc(16);
      return result;
    });
    await assert.rejects(load({ pool: corrupt }), error => error.reason === 'RECORD_ENVELOPE_INVALID' && error.position.stage === 'grant');
    await assert.rejects(load({ legacyCustody: {} }),
      rejected('OAUTH_IMPORT_DESTINATION_MISMATCH', { workspaceId: null, stage: 'preflight' }));
    assert.equal(replayed(await load()), 8);
  });

  await t.test('restores and reauthenticates all checkpoints and rejects an extra checkpoint', async () => {
    assert.ok(report, 'A carga precisa ser conciliada antes de verificar o restauro.');
    const listener = await restore.pool.connect();
    try {
      await listener.query('LISTEN crm_test_oauth_import_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: arquivo OAuth coordenado pronto para exportação.');
      await ready;
    } finally { listener.release(); }
    const restored = await load(restore);
    assert.equal(replayed(restored), 8);
    assert.deepEqual([restored.platform, ...restored.workspaces].map(({ replayed: _replayed, ...scope }) => scope),
      [report.platform, ...report.workspaces].map(({ replayed: _replayed, ...scope }) => scope));
    const artificial = oauthGrantPosition({ workspaceId: peer, ordinal: 999, oauthPlanSha256: report.oauthPlanSha256,
      sourceManifestSha256: report.manifestSha256 });
    await applyImportBatch(restore.pool, peer, oauthGrantCheckpoint(artificial), () => 1);
    await assert.rejects(load(restore), rejected('OAUTH_IMPORT_DESTINATION_MISMATCH', { workspaceId: peer, stage: 'preflight' }));
    assert.deepEqual(await counts(), { central: 2, local: 2, grants: 4, checkpoints: 6 });
    assert.equal(network.mock.callCount(), 0);
  });
});
