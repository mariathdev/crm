import { hasPermission } from './permissions.js';
import { RequestError } from './server-utils.js';

/** Check current membership capabilities before a protected route reads or mutates data.
 * Lead scope and field-level writes are checked by the caller, after this route gate.
 */
export function enforceRoutePermissions({ user, path, method, params = new URLSearchParams() }) {
  if (!path.startsWith('/api/')) return;
  const deny = () => {
    const error = new RequestError(403, 'Seu acesso não permite esta operação.');
    error.code = 'permission_denied';
    throw error;
  };
  const any = (...permissions) => permissions.some(permission => hasPermission(user, permission));
  const requireAny = (...permissions) => {
    if (!any(...permissions)) deny();
  };
  const readableLeads = () => requireAny('leads.view', 'inbox.view');
  if (path === '/api/contact-tools' && ['GET', 'POST'].includes(method)) {
    requireAny(method === 'POST' ? 'leads.create' : 'dashboard.export');
    return readableLeads();
  }
  if(path==='/api/whatsapp-ad-ranking'&&method==='GET'){requireAny('dashboard.view_team');return requireAny('tracking.view');}
  const readableAutomations = () => requireAny('automations.view', 'automations.manage');
  const readableDashboard = () => requireAny('dashboard.view', 'dashboard.view_team');
  const readableChannels = () => requireAny('channels.view', 'channels.manage', 'inbox.view', 'inbox.reply');
  const pairing = () => { if (params.get?.('pairing') === '1' || params.pairing === '1') requireAny('channels.manage'); };

  // An authenticated membership can keep its session current even with no product capabilities.
  if (path === '/api/events' && method === 'GET') return;
  if(/^\/api\/integration-oauth(?:\/|$)/.test(path)){
    if(path==='/api/integration-oauth'&&method==='GET')return requireAny('integrations.view','integrations.manage');
    if(/^\/api\/integration-oauth\/apps\/(google|microsoft|meta)$/.test(path)&&['GET','PUT'].includes(method)){requireAny('integrations.manage');return requireAny('settings.manage');}
    const allowed=(['/api/integration-oauth/authorize','/api/integration-oauth/finalize'].includes(path)&&method==='POST')||(/^\/api\/integration-oauth\/accounts\/[a-f0-9-]{36}$/.test(path)&&['GET','DELETE'].includes(method))||(/^\/api\/integration-oauth\/accounts\/[a-f0-9-]{36}\/resources$/.test(path)&&method==='GET')||(/^\/api\/integration-oauth\/accounts\/[a-f0-9-]{36}\/connect$/.test(path)&&method==='POST');
    if(!allowed)return deny();return requireAny('integrations.manage');
  }
  if(/^\/api\/workflow-test-sessions(?:\/|$)/.test(path)){
    const allowed=(path==='/api/workflow-test-sessions'&&method==='POST')||(/^\/api\/workflow-test-sessions\/[a-f0-9-]{36}$/.test(path)&&['GET','DELETE'].includes(method))||(/^\/api\/workflow-test-sessions\/[a-f0-9-]{36}\/(messages|advance)$/.test(path)&&method==='POST');
    if(!allowed)return deny();return requireAny('automations.manage');
  }
  if(path==='/api/workspace-context'&&method==='GET')return requireAny('leads.view','inbox.view','tasks.view','calendar.view','email.view','ads.view','ads.manage');
  if(/^\/api\/ads-conversions(?:\/|$)/.test(path)){
    if(method==='GET'&&(path==='/api/ads-conversions'||/^\/api\/ads-conversions\/deliveries(?:\/[a-f0-9-]{36})?$/.test(path)))return requireAny('ads.view','ads.manage');
    const managed=(path==='/api/ads-conversions/connections'&&['GET','POST'].includes(method))||(/^\/api\/ads-conversions\/connections\/[a-f0-9-]{36}$/.test(path)&&['GET','PUT','PATCH','DELETE'].includes(method))||(/^\/api\/ads-conversions\/connections\/[a-f0-9-]{36}\/test$/.test(path)&&method==='POST')||(/^\/api\/ads-conversions\/(settings|rules)$/.test(path)&&['GET','PUT'].includes(method))||(path==='/api/ads-conversions/preview'&&method==='POST')||(/^\/api\/ads-conversions\/deliveries\/[a-f0-9-]{36}\/retry$/.test(path)&&method==='POST');
    if(!managed)return deny();requireAny('ads.manage');return requireAny('integrations.manage');
  }
  if(/^\/api\/pipelines(?:\/|$)/.test(path)){if(method==='GET')return requireAny('leads.view','inbox.view','dashboard.view','dashboard.view_team','pipeline.manage','automations.view','automations.manage');if(['POST','PUT','PATCH','DELETE'].includes(method))return requireAny('pipeline.manage');}
  if(/^\/api\/pipeline-routing(?:\/|$)/.test(path)){requireAny('pipeline.manage');if(method==='GET'||path.endsWith('/preview')&&method==='POST')return requireAny('tracking.view','tracking.manage');if(method==='PUT')return requireAny('tracking.manage');}
  if(/^\/api\/email\/accounts(?:\/|$)/.test(path)){
    if(method==='GET')return requireAny('email.view','email.manage');
    if(path.endsWith('/sync')&&method==='POST')return requireAny('email.view','email.manage');
    requireAny('email.manage');return requireAny('integrations.manage');
  }
  if(path==='/api/email/messages/send'&&method==='POST')return requireAny('email.send');
  if(/^\/api\/email\/messages\/[^/]+\/create-lead$/.test(path)&&method==='POST'){requireAny('email.view');return requireAny('leads.create');}
  if(/^\/api\/email\/(?:messages|attachments)(?:\/|$)/.test(path)){if(method==='GET')return requireAny('email.view');if(path.endsWith('/link')&&['PATCH','PUT'].includes(method)){requireAny('email.view');return requireAny('email.manage','leads.edit');}}
  if(path==='/api/tasks/suggestions'){if(method==='GET')return requireAny('tasks.view','tasks.create','tasks.manage');if(method==='POST')return requireAny('tasks.create','tasks.manage');}
  if(/^\/api\/tasks(?:\/|$)/.test(path)){if(method==='GET')return requireAny('tasks.view','tasks.view_team','tasks.manage');if(['POST','PUT','PATCH'].includes(method))return requireAny('tasks.create','tasks.manage');}
  if(/^\/api\/task-alerts(?:\/|$)/.test(path))return requireAny('tasks.view','tasks.view_team','tasks.manage');
  if(/^\/api\/calendars(?:\/|$)/.test(path)){if(method==='GET'||path.endsWith('/sync')&&method==='POST')return requireAny('calendar.view','calendar.view_team','calendar.manage');return requireAny('calendar.manage');}
  if(/^\/api\/calendar-events(?:\/|$)/.test(path)){if(method==='GET')return requireAny('calendar.view','calendar.view_team');if(['POST','PUT','PATCH','DELETE'].includes(method))return requireAny('calendar.manage');}
  if(/^\/api\/meeting-settings(?:\/|$)/.test(path)){if(method==='GET')return requireAny('calendar.view','meetings.transcribe');requireAny('calendar.manage');return requireAny('integrations.manage');}
  if(/^\/api\/meetings\//.test(path)&&method==='POST'){requireAny('calendar.view','calendar.view_team');return requireAny('meetings.transcribe');}
  if(/^\/api\/transcripts(?:\/|$)/.test(path)){if(method==='GET')return requireAny('calendar.view','calendar.view_team');if(method==='POST'){requireAny('calendar.view','calendar.view_team');return requireAny('meetings.transcribe');}}
  if(path==='/api/company-profile'||/^\/api\/company-files(?:\/|$)/.test(path)){if(method==='GET')return requireAny('company.view','company.manage');if(['POST','PUT','PATCH','DELETE'].includes(method))return requireAny('company.manage');}

  if (path === '/api/team/invitations' && ['GET', 'POST'].includes(method)) return requireAny('team.manage');
  if (/^\/api\/team\/invitations\/[^/]+$/.test(path) && method === 'DELETE') return requireAny('team.manage');
  if (/^\/api\/team\/invitations\/[^/]+\/resend$/.test(path) && method === 'POST') return requireAny('team.manage');
  if (path === '/api/board' && method === 'GET') return readableLeads();
  if (path === '/api/dashboard' && method === 'GET') return readableDashboard();
  if (['/api/dashboard/export','/api/dashboard/export.pdf'].includes(path) && method === 'GET') {
    requireAny('dashboard.export'); return readableDashboard();
  }
  if (path === '/api/tracking' && method === 'GET') return requireAny('tracking.view', 'tracking.manage');
  if (path === '/api/tracking/rotate' && method === 'POST') return requireAny('tracking.manage');

  if (/^\/api\/ai\/actions(?:\/|$)/.test(path)) {
    if (method === 'GET') return requireAny('ai.view','ai.manage');
    if (['POST','PUT','PATCH','DELETE'].includes(method)) { requireAny('ai.manage'); return requireAny('integrations.manage'); }
  }
  if(path==='/api/ai/calendar-actions'&&method==='POST'){requireAny('ai.manage');requireAny('integrations.manage');return requireAny('calendar.manage');}

  if (/^\/api\/ai\/(?:providers|agents)(?:\/|$)/.test(path)) {
    if (method === 'GET') return requireAny('ai.view', 'ai.manage');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return requireAny('ai.manage');
  }
  if (path === '/api/ai-providers' && method === 'GET') return requireAny('ai.view', 'ai.manage');
  if (path === '/api/workflow-settings') {
    if (method === 'GET') return requireAny('integrations.view', 'integrations.manage', 'settings.view', 'settings.manage', 'automations.view', 'automations.manage');
    if (method === 'PUT') return requireAny('integrations.manage', 'settings.manage');
  }
  if (path === '/api/workflow-assets' && method === 'POST') return requireAny('automations.manage');
  if (path === '/api/workflows') {
    if (method === 'GET') return readableAutomations();
    if (method === 'POST') return requireAny('automations.manage');
  }
  const workflow = /^\/api\/workflows\/[^/]+(?:\/(logs|webhook|test|run)(\/rotate)?)?$/.exec(path);
  if (workflow) {
    const [, action, rotate] = workflow;
    if (action === 'webhook' && ((!rotate && method === 'GET') || (rotate && method === 'POST'))) {
      requireAny('integrations.manage'); return readableAutomations();
    }
    if (action === 'logs' && method === 'GET') { requireAny('audit.view'); return readableAutomations(); }
    if (action === 'run' && ['GET','PATCH'].includes(method)) return requireAny('automations.manage');
    if (!action && method === 'GET') return readableAutomations();
    if ((!action && ['PUT', 'PATCH', 'DELETE'].includes(method)) || (['test', 'run'].includes(action) && method === 'POST')) return requireAny('automations.manage');
  }
  if (path === '/api/automation') {
    if (method === 'GET') return readableAutomations();
    if (method === 'PUT') return requireAny('automations.manage');
  }
  if (path === '/api/campaigns') {
    if (method === 'GET') return requireAny('campaigns.view', 'campaigns.manage');
    if (method === 'POST') return requireAny('campaigns.manage');
  }
  if (/^\/api\/campaigns\/\d+$/.test(path) && method === 'DELETE') return requireAny('campaigns.manage');
  if (/^\/api\/campaigns\/[a-f0-9-]{36}$/.test(path)) {
    if (method === 'GET') return requireAny('campaigns.view', 'campaigns.manage');
    if (method === 'DELETE') return requireAny('campaigns.manage');
  }
  if (method === 'POST' && /^\/api\/campaigns\/[a-f0-9-]{36}\/activate$/.test(path)) return requireAny('campaigns.manage');
  if (path === '/api/flows') {
    if (method === 'GET') return requireAny('automations.view', 'automations.manage', 'inbox.view', 'inbox.reply');
    if (method === 'POST') return requireAny('automations.manage');
  }
  if (/^\/api\/flows\/\d+$/.test(path) && method === 'DELETE') return requireAny('automations.manage');
  if (/^\/api\/leads\/\d+\/flows$/.test(path) && method === 'POST') return requireAny('inbox.reply');
  if (path === '/api/pipeline' && method === 'PUT') return requireAny('pipeline.manage');
  if (path === '/api/quick-replies') {
    if (method === 'GET') return requireAny('inbox.view', 'inbox.reply', 'quickReplies.manage', 'ai.view', 'ai.manage', 'automations.view', 'automations.manage');
    if (method === 'POST') return requireAny('quickReplies.manage');
  }
  if (/^\/api\/quick-replies\/\d+$/.test(path) && method === 'DELETE') return requireAny('quickReplies.manage');
  if (/^\/api\/quick-replies\/[1-9]\d{0,18}\/attachment$/.test(path) && method === 'GET') {
    return requireAny('inbox.view', 'quickReplies.manage', 'ai.view', 'automations.view');
  }
  if (/^\/api\/(audio|media)\/\d+$/.test(path) && method === 'GET') return requireAny('inbox.view', 'quickReplies.manage', 'ai.view', 'ai.manage', 'automations.view', 'automations.manage');
  if (path === '/api/channels') {
    if (method === 'GET') return readableChannels();
    if (method === 'POST') return requireAny('channels.manage');
  }
  const channel = /^\/api\/channels\/[^/]+(?:\/(connect|disconnect))?$/.exec(path);
  if (channel) {
    if (!channel[1] && method === 'GET') { readableChannels(); return pairing(); }
    if ((!channel[1] && ['PATCH', 'DELETE'].includes(method)) || (channel[1] && method === 'POST')) return requireAny('channels.manage');
  }
  if (path === '/api/channel' && method === 'GET') { readableChannels(); return pairing(); }
  if (path === '/api/channel/connect' && method === 'POST') return requireAny('channels.manage');
  if (path === '/api/demo/inbound' && method === 'POST') return requireAny('leads.create');
  if (/^\/api\/leads\/\d+\/scheduled$/.test(path) && method === 'POST') return requireAny('inbox.reply');
  if (/^\/api\/leads\/\d+\/scheduled\/(?:\d+|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(path) && method === 'DELETE') return requireAny('inbox.reply');
  if (/^\/api\/leads\/\d+\/metrics$/.test(path) && method === 'GET') return readableDashboard();
  if (/^\/api\/leads\/\d+$/.test(path)) {
    if (method === 'GET') return readableLeads();
    if (method === 'POST') return requireAny('inbox.reply');
    if (method === 'PATCH') return requireAny('leads.edit', 'inbox.assign', 'tags.manage', 'tracking.manage', 'inbox.reply');
  }
  if (path === '/api/mail/settings' && ['GET', 'PUT', 'DELETE'].includes(method)) {
    requireAny('team.manage');
    return requireAny(method === 'GET' ? 'settings.view' : 'settings.manage');
  }
  if (['/api/mail/test', '/api/mail/send-test'].includes(path) && method === 'POST') {
    requireAny('team.manage'); return requireAny('settings.manage');
  }
  // New API handlers must opt into an explicit capability before they can become accessible.
  deny();
}
