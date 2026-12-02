import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isCanonicalIdentityEmail } from '../../auth/index.js';
import { allPermissions, normalizeStoredMembershipPermissions, permissionPresets, roles } from '../../auth/permissions.js';
import { inventoryLegacyCopy } from './inventory.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';

const userIdPattern = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|owner)$/;
const jobRoles = new Set(roles.map(role => role.id));
const inboxReferences = [
  ['leads', 'assigned_user_id'], ['messages', 'sender_user_id'], ['lead_events', 'user_id'],
  ['handling_sessions', 'user_id'], ['scheduled_messages', 'sender_user_id']
];

function identityError(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_IDENTITY_INVALID' });
}

function columnNames(database, table) {
  return new Set(database.prepare(`PRAGMA main.table_info(${table})`).all().map(row => row.name));
}

function membershipPermissions(row, protectedOwner, hasPermissions) {
  if (!hasPermissions) {
    return [...(protectedOwner || row.role === 'admin' ? allPermissions : permissionPresets.atendente)];
  }
  let permissions;
  try {
    const parsed = JSON.parse(row.permissions);
    if (Array.isArray(parsed) && parsed.every(id => typeof id === 'string')) {
      permissions = normalizeStoredMembershipPermissions(parsed);
    }
  } catch {
    throw identityError('As permissões armazenadas no vínculo legado são inválidas.');
  }
  if (!permissions || (protectedOwner && permissions.length !== allPermissions.length)) {
    throw identityError('As permissões armazenadas no vínculo legado não correspondem ao tipo de vínculo.');
  }
  return permissions;
}

function readMemberships(database, users, workspaces) {
  const columns = columnNames(database, 'auth_memberships');
  const fields = ['job_role', 'permissions', 'permission_revision', 'protected_owner']
    .map(column => columns.has(column) ? column : `NULL AS ${column}`);
  const rows = database.prepare(`SELECT workspace_id, user_id, role, active, ${fields.join(', ')}
    FROM main.auth_memberships ORDER BY workspace_id, user_id`).all();
  const hasPermissions = columns.has('permissions');
  const hasJobRole = columns.has('job_role');
  const hasRevision = columns.has('permission_revision');
  const hasOwnerFlag = columns.has('protected_owner');
  return rows.map(row => {
    const { workspace_id: workspaceId, user_id: userId, role } = row;
    const approvedRole = role === 'admin' || role === 'agent';
    const defaultJobRole = role === 'admin' ? 'administrador' : 'atendente';
    const jobRole = hasJobRole ? row.job_role : defaultJobRole;
    const permissionRevision = hasRevision ? row.permission_revision : 1;
    const rootOwner = workspaceId === 'default' && userId === 'owner';
    const protectedOwner = hasOwnerFlag ? row.protected_owner === 1 : rootOwner;
    if (!workspaces.has(workspaceId) || !users.has(userId) || !approvedRole || !jobRoles.has(jobRole)
      || ![0, 1].includes(row.active) || (hasOwnerFlag && ![0, 1].includes(row.protected_owner))
      || !Number.isSafeInteger(permissionRevision) || permissionRevision < 1
      || (protectedOwner && (row.active !== 1 || !users.get(userId).active))) {
      throw identityError('O vínculo legado possui referência, estado ou função inválida.');
    }
    return { workspaceId, userId, role, jobRole, active: row.active === 1, protectedOwner, permissionRevision,
      permissions: membershipPermissions(row, protectedOwner, hasPermissions) };
  });
}

