import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizePermissions } from '../permissions.js';
import { applyImportBatch } from './import-batches.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from './postgres.js';

function identityBatchId(workspaceId, manifestSha256) {
  const input = JSON.stringify(['follow-leadz.crm.import-memberships', 1, workspaceId, manifestSha256]);
  const digest = createHash('sha256').update(input).digest().subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return digest.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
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
  const batch = {
    batchId: identityBatchId(workspaceId, manifestSha256), domain: 'identidade',
    batchNumber: 1, transformVersion: 1, manifestSha256, expectedCount: expected.length
  };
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
