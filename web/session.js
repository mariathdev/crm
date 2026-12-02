import { workspaceLoginUrl } from './auth-webauthn.js';

// Bind every request to the identity this tab rendered. Stale tabs fail closed.
const originalFetch = window.fetch.bind(window);
let renderedIdentity, currentUser, refreshing, switching, redirectingToLogin = false;
const roles = { atendente: 'Atendente', sdr: 'SDR', comercial: 'Comercial', closer: 'Closer', administrador: 'Administrador', gerente: 'Gerente', regional: 'Regional' };
export function reauthenticate(workspaceId = renderedIdentity?.workspaceId) {
  if (redirectingToLogin) return;
  redirectingToLogin = true;
  document.documentElement.removeAttribute('data-access-ready');
  location.replace(workspaceLoginUrl(workspaceId));
}
function reloadForAudienceChange() {
  if (redirectingToLogin) return;
  document.documentElement.removeAttribute('data-access-ready');
  location.reload();
}
function renderIdentity(user) {
  const label = document.querySelector('.workspace-user strong'), detail = document.querySelector('.workspace-user small');
  if (label) { label.textContent = user.name || user.email; label.title = user.email; }
  if (detail) { detail.textContent = user.workspace?.name || 'Minha empresa'; detail.title = user.email; }
  const workspace = document.querySelector('.workspace-switch strong'); if (workspace) workspace.textContent = user.workspace?.name || 'Minha empresa';
  const role = document.querySelector('.workspace-switch small'); if (role) role.textContent = roles[user.jobRole] || 'Membro da equipe';
  document.documentElement.dataset.workspaceId = user.workspaceId;
  document.documentElement.dataset.userRole = user.jobRole || '';
}
async function readSession(initial = false, reason = 'refresh') {
  const beforeSwitch = switching;
  if (beforeSwitch) await beforeSwitch;
  const sessionRequest = () => originalFetch('/api/auth/me', { cache: 'no-store', credentials: 'same-origin' });
  let response = await sessionRequest();
  if (response.status === 401 && beforeSwitch !== switching) {
    await switching;
    response = await sessionRequest();
  }
  if (!response.ok) {
    if (response.status === 401) reauthenticate();
    throw new Error('Não foi possível verificar seu acesso. Tente novamente.');
  }
  const user = (await response.json()).user;
  if (redirectingToLogin) return null;
  if (!user?.id || !user.workspaceId) throw new Error('Sua sessão não está disponível. Entre novamente.');
  if (renderedIdentity && (user.id !== renderedIdentity.id || user.workspaceId !== renderedIdentity.workspaceId)) {
    reloadForAudienceChange();
    return currentUser;
  }
  if (!renderedIdentity) renderedIdentity = { id: user.id, workspaceId: user.workspaceId };
  const previous = currentUser; currentUser = user; renderIdentity(user);
  if (initial) window.dispatchEvent(new CustomEvent('crm:session-ready', { detail: user }));
  else if (JSON.stringify([previous?.permissions, previous?.permissionRevision, previous?.jobRole, previous?.name]) !== JSON.stringify([user.permissions, user.permissionRevision, user.jobRole, user.name])) {
    document.dispatchEvent(new CustomEvent('crm:permissions-changed', { detail: { user, previous, reason } }));
  }
  return user;
}
const identityReady = readSession(true).catch(error => {
  document.dispatchEvent(new CustomEvent('crm:session-error', { detail: { message: error.message } })); return null;
});
window.crmSessionReady = identityReady;
window.crmSessionUser = () => currentUser || null;
window.crmRefreshSession = ({ reason = 'refresh' } = {}) => {
  if (!refreshing) refreshing = identityReady.then(() => readSession(false, reason)).finally(() => { refreshing = undefined; });
  return refreshing;
};
window.fetch = async (input, options = {}) => {
  const address = typeof input === 'string' ? input : input?.url || String(input), url = new URL(address, location.href);
  const localApi = url.origin === location.origin && url.pathname.startsWith('/api/');
  let next = options;
  if (localApi && !/^\/api\/auth\/(status|me|login|setup|connected|switch-user)$/.test(url.pathname)) {
    await identityReady;
    const headers = new Headers(options.headers ?? (input instanceof Request ? input.headers : undefined));
    if (renderedIdentity) { headers.set('x-workspace-id', renderedIdentity.workspaceId); headers.set('x-user-id', renderedIdentity.id); }
    next = { ...options, headers };
  }
  const method = options.method ?? (input instanceof Request ? input.method : 'GET');
  const audienceSwitch = localApi && method.toUpperCase() === 'POST'
    && ['/api/accounts/switch', '/api/auth/switch-user'].includes(url.pathname);
  if (audienceSwitch) document.dispatchEvent(new Event('crm:audience-changing'));
  const request = originalFetch(input, next);
  if (audienceSwitch) switching = request.then(() => {}, () => {});
  const response = await request;
  if (localApi && [401, 403, 409].includes(response.status)) {
    const issue = await response.clone().json().catch(() => null);
    const sessionChanged = response.status === 401 && issue?.code === 'authentication_required'
      || response.status === 409 && ['workspace_changed', 'session_changed'].includes(issue?.code);
    if (sessionChanged) void window.crmRefreshSession({ reason: issue.code }).catch(() => {});
    else if (response.status === 403) {
      document.dispatchEvent(new CustomEvent('crm:access-denied', { detail: { code: issue?.code, message: issue?.error || 'Seu acesso não permite esta ação.' } }));
      // Update affordances, but never replay the denied action or its payload.
      void window.crmRefreshSession({ reason: 'forbidden' }).catch(() => {});
    }
  }
  return response;
};
document.getElementById('logout')?.addEventListener('click', async event => {
  const control = event.currentTarget; control.disabled = true;
  try {
    await identityReady;
    const response = await originalFetch('/api/auth/logout', { method: 'POST', headers: renderedIdentity ? { 'x-user-id': renderedIdentity.id, 'x-workspace-id': renderedIdentity.workspaceId } : {} });
    if (!response.ok) throw new Error('Não foi possível sair agora.');
    location.replace('/login');
  } catch (error) { control.disabled = false; window.alert(error.message); }
});
