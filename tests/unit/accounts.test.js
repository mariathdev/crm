import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, scryptSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createAuth } from '../../src/auth/index.js';
import { canAccessLead } from '../../src/auth/permissions.js';
import { enforceRoutePermissions } from '../../src/auth/route-permissions.js';

const email = 'proprietario@example.test';
const password = 'Senha de teste privada 2026!';
const tokenFrom = url => new URLSearchParams(new URL(url).hash.slice(1)).get('setup');
function request(cookie = '', headers = {}) { return { headers: { ...(cookie && { cookie }), ...headers }, socket: { remoteAddress: '127.0.0.1' } }; }
function applyCookies(previous, result) {
  const jar = new Map(String(previous || '').split(';').map(item => item.trim()).filter(Boolean).map(item => { const at = item.indexOf('='); return [item.slice(0, at), item.slice(at + 1)]; }));
  for (const cookie of result.cookies || (Array.isArray(result) ? result : [result.cookie || result])) {
    if (typeof cookie !== 'string') continue;
    const value = cookie.split(';')[0], at = value.indexOf('=');
    if (/Max-Age=0(?:;|$)/.test(cookie)) jar.delete(value.slice(0, at));
    else jar.set(value.slice(0, at), value.slice(at + 1));
  }
  return [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
}
function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'follow-accounts-'));
  let auth = createAuth({ directory, ownerEmail: email, ...options });
  const setup = auth.setup({ email, password, token: tokenFrom(auth.bootstrapUrl) }, request());
  const jar = applyCookies('', setup);
  return { directory, get auth() { return auth; }, jar, restart() { auth.close(); auth = createAuth({ directory, ...options }); }, clean() { auth.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('migrates the original owner, password and live session without touching CRM files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'follow-owner-migration-'));
  const salt = 'migration-salt';
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  const rawSession = 'A'.repeat(43), sessionHash = createHash('sha256').update(rawSession).digest('hex');
  const old = new DatabaseSync(join(directory, 'auth.sqlite'));
  old.exec('CREATE TABLE auth_owner(id INTEGER PRIMARY KEY,email TEXT,salt TEXT,password_hash TEXT,updated_at INTEGER); CREATE TABLE auth_sessions(token_hash TEXT PRIMARY KEY,created_at INTEGER,expires_at INTEGER);');
  old.prepare('INSERT INTO auth_owner VALUES(1,?,?,?,?)').run(email, salt, hash, Date.now());
  old.prepare('INSERT INTO auth_sessions VALUES(?,?,?)').run(sessionHash, Date.now(), Date.now() + 100000);
  old.close();
  writeFileSync(join(directory, 'inbox.sqlite'), 'existing lead data');
  writeFileSync(join(directory, 'ai-vault.key'), 'existing vault marker');
  let auth;
  try {
    auth = createAuth({ directory });
    assert.equal(auth.status().initialized, true);
    assert.equal(auth.bootstrapUrl, undefined);
    assert.equal(auth.readSession(request(`follow_leadz_session=${rawSession}`)).workspaceId, 'default');
    assert.equal(auth.login({ email, password }, request()).user.id, 'owner');
    assert.equal(auth.workspaceDirectory('default'), resolve(directory));
    assert.equal(readFileSync(join(directory, 'inbox.sqlite'), 'utf8'), 'existing lead data');
    assert.equal(readFileSync(join(directory, 'ai-vault.key'), 'utf8'), 'existing vault marker');
    const signed = auth.login({ email, password }, request());
    const workspace = auth.createWorkspace({ name: 'Outra empresa' }, request(applyCookies('', signed))).workspace;
    assert.equal(auth.workspaceDirectory(workspace.id), resolve(directory, 'workspaces', workspace.id));
    assert.throws(() => auth.workspaceDirectory('../else'), error => error.status === 404);
  } finally { auth?.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('workspace memberships isolate data access, rotate the active session and reject stale account headers', () => {
  const f = fixture();
  try {
    const workspace = f.auth.createWorkspace({ name: 'Empresa B' }, request(f.jar)).workspace;
    const second = f.auth.switchWorkspace(workspace.id, request(f.jar));
    const ownerInB = applyCookies(f.jar, second);
    assert.equal(f.auth.readSession(request(f.jar)), null);
    assert.equal(f.auth.readSession(request(ownerInB)).workspaceId, workspace.id);
    assert.throws(() => f.auth.requireWorkspace(request(ownerInB, { 'x-workspace-id': 'default' })), error => error.status === 409 && error.code === 'workspace_changed');
    assert.equal(f.auth.requireWorkspace(request(ownerInB, { 'x-workspace-id': workspace.id, 'x-user-id': 'owner' })).workspace.name, 'Empresa B');
    assert.throws(() => f.auth.requireWorkspace(request(ownerInB, { 'x-workspace-id': workspace.id, 'x-user-id': 'other-identity' })), error => error.status === 409 && error.code === 'session_changed');
    assert.throws(() => f.auth.createWorkspace({ name: 'Stale identity write' }, request(ownerInB, { 'x-user-id': 'other-identity' })), error => error.code === 'session_changed');
    const member = f.auth.createTeamMember({ name: 'Bia', email: 'bia@example.com', password, role: 'agent' }, request(ownerInB)).member;
    const bia = f.auth.login({ email: member.email, password }, request());
    const biaJar = applyCookies('', bia);
    assert.deepEqual(f.auth.accounts(request(biaJar)).workspaces.map(item => item.id), [workspace.id]);
    assert.throws(() => f.auth.switchWorkspace('default', request(biaJar)), error => error.status === 403);
    assert.throws(() => f.auth.createTeamMember({ name: 'Outro', email: 'outro@example.com', password }, request(biaJar)), error => error.status === 403);
    assert.throws(() => f.auth.updateTeamMember('owner', { active: false }, request(ownerInB)), error => error.status === 409);
    assert.throws(() => f.auth.updateTeamMember(member.id, { password: 'not allowed' }, request(ownerInB)), error => error.status === 400);
  } finally { f.clean(); }
});

test('adding an existing identity to another workspace never resets that identity password', () => {
  const f = fixture();
  try {
    const member = f.auth.createTeamMember({ name: 'Bia Vendas', email: 'bia@example.com', password, role: 'agent' }, request(f.jar)).member;
    const workspace = f.auth.createWorkspace({ name: 'Empresa B' }, request(f.jar)).workspace;
    const switched = f.auth.switchWorkspace(workspace.id, request(f.jar));
    const jar = applyCookies(f.jar, switched);
    const joined = f.auth.createTeamMember({ name: 'Bia Suporte', email: 'bia@example.com', password: 'Outra senha privada 2027!', role: 'admin' }, request(jar));
    assert.equal(joined.existingUser, true);
    assert.equal(joined.member.id, member.id);
    assert.equal(joined.member.name, 'Bia Suporte');
    assert.equal(f.auth.login({ email: member.email, password }, request()).user.email, member.email);
    assert.throws(() => f.auth.login({ email: member.email, password: 'Outra senha privada 2027!' }, request()), error => error.status === 401);
    const bia = f.auth.login({ email: member.email, password }, request());
    assert.equal(f.auth.listWorkspaces(bia.user.id).length, 2);
    assert.equal(f.auth.team('default').find(item => item.id === member.id).name, 'Bia Vendas');
  } finally { f.clean(); }
});

test('all seven persisted presets apply route permissions and lead scope in the active company', () => {
  const f = fixture();
  try {
    const cases = [
      ['atendente', ['POST', '/api/leads/1'], ['POST', '/api/quick-replies'], true, false],
      ['sdr', ['POST', '/api/quick-replies'], ['GET', '/api/dashboard'], true, false],
      ['comercial', ['GET', '/api/dashboard'], ['GET', '/api/dashboard/export'], true, false],
      ['closer', ['GET', '/api/dashboard'], ['GET', '/api/dashboard/export'], false, false],
      ['administrador', ['POST', '/api/channels'], ['GET', '/api/unknown'], true, true],
      ['gerente', ['GET', '/api/dashboard/export'], ['GET', '/api/team/invitations'], true, true],
      ['regional', ['GET', '/api/team/invitations'], ['PUT', '/api/mail/settings'], true, true]
    ];
    for (const [jobRole, [allowedMethod, allowedPath], [deniedMethod, deniedPath], queue, peers] of cases) {
      const memberEmail = `${jobRole}@example.test`;
      const { member } = f.auth.createTeamMember({ name: jobRole, email: memberEmail, password, jobRole }, request(f.jar));
      const { user } = f.auth.login({ email: memberEmail, password }, request());
      assert.equal(user.jobRole, jobRole);
      enforceRoutePermissions({ user, method: allowedMethod, path: allowedPath });
      assert.throws(() => enforceRoutePermissions({ user, method: deniedMethod, path: deniedPath }), { code: 'permission_denied' }, jobRole);
      assert.equal(canAccessLead(user, { assigned_user_id: member.id }), true, jobRole);
      assert.equal(canAccessLead(user, { assigned_user_id: null }), queue, jobRole);
      assert.equal(canAccessLead(user, { assigned_user_id: 'owner' }), peers, jobRole);
      assert.equal(f.auth.isPlatformAdmin(user.id), false, jobRole);
    }

    const workspace = f.auth.createWorkspace({ name: 'Empresa B' }, request(f.jar)).workspace;
    const ownerInB = applyCookies(f.jar, f.auth.switchWorkspace(workspace.id, request(f.jar)));
    const sharedEmail = 'administrador@example.test';
    const { member } = f.auth.createTeamMember({ name: 'Leitura B', email: sharedEmail, jobRole: 'administrador', permissions: ['leads.view'] }, request(ownerInB));
    const memberInA = f.auth.login({ email: sharedEmail, password }, request());
    const memberInB = f.auth.switchWorkspace(workspace.id, request(applyCookies('', memberInA))).user;
    assert.equal(memberInA.user.workspaceId, 'default');
    assert.equal(memberInB.workspaceId, workspace.id);
    assert.equal(memberInA.user.id, member.id);
    assert.equal(memberInB.id, member.id);
    assert.equal(memberInB.jobRole, memberInA.user.jobRole);
    assert.deepEqual(memberInB.permissions, ['leads.view']);
    enforceRoutePermissions({ user: memberInA.user, method: 'POST', path: '/api/channels' });
    assert.throws(() => enforceRoutePermissions({ user: memberInB, method: 'POST', path: '/api/channels' }), { code: 'permission_denied' });
    assert.equal(canAccessLead(memberInB, { assigned_user_id: 'owner' }), false);
    assert.equal(canAccessLead(memberInB, { assigned_user_id: member.id }), true);
  } finally { f.clean(); }
});

test('browser bundles remember credential-validated identities only, preserve workspace choice, and scope logout', () => {
  const f = fixture();
  try {
    const member = f.auth.createTeamMember({ name: 'Bia', email: 'bia@example.com', password, role: 'agent' }, request(f.jar)).member;
    const otherBrowser = f.auth.login({ email, password }, request());
    const otherJar = applyCookies('', otherBrowser);
    assert.throws(() => f.auth.switchIdentity(member.id, request(f.jar)), error => error.status === 403);
    const connected = f.auth.connectIdentity({ email: member.email, password }, request(f.jar));
    let jar = applyCookies(f.jar, connected);
    assert.equal(f.auth.readSession(request(jar)).id, 'owner');
    assert.deepEqual(new Set(f.auth.connected(request(jar)).accounts.map(item => item.id)), new Set(['owner', member.id]));
    assert.throws(() => f.auth.switchIdentity(member.id, request(otherJar)), error => error.status === 403);
    jar = applyCookies(jar, f.auth.switchIdentity(member.id, request(jar)));
    assert.equal(f.auth.readSession(request(jar)).id, member.id);
    const biaCompany = f.auth.createWorkspace({ name: 'Empresa da Bia' }, request(jar)).workspace;
    jar = applyCookies(jar, f.auth.switchWorkspace(biaCompany.id, request(jar)));
    jar = applyCookies(jar, f.auth.switchIdentity('owner', request(jar)));
    assert.equal(f.auth.readSession(request(jar)).workspaceId, 'default');
    jar = applyCookies(jar, f.auth.switchIdentity(member.id, request(jar)));
    assert.equal(f.auth.readSession(request(jar)).workspaceId, biaCompany.id);
    assert.equal(f.auth.allWorkspaces().some(item => item.id === biaCompany.id), true);
    assert.equal(f.auth.listWorkspaces('owner').some(item => item.id === biaCompany.id), false);
    jar = applyCookies(jar, f.auth.logout(request(jar)));
    assert.equal(f.auth.readSession(request(jar)), null);
    assert.deepEqual(f.auth.connected(request(jar)).accounts.map(item => item.id), ['owner']);
    assert.throws(() => f.auth.switchIdentity(member.id, request(jar)), error => error.status === 403);
    jar = applyCookies(jar, f.auth.switchIdentity('owner', request(jar)));
    jar = applyCookies(jar, f.auth.logoutAll(request(jar)));
    assert.equal(f.auth.connected(request(jar)).accounts.length, 0);
    assert.equal(f.auth.readSession(request(otherJar)).id, 'owner');
  } finally { f.clean(); }
});

test('connected identity expiry cannot be renewed just by switching users', () => {
  let now = 1000;
  const f = fixture({ clock: () => now, sessionTtl: 1000 });
  try {
    const member = f.auth.createTeamMember({ name: 'Bia', email: 'bia@example.com', password, role: 'agent' }, request(f.jar)).member;
    const connection = f.auth.connectIdentity({ email: member.email, password }, request(f.jar));
    let jar = applyCookies(f.jar, connection);
    now += 600;
    jar = applyCookies(jar, f.auth.switchIdentity(member.id, request(jar)));
    now += 401;
    assert.equal(f.auth.readSession(request(jar)), null);
    assert.equal(f.auth.connected(request(jar)).accounts.length, 0);
    assert.throws(() => f.auth.switchIdentity('owner', request(jar)), error => error.status === 401);
    const bytes = readFileSync(join(f.directory, 'auth.sqlite'));
    assert.equal(bytes.includes(Buffer.from(password)), false);
  } finally { f.clean(); }
});

test('team disable revokes only that membership and users cannot edit identities outside current workspace', () => {
  const f = fixture();
  try {
    const member = f.auth.createTeamMember({ name: 'Bia', email: 'bia@example.com', password, role: 'agent' }, request(f.jar)).member;
    const bia = f.auth.login({ email: member.email, password }, request());
    const biaJar = applyCookies('', bia);
    f.auth.updateTeamMember(member.id, { active: false }, request(f.jar));
    assert.equal(f.auth.readSession(request(biaJar)), null);
    assert.throws(() => f.auth.login({ email: member.email, password }, request()), error => error.status === 403);
    f.auth.updateTeamMember(member.id, { active: true }, request(f.jar));
    assert.equal(f.auth.readSession(request(biaJar)), null);
    const workspace = f.auth.createWorkspace({ name: 'Empresa B' }, request(f.jar)).workspace;
    const second = applyCookies(f.jar, f.auth.switchWorkspace(workspace.id, request(f.jar)));
    assert.throws(() => f.auth.updateTeamMember(member.id, { name: 'Inválido' }, request(second)), error => error.status === 404);
    assert.equal(f.auth.team('default').find(item => item.id === member.id).name, 'Bia');
  } finally { f.clean(); }
});


test('a stale browser tab cannot connect an identity or log out the newly selected identity', () => {
  const f = fixture();
  try {
    const member = f.auth.createTeamMember({ name: 'Bia', email: 'bia@example.com', password, role: 'agent' }, request(f.jar)).member;
    let jar = applyCookies(f.jar, f.auth.connectIdentity({ email: member.email, password }, request(f.jar)));
    jar = applyCookies(jar, f.auth.switchIdentity(member.id, request(jar)));
    const stale = request(jar, { 'x-user-id': 'owner', 'x-workspace-id': 'default' });
    for (const operation of [
      () => f.auth.connectIdentity({ email, password }, stale),
      () => f.auth.logout(stale),
      () => f.auth.logoutAll(stale)
    ]) assert.throws(operation, error => error.status === 409 && error.code === 'session_changed');
    assert.equal(f.auth.readSession(request(jar)).id, member.id);
    assert.equal(f.auth.connected(request(jar)).accounts.length, 2);
    assert.throws(() => f.auth.logout(request(jar, { 'x-user-id': member.id, 'x-workspace-id': 'not-this-company' })), error => error.status === 409 && error.code === 'workspace_changed');
    jar = applyCookies(jar, f.auth.logout(request(jar, { 'x-user-id': member.id, 'x-workspace-id': 'default' })));
    assert.equal(f.auth.readSession(request(jar)), null);
    assert.equal(f.auth.connected(request(jar)).accounts.length, 1);
    // An expired or already cleared current session can still clear the browser bundle.
    const cleared = f.auth.logoutAll(request(jar, { 'x-user-id': member.id, 'x-workspace-id': 'default' }));
    assert.equal(f.auth.connected(request(applyCookies(jar, cleared))).accounts.length, 0);
  } finally { f.clean(); }
});
