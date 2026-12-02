import { json, RequestError, messageLimit, uploadedAttachment } from '../http/utils.js';
import { enforceRoutePermissions } from '../auth/route-permissions.js';
import { visibleWorkflow, prepareWorkflowInput } from './access.js';
import { requireLeadAccess } from '../auth/scope.js';

// Fluxos de trabalho: configurações, ativos, arquivo histórico, execuções e webhooks. Devolve true quando a rota respondeu.
export async function handleWorkflowRoutes({ path, method, response, runtime, readWorkspaceJson, request, crm, params, currentMember, requireCurrentLead, publishUpdate, workflows, user, webhookDetails, deliveryFor }) {
    if (path === '/api/workflow-settings') {
      if (method === 'GET') { json(response, 200, runtime.settings()); return true; }
      if (method === 'PUT') {
        const input = await readWorkspaceJson(request);
        const value = typeof input.webhookBaseUrl === 'string' ? input.webhookBaseUrl.trim().replace(/\/+$/, '') : '';
        if (value) {
          let url;try { url = new URL(value); } catch { throw new RequestError(400, 'Informe uma URL HTTPS válida.'); }
          if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new RequestError(400, 'Use apenas o domínio HTTPS público desta instalação.');
        }
        json(response, 200, runtime.updateSettings({ webhookBaseUrl: value })); return true;
      }
    }
    if (path === '/api/workflow-assets' && method === 'POST') {
      const input = await readWorkspaceJson(request, messageLimit);
      const media = await uploadedAttachment(input);
      const saved = crm.addQuickReply(input.name.slice(0,64), '', media);
      json(response, 201, { quickId: saved.id, attachment: saved.attachment }); return true;
    }
    const workflowArchiveRoute = /^\/api\/workflows(?:\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(logs|test|run))?)?$/.exec(path);
    if(runtime.readWorkflowArchive&&workflowArchiveRoute){
      const id=workflowArchiveRoute[1]??null;
      const action=workflowArchiveRoute[2];
      const isHistory=action==='logs';
      const draftMode=params.get('drafts')==='1';
      const requireViewer=async tx=>{
        const member=await currentMember(request,tx);
        enforceRoutePermissions({user:member,path,method,params});
        return member;
      };
      if(action==='test'){
        if(method!=='POST'||!runtime.simulateWorkflowDraft)throw new RequestError(405,'Método indisponível para esta prévia.');
        const input=await readWorkspaceJson(request,256*1024);
        const replyVersion=runtime.savedReplyVersion();
        const preview=await runtime.simulateWorkflowDraft(id,input,requireViewer);
        await currentMember();
        if(replyVersion!==runtime.savedReplyVersion())throw new RequestError(409,'A biblioteca mudou. Execute a prévia novamente.');
        json(response,200,preview); return true;
      }
      if(action==='run'){
        if(!['GET','POST','PATCH'].includes(method)||!runtime.runLocalWorkflow)throw new RequestError(405,'Método indisponível para automações.');
        const input=method==='GET' ? Object.fromEntries(params) : await readWorkspaceJson(request,4096);
        const commandId=request.headers['idempotency-key'];
        const leadId=method==='GET' && /^[1-9][0-9]{0,15}$/.test(input.leadId??'') ? Number(input.leadId) : input.leadId;
        const revision=typeof input.version==='string'||Number.isSafeInteger(input.version)?String(input.version):'';
        const publication=method==='GET' && input.publication==='1';
        const scopeFlag=method==='GET' ? '1' : true;
        const sourceField=method!=='POST' && ['inboxWait','webhookWait'].find(field=>input[field]===scopeFlag);
        const waitSource=sourceField==='inboxWait' ? 'inbox' : sourceField==='webhookWait' ? 'webhook' : undefined;
        const allowedFields=method==='PATCH'?['leadId','version','commandId','restoreGeneration',...(sourceField?[sourceField]:[])]:
          publication?['leadId','version','publication']:['leadId','version',...(sourceField?[sourceField]:[])];
        if(Object.keys(input).some(key=>!allowedFields.includes(key))||!Number.isSafeInteger(leadId)||leadId<1
          ||!(/^[1-9][0-9]{0,18}$/).test(revision)||BigInt(revision)>9223372036854775807n){
          throw new RequestError(400,'Informe o contato e a versão da automação.');
        }
        if(method==='GET'){
          const receipt=await runtime.readLocalWorkflowRun({id,leadId,version:revision,publication,waitSource},requireViewer);
          await requireCurrentLead(leadId);
          json(response,200,{receipt}); return true;
        }
        if(method==='PATCH'){
          const {commandId:waitId,restoreGeneration}=input;
          if(typeof waitId!=='string'||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).test(waitId)
            ||typeof restoreGeneration!=='string'||!(/^[1-9][0-9]{0,18}$/).test(restoreGeneration)
            ||BigInt(restoreGeneration)>9223372036854775807n){
            throw new RequestError(400,'Informe o comando e a geração da pausa para confirmar a retomada.');
          }
          const receipt=await runtime.resumeRestoredWorkflowWait({id,leadId,version:revision,commandId:waitId,restoreGeneration,waitSource},requireViewer);
          await requireCurrentLead(leadId);
          json(response,200,receipt); return true;
        }
        if(typeof commandId!=='string'||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).test(commandId)){
          throw new RequestError(400,'Informe a chave da execução.');
        }
        const receipt=await runtime.runLocalWorkflow({id,leadId,version:revision,commandId},requireViewer);
        await requireCurrentLead(leadId);
        const pending=receipt.waiting||receipt.publicationPending;
        if(!pending&&!receipt.blocked)publishUpdate();
        json(response,pending?202:200,receipt); return true;
      }
      if(!action&&runtime.mutateWorkflowDraft&&(['PUT','DELETE'].includes(method)&&id||method==='POST'&&!id)){
        const input=await readWorkspaceJson(request,512*1024);
        const flow=await runtime.mutateWorkflowDraft({id,input,commandId:request.headers['idempotency-key'],retire:method==='DELETE'},requireViewer);
        await currentMember();
        json(response,method==='POST'?201:200,method==='DELETE'?{deleted:true}:{flow}); return true;
      }
      if(method!=='GET')throw new RequestError(405,'Método indisponível para automações.');
      if(draftMode&&runtime.readWorkflowDrafts&&!isHistory){
        const after=params.get('after');
        if(after!==null&&(id||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).test(after))){
          throw new RequestError(400,'Informe uma página válida de rascunhos.');
        }
        const result=await runtime.readWorkflowDrafts({id,after},requireViewer);
        await currentMember();
        if(id&&!result)throw new RequestError(404,'Rascunho de automação indisponível para este acesso.');
        json(response,200,id?{flow:result}:{...result,draftOnly:true}); return true;
      }
      const integer=(value,minimum)=>{
        if(value===null)return null;
        if(!/^(?:0|[1-9]\d{0,9})$/.test(value)||Number(value)<minimum||Number(value)>2147483647){
          throw new RequestError(400,'Informe uma página válida do catálogo.');
        }
        return Number(value);
      };
      const ordinal=id?integer(params.get('ordinal'),1):null;
      const after=!id||isHistory?integer(params.get('after'),0)??0:0;
      if(isHistory){
        if(ordinal===null)throw new RequestError(400,'Informe o ordinal da automação arquivada.');
        const result=await runtime.readWorkflowHistory({id,ordinal,after},requireViewer);
        await currentMember();
        json(response,200,{...result,archiveOnly:true}); return true;
      }
      const catalog=await runtime.readWorkflowArchive({id,ordinal,after},requireViewer);
      await currentMember();
      if(!id){ json(response,200,{...catalog,archiveOnly:true}); return true; }
      if(!catalog.flows.length)throw new RequestError(404,'Automação indisponível para este acesso.');
      json(response,200,{flow:catalog.flows[0],archiveOnly:true}); return true;
    }
    if (path === '/api/workflows') {
      if (method === 'GET') { json(response, 200, workflows.list().map(flow=>visibleWorkflow(user,flow))); return true; }
      if (method === 'POST') { json(response, 201, visibleWorkflow(user,workflows.create(prepareWorkflowInput(user,await readWorkspaceJson(request, 512 * 1024))))); return true; }
    }
    const workflowMatch = /^\/api\/workflows\/([a-zA-Z0-9-]+)(?:\/(test|run|logs|webhook)(?:\/(rotate))?)?$/.exec(path);
    if (workflowMatch) {
      const [, id, action, rotate] = workflowMatch;
      if (!action) {
        if (method === 'GET') { const flow = workflows.get(id); if (!flow) throw new RequestError(404, 'Fluxo não encontrado.'); json(response, 200, visibleWorkflow(user,flow)); return true; }
        if (method === 'PUT') { json(response, 200, visibleWorkflow(user,workflows.update(id,prepareWorkflowInput(user,await readWorkspaceJson(request,512*1024),workflows.get(id))))); return true; }
        if (method === 'DELETE') { workflows.delete(id); json(response, 200, { deleted: true }); return true; }
      }
      if (action === 'logs' && method === 'GET') { json(response, 200, workflows.logs(id)); return true; }
      if (action === 'webhook' && method === 'GET') { json(response, 200, webhookDetails(id)); return true; }
      if (action === 'webhook' && rotate && method === 'POST') { workflows.rotateWebhook(id); json(response, 200, webhookDetails(id)); return true; }
      if (action === 'test' && method === 'POST') {const input=prepareWorkflowInput(user,await readWorkspaceJson(request,256*1024),workflows.get(id));json(response,200,await workflows.simulate(id,input)); return true;}
      if (action === 'run' && method === 'POST') {
        const { leadId, message, fields, channelId } = await readWorkspaceJson(request);
        const lead = Number.isSafeInteger(leadId) && crm.get(leadId);
        requireLeadAccess(user,lead);
        const delivery=deliveryFor(lead,{channelId});
        const result = await workflows.run(id, leadId, { incoming: message || '', fields, account:delivery.account });
        publishUpdate(); json(response, 201, result); return true;
      }
    }
  return false;
}
