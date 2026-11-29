import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { allPermissions, roles, permissionPresets, permissionCatalog, normalizePermissions, normalizeStoredMembershipPermissions, hasPermission, canDelegate, permissionMetadata } from './permissions.js';
import { configureMfaOrigin, createMfaStore } from './auth-mfa.js';
import { sessionCookie as COOKIE, sessionTtlMs, hashAuthToken as digest, readAuthCookie as cookieToken, formatAuthCookie } from './auth-session.js';

const BUNDLE_COOKIE = 'follow_leadz_bundle';
const MFA_COOKIE = 'follow_leadz_mfa';
const factorChangeOperations = new Set(['backup_authentication', 'backup', 'revoke']);
const HOUR = 60 * 60 * 1000;
const passwordHash = (value, salt) => scryptSync(value, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
const equalHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0 && a.length === b.length
  && a.length % 2 === 0 && /^[a-f0-9]+$/.test(a) && /^[a-f0-9]+$/.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const normalizedEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isCanonicalIdentityEmail(value) {
  return emailPattern.test(value) && normalizedEmail(value) === value;
}

export class AuthError extends Error {
  constructor(status, message, code = 'auth_error') { super(message); this.status = status; this.code = code; }
}
const fail = (status, message, code) => { throw new AuthError(status, message, code); };

export function assertWorkspaceIdentity(request, user, expectedWorkspace) {
  const expectedUser = request?.headers?.['x-user-id'];
  if (expectedUser !== undefined && expectedUser !== user.id) fail(409, 'O usuário conectado mudou. Atualize o painel antes de continuar.', 'session_changed');
  const expected = expectedWorkspace ?? request?.headers?.['x-workspace-id'];
  if (expected !== undefined && expected !== user.workspaceId) fail(409, 'A conta de trabalho mudou. Atualize o painel antes de continuar.', 'workspace_changed');
}
const nameFor = (value, label = 'Nome', max = 80) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(400, `${label}: use de 1 a ${max} caracteres.`);
  return value.trim();
};

