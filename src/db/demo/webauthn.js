import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AuthError, normalizedEmail, passwordHash } from '../../auth/index.js';
import { createWebAuthnCeremony, requiresMfaProof } from '../../auth/mfa.js';
import { formatAuthCookie, hashAuthToken, readAuthCookie } from '../../auth/session.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { withPostgresTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const cookieName = 'follow_leadz_mfa';
const challengeLifetime = 5 * 60 * 1000;
const recoveryLifetime = 30 * 60 * 1000;
const proofLifetime = 8 * 60 * 60 * 1000;
const fields = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const values = record => [record.version, record.keyId, record.nonce, record.tag, record.ciphertext];
const scope = (tx, key, value) => tx.query('SELECT pg_catalog.set_config($1,$2,true)', [key, value]);
const credentialContext = (userId, hash) => ({ workspaceId: 'default', purpose: 'auth-webauthn-credential', recordId: JSON.stringify([userId, hash]) });
const challengeContext = (hash, id) => ({ workspaceId: 'default', purpose: 'auth-webauthn-challenge', recordId: JSON.stringify([hash, id]) });
const importDomain = 'webauthn-credenciais';
const importBatchId = deterministicImportBatchId([importDomain, 1]);
const referencePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const managementOperations = new Set(['backup_authentication', 'backup', 'revoke']);
const credentialReference = (userId, record) => record.reference ?? deterministicImportBatchId(['webauthn-reference', userId, record.id]);
const activeCredentials = records => records.filter(record => !record.revokedAt);
const credentialEpoch = records => {
  const revoked = records.filter(record => record.revokedAt).map(record => record.id).sort();
  return revoked.length ? hashAuthToken(JSON.stringify(revoked)) : undefined;
};

async function hasCredentialImport(tx) {
  await scope(tx, 'crm.workspace_id', 'default');
  const result = await tx.query('SELECT 1 FROM crm.import_batches WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3',
    ['default', importBatchId, importDomain]);
  return result.rowCount === 1;
}

export async function prepareDemoWebAuthnPolicy(connection, origin, { activate = false, syntheticEnrollment = false, initializingImport = false } = {}) {
  const { rows: [stored] } = await connection.query('SELECT origin FROM crm.auth_webauthn_policy WHERE singleton');
  if (stored && stored.origin !== origin) throw new Error('Restaure a origem HTTPS exigida pelo WebAuthn do ensaio.');
  if (activate) {
    const imported = await hasCredentialImport(connection);
    if ((!stored && imported && !initializingImport) || (origin && !syntheticEnrollment && !imported)) {
      throw new Error('Conclua a importação de credenciais WebAuthn antes de abrir o escritor.');
    }
  }
  if (!stored && origin && activate) {
    await connection.query('INSERT INTO crm.auth_webauthn_policy (origin) VALUES ($1)', [origin]);
    await connection.query('SELECT crm.reset_auth_sessions()');
  }
}

function createCredentialStore(keyProvider, origin) {
  const encryption = createRecordEncryption(keyProvider);
  async function read(tx, userId) {
    await scope(tx, 'crm.auth_actor', userId);
    const { rows } = await tx.query(`SELECT credential_hash,sign_count,revoked_at,${fields} FROM crm.auth_webauthn_credentials
      WHERE user_id = $1 ORDER BY credential_hash`, [userId]);
    const result = [];
    for (const row of rows) {
      const record = await encryption.open(credentialContext(userId, row.credential_hash), row);
      if (record.origin !== origin || hashAuthToken(record.id) !== row.credential_hash
        || String(record.counter) !== row.sign_count
        || (record.revokedAt ? String(record.revokedAt) : null) !== row.revoked_at) throw new Error('Credencial WebAuthn inválida.');
      result.push(record);
    }
    return result;
  }

  async function write(tx, userId, credential, { insert }) {
    const hash = hashAuthToken(credential.id);
    const record = await encryption.seal(credentialContext(userId, hash), credential);
    await scope(tx, 'crm.auth_actor', userId);
    const result = await tx.query(insert
      ? `INSERT INTO crm.auth_webauthn_credentials (user_id,credential_hash,envelope_version,key_id,nonce,tag,ciphertext,sign_count)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (credential_hash) DO NOTHING`
      : `UPDATE crm.auth_webauthn_credentials SET envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7,sign_count=$8,revoked_at=$9
        WHERE user_id=$1 AND credential_hash=$2`,
    [userId, hash, ...values(record), credential.counter, ...(insert ? [] : [credential.revokedAt ?? null])]);
    return result.rowCount === 1 ? hash : null;
  }
  return { read, write };
}

