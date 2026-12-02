import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createAuth } from '../../src/auth/index.js';
import { allPermissions } from '../../src/auth/permissions.js';

const email = 'proprietario@example.test';
const differentEmail = 'outra-conta@example.test';
const password = 'Minha senha privada 2026!';
const req = cookie => ({ headers: cookie ? { cookie } : {}, socket: { remoteAddress: '127.0.0.1' } });
const tokenFrom = url => new URLSearchParams(new URL(url).hash.slice(1)).get('setup');
const requestFor = result => req(result.cookie.split(';')[0]);
function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'follow-auth-'));
  let auth = createAuth({ directory, ownerEmail: email, ...options });
  return { directory, get auth() { return auth; }, restart(overrides = {}) {
    auth.close();
    auth = undefined;
    auth = createAuth({ directory, ...options, ...overrides });
    return auth;
  }, clean() { auth?.close(); rmSync(directory, { recursive: true, force: true }); } };
}
function initialize(auth, request = req()) {
  const token = tokenFrom(auth.bootstrapUrl);
  return auth.setup({ email, token, password }, request);
}

test('new installations require a valid, explicit owner before creating authentication data', () => {
  const directory = mkdtempSync(join(tmpdir(), 'follow-auth-required-'));
  const filename = join(directory, 'auth.sqlite');
  try {
    for (const ownerEmail of [undefined, '    ', 'missing-domain', 'a'.repeat(250) + '@example.test']) {
      assert.throws(() => createAuth({ directory, ownerEmail }), /Configure CRM_OWNER_EMAIL/);
      assert.equal(existsSync(filename), false);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('MFA rejects plaintext and missing configuration, withholds setup sessions and survives restart', async () => {
  const f = fixture();
  const publicOrigin = 'https://crm.example.test';
  const secureRequest = { ...req(), crmTrustedHttps: true };
  try {
    const token = tokenFrom(f.auth.bootstrapUrl);
    for (const invalid of [undefined, 'http://localhost', 'https://127.0.0.1', 'https://crm.example.test/app']) {
      assert.throws(() => createAuth({ directory: f.directory, requirePrivilegedMfa: true, publicOrigin: invalid }), /origem HTTPS/);
    }
    const activated = f.restart({ requirePrivilegedMfa: true, publicOrigin });
    const currentToken = tokenFrom(activated.bootstrapUrl);
    assert.throws(() => activated.setup({ email, token, password }, req()), { code: 'mfa_origin_required' });
    const setup = await activated.setup({ email, token: currentToken, password }, secureRequest);
    assert.equal(setup.user, undefined);
    assert.equal(setup.mfa.type, 'register');
    assert.deepEqual(setup.mfa.publicKey.rp, { name: 'Follow Leadz CRM', id: 'crm.example.test' });
    assert.equal(setup.mfa.publicKey.authenticatorSelection.userVerification, 'required');
    assert.equal(setup.cookies.length, 1);
    assert.match(setup.cookies[0], /^follow_leadz_mfa=[a-zA-Z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=300; Secure$/);
    assert.equal(activated.readSession(req(setup.cookies[0].split(';')[0])), null);
    assert.throws(() => createAuth({ directory: f.directory }), /já exige autenticação multifator/);
    assert.throws(() => createAuth({ directory: f.directory, requirePrivilegedMfa: true, publicOrigin: 'https://other.example.test' }), /já exige autenticação multifator/);
    const restarted = f.restart({ requirePrivilegedMfa: true, publicOrigin });
    assert.equal((await restarted.login({ email, password }, secureRequest)).mfa.type, 'register');
    assert.throws(() => restarted.login({ email, password }, req()), { code: 'mfa_origin_required' });
  } finally { f.clean(); }
});

test('enabling privileged MFA denies a real legacy password-only owner cookie and bundle', async () => {
  const f = fixture();
  try {
    const legacy = initialize(f.auth);
    const request = { ...req(legacy.cookies.map(cookie => cookie.split(';')[0]).join('; ')), crmTrustedHttps: true };
    assert.equal(f.auth.readSession(request).id, 'owner');
    const auth = f.restart({ requirePrivilegedMfa: true, publicOrigin: 'https://crm.example.test' });
    assert.equal(auth.readSession(request), null);
    assert.equal(auth.sessionBinding(request), null);
    assert.deepEqual(auth.connected(request).accounts, []);
    assert.throws(() => auth.switchIdentity('owner', request), { code: 'mfa_reauthentication_required' });
    const pending = await auth.login({ email, password }, request);
    assert.equal(pending.mfa.type, 'register');
    assert.equal(pending.user, undefined);
  } finally { f.clean(); }
});

test('configured owner sets their own password with a one-use setup link; CRM data is preserved', () => {
  const f = fixture({ ownerEmail: ` ${email.toUpperCase()} ` });
  try {
    const marker = join(f.directory, 'inbox.sqlite');
    writeFileSync(marker, 'existing CRM data');
    assert.deepEqual(f.auth.status(), { initialized: false, setupRequired: true });
    const link = f.auth.bootstrapUrl;
    assert.match(link, /^http:\/\/127\.0\.0\.1:3000\/login#setup=/);
    assert.equal(f.auth.bootstrapUrl, undefined);
    const token = tokenFrom(link);
    assert.throws(() => f.auth.setup({ email: differentEmail, token, password }, req()), { status: 403 });
    assert.throws(() => f.auth.setup({ email, token, password: 'short' }, req()), /12 a 256/);
    const result = f.auth.setup({ email, token, password }, req());
    assert.deepEqual(result.user, { id: 'owner', email, name: 'Administrador', role: 'owner', workspaceId: 'default', workspaceRole: 'admin', jobRole: 'administrador', permissions: [...allPermissions], permissionRevision: 1, workspace: { id: 'default', name: 'Minha empresa' } });
    assert.match(result.cookie, /HttpOnly; SameSite=Strict; Max-Age=43200/);
    assert.deepEqual(f.auth.readSession(requestFor(result)), result.user);
    assert.equal(f.auth.readSession(req()), null);
    assert.throws(() => f.auth.setup({ email, token, password }, req()), /já foi concluído/);
    assert.equal(readFileSync(marker, 'utf8'), 'existing CRM data');
    f.restart();
    assert.equal(f.auth.status().initialized, true);
    assert.equal(f.auth.bootstrapUrl, undefined);
    assert.equal(f.auth.readSession(requestFor(result)).email, email);
    const bytes = readFileSync(join(f.directory, 'auth.sqlite'));
    assert.equal(bytes.includes(Buffer.from(password)), false);
    assert.equal(bytes.includes(Buffer.from(token)), false);
    assert.equal(bytes.includes(Buffer.from(result.cookie.split('=')[1].split(';')[0])), false);
  } finally { f.clean(); }
});

test('changed or missing configuration preserves credentials, active sessions and existing workspaces', () => {
  const f = fixture();
  try {
    const session = initialize(f.auth);
    const workspace = f.auth.createWorkspace({ name: 'Segunda empresa' }, requestFor(session)).workspace;
    const secondSession = f.auth.switchWorkspace(workspace.id, requestFor(session));
    const memberships = f.auth.listWorkspaces('owner');
    assert.equal(memberships.length, 2);

    for (const ownerEmail of [differentEmail, undefined]) {
      f.restart({ ownerEmail });
      assert.equal(f.auth.bootstrapUrl, undefined);
      assert.deepEqual(f.auth.readSession(requestFor(secondSession)), secondSession.user);
      assert.deepEqual(f.auth.listWorkspaces('owner'), memberships);
      assert.throws(() => f.auth.login({ email: differentEmail, password }, req()), { status: 401 });
      assert.equal(f.auth.login({ email, password }, req()).user.email, email);
    }
  } finally { f.clean(); }
});

test('expired setup token is rejected and a restart rotates it', () => {
  let now = 1000;
  const f = fixture({ clock: () => now, setupTtl: 1000 });
  try {
    const token = tokenFrom(f.auth.bootstrapUrl);
    now += 1001;
    assert.throws(() => f.auth.setup({ email, token, password }, req()), error => error.status === 403);
    f.restart({ ownerEmail: differentEmail });
    const fresh = tokenFrom(f.auth.bootstrapUrl);
    assert.notEqual(fresh, token);
    assert.throws(() => f.auth.setup({ email, token, password }, req()), error => error.status === 403);
    assert.throws(() => f.auth.setup({ email: differentEmail, token: fresh, password }, req()), { status: 403 });
    assert.equal(f.auth.setup({ email, token: fresh, password }, req()).user.email, email);
  } finally { f.clean(); }
});

test('login rate limits failures across email variants, expires sessions, and invalidates logout', () => {
  let now = 1000;
  const f = fixture({ clock: () => now, sessionTtl: 1000, attemptWindow: 5000, maxAttempts: 3 });
  try {
    initialize(f.auth);
    for (const candidate of [email.toUpperCase(), ' '+email+' ', email]) {
      assert.throws(() => f.auth.login({ email: candidate, password: 'wrong' }, req()), error => error.status === 401);
    }
    assert.throws(() => f.auth.login({ email, password }, req()), error => error.status === 429);
    now += 5001;
    const session = f.auth.login({ email: email.toUpperCase(), password }, req());
    assert.equal(f.auth.readSession(requestFor(session)).email, email);
    now += 1001;
    assert.equal(f.auth.readSession(requestFor(session)), null);
    const fresh = f.auth.login({ email, password }, req());
    const logoutCookie = f.auth.logout(requestFor(fresh));
    assert.match(logoutCookie, /Max-Age=0/);
    assert.equal(f.auth.readSession(requestFor(fresh)), null);
  } finally { f.clean(); }
});

test('missing owner in an established authentication database requires restoration', () => {
  const directory = mkdtempSync(join(tmpdir(), 'follow-auth-ownerless-'));
  const db = new DatabaseSync(join(directory, 'auth.sqlite'));
  try {
    db.exec("CREATE TABLE auth_workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL); INSERT INTO auth_workspaces VALUES ('default','Empresa existente',1);");
  } finally { db.close(); }
  try {
    assert.throws(() => createAuth({ directory, ownerEmail: email }), /Restaure a base/);
    const persisted = new DatabaseSync(join(directory, 'auth.sqlite'), { readOnly: true });
    try {
      assert.equal(persisted.prepare('SELECT name FROM auth_workspaces').get().name, 'Empresa existente');
      assert.equal(persisted.prepare("SELECT name FROM sqlite_schema WHERE name='auth_owner'").get(), undefined);
    } finally { persisted.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('recovery revokes sessions without touching CRM data and secure transport marks cookies Secure', () => {
  const f = fixture();
  try {
    const setup = initialize(f.auth);
    const record = f.auth.login({ email, password }, { headers: {}, socket: { remoteAddress: '127.0.0.1', encrypted: true } });
    assert.match(record.cookie, /; Secure$/);
    f.auth.prepareRecovery();
    assert.equal(f.auth.readSession(requestFor(setup)), null);
    assert.equal(f.auth.status().initialized, false);
    const freshToken = tokenFrom(f.auth.bootstrapUrl);
    const newPassword = 'Senha nova privada 2027!';
    f.auth.setup({ email, token: freshToken, password: newPassword }, req());
    assert.throws(() => f.auth.login({ email, password }, req()), error => error.status === 401);
    assert.equal(f.auth.login({ email, password: newPassword }, req()).user.email, email);
  } finally { f.clean(); }
});

test('recovery command refuses a new installation and resets access for the persisted owner', () => {
  const directory = mkdtempSync(join(tmpdir(), 'follow-auth recuperação # '));
  const filename = join(directory, 'auth.sqlite');
  const marker = join(directory, 'inbox.sqlite');
  const reset = () => spawnSync(process.execPath, [fileURLToPath(new URL('../../src/auth/reset.mjs', import.meta.url)), '--confirm'], {
    env: { ...process.env, DATA_DIR: directory, CRM_OWNER_EMAIL: differentEmail, CRM_LEGACY_SQLITE_CHARACTERIZATION: '1' },
    encoding: 'utf8'
  });
  let auth;
  try {
    const missing = reset();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Nenhum proprietário cadastrado/);
    assert.equal(existsSync(filename), false);

    writeFileSync(marker, 'existing CRM data');
    auth = createAuth({ directory, ownerEmail: email });
    const session = initialize(auth);
    const workspace = auth.createWorkspace({ name: 'Segunda empresa' }, requestFor(session)).workspace;
    const memberships = auth.listWorkspaces('owner');
    auth.close();
    auth = undefined;

    const repaired = reset();
    assert.equal(repaired.status, 0);
    assert.match(repaired.stdout, /Recuperação preparada/);
    assert.equal(repaired.stdout.includes('#setup='), false);
    auth = createAuth({ directory });
    assert.equal(auth.readSession(requestFor(session)), null);
    const token = tokenFrom(auth.bootstrapUrl);
    assert.throws(() => auth.setup({ email: differentEmail, token, password }, req()), { status: 403 });
    const newPassword = 'Senha nova privada 2027!';
    assert.equal(auth.setup({ email, token, password: newPassword }, req()).user.email, email);
    assert.throws(() => auth.login({ email, password }, req()), { status: 401 });
    assert.equal(auth.login({ email, password: newPassword, workspaceId: workspace.id }, req()).user.workspaceId, workspace.id);
    assert.deepEqual(auth.listWorkspaces('owner'), memberships);
    assert.equal(readFileSync(marker, 'utf8'), 'existing CRM data');
  } finally { auth?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('HTTP auth routes expose user metadata only and require a session for me', async () => {
  const f = fixture();
  try {
    const responses = [];
    const headers = {};
    const response = { setHeader: (name, value) => { headers[name] = value; } };
    const token = tokenFrom(f.auth.bootstrapUrl);
    const route = async (path, method, payload, request = req()) => f.auth.handleRoute({
      path, method, request, response, readJson: async () => payload,
      json: (_, status, body) => responses.push({ status, body })
    });
    assert.equal(await route('/api/else', 'GET'), false);
    await route('/api/auth/status', 'GET');
    assert.deepEqual(responses.at(-1), { status: 200, body: { initialized: false, setupRequired: true } });
    await route('/api/auth/me', 'GET');
    assert.equal(responses.at(-1).status, 401);
    await route('/api/auth/setup', 'POST', { email: differentEmail, token, password });
    const rejected = responses.at(-1);
    assert.equal(rejected.status, 403);
    assert.equal(rejected.body.error.includes(email), false);
    await route('/api/auth/setup', 'POST', { email, token: 'invalid-token', password });
    assert.deepEqual(responses.at(-1), rejected);
    assert.equal(headers['Set-Cookie'], undefined);
    await route('/api/auth/setup', 'POST', { email, token, password });
    assert.equal(responses.at(-1).status, 201);
    assert.deepEqual(Object.keys(responses.at(-1).body), ['user']);
    const cookie = (Array.isArray(headers['Set-Cookie']) ? headers['Set-Cookie'][0] : headers['Set-Cookie']).split(';')[0];
    await route('/api/auth/status', 'GET');
    assert.deepEqual(responses.at(-1), { status: 200, body: { initialized: true, setupRequired: false } });
    await route('/api/auth/me', 'GET', null, req(cookie));
    assert.equal(responses.at(-1).body.user.email, email);
    await route('/api/auth/logout', 'POST', null, req(cookie));
    assert.equal(responses.at(-1).body.loggedOut, true);
    await route('/api/auth/me', 'GET', null, req(cookie));
    assert.equal(responses.at(-1).status, 401);
    assert.equal(JSON.stringify(responses).includes(password), false);
    assert.equal(JSON.stringify(responses).includes(token), false);
  } finally { f.clean(); }
});

test('platform administration is bound to the active installation owner, never a workspace role or permission list', () => {
  const f = fixture();
  try {
    const initial = initialize(f.auth), request = requestFor(initial);
    const member = f.auth.createTeamMember({name:'Administrador da empresa',email:'tenant-admin@example.test',password,jobRole:'administrador',permissions:[...allPermissions]}, request).member;
    assert.equal(f.auth.isPlatformAdmin(initial.user.id), true);
    assert.equal(f.auth.isPlatformAdmin(member.id), false);
    assert.equal(f.auth.isPlatformAdmin('missing-owner'), false);
    f.restart();
    assert.equal(f.auth.isPlatformAdmin(member.id), false);
    assert.equal(f.auth.isPlatformAdmin(initial.user.id), true);
  } finally { f.clean(); }
});
