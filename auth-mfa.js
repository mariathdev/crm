import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse
} from '@simplewebauthn/server';
import { decodeAttestationObject, decodeClientDataJSON } from '@simplewebauthn/server/helpers';

const privilegedCapabilities = new Set([
  'team.manage', 'settings.manage', 'integrations.manage', 'channels.manage',
  'tracking.manage', 'ads.manage', 'email.manage', 'ai.manage', 'company.manage',
  'pipeline.manage', 'automations.manage', 'campaigns.manage'
]);
const algorithms = [-7, -257]; // ES256 and RS256 are supported by standard WebAuthn authenticators.
const sha256 = value => createHash('sha256').update(value).digest('hex');
const assertionCredential = row => ({ id: row.id, publicKey: row.public_key, counter: row.counter });
const descriptor = row => ({ id: row.id });

export function configureMfaOrigin(required, configuredOrigin) {
  if (!required) return null;
  const url = typeof configuredOrigin === 'string' ? URL.parse(configuredOrigin) : null;
  if (!url || url.protocol !== 'https:' || url.origin !== configuredOrigin ||
      isIP(url.hostname) || url.hostname.startsWith('[') || url.hostname.endsWith('.')) {
    throw new Error('CRM_REQUIRE_PRIVILEGED_MFA exige CRM_PUBLIC_ORIGIN com uma origem HTTPS e um nome de domínio válido.');
  }
  return url;
}

export function requiresMfaProof(user) {
  return Boolean(user && (user.role === 'owner' || user.permissions.some(id => privilegedCapabilities.has(id))));
}

export function createWebAuthnCeremony(originUrl, challengeTtl) {
  const origin = originUrl?.origin;
  const rpID = originUrl?.hostname;
  return {
    options({ mode, bytes, user, credentials }) {
      const base = { rpID, challenge: bytes, timeout: challengeTtl, userVerification: 'required' };
      return mode === 'register'
        ? generateRegistrationOptions({
          rpID, rpName: 'Follow Leadz CRM', userName: user.email, userDisplayName: user.name, userID: Buffer.from(user.id),
          challenge: bytes, timeout: challengeTtl, attestationType: 'none', supportedAlgorithmIDs: algorithms,
          authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
          excludeCredentials: credentials.map(descriptor)
        })
        : generateAuthenticationOptions({ ...base, allowCredentials: credentials.map(descriptor) });
    },
    async verify(challenge, response, credential) {
      try {
        const clientData = decodeClientDataJSON(response.response.clientDataJSON);
        if (clientData.crossOrigin || clientData.topOrigin) return null;
        const expected = { response, expectedChallenge: challenge.challenge, expectedOrigin: origin,
          expectedRPID: rpID, requireUserVerification: true };
        if (challenge.mode === 'register') {
          const attestation = decodeAttestationObject(Buffer.from(response.response.attestationObject, 'base64url'));
          if (attestation.get('fmt') !== 'none') return null;
          const { verified, registrationInfo } = await verifyRegistrationResponse({
            ...expected, requireUserPresence: true, supportedAlgorithmIDs: algorithms
          });
          return verified && registrationInfo.userVerified ? registrationInfo : null;
        }
        if (!credential || response.id !== credential.id) return null;
        if (response.response.userHandle != null && response.response.userHandle !== Buffer.from(challenge.user_id).toString('base64url')) return null;
        const { verified, authenticationInfo } = await verifyAuthenticationResponse({ ...expected, credential: assertionCredential(credential) });
        if (!verified || !authenticationInfo.userVerified || authenticationInfo.credentialDeviceType !== credential.device_type) return null;
        return { ...authenticationInfo, priorCounter: credential.counter };
      } catch {
        return null;
      }
    }
  };
}

