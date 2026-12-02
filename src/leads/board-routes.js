import { canAccessLead, hasPermission } from '../auth/permissions.js';
import { json, historyPageResponseLimit } from '../http/utils.js';
import { visibleLead, requireLeadAccess } from '../auth/scope.js';

// Quadro de leads por funil. Devolve true quando a rota respondeu.
export async function handleBoardRoutes({ method, path, runtime, currentMember, params, response, crm, user, leadChannels, nativeForLead, nativeCatalog, pool }) {
    if (method === 'GET' && path === '/api/board') {
      if (runtime.readBoard) {
        const member = await currentMember();
        const leadAccessVersion = runtime.leadAccessVersion();
        const board = await runtime.readBoard({ pipelineId: params.get('pipelineId'), canRead: lead => canAccessLead(member, lead),
          includeHistory: hasPermission(member, 'inbox.view'), checkAccess: currentMember });
        const active = await currentMember();
        runtime.assertLeadAccessVersion(leadAccessVersion);
        json(response, 200, { ...board, leads: board.leads.map(lead => visibleLead(active, lead)) }, historyPageResponseLimit); return true;
      }
      const leads=crm.leads().filter(lead=>{try{requireLeadAccess(user,lead);return true;}catch{return false;}}).map(lead=>({...visibleLead(user,lead),optedOut:crm.optedOut(lead.id),channels:leadChannels(lead.id),nativeLabels:lead.channel==='whatsapp'?nativeForLead(lead.id):[]}));
      const selectedPipelineId=params.get('pipelineId')||crm.defaultPipelineId();crm.getPipeline(selectedPipelineId);const pipelines=crm.listPipelines().map(item=>({...item,leadCount:leads.filter(lead=>lead.pipeline_id===item.id).length}));
      json(response,200,{stages:crm.pipeline(selectedPipelineId),selectedPipelineId,defaultPipelineId:crm.defaultPipelineId(),pipelines,leads,nativeLabels:nativeCatalog,channels:pool.listChannels({includeArchived:params.get('includeArchived')==='1'}),defaultChannelId:pool.defaultId()}); return true;
    }
  return false;
}
