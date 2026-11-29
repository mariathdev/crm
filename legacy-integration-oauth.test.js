import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAuth } from './auth.js';
import { openCrm } from './crm.js';
import { createIntegrationOAuth } from './integration-oauth.js';
import { createPlatformOAuthApps } from './platform-oauth-apps.js';
import { legacyOAuthPlanSha256, planLegacyIntegrationOAuth } from './storage/legacy-integration-oauth.js';
import { inspectAcceptedLegacyOAuth, inventoryLegacyCopy } from './storage/legacy-inventory.js';
import { at, edit } from './tests/legacy-calendar-fixture.js';
import { temporaryDirectory } from './tests/private-storage-fixture.js';

const file = 'integration-oauth.sqlite';
const marker = 'MIG43_PRIVADO';
const privateEmail = 'mig43-private@example.test';
const privateUrl = 'https://mig43-private.example.test';
const permissions = ['integrations.manage', 'calendar.manage', 'ads.manage'];
const app = name => ({ clientId: `${marker}-id-${name}`, clientSecret: `${marker}-segredo-${name}`, publicBaseUrl: privateUrl });
const oauthEdit = (directory, operation) => edit(directory, file, operation);
const workspace = (report, workspaceId = 'default') => report.workspaces.find(item => item.workspaceId === workspaceId);
const connection = (report, provider) => report.accounts.find(item => item.provider === provider);
const inspect = async directory => {
  const manifest = await inventoryLegacyCopy(directory);
  return { manifest, report: await planLegacyIntegrationOAuth(directory, manifest) };
};

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-legacy-oauth-');
  const ownerEmail = 'owner@example.test';
  const password = 'Senha sintética de inventário OAuth';
  const auth = createAuth({ directory, ownerEmail });
  let peer, absent, unprovisioned, peerDirectory, member, otherMember;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email: ownerEmail, token, password }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    member = auth.createTeamMember({ name: marker, email: privateEmail, password, jobRole: 'sdr' }, request).member;
    otherMember = auth.createTeamMember({ name: marker, email: 'mig43-second@example.test', password, jobRole: 'sdr' }, request).member;
    peer = auth.createWorkspace({ name: 'Segunda empresa' }, request).workspace.id;
    absent = auth.createWorkspace({ name: 'Empresa sem cofre' }, request).workspace.id;
    unprovisioned = auth.createWorkspace({ name: 'Empresa sem caixa' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    for (const path of [directory, peerDirectory, auth.workspaceDirectory(absent)]) {
      mkdirSync(path, { recursive: true });
      openCrm(join(path, 'inbox.sqlite')).close();
    }
    auth.updateTeamMember(member.id, { active: false }, request);
  } finally { auth.close(); }

  const calls = [];
  const transport = async value => {
    const url = new URL(value);
    calls.push(url.hostname);
    let data;
    if (url.pathname.endsWith('/token') || url.pathname.endsWith('/access_token')) {
      data = { access_token: marker + '-access', refresh_token: marker + '-refresh', expires_in: 3600 };
    } else if (url.pathname.endsWith('/permissions')) {
      data = { data: ['ads_management', 'business_management'].map(permission => ({ permission, status: 'granted' })) };
    } else data = { sub: marker + '-provider', id: marker + '-provider', name: marker, mail: privateEmail, email: privateEmail, email_verified: true };
    return { ok: true, status: 200, data };
  };
  const central = join(directory, 'platform-oauth');
  const registry = createPlatformOAuthApps({ directory: central });
  let oauth, other;
  const actor = (id, workspaceId) => ({ id, workspaceId, permissions });
  const start = (service, provider, who, capabilities) => {
    const browser = marker + '-browser-' + provider;
    const started = service.start({ provider, services: capabilities }, who, browser);
    const state = new URL(started.url).searchParams.get('state');
    return { state, browser };
  };
  const stage = (service, provider, { state }) => service.stageCallback({ provider, state, code: marker + '-code' });
  const grant = async (service, provider, who, scopes) => {
    const started = start(service, provider, who, scopes);
    const { ticket } = stage(service, provider, started);
    const { account } = await service.finishCallback({ ticket, actor: who, sessionId: started.browser });
    return { id: account.id, ticket, state: started.state };
  };
  try {
    registry.configure('google', app('central-google'));
    registry.configure('meta', app('central-meta'));
    let time = 0;
    const now = () => Date.parse(at(1)) + time++;
    oauth = createIntegrationOAuth({ directory, now, transport });
    other = createIntegrationOAuth({ directory: peerDirectory, workspaceId: peer, appRegistry: registry, now, transport });
    oauth.configureApp('google', app('local-google'));
    oauth.configureApp('microsoft', app('local-microsoft'));
    const historicalGoogle = await grant(oauth, 'google', actor(member.id, 'default'), ['calendar']);
    const historicalMicrosoft = await grant(oauth, 'microsoft', actor('owner', 'default'), ['calendar']);
    oauth.configureApp('microsoft', app('local-microsoft-revised'));
    const pending = start(oauth, 'google', actor('owner', 'default'), ['calendar']);
    const staged = stage(oauth, 'microsoft', start(oauth, 'microsoft', actor('owner', 'default'), ['calendar']));
    const connected = await grant(other, 'meta', actor('owner', peer), ['ads']);
    const removed = await grant(other, 'google', actor('owner', peer), ['calendar']);
    other.removeAccount(removed.id, actor('owner', peer));
    return { directory, peerDirectory, central, peer, absent, unprovisioned, member, otherMember, calls,
      historicalGoogle, historicalMicrosoft, connected, removed, pending, staged };
  } finally {
    other?.close();
    oauth?.close();
    registry.close();
  }
}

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
