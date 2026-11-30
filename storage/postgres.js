const workspaceKey = /^(?:default|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const minimumId = -9223372036854775808n;
const maximumId = 9223372036854775807n;

export function isPostgresWorkspaceId(value) {
  return typeof value === 'string' && workspaceKey.test(value);
}

export function postgresRecordId(value) {
  if (Number.isSafeInteger(value) || typeof value === 'bigint') value = String(value);
  if (typeof value !== 'string' || !/^(?:0|-?[1-9][0-9]{0,18})$/.test(value)) {
    throw new TypeError('Informe um identificador de registro válido.');
  }
  const id = BigInt(value);
  if (id < minimumId || id > maximumId) {
    throw new TypeError('Informe um identificador de registro válido.');
  }
  return value;
}

/** Run trusted repository queries on one PostgreSQL connection. */
export async function withPostgresTransaction(pool, operation) {
  const client = await pool.connect();
  let transactionStarted = false;
  let transactionCompleted = false;
  let active = false;
  let discard;
  try {
    await client.query('BEGIN');
    transactionStarted = true;
    active = true;
    const result = await operation({
      query(statement, values) {
        if (!active) throw new Error('A transação da empresa já foi encerrada.');
        return client.query(statement, values);
      }
    });
    active = false;
    const completion = await client.query('COMMIT');
    transactionCompleted = true;
    if (completion.command !== 'COMMIT') {
      throw new Error('O PostgreSQL reverteu a transação da empresa.');
    }
    return result;
  } catch (error) {
    active = false;
    if (!transactionStarted) discard = true;
    else if (!transactionCompleted) {
      try {
        await client.query('ROLLBACK');
      } catch {
        discard = true;
      }
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

/** Callers obtain the workspace from authorization or a persisted job. */
export async function withWorkspaceTransaction(pool, workspaceId, operation, { readOnlySnapshot = false } = {}) {
  if (!isPostgresWorkspaceId(workspaceId)) {
    throw new TypeError('Informe um identificador de empresa válido para a transação.');
  }
  return withPostgresTransaction(pool, async tx => {
    if (readOnlySnapshot) await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await tx.query("SELECT pg_catalog.set_config('crm.workspace_id', $1, true)", [workspaceId]);
    return operation(tx);
  });
}
