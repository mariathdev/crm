import { isDeepStrictEqual } from 'node:util';
import { normalizePermissions } from '../../auth/permissions.js';
import { applyImportBatch, deterministicImportBatchId } from './batches.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';

const actorPattern = /^(owner|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

export function identityBatchId(workspaceId, manifestSha256) {
  return deterministicImportBatchId(['follow-leadz.crm.import-memberships', 1, workspaceId, manifestSha256]);
}

export function identityBatchMetadata(workspaceId, manifestSha256, expectedCount) {
  return { batchId: identityBatchId(workspaceId, manifestSha256), domain: 'identidade',
    batchNumber: 1, transformVersion: 1, manifestSha256, expectedCount };
}

export function isLegacyActorId(value) {
  return value === null || value === '' || (typeof value === 'string' && actorPattern.test(value));
}

export async function hasImportedActors(tx, { workspaceId, identityBatchId, sourceManifestSha256 }, actorIds) {
  const actors = [...new Set(actorIds.filter(Boolean))];
  const { rows: [checkpoint] } = await tx.query(`
    SELECT pg_catalog.count(m.user_id)::integer AS actors FROM crm.import_batches b
    LEFT JOIN crm.imported_memberships m ON m.workspace_id = b.workspace_id AND m.batch_id = b.batch_id
      AND m.user_id = ANY($3::text[])
    WHERE b.workspace_id = $1 AND b.batch_id = $2 AND b.domain = 'identidade' AND b.manifest_sha256 = $4
      AND b.batch_number = 1 AND b.transform_version = 1
    GROUP BY b.batch_id
  `, [workspaceId, identityBatchId, actors, Buffer.from(sourceManifestSha256, 'hex')]);
  return checkpoint?.actors === actors.length;
}

export async function matchesImportedActivity(tx, { workspaceId, identityBatchId }, actors) {
  const expected = new Map();
  for (const [id, active] of actors) {
    if (expected.has(id) && expected.get(id) !== active) return false;
    expected.set(id, active);
  }
  const { rows } = await tx.query(`SELECT user_id AS id, active AND user_active AS active
    FROM crm.imported_memberships WHERE workspace_id=$1 AND batch_id=$2 AND user_id=ANY($3::text[])`,
  [workspaceId, identityBatchId, [...expected.keys()]]);
  return rows.length === expected.size && rows.every(({ id, active }) => expected.get(id) === active);
}

function selectWorkspaceMemberships(snapshot, workspaceId) {
  const { manifestSha256, workspaceIds, users, memberships } = snapshot ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || typeof manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifestSha256)
    || !Array.isArray(workspaceIds) || !workspaceIds.includes(workspaceId) || !Array.isArray(users) || !Array.isArray(memberships)) {
    throw new TypeError('Informe a empresa e a projeção de identidade reconciliada.');
  }
  const globalState = new Map(users.map(user => [user.id, user.active]));
  return memberships.filter(member => member.workspaceId === workspaceId).map(member => {
    const userActive = globalState.get(member.userId);
    if (typeof userActive !== 'boolean') throw new TypeError('O vínculo não tem estado de identidade reconciliado.');
    if (!Number.isSafeInteger(member.permissionRevision) || member.permissionRevision < 1) {
      throw new TypeError('A revisão do vínculo reconciliado é inválida.');
    }
    return {
      user_id: member.userId, role: member.role, job_role: member.jobRole,
      active: member.active, user_active: userActive, protected_owner: member.protectedOwner,
      permission_revision: String(member.permissionRevision), permissions: normalizePermissions(member.permissions)
    };
  }).sort((a, b) => a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0);
}

/** Registra somente vínculos da projeção reconciliada em um lote de ensaio por empresa. */
export async function importLegacyMemberships(pool, snapshot, workspaceId) {
  const expected = selectWorkspaceMemberships(snapshot, workspaceId);
  const { manifestSha256 } = snapshot;
  const batch = identityBatchMetadata(workspaceId, manifestSha256, expected.length);
  const keys = [workspaceId, batch.batchId];
  async function compareRows(tx) {
    const { rows } = await tx.query(`
      SELECT user_id, role, job_role, active, user_active, protected_owner, permission_revision::text, permissions
      FROM crm.imported_memberships WHERE workspace_id = $1 AND batch_id = $2
      ORDER BY user_id COLLATE "C"
    `, keys);
    if (!isDeepStrictEqual(rows, expected)) {
      throw Object.assign(new Error('Os vínculos persistidos divergem da projeção reconciliada.'), { code: 'IMPORT_MEMBERSHIPS_MISMATCH' });
    }
  }
  const checkpoint = await applyImportBatch(pool, workspaceId, batch, async tx => {
    const { rowCount } = await tx.query(`
      INSERT INTO crm.imported_memberships (workspace_id, batch_id, user_id, role, job_role,
        active, user_active, protected_owner, permission_revision, permissions)
      SELECT $1, $2, user_id, role, job_role, active, user_active, protected_owner, permission_revision, permissions
      FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS data(user_id text, role text, job_role text,
        active boolean, user_active boolean, protected_owner boolean, permission_revision bigint, permissions text[])
    `, [...keys, JSON.stringify(expected)]);
    await compareRows(tx);
    return rowCount;
  });
  if (checkpoint.replayed) await withWorkspaceTransaction(pool, workspaceId, compareRows);
  return checkpoint;
}
