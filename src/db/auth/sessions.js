import { randomBytes } from 'node:crypto';
import { hashAuthToken } from '../../auth/session.js';
import { isLegacyActorId } from '../import/memberships.js';
import { isPostgresWorkspaceId, withPostgresTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const expiresNow = '(extract(epoch from statement_timestamp()) * 1000)::bigint';
const versionPattern = /^[a-f0-9]{64}$/;
const context = tokenHash => ({ workspaceId: 'default', purpose: 'auth-session', recordId: tokenHash });
const scopeToken = (tx, tokenHash) => tx.query("SELECT pg_catalog.set_config('crm.session_hash', $1, true)", [tokenHash]);
const lockToken = (tx, tokenHash) => tx.query(
  "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('crm-session:' || $1,0))", [tokenHash]);

export function createAuthSessionRepository({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);

  async function deleteToken(tx, tokenHash, { activeOnly = false } = {}) {
    await lockToken(tx, tokenHash);
    await scopeToken(tx, tokenHash);
    const { rowCount } = await tx.query(`DELETE FROM crm.auth_sessions WHERE token_hash=$1
      ${activeOnly ? `AND expires_at > ${expiresNow}` : ''}`, [tokenHash]);
    return rowCount === 1;
  }

  async function readToken(tx, tokenHash) {
    await scopeToken(tx, tokenHash);
    const { rows: [row] } = await tx.query(`SELECT expires_at, envelope_version AS version, key_id AS "keyId",
      nonce, tag, ciphertext FROM crm.auth_sessions WHERE token_hash=$1 AND expires_at > ${expiresNow}`, [tokenHash]);
    if (!row) return null;
    const scope = await encryption.open(context(tokenHash), row);
    if (!isPostgresWorkspaceId(scope?.workspaceId) || !scope?.userId || !isLegacyActorId(scope.userId)
      || !Number.isSafeInteger(scope.expiresAt) || String(scope.expiresAt) !== row.expires_at
      || typeof scope.accessVersion !== 'string' || !versionPattern.test(scope.accessVersion)) {
      throw Object.assign(new Error('Sessão PostgreSQL inválida.'), { code: 'RECORD_ENVELOPE_INVALID' });
    }
    return scope;
  }

  return {
    async read(tokenHash, tx) {
      if (!tx) return withPostgresTransaction(pool, connection => readToken(connection, tokenHash));
      await lockToken(tx, tokenHash);
      return readToken(tx, tokenHash);
    },

    async issue({ workspaceId, userId, accessVersion, expiresAt, previousHash, requirePrevious = false, proof, credentialEpoch }, transaction) {
      if (!isPostgresWorkspaceId(workspaceId) || !userId || !isLegacyActorId(userId) || !Number.isSafeInteger(expiresAt)
        || typeof accessVersion !== 'string' || !versionPattern.test(accessVersion)
        || (requirePrevious && !previousHash)) throw new TypeError('Informe o escopo válido da sessão.');
      const token = randomBytes(32).toString('base64url');
      const tokenHash = hashAuthToken(token);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(context(tokenHash),
        { workspaceId, userId, accessVersion, expiresAt, ...(proof && { proof }), ...(credentialEpoch && { credentialEpoch }) });
      async function issueInTransaction(tx) {
        if (previousHash && !await deleteToken(tx, previousHash, { activeOnly: requirePrevious }) && requirePrevious) return null;
        await scopeToken(tx, tokenHash);
        const { rowCount } = await tx.query(`INSERT INTO crm.auth_sessions
          (token_hash, expires_at, envelope_version, key_id, nonce, tag, ciphertext)
          SELECT $1, $2, $3, $4, $5, $6, $7 WHERE $2::bigint > ${expiresNow}`,
        [tokenHash, expiresAt, version, keyId, nonce, tag, ciphertext]);
        return rowCount === 1 ? token : null;
      }
      return transaction ? issueInTransaction(transaction) : withPostgresTransaction(pool, issueInTransaction);
    },

    revoke(tokenHash) {
      return withPostgresTransaction(pool, tx => deleteToken(tx, tokenHash));
    }
  };
}
