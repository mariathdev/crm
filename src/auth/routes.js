import { permissionMetadata, canReadTeamDirectory, hasPermission } from './permissions.js';
import { fail } from './rules.js';

// Rotas HTTP de autenticação, contas de trabalho e equipe (/api/auth, /api/accounts, /api/team, /api/permissions). Devolve true quando respondeu.
export function createAuthRoutes({ initialized, requireWorkspace, requireSession, setup, login, finishMfa, mfa, mfaAccount, startBackup, startRevokeMfa, connected, connectIdentity, switchIdentity, logout, cookieFor, MFA_COOKIE, logoutAll, accounts, createWorkspace, switchWorkspace, team, requirePermission, updateTeamMember, attemptWindow }) {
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
      else if (path === '/api/team/directory' && method === 'GET') { const user = requireWorkspace(request); if (!canReadTeamDirectory(user)) fail(403, 'Seu acesso não permite consultar os responsáveis pelo atendimento.', 'permission_denied'); result = { members: team(user.workspaceId).filter(member => member.active).map(({ id, name }) => ({ id, name })) }; }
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

  return { authStatus, handleRoute };
}
