import { createHash, randomBytes } from 'node:crypto';
import { withWorkspaceTransaction } from './postgres.js';

export function checkpointProjection({ batchId, domain, batchNumber, transformVersion, manifestSha256, expectedCount }) {
  return [batchId, domain, batchNumber, transformVersion, manifestSha256, expectedCount];
}

export function archiveEnvelopeProof({ version, keyId, nonce, tag, ciphertext }) {
  return [version, keyId, createHash('sha256').update(nonce).update(tag).update(ciphertext).digest('hex')];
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

const holdWriterGate = 'SELECT pg_catalog.pg_advisory_xact_lock($1::integer, $2::integer)';
const emailWriterFailures = new Map([
  ['EMAIL_IMPORT_WRITER_REQUIRED', 'A carga de e-mail exige o papel crm_runtime.'],
  ['EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A escrita de e-mail deve usar a base auditada.'],
  ['EMAIL_IMPORT_AUDIT_SESSION_LOST', 'A sessão de auditoria da carga de e-mail foi perdida.']
]);

export function emailImportAuditError(code) {
  const message = emailWriterFailures.get(code);
  return message ? Object.assign(new Error(message), { code }) : null;
}

function bindWriter(pool, role, lock, active, writerGate, auditFailure) {
  async function attest(client) {
    if (!active()) throw auditFailure('AUDIT_SESSION_LOST');
    const { rows: [proof] } = await client.query(`
      SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolname = $1
        AND NOT rolbypassrls AND NOT rolsuper) AS writer,
        NOT pg_catalog.pg_try_advisory_xact_lock($2::bigint) AS same_database
    `, [role, lock]);
    if (!proof?.writer) throw auditFailure('WRITER_REQUIRED');
    if (!proof.same_database) throw auditFailure('AUDIT_DESTINATION_MISMATCH');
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
              await client.query(holdWriterGate, writerGate);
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
  return withSerializedAudit(auditPool, [
    ['platformPool', platformPool, 'crm_oauth_archive'], ['pool', pool, 'crm_runtime']
  ], 46, 'OAUTH', run);
}

export async function withEmailImportAudit({ pool, auditPool }, run) {
  return withSerializedAudit(auditPool, [['pool', pool, 'crm_runtime']], 52, 'EMAIL', run);
}

async function withSerializedAudit(auditPool, writers, coordinate, domain, run) {
  const auditFailure = suffix => Object.assign(new Error('As conexões da carga devem compartilhar a base auditada.'),
    { code: `${domain}_IMPORT_${suffix}` });
  const auditor = await auditPool.connect();
  const lock = randomBytes(8).readBigInt64BE().toString();
  const coordinator = [0x464c4352, coordinate];
  const writerGate = [0x464c4352, coordinate + 1];
  let serialized = false, locked = false, discard;
  const connectionLost = () => { discard = true; };
  const active = () => locked && !discard;
  auditor.on?.('error', connectionLost);
  try {
    const { rows: [proof] } = await auditor.query(`
      SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user
        AND rolname = 'crm_backup' AND rolbypassrls AND NOT rolsuper) AS backup
    `);
    if (!proof?.backup) throw auditFailure('AUDIT_REQUIRED');
    await auditor.query('SELECT pg_catalog.pg_advisory_lock($1::integer, $2::integer)', coordinator);
    serialized = true;
    // A previous auditor may have disconnected while its writer was still finishing.
    await auditor.query(holdWriterGate, writerGate);
    const { rows: [reservation] } = await auditor.query('SELECT pg_catalog.pg_try_advisory_lock($1::bigint) AS locked', [lock]);
    if (reservation?.locked !== true) throw auditFailure('AUDIT_DESTINATION_MISMATCH');
    locked = true;
    const bound = Object.fromEntries(writers.map(([name, pool, role]) => [name, bindWriter(pool, role, lock, active, writerGate, auditFailure)]));
    for (const writer of Object.values(bound)) {
      const client = await writer.connect();
      client.release();
    }
    return await run({ ...bound, audit(projection, values) {
      if (!active()) throw auditFailure('AUDIT_SESSION_LOST');
      return auditor.query(`SELECT (${projection}) AS workspaces`, values);
    } });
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
