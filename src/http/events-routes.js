import { RequestError, writeAuthorizedInboxEvent } from './utils.js';
import { hasPermission } from '../auth/permissions.js';

// Fluxo de eventos em tempo real (SSE) da sessão. Devolve true quando a rota respondeu.
export async function handleEventsRoutes({ method, path, auth, request, user, currentMember, response, authority, subscribers, runtime }) {
    if (method === 'GET' && path === '/api/events') {
      const checkAccess = auth.readSession ? () => {
        const active=auth.readSession(request);
        return active?.id===user.id&&active.workspaceId===user.workspaceId;
      } : () => currentMember().then(() => true, () => false);
      if (!await checkAccess()) throw new RequestError(401, 'A sessão ou conta ativa foi alterada.');
      if (response.destroyed || response.writableEnded) { return true; }
      const binding = authority.binding;
      if ([...subscribers].filter(stream => stream.crmSessionBinding === binding && !stream.writableEnded).length >= 8) {
        throw new RequestError(429, 'Limite de abas com atualização em tempo real para esta sessão.');
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      response.write('event: inbox\ndata: ready\n\n');
      response.crmArchiveMailEvents=Boolean(runtime.archiveMailEvent&&hasPermission(user,'email.view'));
      if(response.crmArchiveMailEvents)response.write(runtime.archiveMailEvent());
      response.crmSessionBinding=binding;
      response.crmSessionCurrent=checkAccess;
      subscribers.add(response);
      const heartbeat = setInterval(() => {
        void writeAuthorizedInboxEvent(response, ': heartbeat\n\n');
      }, 20000);
      response.on('close', () => {
        subscribers.delete(response);
        clearInterval(heartbeat);
      });
      return true;
    }
  return false;
}
