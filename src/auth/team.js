import { randomBytes, randomUUID } from 'node:crypto';
import { permissionPresets } from './permissions.js';
import { fail, nameFor, normalizedEmail, emailPattern, roleFor, permissionsFor, delegate, passwordHash, updatedTeamMembership } from './rules.js';

// Equipe da empresa: listagem, cadastro local de membros e alteração de função, permissões e acesso.
export function createTeam({ db, storedPermissions, requireAdmin, activeMembership, validatePassword, transaction, clock, mfa }) {
  function team(workspaceId) {
    return db.prepare('SELECT u.id,u.email,m.* FROM auth_memberships m JOIN auth_users u ON u.id=m.user_id WHERE m.workspace_id=? ORDER BY m.created_at,u.id').all(workspaceId).map(row => ({
      id: row.id, email: row.email, name: row.name, role: row.role, jobRole: row.job_role,
      permissions: storedPermissions(row), permissionRevision: row.permission_revision,
      active: Boolean(row.active), workspaceId: row.workspace_id, protectedOwner: Boolean(row.protected_owner)
    }));
  }
  function validateIdentity(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'Informe nome e e-mail válidos.');
    const name = nameFor(data.name), email = normalizedEmail(data.email);
    if (email.length > 254 || !emailPattern.test(email)) fail(400, 'Informe um e-mail válido.');
    return { name, email };
  }
  // Compatibility for local administration. The public team UI uses the invitation flow.
  function createTeamMember(data, request) {
    const actor = requireAdmin(request), { name, email } = validateIdentity(data);
    const jobRole = roleFor(data.jobRole ?? data.role ?? 'atendente');
    const permissions = permissionsFor(data.permissions ?? permissionPresets[jobRole]);
    delegate(actor, permissions);
    const existing = db.prepare('SELECT * FROM auth_users WHERE email=?').get(email);
    if (!existing) validatePassword(data.password);
    if (existing && activeMembership(actor.workspaceId, existing.id)) fail(409, 'Este usuário já participa desta conta.');
    const role = jobRole === 'administrador' ? 'admin' : 'agent', id = existing?.id ?? randomUUID();
    transaction(() => {
      if (!existing) {
        const salt = randomBytes(16).toString('hex');
        db.prepare('INSERT INTO auth_users VALUES (?,?,?,?,?,?,1,?,?)').run(id, email, name, salt, passwordHash(data.password, salt), 'user', clock(), clock());
      }
      db.prepare(`INSERT INTO auth_memberships (workspace_id,user_id,role,name,active,created_at,job_role,permissions) VALUES (?,?,?,?,1,?,?,?)
        ON CONFLICT(workspace_id,user_id) DO UPDATE SET name=excluded.name,role=excluded.role,job_role=excluded.job_role,permissions=excluded.permissions,permission_revision=permission_revision+1,active=1`)
        .run(actor.workspaceId, id, role, name, clock(), jobRole, JSON.stringify(permissions));
    });
    return { member: team(actor.workspaceId).find(member => member.id === id), existingUser: Boolean(existing) };
  }
  function updateTeamMember(id, data, request) {
    return transaction(() => {
      const actor = requireAdmin(request);
      const members = team(actor.workspaceId);
      const { name, role, jobRole, permissions, active } = updatedTeamMembership(actor, members.find(member => member.id === id), data, members);
      db.prepare('UPDATE auth_memberships SET name=?,role=?,job_role=?,permissions=?,active=?,permission_revision=permission_revision+1 WHERE workspace_id=? AND user_id=?')
        .run(name, role, jobRole, JSON.stringify(permissions), Number(active), actor.workspaceId, id);
      if (!active) revokeMembershipSessions(actor.workspaceId, id, actor.id);
      return { member: team(actor.workspaceId).find(member => member.id === id) };
    });
  }
  function revokeMembershipSessions(workspaceId, userId, actorId) {
    if (mfa.origin) {
      mfa.discardMembership(workspaceId, userId);
      for (const row of db.prepare('SELECT token_hash FROM auth_sessions WHERE user_id=? AND workspace_id=?').all(userId, workspaceId)) {
        mfa.discardFor({ sessionHash: row.token_hash });
        mfa.audit('session_revoked', 'membership_disabled', userId, workspaceId, undefined, actorId);
      }
    }
    db.prepare('DELETE FROM auth_connected WHERE session_hash IN (SELECT token_hash FROM auth_sessions WHERE user_id=? AND workspace_id=?)').run(userId, workspaceId);
    db.prepare('DELETE FROM auth_sessions WHERE user_id=? AND workspace_id=?').run(userId, workspaceId);
  }

  return { team, validateIdentity, createTeamMember, updateTeamMember };
}