function readIdentity(database, tables) {
  if (!tables.has('auth_users') || !tables.has('auth_memberships')) {
    throw identityError('A cópia precisa conter identidades e vínculos da instalação.');
  }
  const owners = database.prepare('SELECT id, email FROM main.auth_owner').all();
  const ownerIdentity = database.prepare("SELECT email FROM main.auth_users WHERE id = 'owner'").get();
  if (owners.length !== 1 || owners[0].id !== 1 || !isCanonicalIdentityEmail(owners[0].email)
    || owners[0].email !== ownerIdentity?.email) {
    throw identityError('O cadastro do proprietário da instalação diverge da sua identidade.');
  }
  const users = new Map();
  const emails = new Set();
  for (const { id, email, global_role: globalRole, active } of database.prepare(
    'SELECT id, email, global_role, active FROM main.auth_users ORDER BY id').iterate()) {
    if (typeof id !== 'string' || !userIdPattern.test(id) || users.has(id)
      || !isCanonicalIdentityEmail(email) || emails.has(email)
      || globalRole !== (id === 'owner' ? 'owner' : 'user') || ![0, 1].includes(active)) {
      throw identityError('A base contém uma identidade legada inválida.');
    }
    users.set(id, { id, globalRole, active: active === 1 });
    emails.add(email);
  }
  const workspaces = new Set();
  for (const { id } of database.prepare('SELECT id FROM main.auth_workspaces ORDER BY id').iterate()) {
    if (!isPostgresWorkspaceId(id) || workspaces.has(id)) throw identityError('A base contém uma empresa legada inválida.');
    workspaces.add(id);
  }
  const memberships = readMemberships(database, users, workspaces);
  const owner = memberships.find(row => row.workspaceId === 'default' && row.userId === 'owner');
  if (!owner?.protectedOwner || !owner.active || !users.get('owner')?.active) {
    throw identityError('A instalação não tem vínculo ativo do proprietário na empresa raiz.');
  }
  return { ownerId: 'owner', users: [...users.values()], workspaceIds: [...workspaces], memberships };
}

function readAuthorReferences(database, tables, workspaceId, membershipIds) {
  const summary = [];
  function addReferences(table, column, sql) {
    let total = 0;
    for (const { id } of database.prepare(sql).iterate()) {
      if (!membershipIds.has(id)) throw identityError('Uma autoria ou atribuição da caixa de entrada não tem vínculo na sua empresa.');
      total += 1;
    }
    summary.push({ workspaceId, table, column, distinctAuthors: total });
  }
  for (const [table, column] of inboxReferences) {
    if (!tables.has(table) || !columnNames(database, table).has(column)) continue;
    addReferences(table, column, `SELECT DISTINCT ${column} AS id FROM main.${table}
      WHERE ${column} IS NOT NULL AND ${column} <> ''`);
  }
  if (tables.has('lead_events') && columnNames(database, 'lead_events').has('details')) {
    addReferences('lead_events', 'details.userId', `SELECT DISTINCT id FROM (
      SELECT json_extract(details, '$.userId') AS id FROM main.lead_events WHERE type = 'assignment'
    ) AS assignments WHERE id IS NOT NULL AND id <> ''`);
  }
  return summary;
}

/** Reconcilia identidade sem projetar senhas, nomes, endereços ou estado temporário de autenticação. */
export async function reconcileLegacyIdentity(directory, expectedInventory, { inspectInbox } = {}) {
  if (expectedInventory?.formatVersion !== 1) throw new TypeError('Informe o inventário da cópia congelada.');
  let identity;
  const membersByWorkspace = new Map();
  const authorReferences = [];
  const inventory = await inventoryLegacyCopy(directory, ({ database, tables, file, workspaceId }) => {
    if (file === 'auth.sqlite') {
      identity = readIdentity(database, tables);
      for (const id of identity.workspaceIds) membersByWorkspace.set(id, new Set());
      for (const member of identity.memberships) {
        const members = membersByWorkspace.get(member.workspaceId);
        if (members.has(member.userId)) throw identityError('A cópia tem um vínculo duplicado na mesma empresa.');
        members.add(member.userId);
      }
    } else if (workspaceId && file.endsWith('inbox.sqlite')) {
      authorReferences.push(...readAuthorReferences(database, tables, workspaceId, membersByWorkspace.get(workspaceId)));
      inspectInbox?.(database, workspaceId, tables);
    }
  });
  if (!isDeepStrictEqual(inventory, expectedInventory)) {
    throw Object.assign(new Error('A cópia de identidade diverge do inventário congelado.'), { code: 'LEGACY_INVENTORY_MISMATCH' });
  }
  if (inventory.workspaces.some(workspace => workspace.provisioned
    && workspace.databases.some(database => database.scope === 'required' && database.status === 'missing'))) {
    throw identityError('Uma empresa provisionada está sem o banco obrigatório da caixa de entrada.');
  }
  const manifestSha256 = createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  return { ...identity, manifestSha256, authorReferences };
}