function immutableCredential({ counter, lastUsedAt, backedUp, revokedAt, ...identity }) {
  return identity;
}

export async function importDemoWebAuthnCredentials(tx, snapshot, keyProvider) {
  const mismatch = () => Object.assign(new Error('As credenciais WebAuthn divergem da cópia aceita.'),
    { code: 'DEMO_WEBAUTHN_IMPORT_MISMATCH' });
  const { webAuthn } = snapshot;
  if (!webAuthn) {
    if (await hasCredentialImport(tx)) throw mismatch();
    return undefined;
  }
  const { origin, credentials } = webAuthn;
  const store = createCredentialStore(keyProvider, origin);
  const manifestSha256 = hashAuthToken(JSON.stringify(webAuthn));
  const batch = { batchId: importBatchId, domain: importDomain, batchNumber: 1,
    transformVersion: 1, manifestSha256, expectedCount: credentials.length };

  await scope(tx, 'crm.workspace_id', 'default');
  const checkpoint = await applyImportBatchInTransaction(tx, 'default', batch, async () => {
    for (const { id } of snapshot.users) {
      if ((await store.read(tx, id)).length) throw mismatch();
    }
    for (const { userId, record } of credentials) {
      if (!await store.write(tx, userId, record, { insert: true })) throw mismatch();
    }
    await prepareDemoWebAuthnPolicy(tx, origin, { activate: true, initializingImport: true });
    return credentials.length;
  });

  await prepareDemoWebAuthnPolicy(tx, origin, { activate: true });
  const expected = new Map(credentials.map(entry => [entry.record.id, entry]));
  for (const { id } of snapshot.users) {
    for (const current of await store.read(tx, id)) {
      const source = expected.get(current.id);
      if (source?.userId !== id || !isDeepStrictEqual(immutableCredential(current), immutableCredential(source.record))
        || current.counter < source.record.counter || (current.lastUsedAt ?? 0) < (source.record.lastUsedAt ?? 0)) throw mismatch();
      expected.delete(current.id);
    }
  }
  if (expected.size) throw mismatch();
  return { webAuthnCredentials: credentials.length, webAuthnReplayed: checkpoint.replayed };
}

