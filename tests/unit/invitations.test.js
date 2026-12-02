import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAuth } from '../../src/auth/index.js';
const email = 'proprietario@example.test', password = 'Uma senha privada forte 2026!';
const request = (cookie, peer = '127.0.0.1') => ({ headers: cookie ? { cookie } : {}, socket: { remoteAddress: peer } });
const cookie = result => (result.cookies || [result.cookie]).map(item => item.split(';')[0]).join('; ');
function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'follow-invitations-'));
  const auth = createAuth({ directory, ownerEmail: email, ...options });
  const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
  const owner = request(cookie(auth.setup({ email, password, token }, request())));
  return { auth, owner, directory, close() { auth.close(); rmSync(directory, { recursive: true, force: true }); } };
}
const input = (email = 'ana@example.com') => ({ name: 'Ana Silva', email, jobRole: 'sdr', permissions: ['inbox.view','inbox.reply','leads.view'] });
const payload = created => ({ workspaceId: created.invitation.workspaceId, token: created.token });

test('an invitation stores a hash only, grants no access before acceptance, consumes once and sets the recipient session', () => {
  const f = fixture();
  try {
    const created = f.auth.createInvitation(input(), f.owner, { publicBaseUrl: 'https://crm.example.com' });
    assert.match(created.url, /^https:\/\/crm.example.com\/invite\/default#token=/);
    assert.equal(f.auth.team('default').some(user => user.email === 'ana@example.com'), false);
    assert.throws(() => f.auth.login({ email: 'ana@example.com', password }, request()), error => error.status === 401);
    const inspected = f.auth.inspectInvitation(payload(created), request());
    assert.equal(inspected.existingUser, false);
    assert.equal(inspected.invitation.workspaceName, 'Minha empresa');
    assert.equal(Object.hasOwn(inspected.invitation, 'token_hash'), false);
    assert.equal(JSON.stringify(f.auth.invitations(f.owner)).includes(created.token), false);
    const accepted = f.auth.acceptInvitation({ ...payload(created), password, name: 'Ana Comercial' }, request());
    assert.equal(accepted.user.email, 'ana@example.com');
    assert.equal(accepted.user.name, 'Ana Comercial');
    assert.deepEqual(accepted.user.permissions, input().permissions);
    assert.equal(f.auth.readSession(request(cookie(accepted))).id, accepted.user.id);
    assert.equal(f.auth.invitations(f.owner).invitations[0].status, 'accepted');
    for (const operation of [() => f.auth.acceptInvitation({ ...payload(created), password }, request()), () => f.auth.inspectInvitation(payload(created), request())]) {
      assert.throws(operation, error => error.status === 410 && error.code === 'invitation_unavailable');
    }
    const raw = readFileSync(join(f.directory, 'auth.sqlite'));
    assert.equal(raw.includes(Buffer.from(created.token)), false);
    assert.equal(raw.includes(Buffer.from(password)), false);
    const stored = new DatabaseSync(join(f.directory, 'auth.sqlite'), { readOnly: true });
    try { assert.notEqual(stored.prepare('SELECT token_hash FROM auth_invitations WHERE id=?').get(created.invitation.id).token_hash, created.token); } finally { stored.close(); }
  } finally { f.close(); }
});

test('existing identities authenticate their own password, never have it reset, and consent to another company', () => {
  const f = fixture();
  try {
    const member = f.auth.createTeamMember({ name: 'Ana original', email: 'ana@example.com', password, role: 'agent' }, f.owner).member;
    const second = f.auth.createWorkspace({ name: 'Empresa B' }, f.owner).workspace;
    const ownerB = request(cookie(f.auth.switchWorkspace(second.id, f.owner)));
    const created = f.auth.createInvitation(input(), ownerB);
    assert.equal(f.auth.isMember(second.id, member.id), false);
    assert.equal(f.auth.inspectInvitation(payload(created), request()).existingUser, true);
    const replacement = 'Senha substituta indevida 2027!';
    assert.throws(() => f.auth.acceptInvitation({ ...payload(created), password: replacement }, request()), error => error.status === 401 && error.code === 'invalid_credentials');
    assert.equal(f.auth.isMember(second.id, member.id), false);
    const accepted = f.auth.acceptInvitation({ ...payload(created), password, name: 'Ana empresa B' }, request());
    assert.equal(accepted.user.id, member.id);
    assert.equal(accepted.user.workspaceId, second.id);
    assert.equal(f.auth.team('default').find(user => user.id === member.id).name, 'Ana original');
    assert.equal(f.auth.login({ email: member.email, password }, request()).user.id, member.id);
    assert.throws(() => f.auth.login({ email: member.email, password: replacement }, request()), error => error.status === 401);
  } finally { f.close(); }
});

test('an already authenticated matching identity can accept without entering a new password', () => {
  const f = fixture();
  try {
    const member = f.auth.createTeamMember({ name: 'Ana', email: 'ana@example.com', password, role: 'agent' }, f.owner).member;
    const recipient = request(cookie(f.auth.login({ email: member.email, password }, request())));
    const workspace = f.auth.createWorkspace({ name: 'Empresa B' }, f.owner).workspace;
    const ownerB = request(cookie(f.auth.switchWorkspace(workspace.id, f.owner)));
    const created = f.auth.createInvitation(input(), ownerB);
    assert.equal(f.auth.inspectInvitation(payload(created), recipient).authenticatedAsRecipient, true);
    const accepted = f.auth.acceptInvitation(payload(created), recipient);
    assert.equal(accepted.user.id, member.id);
    assert.equal(accepted.user.workspaceId, workspace.id);
  } finally { f.close(); }
});

test('expiration, revocation, token rotation and workspace scope reject obsolete invitations', () => {
  let now = 1000;
  const f = fixture({ clock: () => now, invitationTtl: 60 * 60 * 1000, sessionTtl: 48 * 60 * 60 * 1000 });
  try {
    const first = f.auth.createInvitation(input(), f.owner);
    assert.throws(() => f.auth.inspectInvitation({ ...payload(first), workspaceId: 'another' }, request()), error => error.status === 410);
    const rotated = f.auth.resendInvitation(first.invitation.id, f.owner);
    assert.notEqual(first.token, rotated.token);
    assert.throws(() => f.auth.inspectInvitation(payload(first), request()), error => error.status === 410);
    assert.equal(f.auth.inspectInvitation(payload(rotated), request()).invitation.email, 'ana@example.com');
    now += 60 * 60 * 1000 + 1;
    assert.throws(() => f.auth.acceptInvitation({ ...payload(rotated), password }, request()), error => error.status === 410);
    assert.equal(f.auth.invitations(f.owner).invitations[0].status, 'expired');
    const fresh = f.auth.resendInvitation(rotated.invitation.id, f.owner);
    f.auth.revokeInvitation(fresh.invitation.id, f.owner);
    assert.throws(() => f.auth.acceptInvitation({ ...payload(fresh), password }, request()), error => error.status === 410);
    const second = f.auth.createWorkspace({ name: 'Empresa B' }, f.owner).workspace;
    const ownerB = request(cookie(f.auth.switchWorkspace(second.id, f.owner)));
    assert.throws(() => f.auth.resendInvitation(first.invitation.id, ownerB), error => error.status === 404);
    assert.throws(() => f.auth.revokeInvitation(first.invitation.id, ownerB), error => error.status === 404);
  } finally { f.close(); }
});

test('an invitation cannot retain grants after the inviter loses those capabilities', () => {
  const f = fixture();
  try {
    const manager = f.auth.createTeamMember({ name: 'Gerente', email: 'gerente@example.com', password, jobRole: 'gerente', permissions: ['team.manage','inbox.view','inbox.reply'] }, f.owner).member;
    const managerRequest = request(cookie(f.auth.login({ email: manager.email, password }, request())));
    const created = f.auth.createInvitation({ ...input(), permissions: ['inbox.view','inbox.reply'] }, managerRequest);
    f.auth.updateTeamMember(manager.id, { permissions: ['team.manage','inbox.view'] }, f.owner);
    assert.throws(() => f.auth.acceptInvitation({ ...payload(created), password }, request()), error => error.status === 410);
    assert.equal(f.auth.team('default').some(user => user.email === 'ana@example.com'), false);
  } finally { f.close(); }
});

test('delivery states reflect real send results; failed public token attempts are rate limited', () => {
  const f = fixture({ maxAttempts: 2 });
  try {
    const created = f.auth.createInvitation(input(), f.owner);
    assert.equal(created.invitation.deliveryStatus, 'not_sent');
    const failed = f.auth.markInvitationDelivery(created.invitation.id, { status: 'failed', error: 'SMTP indisponível.', deliveryVersion: created.deliveryVersion });
    assert.equal(failed.invitation.deliveryStatus, 'failed');
    assert.equal(failed.invitation.lastSentAt, null);
    const sent = f.auth.markInvitationDelivery(created.invitation.id, { status: 'sent', messageId: 'safe-message-id', deliveryVersion: created.deliveryVersion });
    assert.equal(sent.invitation.deliveryStatus, 'sent');
    assert.ok(sent.invitation.lastSentAt);
    assert.equal(sent.invitation.deliveryError, null);
    const rotated = f.auth.resendInvitation(created.invitation.id, f.owner);
    const stale = f.auth.markInvitationDelivery(created.invitation.id, { status: 'sent', deliveryVersion: created.deliveryVersion });
    assert.equal(stale.stale, true);
    assert.equal(stale.invitation.deliveryStatus, 'not_sent');
    assert.notEqual(created.deliveryVersion, rotated.deliveryVersion);
    const bad = { workspaceId: 'default', token: 'A'.repeat(43) };
    for (let i = 0; i < 2; i++) assert.throws(() => f.auth.inspectInvitation(bad, request(null, 'other-peer')), error => error.status === 410);
    assert.throws(() => f.auth.inspectInvitation(payload(created), request(null, 'other-peer')), error => error.status === 429);
    assert.equal(f.auth.inspectInvitation(payload(rotated), request(null, 'fresh-peer')).invitation.email, 'ana@example.com');
  } finally { f.close(); }
});