export function createMfaStore({ db, clock, originUrl, recovery, challengeTtl, proofTtl }) {
  const origin = originUrl?.origin;
  const ceremony = createWebAuthnCeremony(originUrl, challengeTtl);

  function initialize() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS auth_mfa_policy (
        id INTEGER PRIMARY KEY CHECK(id = 1), origin TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_mfa_credentials (
        id TEXT PRIMARY KEY, reference TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL, origin TEXT NOT NULL, public_key BLOB NOT NULL,
        counter INTEGER NOT NULL, device_type TEXT NOT NULL, backed_up INTEGER NOT NULL,
        created_at INTEGER NOT NULL, last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS auth_mfa_credentials_user ON auth_mfa_credentials(user_id);
      CREATE TABLE IF NOT EXISTS auth_mfa_challenges (
        id TEXT PRIMARY KEY, cookie_hash TEXT NOT NULL UNIQUE, challenge TEXT NOT NULL,
        operation TEXT NOT NULL, mode TEXT NOT NULL, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        revision INTEGER NOT NULL, password_stamp TEXT NOT NULL, session_hash TEXT, bundle_hash TEXT,
        expires_at INTEGER NOT NULL, credential_reference TEXT
      );
      CREATE TABLE IF NOT EXISTS auth_mfa_audit (
        id TEXT PRIMARY KEY, event TEXT NOT NULL, operation TEXT NOT NULL,
        user_id TEXT NOT NULL, workspace_id TEXT NOT NULL, correlation_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        actor_user_id TEXT
      );
    `);
    if (!db.prepare('PRAGMA table_info(auth_mfa_audit)').all().some(column => column.name === 'actor_user_id')) {
      db.exec('ALTER TABLE auth_mfa_audit ADD COLUMN actor_user_id TEXT');
    }
    if (recovery) return;
    const stored = db.prepare('SELECT origin FROM auth_mfa_policy WHERE id=1').get();
    if (stored && stored.origin !== origin) {
      throw new Error('Esta instalação já exige autenticação multifator. Restaure CRM_REQUIRE_PRIVILEGED_MFA e a origem HTTPS cadastrada.');
    }
    if (origin && !stored) db.prepare('INSERT INTO auth_mfa_policy VALUES (1,?)').run(origin);
  }

  function requiresProof(user) {
    return Boolean(origin && requiresMfaProof(user));
  }

  function credentials(userId) {
    return db.prepare('SELECT * FROM auth_mfa_credentials WHERE user_id=? AND origin=? ORDER BY created_at,reference').all(userId, origin);
  }

  function proofValid(row) {
    const now = clock();
    return Boolean(origin && row?.mfa_credential_id && Number.isSafeInteger(row.mfa_verified_at) &&
      row.mfa_verified_at <= now && now - row.mfa_verified_at < proofTtl &&
      db.prepare('SELECT 1 FROM auth_mfa_credentials WHERE id=? AND user_id=? AND origin=?').get(row.mfa_credential_id, row.user_id, origin));
  }

  function audit(event, operation, userId, workspaceId, correlationId = randomUUID(), actorUserId = userId) {
    db.prepare('INSERT INTO auth_mfa_audit (id,event,operation,user_id,workspace_id,correlation_id,created_at,actor_user_id) VALUES (?,?,?,?,?,?,?,?)')
      .run(randomUUID(), event, operation, userId, workspaceId, correlationId, clock(), actorUserId);
  }

  function prepare({ operation, record, user, sessionHash, bundleHash, reference = null }) {
    const stored = credentials(user.id);
    const mode = operation === 'backup' || stored.length === 0 ? 'register' : 'authenticate';
    const bytes = randomBytes(32);
    const options = ceremony.options({ mode, bytes, user, credentials: stored });
    const token = randomBytes(32).toString('base64url');
    const binding = { id: randomUUID(), cookie_hash: sha256(token), challenge: bytes.toString('base64url'), operation,
      mode, user_id: user.id, workspace_id: user.workspaceId, revision: user.permissionRevision,
      password_stamp: sha256(record.password_hash), session_hash: sessionHash,
      bundle_hash: bundleHash, expires_at: clock() + challengeTtl, credential_reference: reference };
    return { token, binding, options };
  }

  function store(binding) {
    db.prepare(`INSERT INTO auth_mfa_challenges (id,cookie_hash,challenge,operation,mode,user_id,workspace_id,
      revision,password_stamp,session_hash,bundle_hash,expires_at,credential_reference) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(binding.id, binding.cookie_hash, binding.challenge, binding.operation, binding.mode, binding.user_id,
        binding.workspace_id, binding.revision, binding.password_stamp, binding.session_hash, binding.bundle_hash, binding.expires_at, binding.credential_reference);
    audit(`${binding.mode}_started`, binding.operation, binding.user_id, binding.workspace_id, binding.id);
  }

  const challengeFor = (id, token) => db.prepare('SELECT * FROM auth_mfa_challenges WHERE id=? AND cookie_hash=?').get(id, sha256(token));
  const consume = id => Boolean(db.prepare('DELETE FROM auth_mfa_challenges WHERE id=?').run(id).changes);
  const cleanExpired = () => db.prepare('DELETE FROM auth_mfa_challenges WHERE expires_at<=?').run(clock());
  function discardFor({ token, sessionHash, bundleHash, userId } = {}) {
    db.prepare('DELETE FROM auth_mfa_challenges WHERE cookie_hash=? OR session_hash=? OR bundle_hash=? OR user_id=?')
      .run(token ? sha256(token) : null, sessionHash ?? null, bundleHash ?? null, userId ?? null);
  }
  const discardMembership = (workspaceId, userId) => db.prepare('DELETE FROM auth_mfa_challenges WHERE workspace_id=? AND user_id=?').run(workspaceId, userId);

  function verify(challenge, response) {
    const credential = challenge.mode !== 'register' && typeof response?.id === 'string'
      ? db.prepare('SELECT * FROM auth_mfa_credentials WHERE id=? AND user_id=? AND origin=?').get(response.id, challenge.user_id, origin)
      : null;
    return ceremony.verify(challenge, response, credential);
  }

  function apply(challenge, proof) {
    const now = clock();
    if (challenge.mode === 'register') {
      const { id, publicKey, counter } = proof.credential;
      const count = credentials(challenge.user_id).length;
      if (challenge.operation === 'backup' ? count === 0 || count >= 5 : count !== 0) return null;
      const result = db.prepare(`INSERT INTO auth_mfa_credentials VALUES (?,?,?,?,?,?,?,?,?,NULL) ON CONFLICT(id) DO NOTHING`)
        .run(id, randomUUID(), challenge.user_id, origin, publicKey, counter, proof.credentialDeviceType, Number(proof.credentialBackedUp), now);
      return result.changes ? { mfa_credential_id: id, mfa_verified_at: now } : null;
    }
    const { credentialID, newCounter, credentialBackedUp, priorCounter } = proof;
    const result = db.prepare('UPDATE auth_mfa_credentials SET counter=?,backed_up=?,last_used_at=? WHERE id=? AND user_id=? AND origin=? AND counter=?')
      .run(newCounter, Number(credentialBackedUp), now, credentialID, challenge.user_id, origin, priorCounter);
    return result.changes ? { mfa_credential_id: credentialID, mfa_verified_at: now } : null;
  }

  const passwordUnchanged = (challenge, record) => Boolean(record?.password_hash && sha256(record.password_hash) === challenge.password_stamp);
  const forget = (userId, reference) => db.prepare('DELETE FROM auth_mfa_credentials WHERE user_id=? AND origin=? AND reference=?').run(userId, origin, reference).changes;
  const inventory = userId => credentials(userId).map(row => ({ id: row.reference, createdAt: row.created_at, lastUsedAt: row.last_used_at }));
  const discardAll = () => db.exec('DELETE FROM auth_mfa_challenges');
  return { origin, initialize, requiresProof, proofValid, audit, prepare, store, challengeFor, consume,
    cleanExpired, discardFor, discardMembership, verify, apply, passwordUnchanged, forget, inventory, discardAll };
}