export function createDemoWebAuthn({ originUrl, keyProvider, pool, writePool, identity, sessions, emailRecovery,
  ownerTotp, syntheticEnrollment = false, clock = Date.now }) {
  const ceremony = createWebAuthnCeremony(originUrl, challengeLifetime);
  const encryption = createRecordEncryption(keyProvider);
  const store = createCredentialStore(keyProvider, originUrl.origin);
  const canEnroll = async tx => syntheticEnrollment && !await hasCredentialImport(tx);
  const canUseTotp = (userId, active) => Boolean(ownerTotp && userId === 'owner' && active.length === 0);

  function requireHttps(request, finish = false) {
    if (!request.crmTrustedHttps || (finish && request.headers.origin !== originUrl.origin)) {
      throw new AuthError(403, 'Use o endereço HTTPS oficial do CRM para continuar.', 'mfa_origin_required');
    }
  }

  function inventory(userId, active) {
    return active.map(row => ({ id: credentialReference(userId, row), createdAt: row.createdAt, lastUsedAt: row.lastUsedAt }))
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
  }

  async function audit(tx, { userId, workspaceId, challengeId, mode, factor, operation = 'login', reference }, event, { completed = false, allowExisting = false } = {}) {
    const id = completed ? challengeId : randomUUID();
    const record = await encryption.seal({ workspaceId, purpose: 'auth-webauthn-audit', recordId: id },
      { userId, challengeId, mode, factor, operation, reference, event, at: clock() });
    await scope(tx, 'crm.workspace_id', workspaceId);
    await tx.query(`INSERT INTO crm.auth_webauthn_audit (workspace_id,id,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7)${allowExisting ? ' ON CONFLICT (workspace_id, id) DO NOTHING' : ''}`,
    [workspaceId, id, ...values(record)]);
  }

  async function openChallenge(hash, id, row) {
    const binding = await encryption.open(challengeContext(hash, id), row);
    if (binding.challengeId !== id || String(binding.expiresAt) !== row.expires_at || !['register', 'authenticate'].includes(binding.mode)
      || (binding.factor !== undefined && (binding.factor !== 'totp' || binding.mode !== 'authenticate'))
      || (binding.operation !== undefined && !['login', 'recovery'].includes(binding.operation) && !managementOperations.has(binding.operation))) {
      throw new Error('Desafio WebAuthn inválido.');
    }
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

  async function applyProof(tx, userId, active, mode, operation, proof) {
    if (!proof) return null;
    const registered = mode === 'register';
    if (registered && (operation === 'backup' ? active.length < 1 || active.length >= 5 : active.length !== 0)) return null;
    const prior = active.find(row => row.id === proof.credentialID);
    if (!registered && !prior) return null;
    const credential = registered ? { origin: originUrl.origin, id: proof.credential.id,
      reference: randomUUID(),
      public_key: Buffer.from(proof.credential.publicKey).toString('base64url'), counter: proof.credential.counter,
      device_type: proof.credentialDeviceType, backedUp: proof.credentialBackedUp, createdAt: clock(), lastUsedAt: null }
      : { ...prior, counter: proof.newCounter, backedUp: proof.credentialBackedUp,
        lastUsedAt: Math.max(clock(), prior.lastUsedAt ?? prior.createdAt) };
    const credentialHash = await store.write(tx, userId, credential, { insert: registered });
    return credentialHash ? { credentialHash, verifiedAt: clock() } : null;
  }

  function proofValid(userId, records, proof) {
    const now = clock();
    if (!proof || !/^[a-f0-9]{64}$/.test(proof.credentialHash) || !Number.isSafeInteger(proof.verifiedAt)
      || proof.verifiedAt > now || now - proof.verifiedAt >= proofLifetime) return false;
    const active = activeCredentials(records);
    if (proof.factor === 'totp') return canUseTotp(userId, active) && proof.credentialHash === ownerTotp.credentialHash;
    return proof.factor === undefined && active.some(row => hashAuthToken(row.id) === proof.credentialHash);
  }

  function readForUser(userId, tx, select) {
    const load = async connection => select(await store.read(connection, userId));
    return tx ? load(tx) : withPostgresTransaction(pool, load);
  }

  async function issueChallenge(tx, { member, active, records, operation, mode, useTotp = false, previousHash, sourceActive, reference, recovery }, request) {
    const { user, accessVersion } = member;
    const bytes = randomBytes(32);
    const publicKey = useTotp ? undefined : await ceremony.options({ mode, bytes, user, credentials: active });
    const token = randomBytes(32).toString('base64url');
    const hash = hashAuthToken(token);
    const challengeId = randomUUID();
    const expiresAt = clock() + challengeLifetime;
    const binding = { challengeId, userId: user.id, workspaceId: user.workspaceId, mode, operation, reference, recovery,
      challenge: bytes.toString('base64url'), accessVersion, previousHash, sourceActive, expiresAt, credentialEpoch: credentialEpoch(records),
      ...(useTotp && { factor: 'totp', totpCredentialHash: ownerTotp.credentialHash }) };
    const record = await encryption.seal(challengeContext(hash, challengeId), binding);
    await discard(tx, readAuthCookie(request, cookieName), 'challenge_replaced');
    await scope(tx, 'crm.webauthn_cookie', hash);
    await tx.query(`INSERT INTO crm.auth_webauthn_challenges (cookie_hash,id,expires_at,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [hash, challengeId, expiresAt, ...values(record)]);
    await audit(tx, binding, mode + '_started');
    return { mfa: { id: challengeId, type: useTotp ? 'totp' : mode, publicKey },
      cookie: formatAuthCookie(request, { token, name: cookieName, ttl: challengeLifetime }) };
  }

  async function recoveryProof(tx, hash, member, source) {
    if (member.user.id === 'owner' && (!source || source === 'admin')) {
      const result = await tx.query('SELECT 1 FROM crm.auth_owner_recovery WHERE token_hash=$1 AND expires_at>$2', [hash, clock()]);
      if (result.rowCount === 1) return { source: 'admin' };
    }
    if (!source || source === 'email') {
      const request = await emailRecovery?.live(tx, hash, member);
      if (request) return { source: 'email', request };
    }
    return null;
  }

  return {
    requiresProof: requiresMfaProof,
    requireHttps,
    async canRecover(tx, member) {
      return !requiresMfaProof(member.user) || activeCredentials(await store.read(tx, member.user.id)).length > 0;
    },
    sessionEpoch: (userId, tx) => readForUser(userId, tx, credentialEpoch),
    sessionValid(user, { credentialEpoch: expectedEpoch, proof }, tx) {
      return readForUser(user.id, tx, records => credentialEpoch(records) === expectedEpoch
        && (!requiresMfaProof(user) || proofValid(user.id, records, proof)));
    },
    hasProof(userId, proof, tx) {
      return proof?.factor === 'totp' ? false : readForUser(userId, tx, records => proofValid(userId, records, proof));
    },
    inventory(userId) {
      return readForUser(userId, null, records => inventory(userId, activeCredentials(records)));
    },
    recoveryExpiry() {
      return withPostgresTransaction(writePool, async tx => {
        const { rows: [row] } = await tx.query('SELECT expires_at FROM crm.auth_owner_recovery WHERE expires_at>$1', [clock()]);
        return row ? Number(row.expires_at) : null;
      });
    },
    prepareRecovery() {
      return withPostgresTransaction(writePool, async tx => {
        const owner = await identity.browserIdentity('default', 'owner', tx);
        const active = activeCredentials(await store.read(tx, 'owner'));
        if (!owner || (!active.length && !canUseTotp('owner', active))) {
          throw new Error('A recuperação exige um segundo fator ativo do titular.');
        }
        const token = randomBytes(32).toString('base64url');
        await tx.query(`INSERT INTO crm.auth_owner_recovery (singleton,token_hash,expires_at) VALUES (true,$1,$2)
          ON CONFLICT (singleton) DO UPDATE SET token_hash=EXCLUDED.token_hash,expires_at=EXCLUDED.expires_at`,
        [hashAuthToken(token), clock() + recoveryLifetime]);
        await audit(tx, { userId: 'owner', workspaceId: 'default', operation: 'recovery', mode: 'authenticate' }, 'recovery_prepared');
        return new URL('/login#recovery=' + token, originUrl.origin).href;
      });
    },
    async startRecovery(data, request, previousHash) {
      requireHttps(request, true);
      const result = await withPostgresTransaction(writePool, async tx => {
        const email = normalizedEmail(data?.email);
        const token = data?.token;
        const tokenHash = typeof token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(token) ? hashAuthToken(token) : null;
        const attempt = await identity.guardAttempts(tx, request, 'password-recovery', tokenHash ?? 'invalid',
          { peerKind: 'password-recovery-peer' });
        await attempt.count();
        if (!tokenHash || email.length > 254) return null;
        const member = await identity.recoveryIdentity(tx, email, requiresMfaProof);
        if (!member) return null;
        const authorized = await recoveryProof(tx, tokenHash, member);
        if (!authorized) return null;
        const password = data?.password;
        if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
          throw new AuthError(400, 'Escolha uma senha de 12 a 256 caracteres.');
        }
        const records = await store.read(tx, member.user.id);
        const active = activeCredentials(records);
        const salt = randomBytes(16).toString('hex');
        const recovery = { tokenHash, source: authorized.source, salt, verifier: passwordHash(password, salt) };
        const useTotp = authorized.source === 'admin' && canUseTotp(member.user.id, active);
        if (!active.length && !useTotp) {
          if (requiresMfaProof(member.user) || authorized.source !== 'email') return null;
          await identity.recoverPassword(tx, member, recovery);
          await emailRecovery.consume(tx, authorized.request);
          await audit(tx, { userId: member.user.id, workspaceId: member.user.workspaceId, operation: 'recovery', mode: 'email' }, 'password_recovered');
          await attempt.clear();
          return { recovered: true };
        }
        const sourceActive = Boolean(previousHash && await sessions.read(previousHash, tx));
        return issueChallenge(tx, { member, active, records, operation: 'recovery',
          mode: 'authenticate', useTotp, previousHash, sourceActive, recovery }, request);
      });
      if (!result) throw new AuthError(400, 'Confira o e-mail e o link de recuperação.', 'owner_recovery_unavailable');
      return result;
    },
    start(member, request, previousHash, transaction) {
      const begin = async tx => {
        const { user, accessVersion } = member;
        const fresh = await identity.browserIdentity(user.workspaceId, user.id, tx);
        if (fresh?.accessVersion !== accessVersion) throw new AuthError(401, 'Entre na sua conta para continuar.', 'authentication_required');
        const attempt = await identity.guardAttempts(tx, request, 'mfa-start', user.id);
        const records = await store.read(tx, user.id);
        const active = activeCredentials(records);
        const useTotp = canUseTotp(user.id, active);
        if (!active.length && !useTotp && !await canEnroll(tx)) {
          throw new AuthError(409, 'A chave WebAuthn precisa estar cadastrada antes do acesso.', 'mfa_credentials_unavailable');
        }
        const sourceActive = Boolean(previousHash && await sessions.read(previousHash, tx));
        const result = await issueChallenge(tx, { member, active, records, operation: 'login',
          mode: active.length || useTotp ? 'authenticate' : 'register', useTotp, previousHash, sourceActive }, request);
        await attempt.count();
        return result;
      };
      return transaction ? begin(transaction) : withPostgresTransaction(writePool, begin);
    },
    startManagement(member, request, { operation, reference, readManagement }) {
      return withPostgresTransaction(writePool, async tx => {
        const current = await readManagement(tx);
        if (!current || current.user.id !== member.user.id || current.user.workspaceId !== member.user.workspaceId
          || current.user.permissionRevision !== member.user.permissionRevision) {
          throw new AuthError(401, 'Entre na sua conta para continuar.', 'authentication_required');
        }
        const fresh = await identity.browserIdentity(member.user.workspaceId, member.user.id, tx);
        if (fresh?.accessVersion !== member.accessVersion) throw new AuthError(401, 'Entre na sua conta para continuar.', 'authentication_required');
        const records = await store.read(tx, member.user.id);
        const active = activeCredentials(records);
        if (!active.length) throw new AuthError(409, 'O gerenciamento de chaves exige uma chave de acesso ativa.');
        if (operation === 'backup_authentication' && active.length >= 5) throw new AuthError(409, 'Use até cinco chaves de acesso por pessoa.');
        if (operation === 'revoke') {
          if (typeof reference !== 'string' || !referencePattern.test(reference)) throw new AuthError(400, 'Escolha uma chave de acesso válida.');
          if (active.length <= 1) throw new AuthError(409, 'Cadastre uma segunda chave de acesso antes de revogar a última.');
          if (!active.some(row => credentialReference(member.user.id, row) === reference)) throw new AuthError(404, 'Chave de acesso indisponível.');
        }
        const attempt = await identity.guardAttempts(tx, request, 'mfa-start', member.user.id);
        const result = await issueChallenge(tx, { member, active, records, operation,
          reference: operation === 'revoke' ? reference : undefined,
          mode: 'authenticate', previousHash: current.hash, sourceActive: true }, request);
        await attempt.count();
        return result;
      });
    },
    async finish(data, request, previousHash, { issue, readManagement }) {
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
        const useTotp = binding.factor === 'totp';
        const operation = binding.operation ?? 'login';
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
        if (!member || member.accessVersion !== binding.accessVersion) return reject();
        if (operation === 'login') {
          if (!requiresMfaProof(member.user) || (mode === 'register' && !await canEnroll(tx))) return reject();
        } else if (operation === 'recovery') {
          if (mode !== 'authenticate' || !binding.recovery
            || !await recoveryProof(tx, binding.recovery.tokenHash, member,
              binding.recovery.source ?? 'admin')) return reject();
        } else {
          const session = await readManagement(tx);
          if (useTotp || !session || session.hash !== binding.previousHash || session.user.id !== userId || session.user.workspaceId !== workspaceId
            || (operation === 'backup') !== (mode === 'register')) return reject();
        }
        const records = await store.read(tx, userId);
        if (credentialEpoch(records) !== binding.credentialEpoch) return reject();
        const active = activeCredentials(records);
        const revoking = operation === 'revoke' && active.find(item => credentialReference(userId, item) === binding.reference);
        if (operation === 'revoke' && (!revoking || active.length <= 1)) return reject();
        let browserProof;
        if (!useTotp) {
          const candidate = active.find(record => record.id === data.credential?.id);
          const credential = candidate && { ...candidate, public_key: Buffer.from(candidate.public_key, 'base64url') };
          browserProof = await ceremony.verify({ ...binding, user_id: userId }, data.credential, credential);
        }
        if (expiresAt <= clock()) return reject();
        const recovery = operation === 'recovery' && await recoveryProof(tx, binding.recovery.tokenHash, member,
          binding.recovery.source ?? 'admin');
        if (operation === 'recovery' && !recovery) return reject();
        let verified;
        if (useTotp) {
          if ((recovery && recovery.source !== 'admin') || !canUseTotp(userId, active)
            || binding.totpCredentialHash !== ownerTotp.credentialHash) return reject();
          verified = await ownerTotp.verify(tx, userId, data.code);
        } else {
          verified = await applyProof(tx, userId, active, mode, operation, browserProof);
        }
        if (!verified) return reject();
        await audit(tx, binding, mode + '_succeeded', { completed: true });
        await attempt.clear();
        await attempt.clear('mfa-start');
        if (operation === 'login') return issue(member, verified, tx);
        if (operation === 'recovery') {
          const recovered = await identity.recoverPassword(tx, member, binding.recovery);
          if (recovery.source === 'email') {
            await emailRecovery.consume(tx, recovery.request);
            if (userId === 'owner') await tx.query('DELETE FROM crm.auth_owner_recovery');
          } else {
            const consumed = await tx.query('DELETE FROM crm.auth_owner_recovery WHERE token_hash=$1', [binding.recovery.tokenHash]);
            if (consumed.rowCount !== 1) throw new Error('O link de recuperação deixou de estar disponível.');
          }
          await attempt.clear('owner-recovery');
          return { ...await issue(recovered, verified, tx), ownerRecovered: userId === 'owner', recovered: true };
        }
        const updated = await store.read(tx, userId);
        const current = activeCredentials(updated);
        if (operation === 'backup_authentication') {
          return issueChallenge(tx, { member, active: current, records: updated, operation: 'backup', mode: 'register',
            previousHash, sourceActive: true }, request);
        }
        if (operation === 'backup') return { credentials: inventory(userId, current) };
        const target = current.find(item => item.id === revoking.id);
        if (!await store.write(tx, userId, { ...target, revokedAt: clock() }, { insert: false })) {
          throw new Error('A chave WebAuthn deixou de estar disponível.');
        }
        await audit(tx, binding, 'credential_revoked');
        return { revoked: true, cookie: formatAuthCookie(request, { clear: true }) };
      });
    },
    clearCookie: request => formatAuthCookie(request, { name: cookieName, clear: true }),
    cancel(request) {
      const token = readAuthCookie(request, cookieName);
      return token ? withPostgresTransaction(writePool, tx => discard(tx, token, 'challenge_cancelled')) : undefined;
    }
  };
}
