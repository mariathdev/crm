import { randomBytes, randomUUID } from 'node:crypto';
import { AuthError } from '../auth.js';
import { createWebAuthnCeremony, requiresMfaProof } from '../auth-mfa.js';
import { formatAuthCookie, hashAuthToken, readAuthCookie } from '../auth-session.js';
import { withPostgresTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const cookieName = 'follow_leadz_mfa';
const challengeLifetime = 5 * 60 * 1000;
const proofLifetime = 8 * 60 * 60 * 1000;
const fields = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const values = record => [record.version, record.keyId, record.nonce, record.tag, record.ciphertext];
const scope = (tx, key, value) => tx.query('SELECT pg_catalog.set_config($1,$2,true)', [key, value]);
const credentialContext = (userId, hash) => ({ workspaceId: 'default', purpose: 'auth-webauthn-credential', recordId: JSON.stringify([userId, hash]) });
const challengeContext = (hash, id) => ({ workspaceId: 'default', purpose: 'auth-webauthn-challenge', recordId: JSON.stringify([hash, id]) });

export async function prepareDemoWebAuthnPolicy(connection, origin, { activate = false } = {}) {
  const { rows: [stored] } = await connection.query('SELECT origin FROM crm.auth_webauthn_policy WHERE singleton');
  if (stored && stored.origin !== origin) throw new Error('Restaure a origem HTTPS exigida pelo WebAuthn do ensaio.');
  if (!stored && origin && activate) {
    await connection.query('INSERT INTO crm.auth_webauthn_policy (origin) VALUES ($1)', [origin]);
    await connection.query('SELECT crm.reset_auth_sessions()');
  }
}

export function createDemoWebAuthn({ originUrl, keyProvider, pool, writePool, identity, sessions, clock = Date.now }) {
  const ceremony = createWebAuthnCeremony(originUrl, challengeLifetime);
  const encryption = createRecordEncryption(keyProvider);

  function requireHttps(request, finish = false) {
    if (!request.crmTrustedHttps || (finish && request.headers.origin !== originUrl.origin)) {
      throw new AuthError(403, 'Use o endereço HTTPS oficial do CRM para continuar.', 'mfa_origin_required');
    }
  }

  async function credentials(tx, userId) {
    await scope(tx, 'crm.auth_actor', userId);
    const { rows } = await tx.query(`SELECT credential_hash,sign_count,${fields} FROM crm.auth_webauthn_credentials
      WHERE user_id = $1 ORDER BY credential_hash`, [userId]);
    const result = [];
    for (const row of rows) {
      const record = await encryption.open(credentialContext(userId, row.credential_hash), row);
      if (record.origin !== originUrl.origin || hashAuthToken(record.id) !== row.credential_hash
        || String(record.counter) !== row.sign_count) throw new Error('Credencial WebAuthn inválida.');
      result.push({ ...record, public_key: Buffer.from(record.public_key, 'base64url') });
    }
    return result;
  }

  async function audit(tx, { userId, workspaceId, challengeId, mode }, event, { completed = false, allowExisting = false } = {}) {
    const id = completed ? challengeId : randomUUID();
    const record = await encryption.seal({ workspaceId, purpose: 'auth-webauthn-audit', recordId: id },
      { userId, challengeId, mode, event, at: clock() });
    await scope(tx, 'crm.workspace_id', workspaceId);
    await tx.query(`INSERT INTO crm.auth_webauthn_audit (workspace_id,id,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7)${allowExisting ? ' ON CONFLICT (workspace_id, id) DO NOTHING' : ''}`,
    [workspaceId, id, ...values(record)]);
  }

  async function openChallenge(hash, id, row) {
    const binding = await encryption.open(challengeContext(hash, id), row);
    if (binding.challengeId !== id || String(binding.expiresAt) !== row.expires_at
      || !['register', 'authenticate'].includes(binding.mode)) throw new Error('Desafio WebAuthn inválido.');
    return binding;
  }

  async function discard(tx, token, event) {
    if (!token) return;
    const hash = hashAuthToken(token);
    await scope(tx, 'crm.webauthn_cookie', hash);
    const { rows: [row] } = await tx.query(`DELETE FROM crm.auth_webauthn_challenges WHERE cookie_hash=$1
      RETURNING id,expires_at,${fields}`, [hash]);
    if (!row) return false;
    await audit(tx, await openChallenge(hash, row.id, row), event, { completed: true, allowExisting: true });
    return true;
  }

  async function applyProof(tx, userId, stored, mode, proof) {
    if (!proof || (mode === 'register' && stored.length !== 0)) return null;
    const registered = mode === 'register';
    const prior = stored.find(row => row.id === proof.credentialID);
    if (!registered && !prior) return null;
    const credential = registered ? { origin: originUrl.origin, id: proof.credential.id,
      public_key: Buffer.from(proof.credential.publicKey).toString('base64url'), counter: proof.credential.counter,
      device_type: proof.credentialDeviceType, backedUp: proof.credentialBackedUp, createdAt: clock(), lastUsedAt: null }
      : { ...prior, public_key: prior.public_key.toString('base64url'), counter: proof.newCounter, backedUp: proof.credentialBackedUp, lastUsedAt: clock() };
    const hash = hashAuthToken(credential.id);
    const record = await encryption.seal(credentialContext(userId, hash), credential);
    const result = await tx.query(registered
      ? `INSERT INTO crm.auth_webauthn_credentials (user_id,credential_hash,envelope_version,key_id,nonce,tag,ciphertext,sign_count)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (credential_hash) DO NOTHING`
      : `UPDATE crm.auth_webauthn_credentials SET envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7,sign_count=$8
        WHERE user_id=$1 AND credential_hash=$2`, [userId, hash, ...values(record), credential.counter]);
    return result.rowCount === 1 ? { credentialHash: hash, verifiedAt: clock() } : null;
  }

  return {
    requiresProof: requiresMfaProof,
    requireHttps,
    async proofValid(user, proof, tx) {
      const now = clock();
      if (!proof || !/^[a-f0-9]{64}$/.test(proof.credentialHash) || !Number.isSafeInteger(proof.verifiedAt)
        || proof.verifiedAt > now || now - proof.verifiedAt >= proofLifetime) return false;
      const exists = async connection => (await credentials(connection, user.id))
        .some(row => hashAuthToken(row.id) === proof.credentialHash);
      return tx ? exists(tx) : withPostgresTransaction(pool, exists);
    },
    start(member, request, previousHash) {
      return withPostgresTransaction(writePool, async tx => {
        const { user, accessVersion } = member;
        const fresh = await identity.browserIdentity(user.workspaceId, user.id, tx);
        if (fresh?.accessVersion !== accessVersion) throw new AuthError(401, 'Entre na sua conta para continuar.', 'authentication_required');
        const attempt = await identity.guardAttempts(tx, request, 'mfa-start', user.id);
        const stored = await credentials(tx, user.id);
        const mode = stored.length ? 'authenticate' : 'register';
        const bytes = randomBytes(32);
        const publicKey = await ceremony.options({ mode, bytes, user, credentials: stored });
        const token = randomBytes(32).toString('base64url');
        const hash = hashAuthToken(token);
        const challengeId = randomUUID();
        const expiresAt = clock() + challengeLifetime;
        const sourceActive = Boolean(previousHash && await sessions.read(previousHash, tx));
        const binding = { challengeId, userId: user.id, workspaceId: user.workspaceId, mode,
          challenge: bytes.toString('base64url'), accessVersion, previousHash, sourceActive, expiresAt };
        const record = await encryption.seal(challengeContext(hash, challengeId), binding);
        await discard(tx, readAuthCookie(request, cookieName), 'challenge_replaced');
        await scope(tx, 'crm.webauthn_cookie', hash);
        await tx.query(`INSERT INTO crm.auth_webauthn_challenges (cookie_hash,id,expires_at,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [hash, challengeId, expiresAt, ...values(record)]);
        await audit(tx, binding, mode + '_started');
        await attempt.count();
        return { mfa: { id: challengeId, type: mode, publicKey },
          cookie: formatAuthCookie(request, { token, name: cookieName, ttl: challengeLifetime }) };
      });
    },
    async finish(data, request, previousHash, issue) {
      requireHttps(request, true);
      const token = readAuthCookie(request, cookieName);
      const id = data?.id;
      if (!token || typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return null;
      const hash = hashAuthToken(token);
      return withPostgresTransaction(writePool, async tx => {
        await scope(tx, 'crm.webauthn_cookie', hash);
        const { rows: [row] } = await tx.query(`DELETE FROM crm.auth_webauthn_challenges WHERE cookie_hash=$1 AND id=$2
          RETURNING expires_at,${fields}`, [hash, id]);
        if (!row) {
          const missing = await identity.guardAttempts(tx, request, 'mfa-proof', null);
          await missing.count();
          return null;
        }
        const binding = await openChallenge(hash, id, row);
        const { userId, workspaceId, mode, expiresAt } = binding;
        const attempt = await identity.guardAttempts(tx, request, 'mfa-proof', userId);
        await scope(tx, 'crm.workspace_id', workspaceId);
        const completed = await tx.query('SELECT 1 FROM crm.auth_webauthn_audit WHERE workspace_id=$1 AND id=$2', [workspaceId, id]);
        if (completed.rowCount) {
          await attempt.count();
          return null;
        }
        async function reject() {
          await audit(tx, binding, 'proof_rejected', { completed: true });
          await attempt.count();
          return null;
        }
        if (expiresAt <= clock() || binding.previousHash !== previousHash
          || (binding.sourceActive && !await sessions.read(previousHash, tx))) return reject();
        const member = await identity.browserIdentity(workspaceId, userId, tx);
        if (!member || member.accessVersion !== binding.accessVersion || !requiresMfaProof(member.user)) return reject();
        const stored = await credentials(tx, userId);
        const proof = await ceremony.verify({ ...binding, user_id: userId }, data.credential, stored.find(record => record.id === data.credential?.id));
        if (expiresAt <= clock()) return reject();
        const verified = await applyProof(tx, userId, stored, mode, proof);
        if (!verified) return reject();
        const result = await issue(member, verified, tx);
        await audit(tx, binding, mode + '_succeeded', { completed: true });
        await attempt.clear();
        await attempt.clear('mfa-start');
        return result;
      });
    },
    clearCookie: request => formatAuthCookie(request, { name: cookieName, clear: true }),
    cancel(request) {
      const token = readAuthCookie(request, cookieName);
      return token ? withPostgresTransaction(writePool, tx => discard(tx, token, 'challenge_cancelled')) : undefined;
    }
  };
}
