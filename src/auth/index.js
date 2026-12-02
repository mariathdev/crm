import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { allPermissions, roles, normalizeStoredMembershipPermissions, hasPermission, canDelegate } from './permissions.js';
import { passwordHash, equalHex, normalizedEmail, emailPattern, fail, nameFor, assertWorkspaceIdentity } from './rules.js';
import { createAuthRoutes } from './routes.js';
import { createInvitations } from './invitations.js';
import { createTeam } from './team.js';
import { initializeAuth } from './schema.js';
import { configureMfaOrigin, createMfaStore } from './mfa.js';
import { sessionCookie as COOKIE, sessionTtlMs, hashAuthToken as digest, readAuthCookie as cookieToken, formatAuthCookie } from './session.js';

const BUNDLE_COOKIE = 'follow_leadz_bundle';
const MFA_COOKIE = 'follow_leadz_mfa';
const factorChangeOperations = new Set(['backup_authentication', 'backup', 'revoke']);
const HOUR = 60 * 60 * 1000;
export { passwordHash, equalHex, normalizedEmail, isCanonicalIdentityEmail, AuthError, assertWorkspaceIdentity, nameFor, invitationGrant, updatedTeamMembership } from './rules.js';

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
    return initializeAuth({ db, mfa, recovery, recoveryError, configuredOwner, clock, owner, rotateBootstrap });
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
  function roleLabel(id) { return roles.find(role => role.id === id)?.label ?? id; }
  function userFrom(row) {
    const record = db.prepare('SELECT id,email,name,global_role,active FROM auth_users WHERE id=?').get(row.user_id);
    const membership = activeMembership(row.workspace_id, row.user_id);
    if (!record?.active || !membership) return null;
    return { id: record.id, email: record.email, name: membership.name || record.name,
      role: record.global_role === 'owner' ? 'owner' : membership.role,
      workspaceId: row.workspace_id, workspaceRole: membership.role,
      jobRole: membership.job_role, permissions: storedPermissions(membership), permissionRevision: membership.permission_revision,
      workspace: { id: row.workspace_id, name: membership.workspace_name } };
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
  const { team, validateIdentity, createTeamMember, updateTeamMember } = createTeam({ db, storedPermissions, requireAdmin, activeMembership, validatePassword, transaction, clock, mfa });
  const { invitations, createInvitation, resendInvitation, revokeInvitation, inspectInvitation, acceptInvitation, markInvitationDelivery } = createInvitations({ invitationTtl, storedPermissions, getWorkspace, db, roleLabel, clock, requirePermission, cleanExpired, validateIdentity, activeMembership, requireTrustedAccess, guardAttempts, initialized, failed, readSession, sessionRow, mfa, dummySalt, dummyHash, validatePassword, transaction, userFrom, identityRecord, createSession, completeAccess });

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
  const { authStatus, handleRoute } = createAuthRoutes({ initialized, requireWorkspace, requireSession, setup, login, finishMfa, mfa, mfaAccount, startBackup, startRevokeMfa, connected, connectIdentity, switchIdentity, logout, cookieFor, MFA_COOKIE, logoutAll, accounts, createWorkspace, switchWorkspace, team, requirePermission, updateTeamMember, attemptWindow });
  return {
    get bootstrapUrl() { const value = bootstrap; bootstrap = undefined; return value; },
    status: authStatus,
    readSession, requireWorkspace, requirePermission, hasPermission, canDelegate, setup, login, logout, logoutAll, connected, connectIdentity, switchIdentity,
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
