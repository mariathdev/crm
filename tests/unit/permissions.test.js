import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAuth } from '../../src/auth/index.js';
import { allPermissions, permissionPresets, hasPermission, canAccessLead, permissionMetadata } from '../../src/auth/permissions.js';
const email = 'proprietario@example.test', password = 'Uma senha privada forte 2026!';
const request = cookie => ({ headers: cookie ? { cookie } : {}, socket: { remoteAddress: '127.0.0.1' } });
const cookie = result => (result.cookies || [result.cookie]).map(item => item.split(';')[0]).join('; ');
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'follow-permissions-'));
  let auth = createAuth({ directory, ownerEmail: email });
  const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
  const owner = request(cookie(auth.setup({ email, password, token }, request())));
  return { get auth() { return auth; }, owner, restart() { auth.close(); auth = createAuth({ directory }); }, close() { auth.close(); rmSync(directory, { recursive: true, force: true }); } };
}

test('catalog and presets use known unique capabilities; role names never bypass permissions', () => {
  const metadata = permissionMetadata();
  assert.equal(new Set(allPermissions).size, allPermissions.length);
  for (const selected of Object.values(metadata.presets)) assert.ok(selected.every(id => allPermissions.includes(id)));
  assert.equal(hasPermission({ role: 'owner', workspaceRole: 'admin', permissions: [] }, 'team.manage'), false);
  assert.equal(hasPermission({ permissions: ['not.real'] }, 'not.real'), false);
});

test('explicit selections control access immediately, survive restart, and label changes grant nothing', () => {
  const f = fixture();
  try {
    const created = f.auth.createTeamMember({ name: 'Ana', email: 'ana@example.com', password, jobRole: 'administrador', permissions: ['inbox.view', 'leads.view'] }, f.owner).member;
    const session = request(cookie(f.auth.login({ email: created.email, password }, request())));
    assert.equal(f.auth.readSession(session).workspaceRole, 'admin');
    assert.throws(() => f.auth.requirePermission(session, 'team.manage'), error => error.status === 403 && error.code === 'permission_denied');
    const revision = f.auth.readSession(session).permissionRevision;
    f.auth.updateTeamMember(created.id, { jobRole: 'gerente', permissions: [] }, f.owner);
    assert.deepEqual(f.auth.readSession(session).permissions, []);
    assert.ok(f.auth.readSession(session).permissionRevision > revision);
    f.restart();
    assert.deepEqual(f.auth.readSession(session).permissions, []);
    f.auth.updateTeamMember(created.id, { jobRole: 'administrador' }, f.owner);
    assert.deepEqual(f.auth.readSession(session).permissions, []);
    f.auth.updateTeamMember(created.id, { active: false }, f.owner);
    assert.equal(f.auth.readSession(session), null);
  } finally { f.close(); }
});

test('delegation cannot grant capabilities the actor lacks or alter the protected company owner', () => {
  const f = fixture();
  try {
    const manager = f.auth.createTeamMember({ name: 'Gerente', email: 'manager@example.com', password, jobRole: 'gerente', permissions: ['team.manage','team.view','inbox.view'] }, f.owner).member;
    const managerRequest = request(cookie(f.auth.login({ email: manager.email, password }, request())));
    assert.throws(() => f.auth.createInvitation({ name: 'Alguém', email: 'new@example.com', jobRole: 'atendente', permissions: ['ai.manage'] }, managerRequest), error => error.status === 403 && error.code === 'permission_delegation_denied');
    assert.throws(() => f.auth.updateTeamMember(manager.id, { permissions: allPermissions }, managerRequest), error => error.status === 403);
    assert.throws(() => f.auth.updateTeamMember('owner', { active: false }, managerRequest), error => error.code === 'protected_owner');
    assert.throws(() => f.auth.updateTeamMember('owner', { permissions: [] }, f.owner), error => error.code === 'protected_owner');
    const invited = f.auth.createInvitation({ name: 'Permitido', email: 'limited@example.com', jobRole: 'administrador', permissions: ['inbox.view'] }, managerRequest);
    assert.deepEqual(invited.invitation.permissions, ['inbox.view']);
    assert.equal(invited.invitation.jobRole, 'administrador');
  } finally { f.close(); }
});

test('lead scopes distinguish own, unassigned and all-company data independently of role names', () => {
  const own = { id: 'a', workspaceRole: 'admin', permissions: ['leads.view'] };
  assert.equal(canAccessLead(own, { assigned_user_id: 'a' }), true);
  assert.equal(canAccessLead(own, { assigned_user_id: 'b' }), false);
  assert.equal(canAccessLead(own, { assigned_user_id: null }), false);
  assert.equal(canAccessLead({ ...own, permissions: [...own.permissions, 'leads.view_unassigned'] }, { assigned_user_id: null }), true);
  assert.equal(canAccessLead({ ...own, permissions: [...own.permissions, 'leads.view_all'] }, { assigned_user_id: 'b' }), true);
  assert.equal(canAccessLead({ ...own, permissions: ['leads.view_all'] }, { assigned_user_id: 'b' }), false);
  assert.ok(permissionPresets.gerente.includes('dashboard.view_team'));
  assert.ok(!permissionPresets.closer.includes('leads.view_unassigned'));
});

test('HTTP team routes require actual capabilities and expose a minimal attendance directory', async () => {
  const f = fixture();
  try {
    const member = f.auth.createTeamMember({ name: 'Atendente', email: 'attendant@example.com', password, jobRole: 'atendente', permissions: ['inbox.view'] }, f.owner).member;
    const session = request(cookie(f.auth.login({ email: member.email, password }, request())));
    let result;
    const route = (path, method, payload, req = session) => f.auth.handleRoute({ path, method, request: req, response: { setHeader() {} }, readJson: async () => payload, json: (_, status, body) => { result = { status, body }; } });
    await route('/api/team', 'GET'); assert.equal(result.status, 403);
    await route('/api/team/directory', 'GET'); assert.equal(result.status, 200);
    assert.ok(result.body.members.every(item => Object.keys(item).sort().join(',') === 'id,name'));
    await route('/api/team', 'POST', { name: 'Novo' }, f.owner); assert.equal(result.status, 410);
    assert.equal(result.body.code, 'invitation_required');
    assert.equal(await route('/api/team/invitations', 'GET', null, f.owner), false);
  } finally { f.close(); }
});
