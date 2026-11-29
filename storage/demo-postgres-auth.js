import { AuthError, assertWorkspaceIdentity } from '../auth.js';
import { formatAuthCookie, hashAuthToken, readAuthCookie, sessionTtlMs } from '../auth-session.js';
import { isPostgresWorkspaceId } from './postgres.js';
import { hasPermission, permissionMetadata } from '../permissions.js';

const tokenHashFor = request => {
  const token = readAuthCookie(request);
  return token && hashAuthToken(token);
};
const sessionRequired = () => new AuthError(401, 'Entre na sua conta para continuar.', 'authentication_required');

/** Demo session lifecycle. Reuse the active identity policy and reload membership on every use. */
export function createDemoPostgresAuth({ identity, sessions, mfa, clock = Date.now }) {
  async function readSessionContext(request, tx) {
    if (mfa && !request.crmTrustedHttps) return null;
    const hash = tokenHashFor(request);
    const scope = hash && await sessions.read(hash, tx);
    if (!scope) return null;
    const member = await identity.browserIdentity(scope.workspaceId, scope.userId, tx);
    if (member?.accessVersion !== scope.accessVersion
      || (mfa?.requiresProof(member.user) && !await mfa.proofValid(member.user, scope.proof, tx))) return null;
    return { user: member.user, hash, expiresAt: scope.expiresAt, proof: scope.proof };
  }

  async function requireContext(request, tx) {
    const session = await readSessionContext(request, tx);
    if (!session) throw sessionRequired();
    return session;
  }

  function requireCapability(user, capability) {
    if (!hasPermission(user, capability)) throw new AuthError(403, 'Seu acesso não permite esta ação nesta empresa.', 'permission_denied');
  }

  async function requireWorkspace(request, expectedWorkspace) {
    const { user } = await requireContext(request);
    assertWorkspaceIdentity(request, user, expectedWorkspace);
    return user;
  }

  async function issueLogin(member, request, proof, transaction) {
    const { user, accessVersion } = member;
    const expiresAt = clock() + sessionTtlMs;
    const token = await sessions.issue({ workspaceId: user.workspaceId, userId: user.id, accessVersion, expiresAt,
      previousHash: tokenHashFor(request), proof }, transaction);
    if (!token) throw sessionRequired();
    return { user, cookie: formatAuthCookie(request, { token }) };
  }

  async function login(data, request) {
    mfa?.requireHttps(request);
    const member = await identity.verifyPasswordIdentity(data, request, { strictWorkspace: Boolean(mfa) });
    if (!member) throw sessionRequired();
    if (mfa?.requiresProof(member.user)) return mfa.start(member, request, tokenHashFor(request));
    return issueLogin(member, request);
  }

  async function switchWorkspace(workspaceId, request) {
    if (!isPostgresWorkspaceId(workspaceId)) throw new AuthError(400, 'Escolha uma conta de trabalho válida.');
    const { user: active, hash, expiresAt, proof } = await requireContext(request);
    assertWorkspaceIdentity(request, active);
    const member = await identity.browserIdentity(workspaceId, active.id);
    if (!member) throw new AuthError(403, 'Você não tem acesso a esta conta de trabalho.');
    const { user, accessVersion } = member;
    if (mfa?.requiresProof(user) && !await mfa.proofValid(user, proof)) {
      throw new AuthError(409, 'Entre com sua senha e sua chave de acesso nesta conta de trabalho.', 'mfa_reauthentication_required');
    }
    const token = await sessions.issue({ workspaceId, userId: user.id, accessVersion, expiresAt,
      previousHash: hash, requirePrevious: true, proof });
    if (!token) throw sessionRequired();
    return { user, cookie: formatAuthCookie(request, { token, ttl: Math.max(0, expiresAt - clock()) }) };
  }

  async function logout(request) {
    mfa?.requireHttps(request);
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
    if (await mfa?.cancel(request) === false && !hash) {
      throw new AuthError(409, 'A sessão mudou durante a saída. Atualize o painel e tente novamente.', 'session_changed');
    }
    return formatAuthCookie(request, { clear: true });
  }

  return {
    status: identity.status,
    getWorkspace: identity.getWorkspace,
    allWorkspaces: identity.allWorkspaces,
    workspaceDirectory: identity.workspaceDirectory,
    workspaceUser: identity.workspaceUser,
    requireWorkspace,
    sessionBinding: tokenHashFor,
    async handleRoute({ path, method, request, response, readJson, json }) {
      try {
        if (method === 'GET' && path === '/api/auth/status') json(response, 200, identity.status());
        else if (method === 'GET' && path === '/api/auth/me') json(response, 200, { user: (await requireContext(request)).user });
        else if (method === 'GET' && path === '/api/permissions') {
          await requireWorkspace(request);
          json(response, 200, permissionMetadata());
        }
        else if (method === 'GET' && path === '/api/team') {
          const user = await requireWorkspace(request);
          requireCapability(user, 'team.view');
          const members = await identity.team(user.workspaceId);
          const current = await requireWorkspace(request, user.workspaceId);
          requireCapability(current, 'team.view');
          json(response, 200, { members, canManage: hasPermission(current, 'team.manage'),
            grantablePermissions: current.permissions, invitationsAvailable: false });
        } else if (method === 'PATCH' && /^\/api\/team\/[^/]+$/.test(path)) {
          const user = await requireWorkspace(request);
          requireCapability(user, 'team.manage');
          let userId;
          try { userId = decodeURIComponent(path.split('/').at(-1)); }
          catch { throw new AuthError(400, 'Informe um identificador de usuário válido.'); }
          const data = await readJson(request);
          const result = await identity.updateTeamMember({ workspaceId: user.workspaceId, userId, data,
            requireActor: async tx => {
              const { user: current } = await requireContext(request, tx);
              assertWorkspaceIdentity(request, current, user.workspaceId);
              return current;
            } });
          json(response, 200, result);
        }
        else if (method === 'POST' && (path === '/api/auth/login' || path === '/api/accounts/switch')) {
          const data = await readJson(request, 8192);
          const result = path === '/api/auth/login' ? await login(data, request) : await switchWorkspace(data.workspaceId, request);
          response.setHeader('Set-Cookie', result.cookie);
          json(response, result.mfa ? 202 : 200, result.mfa ? { mfa: result.mfa } : { user: result.user });
        } else if (method === 'POST' && path === '/api/auth/mfa/finish' && mfa) {
          const result = await mfa.finish(await readJson(request, 24 * 1024), request, tokenHashFor(request),
            (member, proof, tx) => issueLogin(member, request, proof, tx));
          if (!result) throw new AuthError(400, 'Não foi possível verificar a chave de acesso. Entre novamente e confirme com seu dispositivo.', 'mfa_invalid');
          response.setHeader('Set-Cookie', [result.cookie, mfa.clearCookie(request)]);
          json(response, 200, { user: result.user });
        } else if (method === 'POST' && path === '/api/auth/logout') {
          const cookie = await logout(request);
          response.setHeader('Set-Cookie', mfa ? [cookie, mfa.clearCookie(request)] : cookie);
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
