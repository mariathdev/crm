import { randomBytes } from 'node:crypto';
import { withWorkspaceTransaction } from './postgres.js';

export function checkpointProjection({ batchId, domain, batchNumber, transformVersion, manifestSha256, expectedCount }) {
  return [batchId, domain, batchNumber, transformVersion, manifestSha256, expectedCount];
}

/** The projection is a SQL expression defined by the importing module. */
export async function readImportAudit(pool, auditPool, workspaceId, projection, values) {
  if (auditPool === pool || typeof auditPool?.query !== 'function') return { backup: false };
  const lock = randomBytes(8).readBigInt64BE().toString();
  const { rows: [audit] } = await withWorkspaceTransaction(pool, workspaceId, async tx => {
    // A conexão de auditoria só encontra esta reserva quando aponta para a mesma base.
    await tx.query('SELECT pg_catalog.pg_advisory_xact_lock($1::bigint)', [lock]);
    return auditPool.query(`
      SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user
        AND rolname = 'crm_backup' AND rolbypassrls AND NOT rolsuper) AS backup,
        NOT pg_catalog.pg_try_advisory_xact_lock($1::bigint) AS same_database,
        (${projection}) AS workspaces
    `, [lock, ...values]);
  });
  return audit;
}
