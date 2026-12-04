import { AuthError, assertWorkspaceIdentity } from '../../auth/index.js';
import { formatAuthCookie, hashAuthToken, readAuthCookie, sessionTtlMs } from '../../auth/session.js';
import { isPostgresWorkspaceId, withPostgresTransaction } from '../core/postgres.js';
import { canReadTeamDirectory, hasPermission, permissionMetadata } from '../../auth/permissions.js';

const tokenHashFor = request => {
  const token = readAuthCookie(request);
  return token && hashAuthToken(token);
};
const sessionRequired = () => new AuthError(401, 'Entre na sua conta para continuar.', 'authentication_required');

/** Demo session lifecycle. Reuse the active identity policy and reload membership on every use. */
export function createDemoPostgresAuth({ identity, sessions, mfa, writePool, invitations, captureInvitation, invitationRelay,
  emailRecovery, passwordChanges, passwordChangeAllowed = () => true, seedWorkspace, publishWorkspace, clock = Date.now }) {
  async function readSessionContext(request, tx) {
    if (mfa && !request.crmTrustedHttps) return null;
    const hash = tokenHashFor(request);
    const scope = hash && await sessions.read(hash, tx);
    if (!scope) return null;
    const member = await identity.browserIdentity(scope.workspaceId, scope.userId, tx);
    if (member?.accessVersion !== scope.accessVersion || (mfa && !await mfa.sessionValid(member.user, scope, tx))) return null;
    return { user: member.user, accessVersion: scope.accessVersion, hash, expiresAt: scope.expiresAt, proof: scope.proof, credentialEpoch: scope.credentialEpoch };
  }

  async function requireContext(request, tx) {
    const session = await readSessionContext(request, tx);
    if (!session) throw sessionRequired();
    return session;
  }

  function requireCapability(user, capability) {
    if (!hasPermission(user, capability)) throw new AuthError(403, 'Seu acesso não permite esta ação nesta empresa.', 'permission_denied');
  }

  async function requireWorkspace(request, expectedWorkspace, tx) {
    const { user } = await requireContext(request, tx);
    assertWorkspaceIdentity(request, user, expectedWorkspace);
    return user;
  }

  async function issueLogin(member, request, proof, transaction) {
    const { user, accessVersion } = member;
    const expiresAt = clock() + sessionTtlMs;
    const credentialEpoch = await mfa?.sessionEpoch(user.id, transaction);
    const token = await sessions.issue({ workspaceId: user.workspaceId, userId: user.id, accessVersion, expiresAt,
      previousHash: tokenHashFor(request), proof, credentialEpoch }, transaction);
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
    return withPostgresTransaction(writePool, async tx => {
      const { user: active, hash, expiresAt, proof, credentialEpoch } = await requireContext(request, tx);
      assertWorkspaceIdentity(request, active);
      const member = await identity.browserIdentity(workspaceId, active.id, tx);
      if (!member) throw new AuthError(403, 'Você não tem acesso a esta conta de trabalho.');
      const { user, accessVersion } = member;
      if (mfa && !await mfa.sessionValid(user, { credentialEpoch, proof }, tx)) {
        throw new AuthError(409, 'Entre com sua senha e sua chave de acesso nesta conta de trabalho.', 'mfa_reauthentication_required');
      }
      const token = await sessions.issue({ workspaceId, userId: user.id, accessVersion, expiresAt,
        previousHash: hash, requirePrevious: true, proof, credentialEpoch }, tx);
      if (!token) throw sessionRequired();
      return { user, cookie: formatAuthCookie(request, { token, ttl: Math.max(0, expiresAt - clock()) }) };
    });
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

  async function readManagement(request, tx) {
    const session = await readSessionContext(request, tx);
    if (!session || !await mfa.hasProof(session.user.id, session.proof, tx)) return null;
    assertWorkspaceIdentity(request, session.user);
    return session;
  }

  async function requireManagement(request) {
    mfa.requireHttps(request);
    const { user, proof } = await requireContext(request);
    assertWorkspaceIdentity(request, user);
    if (!await mfa.hasProof(user.id, proof)) {
      throw new AuthError(409, 'Entre com senha e chave de acesso para gerenciar seus dispositivos.', 'mfa_reauthentication_required');
    }
    return user;
  }

  async function requireWorkspaceCreator(request, tx) {
    const { user, proof } = await requireContext(request, tx);
    assertWorkspaceIdentity(request, user);
    if (mfa && !await mfa.hasProof(user.id, proof, tx)) {
      throw new AuthError(409, 'Entre com senha e chave de acesso antes de criar uma conta de trabalho.', 'mfa_reauthentication_required');
    }
    return user;
  }

  async function invitationRoute({ path, method, request, response, readJson, json, requireActor }) {
    const actions = /^\/api\/team\/invitations\/([a-f0-9-]{36})(\/resend)?$/.exec(path);
    response.setHeader('Cache-Control', 'no-store');
    if (path === '/api/team/invitations' && method === 'GET') {
      const result = await invitations.list(requireActor);
      const synthetic = Boolean(captureInvitation);
      json(response, 200, { ...result, mail: { configured: true, verified: !synthetic || !invitationRelay,
        localOnly: synthetic, synthetic, relay: Boolean(invitationRelay), ...(!synthetic && { managed: true }) } });
    } else if (actions && !actions[2] && method === 'DELETE') {
      const result = await invitations.revoke(actions[1], requireActor);
      captureInvitation?.clear?.(result.invitation);
      json(response, 200, result);
    } else if (method === 'POST' && (path === '/api/team/invitations' || actions?.[2])) {
      mfa?.requireHttps(request, true);
      const { invitation, issuedVersion } = actions ? await invitations.resend(actions[1], requireActor)
        : await invitations.create(await readJson(request, 16 * 1024), requireActor);
      const result = invitationRelay
        ? await invitations.deliverWithRelay(invitation.workspaceId, invitation.id, issuedVersion, requireActor, invitationRelay)
        : await invitations.deliver(invitation.workspaceId, invitation.id, issuedVersion, requireActor, captureInvitation.write);
      const current = await requireActor();
      if (!hasPermission(current, 'team.manage')) throw new AuthError(403, 'Seu acesso mudou durante a emissão.', 'permission_denied');
      if (result.stale) throw new AuthError(409, 'O convite mudou durante a entrega. Confira o estado na lista.', 'invitation_changed');
      json(response, actions ? 200 : 201, result);
    } else return false;
    return true;
  }

  const status = () => ({ ...identity.status(), ...(emailRecovery && { emailRecoveryAvailable: true }) });
  return {
    status,
    tickRecovery: emailRecovery?.tick,
    prepareRecovery: mfa?.prepareRecovery,
    recoveryExpiry: mfa?.recoveryExpiry,
    getWorkspace: identity.getWorkspace,
    allWorkspaces: identity.allWorkspaces,
    workspaceDirectory: identity.workspaceDirectory,
    workspaceUser: identity.workspaceUser,
    team: identity.team,
    requireWorkspace,
    sessionBinding: tokenHashFor,
    ...(invitations && {
      inspectInvitation(data, request) {
        mfa?.requireHttps(request, true);
        return invitations.inspect(data, request);
      },
      async acceptInvitation(data, request) {
        mfa?.requireHttps(request, true);
        const { acceptedInvitation, ...result } = await invitations.accept(data, request, async (member, tx) => {
          const result = mfa?.requiresProof(member.user)
            ? await mfa.start(member, request, tokenHashFor(request), tx)
            : await issueLogin(member, request, undefined, tx);
          return { ...result, cookies: [result.cookie] };
        });
        captureInvitation?.clear?.(acceptedInvitation);
        return result;
      }
    }),
    async handleRoute({ path, method, request, response, readJson, json, onOwnerRecovered }) {
      try {
        if (method === 'GET' && path === '/api/auth/status') json(response, 200, status());
        else if (passwordChanges && method === 'POST' && ['/api/auth/password-change/request', '/api/auth/password-change/confirm'].includes(path)) {
          response.setHeader('Cache-Control', 'no-store');
          mfa.requireHttps(request, true);
          const data = await readJson(request, 8192);
          const requireActor = async tx => {
            const session = await requireContext(request, tx);
            assertWorkspaceIdentity(request, session.user);
            if (!passwordChangeAllowed(session.user.email)) throw new AuthError(403, 'A troca por e-mail não está habilitada para esta conta.');
            return session;
          };
          if (path.endsWith('/request')) json(response, 202, await passwordChanges.request(data, request, requireActor));
          else {
            json(response, 200, await passwordChanges.confirm(data, request, requireActor));
          }
        }
        else if (method === 'POST' && path === '/api/auth/recovery/request' && emailRecovery) {
          response.setHeader('Cache-Control', 'no-store');
          mfa.requireHttps(request, true);
          const data = await readJson(request, 8192);
          json(response, 202, await emailRecovery.request(data?.email, request));
        }
        else if (method === 'GET' && path === '/api/auth/me') json(response, 200, { user: (await requireContext(request)).user });
        else if (method === 'GET' && path === '/api/auth/connected' && !tokenHashFor(request)) {
          // Sem cookie de sessão a tela de entrada recebe a lista vazia, igual ao modo legado. Sessão revogada continua 401.
          // Desvio deliberado: o modo legado responde 403 a quem acessa fora do HTTPS confiável com MFA; aqui a resposta
          // anônima não depende da origem, porque não lê banco, não define cookie e não revela nada (revisão de 2026-12-04).
          json(response, 200, { currentUserId: null, accounts: [] });
        } else if (method === 'GET' && path === '/api/auth/connected') {
          const { user, expiresAt, proof } = await requireContext(request);
          const mfaAvailable = Boolean(mfa && await mfa.hasProof(user.id, proof));
          await requireWorkspace(request, user.workspaceId);
          json(response, 200, { currentUserId: user.id, canConnect: false, canSwitch: false, mfaAvailable,
            ...(passwordChanges && passwordChangeAllowed(user.email) && { passwordChangeAvailable: true }),
            accounts: [{ id: user.id, email: user.email, name: user.name, workspaceId: user.workspaceId,
              workspaceName: user.workspace.name, expiresAt, active: true }] });
        } else if (method === 'GET' && path === '/api/accounts') {
          const { user, proof } = await requireContext(request);
          assertWorkspaceIdentity(request, user);
          const workspaces = await identity.listWorkspaces(user.id);
          const canCreate = Boolean(seedWorkspace && (!mfa || await mfa.hasProof(user.id, proof)));
          const active = await requireWorkspace(request, user.workspaceId);
          if (active.id !== user.id) throw sessionRequired();
          json(response, 200, { user: active, currentWorkspaceId: user.workspaceId, workspaces, canCreate });
        } else if (method === 'POST' && path === '/api/accounts' && seedWorkspace) {
          mfa?.requireHttps(request, true);
          const data = await readJson(request, 8192);
          const result = await identity.createWorkspace(data?.name, tx => requireWorkspaceCreator(request, tx), seedWorkspace, publishWorkspace);
          json(response, 201, result);
        }
        else if (method === 'GET' && path === '/api/permissions') {
          await requireWorkspace(request);
          json(response, 200, permissionMetadata());
        }
        else if (method === 'GET' && path === '/api/team/directory') {
          const user = await requireWorkspace(request);
          const checkDirectoryAccess = member => {
            if (!canReadTeamDirectory(member)) throw new AuthError(403, 'Seu acesso não permite consultar os responsáveis pelo atendimento.', 'permission_denied');
          };
          checkDirectoryAccess(user);
          const members = (await identity.team(user.workspaceId, { activeOnly: true })).map(({ id, name }) => ({ id, name }));
          checkDirectoryAccess(await requireWorkspace(request, user.workspaceId));
          json(response, 200, { members });
        }
        else if (invitations && path.startsWith('/api/team/invitations')
          && await invitationRoute({ path, method, request, response, readJson, json,
            requireActor: tx => requireWorkspace(request, undefined, tx) })) return true;
        else if (method === 'GET' && path === '/api/team') {
          const user = await requireWorkspace(request);
          requireCapability(user, 'team.view');
          const members = await identity.team(user.workspaceId);
          const current = await requireWorkspace(request, user.workspaceId);
          requireCapability(current, 'team.view');
          json(response, 200, { members, canManage: hasPermission(current, 'team.manage'),
            grantablePermissions: current.permissions, invitationsAvailable: Boolean(invitations) });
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
        else if (method === 'POST' && path === '/api/auth/setup' && mfa) {
          mfa.requireHttps(request, true);
          const result = await mfa.startRecovery(await readJson(request, 8192), request, tokenHashFor(request));
          if (result.recovered) json(response, 200, { recovered: true });
          else {
            response.setHeader('Set-Cookie', result.cookie);
            json(response, 202, { mfa: result.mfa });
          }
        } else if (method === 'POST' && (path === '/api/auth/login' || path === '/api/accounts/switch')) {
          const data = await readJson(request, 8192);
          const result = path === '/api/auth/login' ? await login(data, request) : await switchWorkspace(data.workspaceId, request);
          response.setHeader('Set-Cookie', result.cookie);
          json(response, result.mfa ? 202 : 200, result.mfa ? { mfa: result.mfa } : { user: result.user });
        } else if (method === 'GET' && path === '/api/auth/mfa/credentials' && mfa) {
          const user = await requireManagement(request);
          const credentials = await mfa.inventory(user.id);
          await requireManagement(request);
          json(response, 200, { credentials });
        } else if (method === 'POST' && mfa && ['/api/auth/mfa/register', '/api/auth/mfa/revoke'].includes(path)) {
          mfa.requireHttps(request, true);
          const user = await requireManagement(request);
          const data = await readJson(request, 8192);
          const member = await identity.verifyPasswordIdentity({ email: user.email, password: data?.password, workspaceId: user.workspaceId },
            request, { strictWorkspace: true });
          if (!member) throw sessionRequired();
          const result = await mfa.startManagement(member, request, {
            operation: path.endsWith('/register') ? 'backup_authentication' : 'revoke',
            reference: path.endsWith('/revoke') ? data?.id : undefined, readManagement: tx => readManagement(request, tx)
          });
          response.setHeader('Set-Cookie', result.cookie);
          json(response, 202, { mfa: result.mfa });
        } else if (method === 'POST' && path === '/api/auth/mfa/finish' && mfa) {
          const result = await mfa.finish(await readJson(request, 24 * 1024), request, tokenHashFor(request), {
            issue: (member, proof, tx) => issueLogin(member, request, proof, tx),
            readManagement: tx => readManagement(request, tx)
          });
          if (!result) throw new AuthError(400, 'Não foi possível verificar o segundo fator. Entre novamente e confirme com seu dispositivo.', 'mfa_invalid');
          if (result.mfa) {
            response.setHeader('Set-Cookie', result.cookie);
            json(response, 202, { mfa: result.mfa });
          } else {
            response.setHeader('Set-Cookie', [...(result.cookie ? [result.cookie] : []), mfa.clearCookie(request)]);
            const { cookie, ownerRecovered, ...payload } = result;
            if (ownerRecovered) onOwnerRecovered();
            json(response, 200, payload);
          }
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
