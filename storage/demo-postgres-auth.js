import { AuthError, assertWorkspaceIdentity } from '../auth.js';
import { formatAuthCookie, hashAuthToken, readAuthCookie, sessionTtlMs } from '../auth-session.js';
import { isPostgresWorkspaceId } from './postgres.js';

const tokenHashFor = request => {
  const token = readAuthCookie(request);
  return token && hashAuthToken(token);
};
const sessionRequired = () => new AuthError(401, 'Entre na sua conta para continuar.', 'authentication_required');

/** Demo session lifecycle. Reuse the active identity policy and reload membership on every use. */
export function createDemoPostgresAuth({ identity, sessions, clock = Date.now }) {
  async function readSessionContext(request) {
    const hash = tokenHashFor(request);
    const scope = hash && await sessions.read(hash);
    if (!scope) return null;
    const member = identity.browserIdentity(scope.workspaceId, scope.userId);
    return member?.accessVersion === scope.accessVersion ? { user: member.user, hash, expiresAt: scope.expiresAt } : null;
  }

  async function requireContext(request) {
    const session = await readSessionContext(request);
    if (!session) throw sessionRequired();
    return session;
  }

  async function requireWorkspace(request, expectedWorkspace) {
    const { user } = await requireContext(request);
    assertWorkspaceIdentity(request, user, expectedWorkspace);
    return user;
  }

  async function login(data, request) {
    const member = identity.verifyPasswordIdentity(data, request);
    if (!member) throw sessionRequired();
    const { user, accessVersion } = member;
    const expiresAt = clock() + sessionTtlMs;
    const token = await sessions.issue({ workspaceId: user.workspaceId, userId: user.id, accessVersion, expiresAt,
      previousHash: tokenHashFor(request) });
    if (!token) throw sessionRequired();
    return { user, cookie: formatAuthCookie(request, { token }) };
  }

  async function switchWorkspace(workspaceId, request) {
    if (!isPostgresWorkspaceId(workspaceId)) throw new AuthError(400, 'Escolha uma conta de trabalho válida.');
    const { user: active, hash, expiresAt } = await requireContext(request);
    assertWorkspaceIdentity(request, active);
    const member = identity.browserIdentity(workspaceId, active.id);
    if (!member) throw new AuthError(403, 'Você não tem acesso a esta conta de trabalho.');
    const { user, accessVersion } = member;
    const token = await sessions.issue({ workspaceId, userId: user.id, accessVersion, expiresAt, previousHash: hash, requirePrevious: true });
    if (!token) throw sessionRequired();
    return { user, cookie: formatAuthCookie(request, { token, ttl: Math.max(0, expiresAt - clock()) }) };
  }

  async function logout(request) {
    const hash = tokenHashFor(request);
    if (hash) {
      const session = await readSessionContext(request).catch(error => {
        if (['RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE'].includes(error.code)) return null;
        throw error;
      });
      if (session) assertWorkspaceIdentity(request, session.user);
      if (!await sessions.revoke(hash)) {
        throw new AuthError(409, 'A sessão mudou durante a saída. Atualize o painel e tente novamente.', 'session_changed');
      }
    }
    return formatAuthCookie(request, { clear: true });
  }

  return {
    status: identity.status,
    getWorkspace: identity.getWorkspace,
    allWorkspaces: identity.allWorkspaces,
    workspaceDirectory: identity.workspaceDirectory,
    workspaceUser: identity.workspaceUser,
    close: identity.close,
    requireWorkspace,
    sessionBinding: tokenHashFor,
    async handleRoute({ path, method, request, response, readJson, json }) {
      try {
        if (method === 'GET' && path === '/api/auth/status') json(response, 200, identity.status());
        else if (method === 'GET' && path === '/api/auth/me') json(response, 200, { user: (await requireContext(request)).user });
        else if (method === 'POST' && (path === '/api/auth/login' || path === '/api/accounts/switch')) {
          const data = await readJson(request, 8192);
          const { user, cookie } = path === '/api/auth/login' ? await login(data, request) : await switchWorkspace(data.workspaceId, request);
          response.setHeader('Set-Cookie', cookie);
          json(response, 200, { user });
        } else if (method === 'POST' && path === '/api/auth/logout') {
          response.setHeader('Set-Cookie', await logout(request));
          json(response, 200, { loggedOut: true });
        } else return false;
      } catch (error) {
        if (!error.status) throw error;
        if (error.status === 429) response.setHeader('Retry-After', '900');
        json(response, error.status, { error: error.message, code: error.code });
      }
      return true;
    }
  };
}
