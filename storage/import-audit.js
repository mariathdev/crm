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

function auditFailure(code) {
  return Object.assign(new Error('As conexões da carga OAuth devem compartilhar a base auditada.'), { code });
}

const oauthWriterGate = [0x464c4352, 47];
const holdWriterGate = 'SELECT pg_catalog.pg_advisory_xact_lock($1::integer, $2::integer)';

function bindWriter(pool, role, lock, active) {
  async function attest(client) {
    if (!active()) throw auditFailure('OAUTH_IMPORT_AUDIT_SESSION_LOST');
    const { rows: [proof] } = await client.query(`
      SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolname = $1
        AND NOT rolbypassrls AND NOT rolsuper) AS writer,
        NOT pg_catalog.pg_try_advisory_xact_lock($2::bigint) AS same_database
    `, [role, lock]);
    if (!proof?.writer) throw auditFailure('OAUTH_IMPORT_WRITER_REQUIRED');
    if (!proof.same_database) throw auditFailure('OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH');
  }
  return {
    async connect() {
      const client = await pool.connect();
      try {
        await attest(client);
        return {
          release: discard => client.release(discard),
          async query(sql, values) {
            // The repository transaction keeps the gate until commit or rollback.
            if (sql === 'BEGIN') {
              const result = await client.query(sql);
              await client.query(holdWriterGate, oauthWriterGate);
              await attest(client);
              return result;
            }
            if (sql === 'COMMIT') await attest(client);
            return client.query(sql, values);
          }
        };
      } catch (error) {
        client.release(true);
        throw error;
      }
    }
  };
}

/** One session serializes coordinators and proves the database of each writer transaction. */
export async function withOAuthImportAudit({ pool, auditPool, platformPool }, run) {
  const auditor = await auditPool.connect();
  const lock = randomBytes(8).readBigInt64BE().toString();
  const coordinator = [0x464c4352, 46];
  let serialized = false, locked = false, discard;
  const connectionLost = () => { discard = true; };
  const active = () => locked && !discard;
  auditor.on?.('error', connectionLost);
  try {
    const { rows: [proof] } = await auditor.query(`
      SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user
        AND rolname = 'crm_backup' AND rolbypassrls AND NOT rolsuper) AS backup
    `);
    if (!proof?.backup) throw auditFailure('OAUTH_IMPORT_AUDIT_REQUIRED');
    await auditor.query('SELECT pg_catalog.pg_advisory_lock($1::integer, $2::integer)', coordinator);
    serialized = true;
    // A previous auditor may have disconnected while its writer was still finishing.
    await auditor.query(holdWriterGate, oauthWriterGate);
    const { rows: [reservation] } = await auditor.query('SELECT pg_catalog.pg_try_advisory_lock($1::bigint) AS locked', [lock]);
    if (reservation?.locked !== true) throw auditFailure('OAUTH_IMPORT_AUDIT_DESTINATION_MISMATCH');
    locked = true;
    const bound = { pool: bindWriter(pool, 'crm_runtime', lock, active),
      platformPool: bindWriter(platformPool, 'crm_oauth_archive', lock, active) };
    for (const writer of [bound.platformPool, bound.pool]) {
      const client = await writer.connect();
      client.release();
    }
    return await run({ ...bound, audit: projection => auditor.query(`SELECT (${projection}) AS workspaces`) });
  } finally {
    if (!discard && (locked || serialized)) {
      try {
        const { rows: [result] } = await auditor.query(`
          SELECT (NOT $1::boolean OR pg_catalog.pg_advisory_unlock($2::bigint)) AND
            pg_catalog.pg_advisory_unlock($3::integer, $4::integer) AS released
        `, [locked, lock, ...coordinator]);
        if (result?.released !== true) discard = true;
      } catch { discard = true; }
    }
    locked = false;
    auditor.removeListener?.('error', connectionLost);
    auditor.release(discard);
  }
}
