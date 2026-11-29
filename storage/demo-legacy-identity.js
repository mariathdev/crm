import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isCanonicalIdentityEmail } from '../auth.js';
import { allPermissions, normalizeStoredMembershipPermissions, roles } from '../permissions.js';
import { isLegacyActorId } from './import-memberships.js';
import { isPostgresWorkspaceId } from './postgres.js';

function invalid() {
  return Object.assign(new Error('A identidade legada não pôde ser conferida.'), { code: 'DEMO_IDENTITY_SOURCE_INVALID' });
}

function checked(active) {
  if (active !== 0 && active !== 1) throw invalid();
  return active === 1;
}

export function readDemoLegacyIdentity(directory, ownerEmail) {
  const path = join(directory, 'auth.sqlite');
  if (!existsSync(path)) throw invalid();
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec('BEGIN');
    if (source.prepare('SELECT 1 FROM auth_mfa_policy LIMIT 1').get()) throw invalid();
    const workspaces = source.prepare('SELECT id,name,created_at AS createdAt FROM auth_workspaces ORDER BY id').all().map(row => ({ ...row }));
    const users = source.prepare('SELECT id,email,name,salt,password_hash AS "passwordHash",global_role AS "globalRole",active FROM auth_users ORDER BY id').all()
      .map(row => ({ ...row, active: checked(row.active) }));
    const memberships = source.prepare(`SELECT workspace_id AS "workspaceId",user_id AS "userId",name,role,
      job_role AS "jobRole",permissions,permission_revision AS "permissionRevision",active,protected_owner AS "protectedOwner"
      FROM auth_memberships ORDER BY workspace_id,user_id`).all().map(row => {
      const permissions = JSON.parse(row.permissions);
      if (!Array.isArray(permissions) || permissions.some(value => typeof value !== 'string')) throw invalid();
      return { ...row, permissions: normalizeStoredMembershipPermissions(permissions),
        active: checked(row.active), protectedOwner: checked(row.protectedOwner) };
    });
    const workspaceIds = new Set(workspaces.map(row => row.id));
    const usersById = new Map(users.map(row => [row.id, row]));
    const sourceOwner = source.prepare('SELECT email,password_hash AS "passwordHash",salt FROM auth_owner WHERE id=1').get();
    const owner = usersById.get('owner');
    if (!owner?.active || owner.email !== ownerEmail || owner.email !== sourceOwner?.email
      || !owner.passwordHash || owner.passwordHash !== sourceOwner.passwordHash || owner.salt !== sourceOwner.salt
      || !workspaceIds.has('default')) throw invalid();
    for (const { id, name, createdAt } of workspaces) {
      if (!isPostgresWorkspaceId(id) || typeof name !== 'string' || !name.trim() || !Number.isSafeInteger(createdAt)) throw invalid();
    }
    for (const { id, email, name, salt, passwordHash, globalRole } of users) {
      const credentials = salt === null && passwordHash === null
        || /^[a-f0-9]{32}$/.test(salt ?? '') && /^[a-f0-9]{128}$/.test(passwordHash ?? '');
      if (!id || !isLegacyActorId(id) || !isCanonicalIdentityEmail(email) || !email.endsWith('.test') || email.length > 254
        || !credentials || typeof name !== 'string' || !name.trim() || globalRole !== (id === 'owner' ? 'owner' : 'user')) throw invalid();
    }
    const owners = new Set();
    const jobRoles = new Set(roles.map(role => role.id));
    for (const row of memberships) {
      const { workspaceId, userId, name, role, jobRole, permissions, permissionRevision, protectedOwner, active } = row;
      if (!workspaceIds.has(workspaceId) || !usersById.has(userId) || typeof name !== 'string'
        || !['admin', 'agent'].includes(role) || !jobRoles.has(jobRole) || !Number.isSafeInteger(permissionRevision) || permissionRevision < 1) throw invalid();
      if (protectedOwner) {
        if (!active || !usersById.get(userId).active || permissions.length !== allPermissions.length) throw invalid();
        owners.add(workspaceId);
      }
    }
    if (owners.size !== workspaces.length || !memberships.some(row => row.workspaceId === 'default' && row.userId === 'owner' && row.protectedOwner)) throw invalid();
    source.exec('COMMIT');
    return { workspaces, users, memberships };
  } catch {
    throw invalid();
  } finally { source.close(); }
}
