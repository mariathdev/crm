import { createPublicKey } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { COSEALG, cose, decodeCredentialPublicKey, isoCBOR } from '@simplewebauthn/server/helpers';
import { isCanonicalIdentityEmail } from '../../auth/index.js';
import { allPermissions, normalizeStoredMembershipPermissions, roles } from '../../auth/permissions.js';
import { isLegacyActorId } from '../import/memberships.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';

function invalid() {
  return Object.assign(new Error('A identidade legada não pôde ser conferida.'), { code: 'DEMO_IDENTITY_SOURCE_INVALID' });
}

function checked(active) {
  if (active !== 0 && active !== 1) throw invalid();
  return active === 1;
}

function withIdentityDatabase(directory, write, operation) {
  const path = join(directory, 'auth.sqlite');
  if (!existsSync(path)) throw invalid();
  const url = pathToFileURL(path);
  url.searchParams.set('mode', write ? 'rw' : 'ro');
  const source = new DatabaseSync(url, { readOnly: !write });
  try {
    source.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const result = operation(source);
    source.exec('COMMIT');
    return result;
  } catch {
    throw invalid();
  } finally { source.close(); }
}

function validatedPublicKey(bytes) {
  const { COSEKEYS: key, COSEKTY: type, COSECRV: curve } = cose;
  const raw = Buffer.from(bytes);
  const decoded = decodeCredentialPublicKey(raw);
  if (!(decoded instanceof Map) || !Buffer.from(isoCBOR.encode(decoded)).equals(raw)) throw invalid();
  const coordinates = decoded.get(key.alg) === COSEALG.ES256 && decoded.get(key.kty) === type.EC2
    && decoded.get(key.crv) === curve.P256;
  const modulus = decoded.get(key.alg) === COSEALG.RS256 && decoded.get(key.kty) === type.RSA;
  const allowed = coordinates ? [1, 2, 3, 4, 5, key.crv, key.x, key.y] : [1, 2, 3, 4, 5, key.n, key.e];
  if ((!coordinates && !modulus) || [...decoded.keys()].some(field => !allowed.includes(field))) throw invalid();
  function component(field, size) {
    const value = decoded.get(field);
    if (!(value instanceof Uint8Array) || !value.byteLength || (size !== undefined && value.byteLength !== size)) throw invalid();
    return Buffer.from(value).toString('base64url');
  }
  const jwk = coordinates ? { kty: 'EC', crv: 'P-256', x: component(key.x, 32), y: component(key.y, 32) }
    : { kty: 'RSA', n: component(key.n), e: component(key.e) };
  const publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  if (modulus) {
    const { modulusLength, publicExponent } = publicKey.asymmetricKeyDetails;
    if (modulusLength < 2048 || publicExponent < 3n || publicExponent % 2n === 0n) throw invalid();
  }
  return raw.toString('base64url');
}

function readLegacyFactors(source, usersById, expectedOrigin) {
  const policy = source.prepare('SELECT origin FROM auth_mfa_policy WHERE id=1').get();
  const rows = source.prepare(`SELECT id,reference,user_id,origin,public_key,counter,device_type,backed_up,
    created_at,last_used_at FROM auth_mfa_credentials ORDER BY id COLLATE BINARY`).all();
  if (!policy) {
    if (rows.length) throw invalid();
    return null;
  }
  if (policy.origin !== expectedOrigin) throw invalid();
  const userCounts = new Map();
  const credentials = rows.map(row => {
    const { id, reference, user_id: userId, origin, public_key, counter, device_type, backed_up, created_at: createdAt,
      last_used_at: lastUsedAt } = row;
    if (!usersById.has(userId) || origin !== policy.origin || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(id)
      || Buffer.from(id, 'base64url').toString('base64url') !== id
      || typeof reference !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(reference)
      || !(public_key instanceof Uint8Array) || public_key.byteLength < 1 || public_key.byteLength > 4096
      || !Number.isSafeInteger(counter) || counter < 0 || counter > 4294967295
      || !['singleDevice', 'multiDevice'].includes(device_type) || (device_type === 'singleDevice' && backed_up !== 0)
      || !Number.isSafeInteger(createdAt) || createdAt < 1
      || (lastUsedAt !== null && (!Number.isSafeInteger(lastUsedAt) || lastUsedAt < createdAt))) throw invalid();
    const count = (userCounts.get(userId) ?? 0) + 1;
    if (count > 5) throw invalid();
    userCounts.set(userId, count);
    return { userId, record: { id, origin, reference, public_key: validatedPublicKey(public_key),
      counter, device_type, backedUp: checked(backed_up), createdAt, lastUsedAt } };
  });
  if (!userCounts.has('owner')) throw invalid();
  return { origin: policy.origin, credentials };
}

function readIdentity(source, ownerEmail, expectedOrigin) {
  const workspaces = source.prepare('SELECT id,name,created_at AS createdAt FROM auth_workspaces ORDER BY id').all().map(row => ({ ...row }));
  const users = source.prepare('SELECT id,email,name,salt,password_hash AS "passwordHash",global_role AS "globalRole",active FROM auth_users ORDER BY id').all()
    .map(row => ({ ...row, active: checked(row.active) }));
  const memberships = source.prepare(`SELECT workspace_id AS "workspaceId",user_id AS "userId",name,role,
    job_role AS "jobRole",permissions,permission_revision AS "permissionRevision",created_at AS "createdAt",active,protected_owner AS "protectedOwner"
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
    const { workspaceId, userId, name, role, jobRole, permissions, permissionRevision, protectedOwner, active, createdAt } = row;
    if (!workspaceIds.has(workspaceId) || !usersById.has(userId) || typeof name !== 'string'
      || !['admin', 'agent'].includes(role) || !jobRoles.has(jobRole) || !Number.isSafeInteger(createdAt)
      || !Number.isSafeInteger(permissionRevision) || permissionRevision < 1) throw invalid();
    if (protectedOwner) {
      if (!active || !usersById.get(userId).active || permissions.length !== allPermissions.length) throw invalid();
      owners.add(workspaceId);
    }
  }
  if (owners.size !== workspaces.length || !memberships.some(row => row.workspaceId === 'default' && row.userId === 'owner' && row.protectedOwner)) throw invalid();
  const webAuthn = readLegacyFactors(source, usersById, expectedOrigin);
  return { workspaces, users, memberships, ...(webAuthn && { webAuthn }) };
}

export function readDemoLegacyIdentity(directory, ownerEmail, expectedOrigin) {
  return withIdentityDatabase(directory, false, source => readIdentity(source, ownerEmail, expectedOrigin));
}

export function applyDemoLegacyIdentityReturn(directory, ownerEmail, { snapshot, changes }) {
  return withIdentityDatabase(directory, true, source => {
    if (!isDeepStrictEqual(readIdentity(source, ownerEmail), snapshot)) throw invalid();
    const update = source.prepare(`UPDATE auth_memberships SET name=?,role=?,job_role=?,permissions=?,active=?,permission_revision=?
      WHERE workspace_id=? AND user_id=? AND permission_revision=?`);
    for (const { before, after } of changes) {
      const { name, role, jobRole, permissions, active, permissionRevision, workspaceId, userId } = after;
      const result = update.run(name, role, jobRole, JSON.stringify(permissions), Number(active), permissionRevision,
        workspaceId, userId, before.permissionRevision);
      if (result.changes !== 1) throw invalid();
    }
    source.exec('DELETE FROM auth_connected; DELETE FROM auth_sessions; DELETE FROM auth_bundles; DELETE FROM auth_mfa_challenges;');
    return changes.length;
  });
}