/** Central identities and memberships. Each workspace has an independent CRM directory. */
export function createAuth({
  directory, ownerEmail, port = 3000, recovery = false,
  clock = Date.now, sessionTtl = sessionTtlMs, setupTtl = HOUR / 2,
  maxAttempts = 10, attemptWindow = HOUR / 4, invitationTtl = 48 * HOUR,
  requirePrivilegedMfa = false, publicOrigin, mfaChallengeTtl = 5 * 60 * 1000, mfaProofTtl = 8 * HOUR
} = {}) {
  if (!directory) throw new Error('Informe a pasta de dados para a autenticação.');
  const mfaOrigin = configureMfaOrigin(requirePrivilegedMfa, publicOrigin);
  directory = resolve(directory);
  const filename = resolve(directory, 'auth.sqlite');
  const recoveryError = 'Nenhum proprietário cadastrado nesta pasta de dados. Confira DATA_DIR antes de recuperar o acesso.';
  const configuredOwner = () => {
    const email = normalizedEmail(ownerEmail);
    if (email.length > 254 || !emailPattern.test(email)) throw new Error('Configure CRM_OWNER_EMAIL com o e-mail do proprietário antes de iniciar uma nova instalação.');
    return email;
  };
  if (!existsSync(filename)) {
    if (recovery) throw new Error(recoveryError);
    configuredOwner();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  const dummySalt = randomBytes(16).toString('hex');
  let databasePath = filename;
  if (recovery) {
    // SQLite must refuse a missing file even if it disappears after the path check.
    const databaseUrl = pathToFileURL(filename);
    databaseUrl.searchParams.set('mode', 'rw');
    databasePath = databaseUrl.href;
  }
  const db = new DatabaseSync(databasePath);
  const mfa = createMfaStore({ db, clock, originUrl: mfaOrigin, recovery, challengeTtl: mfaChallengeTtl, proofTtl: mfaProofTtl });
  const owner = () => db.prepare('SELECT * FROM auth_owner WHERE id=1').get();
  const initialized = () => Boolean(owner().password_hash);
  let bootstrap;
  function rotateBootstrap() {
    const token = randomBytes(32).toString('base64url');
    db.prepare('INSERT OR REPLACE INTO auth_setup VALUES (1,?,?)').run(digest(token), clock() + setupTtl);
    bootstrap = `http://127.0.0.1:${port}/login#setup=${encodeURIComponent(token)}`;
  }
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try { const value = work(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  function initialize() {
    db.exec(`
    CREATE TABLE IF NOT EXISTS auth_owner (
      id INTEGER PRIMARY KEY CHECK(id = 1), email TEXT NOT NULL,
      salt TEXT, password_hash TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_setup (
      id INTEGER PRIMARY KEY CHECK(id = 1), token_hash TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_sessions (
      token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_attempts (
      peer TEXT PRIMARY KEY, count INTEGER NOT NULL, first_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_users (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      salt TEXT, password_hash TEXT, global_role TEXT NOT NULL DEFAULT 'user',
      active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_memberships (
      workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL,
      name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
      PRIMARY KEY(workspace_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS auth_bundles (
      token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auth_connected (
      bundle_hash TEXT NOT NULL, user_id TEXT NOT NULL, session_hash TEXT NOT NULL,
      PRIMARY KEY(bundle_hash,user_id)
    );
    `);
    const membershipColumns = new Set(db.prepare('PRAGMA table_info(auth_memberships)').all().map(row => row.name));
    for (const [column, definition] of [['job_role', 'TEXT'], ['permissions', 'TEXT'], ['permission_revision', 'INTEGER NOT NULL DEFAULT 1'], ['protected_owner', 'INTEGER NOT NULL DEFAULT 0']]) {
      if (!membershipColumns.has(column)) db.exec(`ALTER TABLE auth_memberships ADD COLUMN ${column} ${definition}`);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS auth_invitations (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL,
    job_role TEXT NOT NULL, permissions TEXT NOT NULL, token_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending', created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, accepted_at INTEGER, accepted_by TEXT,
    delivery_status TEXT NOT NULL DEFAULT 'not_sent', last_sent_at INTEGER, delivery_error TEXT, message_id TEXT
  ); CREATE INDEX IF NOT EXISTS auth_invitation_workspace ON auth_invitations(workspace_id,status);
  CREATE UNIQUE INDEX IF NOT EXISTS auth_invitation_token ON auth_invitations(token_hash);`);
    const sessionColumns = new Set(db.prepare('PRAGMA table_info(auth_sessions)').all().map(row => row.name));
    for (const [column, definition] of [['user_id', "TEXT NOT NULL DEFAULT 'owner'"], ['workspace_id', "TEXT NOT NULL DEFAULT 'default'"], ['bundle_hash', 'TEXT'], ['mfa_credential_id', 'TEXT'], ['mfa_verified_at', 'INTEGER']]) {
      if (!sessionColumns.has(column)) db.exec(`ALTER TABLE auth_sessions ADD COLUMN ${column} ${definition}`);
    }
    mfa.initialize();
    db.exec('CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions(user_id); CREATE INDEX IF NOT EXISTS auth_members_user ON auth_memberships(user_id,active);');
    let installationOwner = owner();
    if (!installationOwner) {
      if (recovery) throw new Error(recoveryError);
      const existingIdentityData = db.prepare(`
        SELECT 1 FROM auth_users UNION ALL SELECT 1 FROM auth_workspaces
        UNION ALL SELECT 1 FROM auth_memberships UNION ALL SELECT 1 FROM auth_sessions
        UNION ALL SELECT 1 FROM auth_invitations UNION ALL SELECT 1 FROM auth_setup
        UNION ALL SELECT 1 FROM auth_bundles UNION ALL SELECT 1 FROM auth_connected
        UNION ALL SELECT 1 FROM auth_attempts LIMIT 1
      `).get();
      if (existingIdentityData) throw new Error('O proprietário está ausente da base de autenticação existente. Restaure a base antes de iniciar.');
      db.prepare('INSERT INTO auth_owner (id,email,updated_at) VALUES (1,?,?)').run(configuredOwner(), clock());
      installationOwner = owner();
    }
    if (!isCanonicalIdentityEmail(installationOwner.email)) {
      throw new Error('O cadastro do proprietário está inválido. Restaure a base de autenticação antes de continuar.');
    }
    const conflictingOwner = db.prepare("SELECT 1 FROM auth_users WHERE (id='owner' AND email<>?) OR (id<>'owner' AND email=?)")
      .get(installationOwner.email, installationOwner.email);
    if (conflictingOwner) throw new Error('Os registros do proprietário estão inconsistentes. Restaure a base de autenticação antes de continuar.');
    db.prepare("INSERT OR IGNORE INTO auth_users VALUES ('owner',?,?,?,?,'owner',1,?,?)")
      .run(installationOwner.email, 'Administrador', installationOwner.salt ?? null, installationOwner.password_hash ?? null, installationOwner.updated_at, installationOwner.updated_at);
    db.prepare("INSERT OR IGNORE INTO auth_workspaces VALUES ('default','Minha empresa',?)").run(clock());
    db.prepare("INSERT OR IGNORE INTO auth_memberships (workspace_id,user_id,role,name,active,created_at) VALUES ('default','owner','admin','Administrador',1,?)").run(clock());
    // Fill only legacy NULL values. Explicit empty selections must remain denied after restart.
    db.prepare("UPDATE auth_memberships SET job_role=CASE WHEN role='admin' THEN 'administrador' ELSE 'atendente' END WHERE job_role IS NULL").run();
    for (const membership of db.prepare('SELECT workspace_id,user_id,role FROM auth_memberships WHERE permissions IS NULL').all()) {
      db.prepare('UPDATE auth_memberships SET permissions=? WHERE workspace_id=? AND user_id=?')
        .run(JSON.stringify(membership.role === 'admin' ? allPermissions : permissionPresets.atendente), membership.workspace_id, membership.user_id);
    }
    db.prepare("UPDATE auth_memberships SET protected_owner=1 WHERE workspace_id='default' AND user_id='owner'").run();
    // Protected company owners receive newly introduced capabilities; custom roles remain explicitly scoped.
    for(const membership of db.prepare('SELECT workspace_id,user_id,permissions FROM auth_memberships WHERE protected_owner=1').all()){const value=JSON.stringify(allPermissions);if(membership.permissions!==value)db.prepare('UPDATE auth_memberships SET permissions=?,permission_revision=permission_revision+1 WHERE workspace_id=? AND user_id=?').run(value,membership.workspace_id,membership.user_id);}
    if (recovery) return;
    if (!installationOwner.password_hash) rotateBootstrap();
    else db.prepare('DELETE FROM auth_setup').run();
  }
  let dummyHash;
  try {
    try { chmodSync(filename, 0o600); } catch { /* Windows uses directory ACLs. */ }
    dummyHash = passwordHash(randomBytes(24).toString('hex'), dummySalt);
    transaction(initialize);
    db.exec('PRAGMA journal_mode = WAL');
  } catch (error) {
    try { db.close(); } catch { /* Preserve the startup error. */ }
    throw error;
  }
  function cleanExpired() {
    const now = clock();
    db.prepare('DELETE FROM auth_sessions WHERE expires_at<=?').run(now);
    db.prepare('DELETE FROM auth_connected WHERE session_hash NOT IN (SELECT token_hash FROM auth_sessions)').run();
    db.prepare('DELETE FROM auth_connected WHERE bundle_hash IN (SELECT token_hash FROM auth_bundles WHERE expires_at<=?)').run(now);
    db.prepare('DELETE FROM auth_bundles WHERE expires_at<=?').run(now);
    db.prepare('DELETE FROM auth_attempts WHERE first_at<=?').run(now-attemptWindow);
    db.prepare("UPDATE auth_invitations SET status='expired' WHERE status='pending' AND expires_at<=?").run(now);
  }
  const peer = request => String(request?.socket?.remoteAddress ?? 'local').slice(0, 128);
  function guardAttempts(request,loginIdentity) {
    const address=peer(request),key={scoped:loginIdentity===undefined?'public:'+address:'login:'+address+':'+digest(normalizedEmail(loginIdentity)),aggregate:'aggregate:'+address};
    // A low per-identity limit must not lock every employee behind the same proxy/NAT.
    // A separate high aggregate limit still bounds attempts that rotate unknown emails.
    for(const [bucket,limit]of [[key.scoped,maxAttempts],[key.aggregate,maxAttempts*50]]){
      const row=db.prepare('SELECT * FROM auth_attempts WHERE peer=?').get(bucket);
      if(row&&clock()-row.first_at<attemptWindow&&row.count>=limit)fail(429,'Muitas tentativas de acesso. Aguarde 15 minutos antes de tentar novamente.');
      if(row&&clock()-row.first_at>=attemptWindow)db.prepare('DELETE FROM auth_attempts WHERE peer=?').run(bucket);
    }
    return key;
  }
  function failed(key) {
    const add=db.prepare(`INSERT INTO auth_attempts (peer,count,first_at) VALUES (?,1,?) ON CONFLICT(peer) DO UPDATE SET count=count+1`);
    for(const bucket of [key.scoped,key.aggregate])add.run(bucket,clock());
  }
  function cookieFor(token, request, clear = false, name = COOKIE, ttl = sessionTtl) {
    return formatAuthCookie(request, { token, clear, name, ttl });
  }
  const sessionRow = request => {
    const token = cookieToken(request);
    return token && db.prepare('SELECT * FROM auth_sessions WHERE token_hash=? AND expires_at>?').get(digest(token), clock());
  };
  const activeMembership = (workspaceId, userId) => db.prepare('SELECT m.*,w.name AS workspace_name FROM auth_memberships m JOIN auth_workspaces w ON w.id=m.workspace_id JOIN auth_users u ON u.id=m.user_id WHERE m.workspace_id=? AND m.user_id=? AND m.active=1 AND u.active=1').get(workspaceId, userId);
  function getWorkspace(id) {
    const row = db.prepare('SELECT * FROM auth_workspaces WHERE id=?').get(id);
    return row && { id: row.id, name: row.name, createdAt: row.created_at };
  }
  function workspaceDirectory(id) {
    if (!getWorkspace(id)) fail(404, 'Conta de trabalho não encontrada.');
    if (id === 'default') return directory;
    if (!/^[a-f0-9-]{36}$/.test(id)) fail(400, 'Identificador de conta inválido.');
    return resolve(directory, 'workspaces', id);
  }
  function storedPermissions(row) {
    try { return normalizeStoredMembershipPermissions(JSON.parse(row.permissions ?? '[]')); } catch { return []; }
  }
  function roleFor(value) {
    const legacy = { admin: 'administrador', agent: 'atendente', administrator: 'administrador', manager: 'gerente', attendant: 'atendente' };
    const id = legacy[value] ?? value;
    if (!roles.some(role => role.id === id)) fail(400, 'Escolha uma função disponível.');
    return id;
  }
  function permissionsFor(value) {
    try { return normalizePermissions(value); } catch (error) { fail(400, error.message, 'invalid_permissions'); }
  }
  function delegate(actor, permissions) {
    if (!canDelegate(actor, permissions)) fail(403, 'Você só pode conceder permissões que possui nesta empresa.', 'permission_delegation_denied');
  }
  function roleLabel(id) { return roles.find(role => role.id === id)?.label ?? id; }
  function userFrom(row, record = db.prepare('SELECT id,email,name,global_role,active FROM auth_users WHERE id=?').get(row.user_id)) {
    const membership = activeMembership(row.workspace_id, row.user_id);
    if (!record?.active || !membership) return null;
    return { id: record.id, email: record.email, name: membership.name || record.name,
      role: record.global_role === 'owner' ? 'owner' : membership.role,
      workspaceId: row.workspace_id, workspaceRole: membership.role,
      jobRole: membership.job_role, permissions: storedPermissions(membership), permissionRevision: membership.permission_revision,
      workspace: { id: row.workspace_id, name: membership.workspace_name } };
  }
  function browserIdentity(workspaceId, userId, record = db.prepare(
    'SELECT id,email,name,global_role,active,password_hash FROM auth_users WHERE id=?'
  ).get(userId)) {
    if (!record?.password_hash) return null;
    const user = userFrom({ workspace_id: workspaceId, user_id: userId }, record);
    const installationHash = owner().password_hash;
    if (!user || !installationHash) return null;
    return { user, accessVersion: digest(JSON.stringify([installationHash, record.password_hash, user.permissionRevision])) };
  }
  const trustedAccess = request => !mfa.origin || request?.crmTrustedHttps === true;
  function requireTrustedAccess(request, { ceremony = false } = {}) {
    if (!trustedAccess(request) || (ceremony && request?.headers?.origin !== mfa.origin)) {
      fail(403, 'Use o endereço HTTPS oficial do CRM para continuar.', 'mfa_origin_required');
    }
  }
  function authorizedUser(row) {
    if (!row) return null;
    const user = userFrom(row);
    return mfa.requiresProof(user) && !mfa.proofValid(row) ? null : user;
  }
  function readSession(request) {
    if (!trustedAccess(request) || !initialized()) return null;
    cleanExpired();
    return authorizedUser(sessionRow(request));
  }
  function requireSession(request) {
    const user = readSession(request);
    if (!user) fail(401, 'Entre na sua conta para continuar.', 'authentication_required');
    return user;
  }
  function requireWorkspace(request, expectedWorkspace) {
    const user = requireSession(request);
    assertWorkspaceIdentity(request, user, expectedWorkspace);
    return user;
  }
  function requirePermission(request, capability, expectedWorkspace) {
    const user = requireWorkspace(request, expectedWorkspace);
    if (!hasPermission(user, capability)) fail(403, 'Seu acesso não permite esta ação nesta empresa.', 'permission_denied');
    return user;
  }
  const requireAdmin = request => requirePermission(request, 'team.manage');
  function listWorkspaces(userId) {
    return db.prepare('SELECT w.id,w.name,m.role,m.job_role AS jobRole,m.name AS memberName FROM auth_workspaces w JOIN auth_memberships m ON m.workspace_id=w.id JOIN auth_users u ON u.id=m.user_id WHERE m.user_id=? AND m.active=1 AND u.active=1 ORDER BY w.created_at,w.id').all(userId).map(row => ({ ...row, roleLabel: roleLabel(row.jobRole) }));
  }
  function firstWorkspace(userId, preferred) {
    if (preferred && activeMembership(preferred, userId)) return preferred;
    return listWorkspaces(userId)[0]?.id;
  }
  function validBundle(request) {
    const token = cookieToken(request, BUNDLE_COOKIE);
    if (!token) return null;
    const row = db.prepare('SELECT * FROM auth_bundles WHERE token_hash=? AND expires_at>?').get(digest(token), clock());
    return row ? { ...row, token } : null;
  }
  function bundleForLogin(request) {
    const existing = validBundle(request);
    if (existing) {
      db.prepare('UPDATE auth_bundles SET expires_at=? WHERE token_hash=?').run(clock() + sessionTtl, existing.token_hash);
      return existing;
    }
    const token = randomBytes(32).toString('base64url'), token_hash = digest(token);
    db.prepare('INSERT INTO auth_bundles VALUES (?,?,?)').run(token_hash, clock(), clock() + sessionTtl);
    return { token_hash, token };
  }
  function createSession(request, userId = 'owner', workspaceId = 'default', options = {}) {
    const proof = options.proof;
    const user = authorizedUser({ user_id: userId, workspace_id: workspaceId, ...proofFields(proof) });
    if (!user) fail(409, 'Entre com sua senha e sua chave de acesso nesta conta de trabalho.', 'mfa_reauthentication_required');
    const token = randomBytes(32).toString('base64url'), tokenHash = digest(token), now = clock();
    const expiresAt = options.expiresAt ?? now + sessionTtl;
    const bundle = options.bundle ?? bundleForLogin(request);
    const previous = db.prepare('SELECT session_hash FROM auth_connected WHERE bundle_hash=? AND user_id=?').get(bundle.token_hash, userId);
    if (previous) db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(previous.session_hash);
    db.prepare('INSERT INTO auth_sessions (token_hash,created_at,expires_at,user_id,workspace_id,bundle_hash,mfa_credential_id,mfa_verified_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(tokenHash, now, expiresAt, userId, workspaceId, bundle.token_hash, proof?.mfa_credential_id ?? null, proof?.mfa_verified_at ?? null);
    db.prepare('INSERT OR REPLACE INTO auth_connected VALUES (?,?,?)').run(bundle.token_hash, userId, tokenHash);
    const activeCookie = cookieFor(token, request);
    const cookies = [activeCookie, ...(bundle.token ? [cookieFor(bundle.token, request, false, BUNDLE_COOKIE)] : [])];
    return { user, cookie: activeCookie, cookies };
  }
  function proofFields(row) {
    return { mfa_credential_id: row?.mfa_credential_id, mfa_verified_at: row?.mfa_verified_at };
  }

  const identityRecord = id => db.prepare('SELECT * FROM auth_users WHERE id=?').get(id);
  const sourceBinding = request => ({ sessionHash: sessionRow(request)?.token_hash ?? null, bundleHash: validBundle(request)?.token_hash ?? null });
  function startMfa(operation, record, user, request, reference) {
    const attempt = guardAttempts(request, 'mfa:' + record.id);
    const { token, binding, options } = mfa.prepare({ operation, record, user, ...sourceBinding(request), reference });
    transaction(() => {
      mfa.cleanExpired();
      mfa.discardFor({ token: cookieToken(request, MFA_COOKIE) });
      mfa.store(binding);
    });
    // Options contain only a challenge and browser-facing public credential descriptors.
    return options.then(publicKey => ({
      mfa: { id: binding.id, type: binding.mode, publicKey },
      cookies: [cookieFor(token, request, false, MFA_COOKIE, mfaChallengeTtl)]
    })).catch(error => {
      mfa.consume(binding.id);
      failed(attempt);
      throw error;
    });
  }

  function completeAccess(operation, record, workspaceId, request, proof) {
    const user = userFrom({ user_id: record.id, workspace_id: workspaceId });
    if (mfa.requiresProof(user) && !proof) return startMfa(operation, record, user, request);
    if (operation === 'connect') return connectSession(record.id, workspaceId, request, proof);
    const previous = sessionRow(request);
    const result = createSession(request, record.id, workspaceId, { proof });
    if (previous?.user_id === record.id) db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(previous.token_hash);
    return result;
  }

  async function finishMfa(data, request) {
    if (!mfa.origin) fail(404, 'Rota de autenticação não encontrada.');
    requireTrustedAccess(request, { ceremony: true });
    const token = cookieToken(request, MFA_COOKIE);
    const id = typeof data?.id === 'string' && /^[a-f0-9-]{36}$/.test(data.id) ? data.id : null;
    const challenge = token && id && mfa.challengeFor(id, token);
    const attempt = guardAttempts(request, challenge ? 'mfa:' + challenge.user_id : 'mfa');
    const rejected = () => { failed(attempt); fail(400, 'Não foi possível verificar a chave de acesso. Entre novamente e confirme com seu dispositivo.', 'mfa_invalid'); };
    if (!challenge) rejected();
    const proof = challenge.expires_at > clock() && await mfa.verify(challenge, data.credential);
    const result = transaction(() => {
      if (!mfa.consume(challenge.id)) return null;
      const record = identityRecord(challenge.user_id);
      const user = userFrom(challenge), source = sourceBinding(request);
      const sameSource = source.sessionHash === challenge.session_hash && source.bundleHash === challenge.bundle_hash;
      const factorChange = factorChangeOperations.has(challenge.operation);
      const connection = challenge.operation === 'connect';
      const activeRow = (factorChange || connection) ? sessionRow(request) : null;
      const sourceUser = authorizedUser(activeRow);
      const sourceAuthorized = factorChange ? sourceUser?.id === user?.id && sourceUser?.workspaceId === user?.workspaceId && mfa.proofValid(activeRow)
        : !connection || Boolean(sourceUser);
      const fresh = initialized() && user && user.permissionRevision === challenge.revision && mfa.passwordUnchanged(challenge, record);
      const verified = proof && challenge.expires_at > clock() && sameSource && sourceAuthorized && fresh && mfa.apply(challenge, proof);
      mfa.audit(verified ? `${challenge.mode}_succeeded` : 'proof_rejected', challenge.operation, challenge.user_id, challenge.workspace_id, challenge.id);
      if (!verified) return null;
      db.prepare('DELETE FROM auth_attempts WHERE peer=?').run(attempt.scoped);
      if (challenge.operation === 'backup_authentication') return { nextMfa: { record, user } };
      if (challenge.operation === 'backup') return { credentials: mfa.inventory(user.id), cookies: [] };
      if (challenge.operation === 'revoke') return revokeVerifiedMfa(user, challenge.credential_reference, request);
      return completeAccess(challenge.operation, record, user.workspaceId, request, verified);
    });
    if (!result) rejected();
    if (result.nextMfa) return startMfa('backup', result.nextMfa.record, result.nextMfa.user, request);
    return { ...result, cookies: [...result.cookies, cookieFor('', request, true, MFA_COOKIE)] };
  }

  function validatePassword(password) {
    if (typeof password !== 'string' || password.length < 12 || password.length > 256) fail(400, 'Escolha uma senha de 12 a 256 caracteres.');
  }
  function setup(data, request) {
    requireTrustedAccess(request);
    const key = guardAttempts(request), state = db.prepare('SELECT * FROM auth_setup WHERE id=1').get();
    const token = typeof data.token === 'string' && data.token.length <= 100 ? data.token : '';
    const rejected = 'Confira o e-mail definido para esta instalação e o link de primeiro acesso. Se precisar de um novo link, reinicie o servidor.';
    if (initialized()) fail(409, 'O primeiro acesso já foi concluído. Entre com seu e-mail e senha.');
    if (!state || state.expires_at <= clock() || !equalHex(state.token_hash, digest(token)) || normalizedEmail(data.email) !== owner().email) {
      failed(key); fail(403, rejected);
    }
    validatePassword(data.password);
    const salt = randomBytes(16).toString('hex'), hash = passwordHash(data.password, salt);
    transaction(() => {
      const fresh = db.prepare('SELECT * FROM auth_setup WHERE id=1').get();
      if (initialized() || !fresh || fresh.expires_at <= clock() || !equalHex(fresh.token_hash, digest(token))) fail(403, rejected);
      db.prepare('UPDATE auth_owner SET salt=?,password_hash=?,updated_at=? WHERE id=1').run(salt, hash, clock());
      db.prepare("UPDATE auth_users SET salt=?,password_hash=?,updated_at=? WHERE id='owner'").run(salt, hash, clock());
      db.prepare('DELETE FROM auth_setup').run(); db.prepare('DELETE FROM auth_sessions').run(); db.prepare('DELETE FROM auth_connected').run();
      db.prepare('DELETE FROM auth_attempts WHERE peer=?').run(key.scoped);
    });
    bootstrap = undefined;
    return completeAccess('setup', identityRecord('owner'), 'default', request);
  }
  function verifyCredentials(data, request) {
    const key = guardAttempts(request,normalizedEmail(data.email));
    if (typeof data.password !== 'string' || data.password.length > 256) { failed(key); fail(401, 'E-mail ou senha incorretos.', 'invalid_credentials'); }
    const record = db.prepare('SELECT * FROM auth_users WHERE email=?').get(normalizedEmail(data.email));
    const inputHash = passwordHash(data.password, record?.salt ?? dummySalt);
    if (!equalHex(inputHash, record?.password_hash ?? dummyHash) || !record?.active || !initialized()) {
      failed(key); fail(401, 'E-mail ou senha incorretos.', 'invalid_credentials');
    }
    const workspaceId = firstWorkspace(record.id, data.workspaceId);
    if (mfa.origin && data.workspaceId !== undefined && workspaceId !== data.workspaceId) {
      failed(key); fail(403, 'Este usuário não possui acesso a esta conta de trabalho.', 'workspace_unavailable');
    }
    if (!workspaceId) { failed(key); fail(403, 'Este usuário não possui acesso a uma conta de trabalho ativa.'); }
    db.prepare('DELETE FROM auth_attempts WHERE peer=?').run(key.scoped);
    return { record, workspaceId };
  }
  function login(data, request) {
    requireTrustedAccess(request);
    cleanExpired();
    const { record, workspaceId } = verifyCredentials(data, request);
    return completeAccess('login', record, workspaceId, request);
  }
  function connected(request) {
    requireTrustedAccess(request);
    cleanExpired();
    const bundle = validBundle(request), active = readSession(request);
    const accounts = bundle ? db.prepare('SELECT s.* FROM auth_connected c JOIN auth_sessions s ON s.token_hash=c.session_hash WHERE c.bundle_hash=? AND s.expires_at>? ORDER BY s.created_at,s.user_id').all(bundle.token_hash, clock()).map(row => {
      const workspaceId = firstWorkspace(row.user_id, row.workspace_id);
      if (!workspaceId) return null;
      const user = authorizedUser({ ...row, workspace_id: workspaceId });
      return user && { id: user.id, email: user.email, name: user.name, workspaceId, workspaceName: user.workspace.name, expiresAt: row.expires_at, active: user.id === active?.id };
    }).filter(Boolean) : [];
    return { currentUserId: active?.id ?? null, accounts, ...(active && mfa.proofValid(sessionRow(request)) && { mfaAvailable: true }) };
  }
  function connectIdentity(data, request) {
    requireWorkspace(request);
    const { record, workspaceId } = verifyCredentials(data, request);
    if (readSession(request)?.id === record.id) return { connected: true, ...connected(request), cookies: [] };
    return completeAccess('connect', record, workspaceId, request);
  }
  function connectSession(userId, workspaceId, request, proof) {
    const activeToken = cookieToken(request);
    const activeRow = sessionRow(request);
    const bundle = bundleForLogin(request);
    if (activeRow) {
      db.prepare('UPDATE auth_sessions SET bundle_hash=? WHERE token_hash=?').run(bundle.token_hash, activeRow.token_hash);
      db.prepare('INSERT OR REPLACE INTO auth_connected VALUES (?,?,?)').run(bundle.token_hash, activeRow.user_id, activeRow.token_hash);
    }
    const result = createSession(request, userId, workspaceId, { bundle, proof });
    // createSession enrolls but does not invalidate the active identity's session.
    const withBundle = { ...request, headers: { ...(request.headers || {}), cookie: [activeToken && `${COOKIE}=${activeToken}`, result.cookies.find(value => value.startsWith(BUNDLE_COOKIE + '='))?.split(';')[0]].filter(Boolean).join('; ') } };
    const response = connected(withBundle);
    return { connected: true, ...response, cookies: result.cookies.filter(value => value.startsWith(BUNDLE_COOKIE + '=')) };
  }
  function switchIdentity(userId, request) {
    requireTrustedAccess(request);
    if (typeof userId !== 'string' || !/^(owner|[a-f0-9-]{36})$/.test(userId)) fail(400, 'Escolha um usuário conectado válido.');
    cleanExpired();
    const bundle = validBundle(request);
    if (!bundle) fail(401, 'Entre novamente para conectar este usuário.', 'authentication_required');
    const row = db.prepare('SELECT s.* FROM auth_connected c JOIN auth_sessions s ON s.token_hash=c.session_hash WHERE c.bundle_hash=? AND c.user_id=? AND s.expires_at>?').get(bundle.token_hash, userId, clock());
    if (!row) fail(403, 'Conecte este usuário com e-mail e senha antes de alternar.');
    const workspaceId = firstWorkspace(row.user_id, row.workspace_id);
    if (!workspaceId) fail(403, 'Este usuário não possui acesso a uma conta de trabalho ativa.');
    return createSession(request, row.user_id, workspaceId, { expiresAt: row.expires_at, bundle, proof: row });
  }
  function checkLogoutScope(request) {
    const current = readSession(request);
    if (current && (request?.headers?.['x-user-id'] !== undefined || request?.headers?.['x-workspace-id'] !== undefined)) requireWorkspace(request);
  }
  function logout(request) {
    requireTrustedAccess(request);
    checkLogoutScope(request);
    const row = sessionRow(request), bundle = validBundle(request);
    if (mfa.origin) {
      mfa.discardFor({ token: cookieToken(request, MFA_COOKIE), sessionHash: row?.token_hash });
      if (row) mfa.audit('session_revoked', 'logout', row.user_id, row.workspace_id);
    }
    if (row) {
      if (bundle && row.bundle_hash === bundle.token_hash) db.prepare('DELETE FROM auth_connected WHERE bundle_hash=? AND user_id=?').run(bundle.token_hash, row.user_id);
      db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(row.token_hash);
    }
    return cookieFor('', request, true);
  }
  function logoutAll(request) {
    requireTrustedAccess(request);
    checkLogoutScope(request);
    const bundle = validBundle(request);
    if (bundle) transaction(() => {
      if (mfa.origin) {
        const active = sessionRow(request);
        mfa.discardFor({ token: cookieToken(request, MFA_COOKIE), bundleHash: bundle.token_hash });
        for (const row of db.prepare('SELECT user_id,workspace_id FROM auth_sessions WHERE bundle_hash=?').all(bundle.token_hash)) {
          mfa.audit('session_revoked', 'logout_all', row.user_id, row.workspace_id, undefined, active?.user_id ?? null);
        }
        if (active && active.bundle_hash !== bundle.token_hash) {
          db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(active.token_hash);
          mfa.discardFor({ sessionHash: active.token_hash });
          mfa.audit('session_revoked', 'logout_all', active.user_id, active.workspace_id);
        }
      }
      db.prepare('DELETE FROM auth_sessions WHERE bundle_hash=?').run(bundle.token_hash);
      db.prepare('DELETE FROM auth_connected WHERE bundle_hash=?').run(bundle.token_hash);
      db.prepare('DELETE FROM auth_bundles WHERE token_hash=?').run(bundle.token_hash);
    });
    else logout(request);
    return [cookieFor('', request, true), cookieFor('', request, true, BUNDLE_COOKIE), ...(mfa.origin ? [cookieFor('', request, true, MFA_COOKIE)] : [])];
  }
  function accounts(request) {
    const user = requireWorkspace(request);
    return { currentWorkspaceId: user.workspaceId, workspaces: listWorkspaces(user.id), user };
  }
  function createWorkspace(data, request) {
    const user = requireWorkspace(request), name = nameFor(data.name, 'Nome da conta');
    if (listWorkspaces(user.id).length >= 100) fail(400, 'Use até 100 contas de trabalho por usuário.');
    const id = randomUUID();
    transaction(() => {
      db.prepare('INSERT INTO auth_workspaces VALUES (?,?,?)').run(id, name, clock());
      db.prepare('INSERT INTO auth_memberships (workspace_id,user_id,role,name,active,created_at,job_role,permissions,protected_owner) VALUES (?,?,?,?,1,?,?,?,1)').run(id, user.id, 'admin', user.name, clock(), 'administrador', JSON.stringify(allPermissions));
    });
    return { workspace: getWorkspace(id), workspaces: listWorkspaces(user.id), user };
  }
  function switchWorkspace(workspaceId, request) {
    if (typeof workspaceId !== 'string' || !/^(default|[a-f0-9-]{36})$/.test(workspaceId)) fail(400, 'Escolha uma conta de trabalho válida.');
    const user = requireWorkspace(request), row = sessionRow(request);
    if (!activeMembership(workspaceId, user.id)) fail(403, 'Você não tem acesso a esta conta de trabalho.');
    const bundle = row.bundle_hash && db.prepare('SELECT * FROM auth_bundles WHERE token_hash=? AND expires_at>?').get(row.bundle_hash, clock());
    const result = createSession(request, user.id, workspaceId, { expiresAt: row.expires_at, proof: row, ...(bundle && { bundle }) });
    db.prepare('DELETE FROM auth_sessions WHERE token_hash=?').run(row.token_hash);
    return result;
  }
  function team(workspaceId) {
    return db.prepare('SELECT u.id,u.email,m.* FROM auth_memberships m JOIN auth_users u ON u.id=m.user_id WHERE m.workspace_id=? ORDER BY m.created_at,u.id').all(workspaceId).map(row => ({
      id: row.id, email: row.email, name: row.name, role: row.role, jobRole: row.job_role,
      permissions: storedPermissions(row), permissionRevision: row.permission_revision,
      active: Boolean(row.active), workspaceId: row.workspace_id, protectedOwner: Boolean(row.protected_owner)
    }));
  }
  function validateIdentity(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400, 'Informe nome e e-mail válidos.');
    const name = nameFor(data.name), email = normalizedEmail(data.email);
    if (email.length > 254 || !emailPattern.test(email)) fail(400, 'Informe um e-mail válido.');
    return { name, email };
  }
  // Compatibility for local administration. The public team UI uses the invitation flow.
  function createTeamMember(data, request) {
    const actor = requireAdmin(request), { name, email } = validateIdentity(data);
    const jobRole = roleFor(data.jobRole ?? data.role ?? 'atendente');
    const permissions = permissionsFor(data.permissions ?? permissionPresets[jobRole]);
    delegate(actor, permissions);
    const existing = db.prepare('SELECT * FROM auth_users WHERE email=?').get(email);
    if (!existing) validatePassword(data.password);
    if (existing && activeMembership(actor.workspaceId, existing.id)) fail(409, 'Este usuário já participa desta conta.');
    const role = jobRole === 'administrador' ? 'admin' : 'agent', id = existing?.id ?? randomUUID();
    transaction(() => {
      if (!existing) {
        const salt = randomBytes(16).toString('hex');
        db.prepare('INSERT INTO auth_users VALUES (?,?,?,?,?,?,1,?,?)').run(id, email, name, salt, passwordHash(data.password, salt), 'user', clock(), clock());
      }
      db.prepare(`INSERT INTO auth_memberships (workspace_id,user_id,role,name,active,created_at,job_role,permissions) VALUES (?,?,?,?,1,?,?,?)
        ON CONFLICT(workspace_id,user_id) DO UPDATE SET name=excluded.name,role=excluded.role,job_role=excluded.job_role,permissions=excluded.permissions,permission_revision=permission_revision+1,active=1`)
        .run(actor.workspaceId, id, role, name, clock(), jobRole, JSON.stringify(permissions));
    });
    return { member: team(actor.workspaceId).find(member => member.id === id), existingUser: Boolean(existing) };
  }
  function updateTeamMember(id, data, request) {
    return transaction(() => {
      const actor = requireAdmin(request);
      const current = team(actor.workspaceId).find(member => member.id === id);
      if (!current) fail(404, 'Este usuário não participa desta conta.');
      const allowed = new Set(['name', 'role', 'jobRole', 'permissions', 'active']);
      if (!data || typeof data !== 'object' || Object.keys(data).some(key => !allowed.has(key))) fail(400, 'Altere apenas nome, função, permissões ou acesso nesta conta.');
      const name = data.name === undefined ? current.name : nameFor(data.name);
      const jobRole = roleFor(data.jobRole ?? (data.role === undefined ? current.jobRole : data.role));
      // A label change never grants the corresponding preset implicitly.
      const permissions = permissionsFor(data.permissions ?? current.permissions);
      if (data.active !== undefined && typeof data.active !== 'boolean') fail(400, 'Informe se o acesso está ativo.');
      const active = data.active ?? current.active;
      const permissionsChanged = JSON.stringify(permissions) !== JSON.stringify(current.permissions);
      if (permissionsChanged || (active && !current.active)) delegate(actor, permissions);
      if (current.protectedOwner && (!active || permissionsChanged)) fail(409, 'O acesso do responsável pela empresa é protegido.', 'protected_owner');
      if (current.active && hasPermission(current, 'team.manage') && (!active || !permissions.includes('team.manage'))
        && team(actor.workspaceId).filter(member => member.active && hasPermission(member, 'team.manage')).length <= 1) fail(409, 'Mantenha pelo menos um responsável ativo com permissão de gerenciar a equipe.', 'last_team_manager');
      db.prepare('UPDATE auth_memberships SET name=?,role=?,job_role=?,permissions=?,active=?,permission_revision=permission_revision+1 WHERE workspace_id=? AND user_id=?')
        .run(name, jobRole === 'administrador' ? 'admin' : 'agent', jobRole, JSON.stringify(permissions), Number(active), actor.workspaceId, id);
      if (!active) revokeMembershipSessions(actor.workspaceId, id, actor.id);
      return { member: team(actor.workspaceId).find(member => member.id === id) };
    });
  }
  function revokeMembershipSessions(workspaceId, userId, actorId) {
    if (mfa.origin) {
      mfa.discardMembership(workspaceId, userId);
      for (const row of db.prepare('SELECT token_hash FROM auth_sessions WHERE user_id=? AND workspace_id=?').all(userId, workspaceId)) {
        mfa.discardFor({ sessionHash: row.token_hash });
        mfa.audit('session_revoked', 'membership_disabled', userId, workspaceId, undefined, actorId);
      }
    }
    db.prepare('DELETE FROM auth_connected WHERE session_hash IN (SELECT token_hash FROM auth_sessions WHERE user_id=? AND workspace_id=?)').run(userId, workspaceId);
    db.prepare('DELETE FROM auth_sessions WHERE user_id=? AND workspace_id=?').run(userId, workspaceId);
  }
  const invitationLifetime = Math.max(HOUR, Math.min(7 * 24 * HOUR, Number(invitationTtl) || 48 * HOUR));
  function invitationMetadata(row, { publicView = false } = {}) {
    const permissions = storedPermissions(row);
    const workspace = getWorkspace(row.workspace_id);
    const inviter = db.prepare('SELECT name FROM auth_memberships WHERE workspace_id=? AND user_id=?').get(row.workspace_id, row.created_by);
    const value = {
      id: row.id, name: row.name, email: row.email, jobRole: row.job_role, roleLabel: roleLabel(row.job_role),
      permissions, permissionLabels: permissionCatalog.filter(item => permissions.includes(item.id)).map(item => item.label),
      workspaceId: row.workspace_id, workspaceName: workspace?.name ?? '', expiresAt: row.expires_at,
      invitedByName: inviter?.name ?? 'Equipe da empresa'
    };
    if (!publicView) Object.assign(value, {
      status: row.status === 'pending' && row.expires_at <= clock() ? 'expired' : row.status,
      createdAt: row.created_at, acceptedAt: row.accepted_at ?? null, invitedBy: row.created_by,
      deliveryStatus: row.delivery_status, lastSentAt: row.last_sent_at ?? null,
      deliveryError: row.delivery_error ?? null
    });
    return value;
  }
  function invitationLink(row, token, options = {}) {
    if (!options.publicBaseUrl) return undefined;
    let base;
    try { base = new URL(options.publicBaseUrl); } catch { fail(400, 'Configure uma URL pública válida para os convites.'); }
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) fail(400, 'Configure uma URL pública válida para os convites.');
    return new URL(`/invite/${encodeURIComponent(row.workspace_id)}#token=${encodeURIComponent(token)}`, base).href;
  }
  function invitationRow(id, workspaceId) {
    return db.prepare('SELECT * FROM auth_invitations WHERE id=? AND workspace_id=?').get(id, workspaceId);
  }
  function invitations(request) {
    const actor = requirePermission(request, 'team.manage');
    cleanExpired();
    return { invitations: db.prepare('SELECT * FROM auth_invitations WHERE workspace_id=? ORDER BY created_at DESC,id').all(actor.workspaceId).map(row => invitationMetadata(row)) };
  }
  function createInvitation(data, request, options = {}) {
    const actor = requirePermission(request, 'team.manage'), { name, email } = validateIdentity(data);
    if (data.jobRole === undefined || data.permissions === undefined) fail(400, 'Informe a função e selecione explicitamente as permissões do convite.');
    const jobRole = roleFor(data.jobRole), permissions = permissionsFor(data.permissions);
    delegate(actor, permissions);
    cleanExpired();
    const existing = db.prepare('SELECT id FROM auth_users WHERE email=?').get(email);
    if (existing && activeMembership(actor.workspaceId, existing.id)) fail(409, 'Este usuário já participa desta conta.', 'already_member');
    if (db.prepare("SELECT id FROM auth_invitations WHERE workspace_id=? AND email=? AND status='pending'").get(actor.workspaceId, email)) fail(409, 'Já existe um convite pendente para este e-mail. Reenvie ou cancele o convite existente.', 'invitation_pending');
    if (db.prepare("SELECT count(*) AS count FROM auth_invitations WHERE workspace_id=? AND status='pending'").get(actor.workspaceId).count >= 500) fail(429, 'Esta empresa atingiu o limite de convites pendentes.');
    const token = randomBytes(32).toString('base64url'), id = randomUUID();
    const row = { id, workspace_id: actor.workspaceId, email, name, job_role: jobRole, permissions: JSON.stringify(permissions),
      token_hash: digest(token), status: 'pending', created_by: actor.id, created_at: clock(), expires_at: clock() + invitationLifetime,
      delivery_status: 'not_sent' };
    // Validate the configured URL before persisting so invalid configuration leaves no unusable invite.
    const url = invitationLink(row, token, options);
    db.prepare(`INSERT INTO auth_invitations (id,workspace_id,email,name,job_role,permissions,token_hash,status,created_by,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?,'pending',?,?,?)`).run(id, actor.workspaceId, email, name, jobRole, row.permissions, row.token_hash, actor.id, row.created_at, row.expires_at);
    return { invitation: invitationMetadata(row), token, deliveryVersion: row.token_hash, ...(url && { url }) };
  }
  function resendInvitation(id, request, options = {}) {
    const actor = requirePermission(request, 'team.manage');
    cleanExpired();
    const current = invitationRow(id, actor.workspaceId);
    if (!current) fail(404, 'Convite não encontrado nesta empresa.');
    if (!['pending', 'expired'].includes(current.status)) fail(409, 'Este convite já foi utilizado ou cancelado.');
    delegate(actor, storedPermissions(current));
    if (db.prepare("SELECT id FROM auth_invitations WHERE workspace_id=? AND email=? AND status='pending' AND id<>?").get(actor.workspaceId, current.email, current.id)) fail(409, 'Já existe outro convite pendente para este e-mail.', 'invitation_pending');
    const existing = db.prepare('SELECT id FROM auth_users WHERE email=?').get(current.email);
    if (existing && activeMembership(actor.workspaceId, existing.id)) fail(409, 'Este usuário já participa desta conta.', 'already_member');
    const token = randomBytes(32).toString('base64url');
    const row = { ...current, token_hash: digest(token), expires_at: clock() + invitationLifetime, status: 'pending', created_by: actor.id,
      delivery_status: 'not_sent', last_sent_at: null, delivery_error: null };
    const url = invitationLink(row, token, options);
    db.prepare("UPDATE auth_invitations SET token_hash=?,expires_at=?,status='pending',created_by=?,delivery_status='not_sent',last_sent_at=NULL,delivery_error=NULL,message_id=NULL WHERE id=? AND workspace_id=?")
      .run(row.token_hash, row.expires_at, actor.id, id, actor.workspaceId);
    return { invitation: invitationMetadata(row), token, deliveryVersion: row.token_hash, ...(url && { url }) };
  }
  function revokeInvitation(id, request) {
    const actor = requirePermission(request, 'team.manage');
    const current = invitationRow(id, actor.workspaceId);
    if (!current) fail(404, 'Convite não encontrado nesta empresa.');
    if (current.status === 'accepted') fail(409, 'Este convite já foi aceito. Gerencie o acesso na equipe.');
    db.prepare("UPDATE auth_invitations SET status='revoked' WHERE id=? AND workspace_id=?").run(id, actor.workspaceId);
    return { invitation: invitationMetadata({ ...current, status: 'revoked' }) };
  }
  // Delivery is recorded only after the mail transport reports its actual result.
  function markInvitationDelivery(id, data) {
    if (!['sent', 'failed'].includes(data?.status)) fail(400, 'Estado de entrega inválido.');
    const row = db.prepare('SELECT * FROM auth_invitations WHERE id=?').get(id);
    if (!row) fail(404, 'Convite não encontrado.');
    if (typeof data.deliveryVersion !== 'string') fail(400, 'Informe a versão da entrega do convite.');
    if (!equalHex(row.token_hash, data.deliveryVersion)) return { invitation: invitationMetadata(row), stale: true };
    const error = data.status === 'failed' ? String(data.error || 'Não foi possível entregar o convite.').slice(0, 300) : null;
    const sentAt = data.status === 'sent' ? (Number.isFinite(data.sentAt) ? data.sentAt : clock()) : row.last_sent_at ?? null;
    db.prepare('UPDATE auth_invitations SET delivery_status=?,last_sent_at=?,delivery_error=?,message_id=? WHERE id=?')
      .run(data.status, sentAt, error, typeof data.messageId === 'string' ? data.messageId.slice(0, 200) : null, id);
    return { invitation: invitationMetadata({ ...row, delivery_status: data.status, last_sent_at: sentAt, delivery_error: error }) };
  }
  function publicInvitation(data, request) {
    requireTrustedAccess(request);
    const key = guardAttempts(request);
    const token = typeof data?.token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(data.token) ? data.token : '';
    const workspaceId = typeof data?.workspaceId === 'string' ? data.workspaceId.slice(0, 100) : '';
    cleanExpired();
    const row = token && db.prepare("SELECT * FROM auth_invitations WHERE token_hash=? AND workspace_id=? AND status='pending' AND expires_at>?").get(digest(token), workspaceId, clock());
    if (!initialized() || !row) { failed(key); fail(410, 'Este convite expirou, foi cancelado ou já foi utilizado. Peça um novo convite ao responsável.', 'invitation_unavailable'); }
    return { row, key };
  }
  function invitationSession(row, record, request) {
    if (!record || readSession(request)?.id !== record.id) return null;
    const current = sessionRow(request);
    const needsProof = mfa.requiresProof({ role: record.global_role, permissions: storedPermissions(row) });
    return !needsProof || mfa.proofValid(current) ? current : null;
  }
  function inspectInvitation(data, request) {
    const { row } = publicInvitation(data, request);
    const existing = db.prepare('SELECT id,global_role FROM auth_users WHERE email=?').get(row.email);
    return { invitation: invitationMetadata(row, { publicView: true }), existingUser: Boolean(existing), authenticatedAsRecipient: Boolean(invitationSession(row, existing, request)) };
  }
  function acceptInvitation(data, request) {
    const { row, key } = publicInvitation(data, request);
    const name = data.name === undefined ? row.name : nameFor(data.name);
    const existing = db.prepare('SELECT * FROM auth_users WHERE email=?').get(row.email);
    const current = invitationSession(row, existing, request);
    if (existing) {
      if (!existing.active) { failed(key); fail(403, 'Esta identidade está desativada. Solicite ajuda ao responsável.', 'identity_inactive'); }
      if (!current) {
        const supplied = typeof data.password === 'string' && data.password.length <= 256 ? data.password : '';
        const hash = passwordHash(supplied, existing.salt ?? dummySalt);
        if (!equalHex(hash, existing.password_hash ?? dummyHash)) { failed(key); fail(401, 'Informe a senha atual da sua conta para aceitar o convite.', 'invalid_credentials'); }
      }
    } else validatePassword(data.password);
    const id = existing?.id ?? randomUUID(), salt = existing ? null : randomBytes(16).toString('hex');
    const hash = existing ? null : passwordHash(data.password, salt);
    const result = transaction(() => {
      // Recheck under the write lock so the token can create only one membership.
      const fresh = db.prepare("SELECT * FROM auth_invitations WHERE id=? AND token_hash=? AND workspace_id=? AND status='pending' AND expires_at>?").get(row.id, row.token_hash, row.workspace_id, clock());
      if (!fresh) fail(410, 'Este convite não está mais disponível.', 'invitation_unavailable');
      const inviter = userFrom({ user_id: fresh.created_by, workspace_id: fresh.workspace_id });
      if (!inviter || !hasPermission(inviter, 'team.manage') || !canDelegate(inviter, storedPermissions(fresh))) fail(410, 'As permissões deste convite precisam ser revisadas pelo responsável. Solicite um novo convite.', 'invitation_unavailable');
      if (existing && activeMembership(fresh.workspace_id, existing.id)) fail(409, 'Você já participa desta conta de trabalho.', 'already_member');
      if (!existing) db.prepare('INSERT INTO auth_users VALUES (?,?,?,?,?,?,1,?,?)').run(id, fresh.email, name, salt, hash, 'user', clock(), clock());
      db.prepare(`INSERT INTO auth_memberships (workspace_id,user_id,role,name,active,created_at,job_role,permissions) VALUES (?,?,?,?,1,?,?,?)
        ON CONFLICT(workspace_id,user_id) DO UPDATE SET name=excluded.name,role=excluded.role,job_role=excluded.job_role,permissions=excluded.permissions,active=1,permission_revision=permission_revision+1`)
        .run(fresh.workspace_id, id, fresh.job_role === 'administrador' ? 'admin' : 'agent', name, clock(), fresh.job_role, fresh.permissions);
      db.prepare("UPDATE auth_invitations SET status='accepted',accepted_at=?,accepted_by=? WHERE id=? AND status='pending'").run(clock(), id, fresh.id);
      db.prepare('DELETE FROM auth_attempts WHERE peer=?').run(key.scoped);
      const record = identityRecord(id), user = userFrom({ user_id: id, workspace_id: fresh.workspace_id });
      if (mfa.requiresProof(user) && !mfa.proofValid(current)) return { record, workspaceId: user.workspaceId };
      return createSession(request, id, user.workspaceId, { proof: current });
    });
    return result.record ? completeAccess('invitation', result.record, result.workspaceId, request) : result;
  }

  function mfaAccount(request) {
    if (!mfa.origin) fail(404, 'Rota de autenticação não encontrada.');
    requireTrustedAccess(request);
    const user = requireWorkspace(request);
    if (!mfa.proofValid(sessionRow(request))) fail(409, 'Entre com senha e chave de acesso para gerenciar seus dispositivos.', 'mfa_reauthentication_required');
    return user;
  }
  function verifyMfaAccountPassword(user, data, request) {
    requireTrustedAccess(request, { ceremony: true });
    return verifyCredentials({ email: user.email, password: data.password, workspaceId: user.workspaceId }, request).record;
  }
  function startBackup(data, request) {
    const user = mfaAccount(request);
    const record = verifyMfaAccountPassword(user, data, request);
    if (mfa.inventory(user.id).length >= 5) fail(409, 'Use até cinco chaves de acesso por pessoa.');
    return startMfa('backup_authentication', record, user, request);
  }
  function startRevokeMfa(data, request) {
    const user = mfaAccount(request);
    const record = verifyMfaAccountPassword(user, data, request);
    if (typeof data.id !== 'string' || !/^[a-f0-9-]{36}$/.test(data.id)) fail(400, 'Escolha uma chave de acesso válida.');
    const credentials = mfa.inventory(user.id);
    if (credentials.length <= 1) fail(409, 'Cadastre uma segunda chave de acesso antes de revogar a última.');
    if (!credentials.some(credential => credential.id === data.id)) fail(404, 'Chave de acesso indisponível.');
    return startMfa('revoke', record, user, request, data.id);
  }
  function revokeVerifiedMfa(user, reference, request) {
    if (mfa.inventory(user.id).length <= 1 || !mfa.forget(user.id, reference)) return null;
    mfa.discardFor({ userId: user.id });
    mfa.audit('credential_revoked', 'credential_revoke', user.id, user.workspaceId);
    for (const row of db.prepare('SELECT token_hash,workspace_id FROM auth_sessions WHERE user_id=?').all(user.id)) {
      mfa.discardFor({ sessionHash: row.token_hash });
      mfa.audit('session_revoked', 'credential_revoke', user.id, row.workspace_id);
    }
    db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(user.id);
    db.prepare('DELETE FROM auth_connected WHERE user_id=?').run(user.id);
    return { revoked: true, cookies: [cookieFor('', request, true)] };
  }

  function prepareRecovery() {
    transaction(() => {
      mfa.audit('password_recovery_prepared', 'local_cli', 'owner', 'default', undefined, null);
      for (const row of db.prepare('SELECT user_id,workspace_id FROM auth_sessions WHERE mfa_credential_id IS NOT NULL').all()) {
        mfa.audit('session_revoked', 'password_recovery', row.user_id, row.workspace_id, undefined, null);
      }
      mfa.discardAll();
      db.prepare('UPDATE auth_owner SET salt=NULL,password_hash=NULL,updated_at=? WHERE id=1').run(clock());
      db.prepare("UPDATE auth_users SET salt=NULL,password_hash=NULL,updated_at=? WHERE id='owner'").run(clock());
      db.prepare('DELETE FROM auth_sessions').run(); db.prepare('DELETE FROM auth_connected').run(); db.prepare('DELETE FROM auth_bundles').run(); db.prepare('DELETE FROM auth_attempts').run(); rotateBootstrap();
    });
  }
  const setCookies = (response, result) => { const cookies = result.cookies || (result.cookie ? [result.cookie] : []); if (cookies.length) response.setHeader('Set-Cookie', cookies.length === 1 ? cookies[0] : cookies); };
  const accessResponse = (response, value) => {
    setCookies(response, value);
    if (value.mfa) return { mfa: value.mfa };
    const { cookie, cookies, ...body } = value;
    return body;
  };
  function authStatus() {
    const ready = initialized();
    return { initialized: ready, setupRequired: !ready };
  }
  async function handleRoute({ path, method, request, response, readJson, json }) {
    if (path === '/api/team/invitations' || path.startsWith('/api/team/invitations/')) return false;
    if (path !== '/api/permissions' && !path.startsWith('/api/auth/') && path !== '/api/accounts' && path !== '/api/accounts/switch' && path !== '/api/team' && !/^\/api\/team\/[^/]+$/.test(path)) return false;
    try {
      let result, status = 200;
      if (path === '/api/permissions' && method === 'GET') { requireWorkspace(request); result = permissionMetadata(); }
      else if (path === '/api/auth/status' && method === 'GET') result = authStatus();
      else if (path === '/api/auth/me' && method === 'GET') result = { user: requireSession(request) };
      else if (path === '/api/auth/setup' && method === 'POST') { result = accessResponse(response, await setup(await readJson(request, 8192), request)); status = result.mfa ? 202 : 201; }
      else if (path === '/api/auth/login' && method === 'POST') { result = accessResponse(response, await login(await readJson(request, 8192), request)); status = result.mfa ? 202 : 200; }
      else if (path === '/api/auth/mfa/finish' && method === 'POST') { result = accessResponse(response, await finishMfa(await readJson(request, 24 * 1024), request)); status = result.mfa ? 202 : 200; }
      else if (path === '/api/auth/mfa/credentials' && method === 'GET') result = { credentials: mfa.inventory(mfaAccount(request).id) };
      else if (path === '/api/auth/mfa/register' && method === 'POST') { result = accessResponse(response, await startBackup(await readJson(request, 8192), request)); status = 202; }
      else if (path === '/api/auth/mfa/revoke' && method === 'POST') { result = accessResponse(response, await startRevokeMfa(await readJson(request, 8192), request)); status = 202; }
      else if (path === '/api/auth/connected' && method === 'GET') result = connected(request);
      else if (path === '/api/auth/connect' && method === 'POST') { result = accessResponse(response, await connectIdentity(await readJson(request, 8192), request)); status = result.mfa ? 202 : 200; }
      else if (path === '/api/auth/switch-user' && method === 'POST') { const value = switchIdentity((await readJson(request)).userId, request); setCookies(response, value); result = { user: value.user }; }
      else if (path === '/api/auth/logout' && method === 'POST') { const cookie = logout(request); response.setHeader('Set-Cookie', mfa.origin ? [cookie, cookieFor('', request, true, MFA_COOKIE)] : cookie); result = { loggedOut: true }; }
      else if (path === '/api/auth/logout-all' && method === 'POST') { response.setHeader('Set-Cookie', logoutAll(request)); result = { loggedOut: true, all: true }; }
      else if (path === '/api/accounts' && method === 'GET') result = accounts(request);
      else if (path === '/api/accounts' && method === 'POST') { result = createWorkspace(await readJson(request), request); status = 201; }
      else if (path === '/api/accounts/switch' && method === 'POST') { const value = switchWorkspace((await readJson(request)).workspaceId, request); setCookies(response, value); result = { user: value.user }; }
      else if (path === '/api/team/directory' && method === 'GET') { const user = requireWorkspace(request); if (!['inbox.view','inbox.assign','tasks.view','calendar.view','email.view'].some(cap=>hasPermission(user,cap))) fail(403, 'Seu acesso não permite consultar os responsáveis pelo atendimento.', 'permission_denied'); result = { members: team(user.workspaceId).filter(member => member.active).map(({ id, name }) => ({ id, name })) }; }
      else if (path === '/api/team' && method === 'GET') { const user = requirePermission(request, 'team.view'); result = { members: team(user.workspaceId), canManage: hasPermission(user, 'team.manage'), grantablePermissions: user.permissions }; }
      else if (path === '/api/team' && method === 'POST') { requirePermission(request, 'team.manage'); fail(410, 'Crie um convite para que a pessoa defina a própria senha e aceite o acesso.', 'invitation_required'); }
      else if (/^\/api\/team\/[^/]+$/.test(path) && method === 'PATCH') result = updateTeamMember(decodeURIComponent(path.split('/').at(-1)), await readJson(request), request);
      else fail(404, 'Rota de autenticação não encontrada.');
      json(response, status, result);
    } catch (error) {
      if (error.status === 429) response.setHeader('Retry-After', String(Math.ceil(attemptWindow / 1000)));
      if (!error.status) throw error;
      json(response, error.status, { error: error.message, code: error.code });
    }
    return true;
  }
  return {
    get bootstrapUrl() { const value = bootstrap; bootstrap = undefined; return value; },
    status: authStatus,
    readSession, requireWorkspace, requirePermission, hasPermission, canDelegate, setup, login, logout, logoutAll, connected, connectIdentity, switchIdentity,
    verifyPasswordIdentity(data, request) {
      if (mfa.origin) fail(409, 'A autenticação deste modo exige WebAuthn.', 'mfa_reauthentication_required');
      const { record, workspaceId } = verifyCredentials(data, request);
      return browserIdentity(workspaceId, record.id, record);
    },
    browserIdentity,
    revokeBrowserSessions() {
      transaction(() => db.exec('DELETE FROM auth_connected; DELETE FROM auth_sessions; DELETE FROM auth_bundles; DELETE FROM auth_mfa_challenges;'));
    },
    workspaceUser: (workspaceId, userId) => userFrom({ workspace_id: workspaceId, user_id: userId }),
    isPlatformAdmin: id => Boolean(db.prepare("SELECT 1 FROM auth_users WHERE id=? AND global_role='owner' AND active=1").get(id)),
    sessionBinding: request => { const row = sessionRow(request); return trustedAccess(request) && authorizedUser(row) ? row.token_hash : null; },
    accounts, createWorkspace, switchWorkspace, getWorkspace, workspaceDirectory, listWorkspaces,
    allWorkspaces: () => db.prepare('SELECT id,name,created_at AS createdAt FROM auth_workspaces ORDER BY created_at,id').all().map(row => ({ ...row })), team,
    createTeamMember, updateTeamMember, invitations, createInvitation, resendInvitation, revokeInvitation,
    inspectInvitation, acceptInvitation, markInvitationDelivery, isMember: (workspaceId, userId) => Boolean(activeMembership(workspaceId, userId)),
    handleRoute, prepareRecovery, close: () => db.close()
  };
}
