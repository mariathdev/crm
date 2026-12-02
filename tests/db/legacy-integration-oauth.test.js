import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { copyFileSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { legacyOAuthPlanSha256, planLegacyIntegrationOAuth, prepareLegacyOAuthImport, withLegacyOAuthGrant,
  withLegacyOAuthRegistration, withPreparedOAuthGrant, withPreparedOAuthRegistration } from '../../src/db/legacy/integration-oauth.js';
import { inspectAcceptedLegacyOAuth, inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { at } from '../fixtures/legacy-calendar-fixture.js';
import { file, legacyOAuthFixture as fixture, marker, oauthEdit, privateEmail, privateUrl } from '../fixtures/legacy-oauth-fixture.js';

const workspace = (report, workspaceId = 'default') => report.workspaces.find(item => item.workspaceId === workspaceId);
const connection = (report, provider) => report.accounts.find(item => item.provider === provider);
const inspect = async directory => {
  const manifest = await inventoryLegacyCopy(directory);
  return { manifest, report: await planLegacyIntegrationOAuth(directory, manifest) };
};

function assertPrivate(report, extra = []) {
  const serialized = JSON.stringify(report);
  for (const value of [marker, privateEmail, privateUrl, ...extra]) assert.ok(!serialized.includes(value));
}

test('OAuth inventory separates central, workspace and temporary records from real synthetic flows', async t => {
  const source = await fixture(t);
  const { directory, peerDirectory, peer, absent, unprovisioned, central, member,
    historicalGoogle, historicalMicrosoft, connected, removed, pending, staged } = source;
  for (const path of [directory, peerDirectory, central]) {
    renameSync(join(path, 'integration-oauth.key'), join(path, 'custodia-sintetica.key'));
  }
  const { length: observations } = source.calls;
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O inventário chamou um provedor.'));
  const { report, manifest } = await inspect(directory);
  assert.equal(report.formatVersion, 1);
  assert.equal(report.manifestSha256, createHash('sha256').update(JSON.stringify(manifest)).digest('hex'));
  assert.equal(report.planSha256, legacyOAuthPlanSha256(report.manifestSha256));
  assert.equal(report.grantsPaused, true);
  assert.deepEqual(report.platform.apps.map(({ ordinal, provider, revision, envelope, recovery }) => [ordinal, provider, revision, envelope, recovery]),
    [[1, 'google', 1, 'shaped', 'requires_custody'], [2, 'meta', 1, 'shaped', 'requires_custody']]);
  assert.deepEqual(report.platform.totals, { apps: 2, accounts: 0, states: 0 });
  assert.deepEqual(report.platform.diagnostics, []);
  const root = workspace(report);
  assert.deepEqual(root.apps.map(({ provider, revision }) => [provider, revision]), [['google', 1], ['microsoft', 2]]);
  const google = connection(root, 'google');
  const microsoft = connection(root, 'microsoft');
  assert.deepEqual([google.status, google.owner, google.app, google.recovery], ['connected', 'inactive', 'multiple_candidates', 'requires_review']);
  assert.deepEqual([microsoft.status, microsoft.owner, microsoft.app, microsoft.recovery],
    ['reconnect_required', 'active', 'local_candidate', 'reconnect_required']);
  assert.deepEqual(root.states, { disposition: 'discard_at_cutover', total: 3, pending: 1, staged: 1, used: 1, unknown: 0 });
  assert.deepEqual(root.diagnostics, [{ ordinal: google.ordinal, code: 'account_owner_inactive', domain: 'accounts' }]);
  const other = workspace(report, peer);
  assert.deepEqual(other.apps, []);
  const meta = connection(other, 'meta');
  const disconnected = connection(other, 'google');
  assert.deepEqual([meta.status, meta.owner, meta.app, meta.recovery], ['connected', 'active', 'central_candidate', 'requires_custody']);
  assert.deepEqual([disconnected.status, disconnected.recovery], ['disconnected', 'disconnected']);
  assert.deepEqual(workspace(report, absent), { workspaceId: absent, status: 'absent' });
  assert.deepEqual(workspace(report, unprovisioned), { workspaceId: unprovisioned, status: 'unprovisioned' });
  const cipher = oauthEdit(central, db => db.prepare('SELECT encrypted FROM integration_apps ORDER BY provider').get()).encrypted;
  assertPrivate(report, [member.id, cipher, pending.state, staged.ticket, ...[historicalGoogle, historicalMicrosoft, connected, removed].flatMap(Object.values)]);
  assert.deepEqual(await planLegacyIntegrationOAuth(directory, manifest), report);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(source.calls.length, observations);
});

test('OAuth inventory flags metadata inconsistencies while protecting older and central-only shapes', async t => {
  const { directory, peerDirectory, central, peer, connected, removed, otherMember } = await fixture(t);
  const privateState = marker + '-staged-unknown';
  // A 31-byte frame needs two canonical padding characters.
  const nonCanonical = Buffer.alloc(31).toString('base64').slice(0, -3) + 'B==';
  oauthEdit(central, db => {
    db.exec("DELETE FROM integration_apps WHERE provider='meta'");
    db.prepare('UPDATE integration_apps SET encrypted = ?, updated_at = ?').run(nonCanonical, marker);
    const frame = Buffer.alloc(30).toString('base64');
    db.prepare('INSERT INTO integration_accounts VALUES (?,?,?,?,?,?,?,?)')
      .run(marker + '-misplaced', 'google', privateEmail, 'owner', frame, 'connected', at(1), at(2));
    db.prepare('INSERT INTO integration_states VALUES (?,?,?,?,?,?,?,?,?)')
      .run(marker + '-state-hash', 'meta', 'owner', marker + '-session-hash', frame, 0, privateState, null, null);
  });
  oauthEdit(directory, db => db.exec('ALTER TABLE integration_apps DROP COLUMN revision; ALTER TABLE integration_apps DROP COLUMN updated_at'));
  oauthEdit(peerDirectory, db => {
    db.prepare('UPDATE integration_accounts SET owner_id=?, created_at=?, updated_at=? WHERE id=?')
      .run(otherMember.id, at(3), at(2), connected.id);
    db.prepare('UPDATE integration_accounts SET provider=?, status=?, provider_id=?, encrypted=? WHERE id=?')
      .run(marker + '-provider', marker + '-status', '', marker, removed.id);
    db.exec('DROP TABLE integration_states');
  });
  const { report } = await inspect(directory);
  assert.deepEqual(report.platform.totals, { apps: 1, accounts: 1, states: 1 });
  assert.deepEqual(report.platform.accounts, []);
  assert.equal(report.platform.states.unknown, 1);
  assert.equal(report.platform.apps[0].recovery, 'requires_review');
  assert.deepEqual(new Set(report.platform.diagnostics.map(item => item.code)),
    new Set(['app_update_invalid', 'app_envelope_invalid', 'transient_phase_unknown', 'central_personal_accounts_present', 'central_transient_states_present']));
  const root = workspace(report);
  assert.ok(root.apps.every(item => item.revision === null && item.updatedAt === null && item.recovery === 'requires_review'));
  const other = workspace(report, peer);
  assert.deepEqual(other.states, { disposition: 'discard_at_cutover', total: 0, pending: 0, staged: 0, used: 0, unknown: 0 });
  const meta = connection(other, 'meta');
  assert.deepEqual([meta.owner, meta.app, meta.recovery], ['outside_scope', 'missing', 'requires_review']);
  const unknown = connection(other, 'unknown');
  assert.equal(unknown.status, 'unknown');
  assert.deepEqual(new Set(other.diagnostics.map(item => item.code)), new Set(['account_owner_outside_scope', 'account_chronology_invalid',
    'account_app_missing', 'account_provider_unknown', 'account_status_unknown', 'account_external_reference_invalid', 'account_envelope_invalid']));
  assertPrivate(report, [otherMember.id, privateState, nonCanonical, connected.id, removed.id]);
});

test('OAuth inventory refuses switched vaults, repeated local identities and incompatible table objects', async t => {
  const { directory, peerDirectory, peer, central, historicalGoogle } = await fixture(t);
  const { manifest } = await inspect(directory);
  const accepted = manifest.workspaces.find(item => item.id === peer).databases.find(item => item.file.endsWith(file));
  await assert.rejects(inspectAcceptedLegacyOAuth(directory, null, accepted, () => assert.fail('Abriu o cofre trocado.')),
    { code: 'LEGACY_PATH_INVALID' });
  oauthEdit(directory, db => {
    db.exec('ALTER TABLE integration_accounts RENAME TO old_accounts; CREATE TABLE integration_accounts AS SELECT * FROM old_accounts; DROP TABLE old_accounts');
    db.prepare('INSERT INTO integration_accounts SELECT * FROM integration_accounts WHERE id = ?').run(historicalGoogle.id);
  });
  const repeated = await inventoryLegacyCopy(directory);
  await assert.rejects(planLegacyIntegrationOAuth(directory, repeated), error =>
    error.code === 'LEGACY_OAUTH_INVALID' && error.cause === undefined && !error.message.includes(historicalGoogle.id));
  oauthEdit(directory, db => db.exec('DROP TABLE integration_accounts; CREATE VIEW integration_accounts AS SELECT * FROM integration_apps'));
  const spoofed = await inventoryLegacyCopy(directory);
  await assert.rejects(planLegacyIntegrationOAuth(directory, spoofed), { code: 'LEGACY_OAUTH_INVALID' });
  copyFileSync(join(peerDirectory, file), join(central, file));
  await assert.rejects(planLegacyIntegrationOAuth(directory, manifest), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('OAuth inventory keeps local paths and I/O error details out of the caller-facing error', async t => {
  const { directory } = await fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const variable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
  const previous = process.env[variable];
  process.env[variable] = join(directory, marker + '-temporario-inexistente');
  try {
    await assert.rejects(planLegacyIntegrationOAuth(directory, manifest), error => {
      assert.equal(error.code, 'LEGACY_OAUTH_READ_FAILED');
      assert.equal(error.cause, undefined);
      assert.equal(error.path, undefined);
      assertPrivate(error.message, [directory]);
      return true;
    });
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

test('private registration read checks the accepted root, scope and key before giving the callback bytes', async t => {
  const { directory, central, peer, peerDirectory } = await fixture(t);
  const { manifest, report } = await inspect(directory);
  const choose = (workspaceId, ordinal = 1) => ({ workspaceId, ordinal, sourceManifestSha256: report.manifestSha256, oauthPlanSha256: report.planSha256 });
  const rootKey = readFileSync(join(directory, 'integration-oauth.key'));
  const centralKey = readFileSync(join(central, 'integration-oauth.key'));
  const getLegacyOAuthKey = t.mock.fn(({ workspaceId }) => workspaceId === null ? centralKey : rootKey);
  const custody = { getLegacyOAuthKey };
  let borrowed;
  for (const workspaceId of [null, 'default']) {
    const result = await withLegacyOAuthRegistration(directory, manifest, choose(workspaceId), custody, ({ registration, status }) => {
      assert.equal(status, 'ready');
      assert.equal(registration.provider, 'google');
      assert.equal(registration.revision, 1);
      const configuration = JSON.parse(registration.bytes.toString());
      assert.equal(configuration.clientId, marker + '-id-' + (workspaceId === null ? 'central-google' : 'local-google'));
      assert.equal(configuration.publicBaseUrl, privateUrl);
      borrowed = registration.bytes;
      registration.bytes = Buffer.alloc(1);
      return { status };
    });
    assert.deepEqual(result, { status: 'ready' });
    assert.ok(borrowed.every(byte => byte === 0));
  }
  assert.deepEqual(getLegacyOAuthKey.mock.calls.map(call => call.arguments[0]), [
    { workspaceId: null, sourceManifestSha256: report.manifestSha256 }, { workspaceId: 'default', sourceManifestSha256: report.manifestSha256 }
  ]);
  const never = () => assert.fail('A credencial privada não é autorizada.');
  await assert.rejects(withLegacyOAuthRegistration(directory, manifest, choose(null), { getLegacyOAuthKey: () => rootKey }, never),
    { code: 'LEGACY_OAUTH_AUTHENTICATION_FAILED' });
  await assert.rejects(withLegacyOAuthRegistration(directory, manifest, choose(null), { getLegacyOAuthKey() { throw new Error(marker); } }, never),
    error => error.code === 'LEGACY_OAUTH_KEY_UNAVAILABLE' && !error.message.includes(marker) && error.cause === undefined);
  const failingCustody = { get getLegacyOAuthKey() { throw new Error(marker, { cause: new Error(privateUrl) }); } };
  await assert.rejects(withLegacyOAuthRegistration(directory, manifest, choose('default'), failingCustody, never),
    error => error.code === 'LEGACY_OAUTH_KEY_UNAVAILABLE' && !error.message.includes(marker) && error.cause === undefined);
  const absent = await withLegacyOAuthRegistration(directory, manifest, choose(peer), custody, result => result);
  assert.deepEqual(absent, { status: 'absent', ordinal: 1, diagnostics: [], registration: null });
  copyFileSync(join(peerDirectory, file), join(central, file));
  await assert.rejects(withLegacyOAuthRegistration(directory, manifest, choose(null), failingCustody, never), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('private registration rejects an envelope from another scope and reports invalid authenticated configuration by ordinal', async t => {
  const { directory, central } = await fixture(t);
  const key = readFileSync(join(central, 'integration-oauth.key'));
  const centralGoogle = oauthEdit(central, db => db.prepare('SELECT encrypted FROM integration_apps WHERE provider=?').get('google')).encrypted;
  oauthEdit(directory, db => db.prepare('UPDATE integration_apps SET encrypted=? WHERE provider=?').run(centralGoogle, 'google'));
  let { manifest, report } = await inspect(directory);
  const select = (workspaceId, ordinal = 1) => ({ workspaceId, ordinal, sourceManifestSha256: report.manifestSha256, oauthPlanSha256: report.planSha256 });
  const custody = { getLegacyOAuthKey: () => key };
  await assert.rejects(withLegacyOAuthRegistration(directory, manifest, select('default'), custody, () => assert.fail('O contexto diverge.')),
    { code: 'LEGACY_OAUTH_AUTHENTICATION_FAILED' });
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(Buffer.from('follow-leadz-oauth:platform'));
  const malformed = { clientId: marker, clientSecret: marker, publicBaseUrl: 'http://mig44-invalido.example.test' };
  const frame = Buffer.concat([nonce, cipher.update(JSON.stringify(malformed)), cipher.final(), cipher.getAuthTag()]).toString('base64');
  oauthEdit(central, db => db.prepare('UPDATE integration_apps SET encrypted=? WHERE provider=?').run(frame, 'google'));
  ({ manifest, report } = await inspect(directory));
  const result = await withLegacyOAuthRegistration(directory, manifest, select(null), custody, projection => projection);
  assert.deepEqual(result, { status: 'requires_review', ordinal: 1, registration: null,
    diagnostics: [{ code: 'app_configuration_invalid', domain: 'apps', ordinal: 1 }] });
  assertPrivate(result, [frame, malformed.publicBaseUrl]);
});

test('private OAuth grants retain the original registration source, revision, owner and historical disposition', async t => {
  const { directory, peerDirectory, peer, historicalGoogle, historicalMicrosoft, connected, removed, member } = await fixture(t);
  const { manifest, report } = await inspect(directory);
  const keys = new Map([['default', directory], [peer, peerDirectory]].map(([id, location]) =>
    [id, readFileSync(join(location, 'integration-oauth.key'))]));
  const getLegacyOAuthKey = t.mock.fn(({ workspaceId }) => keys.get(workspaceId));
  const choose = (workspaceId, provider) => ({ workspaceId, ordinal: connection(workspace(report, workspaceId), provider).ordinal,
    sourceManifestSha256: report.manifestSha256, oauthPlanSha256: report.planSha256 });
  const verify = (workspaceId, provider, id, ownerId, state, app, tokenPresent) =>
    withLegacyOAuthGrant(directory, manifest, choose(workspaceId, provider), { getLegacyOAuthKey }, ({ grant, status }) => {
      assert.equal(status, 'ready');
      assert.equal(grant.id, id);
      assert.equal(grant.ownerId, ownerId);
      assert.equal(grant.providerId, marker + '-provider');
      assert.equal(grant.account.status, state);
      assert.equal(grant.app.state, app[0]);
      assert.equal(grant.app.origin, app[1]);
      assert.equal(grant.app.revision, app[2]);
      if (app[0] === 'candidate') assert.deepEqual([grant.app.selection.workspaceId, grant.app.selection.ordinal], [app[3], app[4]]);
      assert.equal(JSON.parse(grant.bytes.toString()).accessToken !== null, tokenPresent);
      return grant.bytes;
    });
  const borrowed = [
    await verify('default', 'google', historicalGoogle.id, member.id, 'connected', ['candidate', 'legacy', 1, 'default', 1], true),
    await verify('default', 'microsoft', historicalMicrosoft.id, 'owner', 'reconnect_required', ['revision_mismatch', 'legacy', 1], true),
    await verify(peer, 'meta', connected.id, 'owner', 'connected', ['candidate', 'platform', 1, null, 2], true),
    await verify(peer, 'google', removed.id, 'owner', 'disconnected', ['not_required', 'platform', 1], false)
  ];
  assert.ok(borrowed.every(bytes => bytes.every(byte => byte === 0)));
  assert.deepEqual(getLegacyOAuthKey.mock.calls.map(call => call.arguments[0].workspaceId), ['default', 'default', peer, peer]);
  await assert.rejects(withLegacyOAuthGrant(directory, manifest, choose(peer, 'meta'), { getLegacyOAuthKey: () => keys.get('default') },
    () => assert.fail('A chave de outra empresa abriu a concessão.')), { code: 'LEGACY_OAUTH_AUTHENTICATION_FAILED' });
});

test('OAuth grants leave foreign ownership and contradictory revoked credentials in custody', async t => {
  const { directory, peerDirectory, peer, connected, otherMember, historicalGoogle } = await fixture(t);
  oauthEdit(peerDirectory, db => db.prepare('UPDATE integration_accounts SET owner_id=? WHERE id=?').run(otherMember.id, connected.id));
  oauthEdit(directory, db => db.prepare("UPDATE integration_accounts SET status='disconnected' WHERE id=?").run(historicalGoogle.id));
  const { manifest, report } = await inspect(directory);
  const getLegacyOAuthKey = t.mock.fn(({ workspaceId }) =>
    readFileSync(join(workspaceId === 'default' ? directory : peerDirectory, 'integration-oauth.key')));
  const run = (workspaceId, provider) => {
    const { ordinal } = connection(workspace(report, workspaceId), provider);
    return withLegacyOAuthGrant(directory, manifest, { workspaceId, ordinal, sourceManifestSha256: report.manifestSha256,
      oauthPlanSha256: report.planSha256 }, { getLegacyOAuthKey }, result => result);
  };
  const outside = await run(peer, 'meta');
  assert.deepEqual(outside.diagnostics.map(diagnostic => diagnostic.code), ['account_owner_outside_scope']);
  assert.equal(outside.grant, null);
  assert.equal(getLegacyOAuthKey.mock.callCount(), 0);
  const contradictory = await run('default', 'google');
  assert.deepEqual(contradictory.diagnostics.map(diagnostic => diagnostic.code), ['account_owner_inactive', 'account_configuration_invalid']);
  assert.equal(contradictory.grant, null);
  assert.equal(contradictory.status, 'requires_review');
  assertPrivate([outside, contradictory], [otherMember.id, connected.id, historicalGoogle.id]);
});

test('prepared OAuth vaults expire and isolate asynchronous custody while reusing keys across passes', async t => {
  const { directory } = await fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const prepared = await prepareLegacyOAuthImport(directory, manifest);
  const key = readFileSync(join(directory, 'integration-oauth.key'));
  t.after(() => key.fill(0));
  const selection = { workspaceId: 'default', ordinal: 1, sourceManifestSha256: prepared.plan.manifestSha256,
    oauthPlanSha256: prepared.plan.planSha256 };
  prepared.plan.workspaces.length = 0;
  manifest.workspaces.length = 0;
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const getLegacyOAuthKey = t.mock.fn(({ workspaceId, sourceManifestSha256 }) => {
    assert.equal(workspaceId, 'default');
    assert.equal(sourceManifestSha256, selection.sourceManifestSha256);
    if (getLegacyOAuthKey.mock.callCount() === 0) {
      started.resolve();
      return delayed.promise;
    }
    return key;
  });
  let oldToken, expired, borrowed;
  const never = () => assert.fail('Um token fora da abertura leu dados privados.');
  await prepared.authorize({ getLegacyOAuthKey }, async open => {
    await open('default', async token => {
      oldToken = token;
      expired = assert.rejects(withPreparedOAuthRegistration(token, selection, never), { code: 'LEGACY_OAUTH_INVALID' });
      await started.promise;
    });
    await open('default', async token => {
      await assert.rejects(withPreparedOAuthRegistration(oldToken, selection, never), { code: 'LEGACY_OAUTH_INVALID' });
      await assert.rejects(withPreparedOAuthRegistration(token, { ...selection, workspaceId: null }, never), { code: 'LEGACY_OAUTH_INVALID' });
      await withPreparedOAuthRegistration(token, selection, async ({ registration }) => {
        assert.ok(registration.bytes.includes(marker));
        borrowed = registration.bytes;
        registration.bytes = Buffer.alloc(0);
        await assert.rejects(withPreparedOAuthGrant(token, selection, never), { code: 'LEGACY_OAUTH_INVALID' });
      });
      assert.ok(borrowed.every(byte => byte === 0));
    });
    delayed.resolve(Buffer.alloc(32, 7));
    await expired;
    await open('default', token => withPreparedOAuthGrant(token, selection,
      ({ grant }) => assert.ok(grant.bytes.includes(marker))));
  });
  assert.equal(getLegacyOAuthKey.mock.callCount(), 2);
  assert.ok(key.some(byte => byte !== 0));
});
