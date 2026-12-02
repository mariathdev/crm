import { readFile } from 'node:fs/promises';
import { RequestError, json, readJson } from './utils.js';

const WORKSPACE = '(default|[a-f0-9-]{36})';
const hookPattern = /^\/webhooks\/(?:(default|[a-f0-9-]{36})\/)?([a-f0-9-]{36})\/([A-Za-z0-9_-]+)$/;
const meetingHookPattern = new RegExp(`^/meeting-events/${WORKSPACE}/([A-Za-z0-9_-]+)$`);
const oauthCallbackPattern = new RegExp(`^/oauth/callback/${WORKSPACE}/(google|microsoft|meta)$`);
const centralOAuthCallbackPattern = /^\/oauth\/callback\/(google|microsoft|meta)$/;
const invitationPagePattern = new RegExp(`^/invite/${WORKSPACE}$`);

const notFound = () => new RequestError(404, 'Integração não encontrada.');

// Rotas sem sessão: retorno OAuth, convites, webhooks, eventos de reunião e captura de contatos.
// O manipulador devolve true quando respondeu e false para o fluxo seguir para a autenticação.
export function createPublicRoutes({ demoWriter, originPolicy, auth, getRuntime, closeStaleAccess, acceptCapture, tokenMatches }) {
  return async function handlePublicRoutes({ request, response, path, method, params, capture }) {
    const hook = hookPattern.exec(path);
    const meetingHook = meetingHookPattern.exec(path);
    const oauthCallback = oauthCallbackPattern.exec(path);
    const centralOAuthCallback = centralOAuthCallbackPattern.exec(path);

    if (demoWriter?.stageSyntheticOAuth && centralOAuthCallback && method === 'GET') {
      const rawQuery = request.url.slice(path.length + 1);
      const returned = new URLSearchParams(rawQuery);
      const fields = ['state', 'code', 'iss'];
      if (!request.crmTrustedHttps || rawQuery.includes('?') || [...returned.keys()].some((key) => !fields.includes(key))
        || fields.some((key) => returned.getAll(key).length !== 1)) {
        throw new RequestError(400, 'Retorno de autorização inválido.');
      }
      const staged = await demoWriter.stageSyntheticOAuth(returned.get('state'), {
        provider: centralOAuthCallback[1], issuer: returned.get('iss'), code: returned.get('code'),
        redirectUri: new URL(path, originPolicy.origin).href
      });
      response.writeHead(303, {
        Location: '/oauth-complete#ticket=' + encodeURIComponent(staged.ticket),
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer'
      });
      response.end();
      return true;
    }

    const stateWorkspace = centralOAuthCallback ? /^(default|[a-f0-9-]{36})\./.exec(params.get('state') || '')?.[1] : null;
    if (centralOAuthCallback && !stateWorkspace) throw new RequestError(400, 'Retorno de autorização inválido.');
    const publicWorkspace = (hook && (hook[1] || 'default')) || (capture && capture[1]) || (meetingHook && meetingHook[1])
      || (oauthCallback && oauthCallback[1]) || stateWorkspace;
    let publicRuntime;
    if (publicWorkspace) {
      try { publicRuntime = getRuntime(publicWorkspace); } catch { throw notFound(); }
    }

    if ((oauthCallback || centralOAuthCallback) && method === 'GET') {
      const staged = publicRuntime.integrationOAuth.stageCallback({
        provider: centralOAuthCallback?.[1] || oauthCallback[2], state: params.get('state'),
        code: params.get('code'), error: params.get('error')
      });
      response.writeHead(303, { Location: '/oauth-complete#ticket=' + encodeURIComponent(staged.ticket) });
      response.end();
      return true;
    }

    if (invitationPagePattern.test(path) && method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(await readFile(new URL('../../web/invite.html', import.meta.url)));
      return true;
    }

    if ((path === '/api/invitations/inspect' || path === '/api/invitations/accept') && method === 'POST') {
      response.setHeader('Cache-Control', 'no-store');
      const data = await readJson(request, 16 * 1024);
      const accepting = path.endsWith('/accept');
      const previousBinding = accepting ? auth.sessionBinding(request) : null;
      const result = await (accepting ? auth.acceptInvitation(data, request) : auth.inspectInvitation(data, request));
      if (result.cookies) response.setHeader('Set-Cookie', result.cookies);
      if (accepting) closeStaleAccess(previousBinding, response);
      json(response, result.mfa ? 202 : 200, accepting ? (result.mfa ? { mfa: result.mfa } : { user: result.user }) : result);
      return true;
    }

    if (meetingHook && method === 'POST') {
      if (!tokenMatches(meetingHook[2], publicRuntime.operations.webhookToken())) throw notFound();
      acceptCapture(request, publicWorkspace);
      const result = publicRuntime.operations.receiveMeetingEvent(await readJson(request, 2 * 1024 * 1024));
      json(response, 202, { accepted: true, replayed: Boolean(result.replayed), eventId: result.transcript?.eventId, transcriptId: result.transcript?.id });
      return true;
    }

    if (capture) {
      if (!tokenMatches(capture[2], publicRuntime.captureToken)) throw notFound();
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (method === 'OPTIONS') { response.writeHead(204); response.end(); return true; }
      if (method === 'POST') {
        acceptCapture(request, publicWorkspace);
        const lead = publicRuntime.incomingContact(await readJson(request, 64 * 1024), true);
        json(response, 202, { accepted: true, leadId: lead.id });
        return true;
      }
    }

    if (hook && method === 'POST') {
      const payload = await readJson(request, 256 * 1024);
      json(response, 202, await publicRuntime.workflows.receiveWebhook(hook[2], hook[3], payload));
      return true;
    }
    return false;
  };
}
