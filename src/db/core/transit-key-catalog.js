import { withWorkspaceTransaction } from './postgres.js';
import { isTransitWrappedKey, transitKeyContext } from './transit-key-provider.js';

const activeKey = `
  SELECT version.key_id AS id, version.wrapped_key AS "wrappedKey"
    FROM crm.workspace_transit_key_heads head
    JOIN crm.workspace_transit_key_versions version USING (workspace_id, purpose, key_id)
   WHERE head.workspace_id = $1 AND head.purpose = $2
`;
const versionKey = `
  SELECT key_id AS id, wrapped_key AS "wrappedKey"
    FROM crm.workspace_transit_key_versions
   WHERE workspace_id = $1 AND purpose = $2 AND key_id = $3
`;

function conflict() {
  return Object.assign(new Error('A versão ativa da chave diverge da rotação solicitada.'), {
    code: 'TRANSIT_KEY_ROTATION_CONFLICT'
  });
}

/** Use a dedicated reader pool when callers open records inside another transaction. */
export function createPostgresTransitKeyCatalog({ pool }) {
  for (const timeout of [pool?.options?.connectionTimeoutMillis, pool?.options?.query_timeout]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 5000) {
      throw new TypeError('O pool do catálogo Transit precisa limitar conexão e consultas a até 5 segundos.');
    }
  }

  function read(workspaceId, statement, values, signal) {
    signal?.throwIfAborted();
    return withWorkspaceTransaction(pool, workspaceId, async tx => {
      signal?.throwIfAborted();
      await tx.query("SET LOCAL statement_timeout = '1500ms'");
      const { rows } = await tx.query(statement, values);
      signal?.throwIfAborted();
      return rows[0];
    });
  }

  return {
    async readActive({ workspaceId, purpose }, { signal } = {}) {
      transitKeyContext({ workspaceId, purpose, keyId: 'active' });
      return read(workspaceId, activeKey, [workspaceId, purpose], signal);
    },

    async readVersion({ workspaceId, purpose, keyId }, { signal } = {}) {
      transitKeyContext({ workspaceId, purpose, keyId });
      return read(workspaceId, versionKey, [workspaceId, purpose, keyId], signal);
    },

    /** Requires the dedicated custody role. Keep that connection outside the runtime. */
    async publish({ workspaceId, purpose, id, wrappedKey, expectedActive }) {
      transitKeyContext({ workspaceId, purpose, keyId: id });
      if (expectedActive !== null) transitKeyContext({ workspaceId, purpose, keyId: expectedActive });
      if (!isTransitWrappedKey(wrappedKey)) throw new TypeError('Envelope de chave Transit inválido.');

      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        await tx.query("SET LOCAL statement_timeout = '3000ms'");
        await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [
          `crm:transit-key:${workspaceId}:${purpose}`
        ]);
        const { rows: [current] } = await tx.query(activeKey, [workspaceId, purpose]);
        const { rows: [existing] } = await tx.query(versionKey, [workspaceId, purpose, id]);
        if (existing) {
          if (current?.id === id && existing.wrappedKey === wrappedKey) return { id, replayed: true };
          throw conflict();
        }
        if ((current?.id ?? null) !== expectedActive) throw conflict();

        await tx.query(`
          INSERT INTO crm.workspace_transit_key_versions (workspace_id, purpose, key_id, wrapped_key)
          VALUES ($1, $2, $3, $4)
        `, [workspaceId, purpose, id, wrappedKey]);
        await tx.query(`
          INSERT INTO crm.workspace_transit_key_heads (workspace_id, purpose, key_id) VALUES ($1, $2, $3)
          ON CONFLICT (workspace_id, purpose) DO UPDATE SET key_id = EXCLUDED.key_id
        `, [workspaceId, purpose, id]);
        return { id, replayed: false };
      });
    }
  };
}
