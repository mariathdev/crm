import { match, unavailable, routingArchiveInput, uuid } from './shared.js';
import { RequestError } from '../../http/utils.js';
import { canAccessLead, hasPermission } from '../../auth/permissions.js';
import { enforceRoutePermissions } from '../../auth/route-permissions.js';

// Funis, regras de distribuição e contexto da empresa.
export async function handlePipelineServices({ runtime, path, method, read, currentMember, respond, requirePipelineEditor, request, params, user, crm, pipelines, safePipeline }) {
if(runtime.savePipelineStages&&/^\/api\/pipelines(?:\/|$)/.test(path)){
  const route=match(path,'/api/pipelines(?:/([^/]+)(?:/(stages))?)?');
  if(!route){ return {value:false}; }
  const [,segment,stages]=route;
  let id;
  if(segment){
   try{id=decodeURIComponent(segment);}catch{throw new RequestError(400,'Informe um funil válido.');}
   if(!id||id.length>100||id.includes('\0'))throw new RequestError(400,'Informe um funil válido.');
  }
  const editing=method==='PUT'&&stages;
  if(!editing&&(method!=='GET'||stages)){ return {value:false}; }
  const input=editing?await read():null;
  const member=await currentMember();
  const leadAccessVersion=runtime.leadAccessVersion();
  const {pipelines,defaultPipelineId,canManageCatalog,canManageRouting,routingArchive}=await runtime.readBoard({pipelineId:id,
   canRead:row=>canAccessLead(member,row),includeHistory:false,includeActivity:false,checkAccess:()=>currentMember()});
  await currentMember();
  runtime.assertLeadAccessVersion(leadAccessVersion);
  if(!id){ return {value:respond({pipelines,defaultPipelineId,canManageCatalog,canManageRouting,routingArchive})}; }
  const pipeline=pipelines.find(row=>row.id===id);
  if(editing){
   const saved=await runtime.savePipelineStages(id,input.stages,requirePipelineEditor);
   runtime.publishUpdate();
   const result={...pipeline,...saved};
   if(runtime.leadAccessVersion()!==leadAccessVersion)delete result.leadCount;
   return {value:respond({pipeline:result,stages:saved.stages})};
  }
  if(!pipeline)unavailable();
  return {value:respond({pipeline})};
 }

 if (runtime.readPipelineRoutingArchive && (path === '/api/pipeline-routing' && method === 'GET'
  || path === '/api/pipeline-routing/preview' && method === 'POST')) {
  const input = method === 'POST' ? routingArchiveInput(await read(48 * 1024)) : null;
  const result = await runtime.readPipelineRoutingArchive(input, async tx => {
   const viewer = await currentMember(request, tx);
   enforceRoutePermissions({ user: viewer, path, method, params });
  });
  await currentMember();
  return {value:respond(result)};
 }

 if (runtime.readPipelineRoutingDraft && (path === '/api/pipeline-routing/draft' && ['GET', 'PUT'].includes(method)
  || path === '/api/pipeline-routing/draft/preview' && method === 'POST')) {
  const authorize = async tx => {
   const member = await currentMember(request, tx);
   enforceRoutePermissions({ user: member, path, method, params });
   return member;
  };
  if (method === 'PUT') {
   const input = await read(256 * 1024);
   const draft = await runtime.savePipelineRoutingDraft(input, request.headers['idempotency-key'], authorize);
   await currentMember();
   return {value:respond({ draft })};
  }
  const input = method === 'POST' ? routingArchiveInput(await read(48 * 1024)) : null;
  const result = await runtime.readPipelineRoutingDraft(input, authorize);
  await currentMember();
  return {value:respond(result)};
 }

 if (runtime.readPipelineActivation && path === '/api/pipeline-routing/activation' && ['GET', 'PUT'].includes(method)) {
  const authorize = async tx => {
   const member = await currentMember(request, tx);
   enforceRoutePermissions({ user: member, path, method, params });
   return member;
  };
  const activation = method === 'PUT'
   ? await runtime.changePipelineActivation(await read(2048), request.headers['idempotency-key'], authorize)
   : await runtime.readPipelineActivation(authorize);
  await currentMember();
  return {value:respond({ activation })};
 }

 if(path==='/api/workspace-context'&&method==='GET'){
  const members=async()=>(await runtime.team()).filter(value=>value.active!==false).map(({id,name})=>({id,name}));
  const leadOption=({id,name,email,address,channel,pipeline_id,stage})=>({id,name,
    email:email||((channel==='email'&&hasPermission(user,'email.view'))?address:email),pipeline_id,stage});
  if(runtime.readOperationalTasks){
   const accessVersion=runtime.leadAccessVersion();
   const viewer=await currentMember();
   const checkAccess=async()=>{
    await currentMember();
    runtime.assertLeadAccessVersion(accessVersion);
   };
   const board=await runtime.readBoard({canRead:value=>canAccessLead(viewer,value),includeHistory:false,includeActivity:false,checkAccess});
   const team=await members();
   await checkAccess();
   return {value:respond({members:team,leads:board.leads.map(leadOption),pipelines:board.pipelines,taskArchive:true,
    taskAlertsArchived:Boolean(runtime.readTaskAlerts),taskWrite:Boolean(runtime.mutateTask),
    calendarArchive:Boolean(runtime.readCalendarArchive),calendarWrite:Boolean(runtime.mutateCalendar),
    calendarEventWrite:Boolean(runtime.mutateCalendarEvent),
    meetingArchive:Boolean(runtime.readMeetingArchive)})};
  }
  return {value:respond({members:await members(),leads:crm.leads().filter(value=>canAccessLead(user,value)).map(leadOption),pipelines:pipelines()})};
 }
 if(path==='/api/pipelines'){
  if(method==='GET'){ return {value:respond({pipelines:pipelines(),defaultPipelineId:crm.defaultPipelineId()})}; }
  if(method==='POST'){const value=crm.createPipeline(await read());runtime.publishUpdate();return {value:respond({pipeline:safePipeline(value)},201)};}
 }
 let found=match(path,'/api/pipelines/'+uuid+'(?:/(stages))?');
 // The migrated default ID is intentionally stable and is also accepted by pipeline routes.
 if(!found)found=match(path,'/api/pipelines/(default)(?:/(stages))?');
 if(found){const id=found[1];
  if (found[2] === 'stages' && method === 'PUT') {
   const input = await read();
   const pipeline = safePipeline(crm.savePipelineStages(input.stages, id));
   runtime.publishUpdate();
   return {value:respond({ stages: pipeline.stages, pipeline })};
  }
  if(!found[2]&&method==='GET'){const value=pipelines().find(row=>row.id===id);if(!value)unavailable();return {value:respond({pipeline:safePipeline(value)})};}
  if(!found[2]&&method==='PATCH'){const value=crm.updatePipeline(id,await read());runtime.publishUpdate();return {value:respond({pipeline:safePipeline(value)})};}
  if(!found[2]&&method==='DELETE'){const value=crm.archivePipeline(id);runtime.publishUpdate();return {value:respond({pipeline:safePipeline(value)})};}
 }
 if(path==='/api/pipeline-routing'){
  if(method==='GET'){ return {value:respond({rules:crm.routingRules()})}; }
  if(method==='PUT'){const input=await read(256*1024);return {value:respond({rules:crm.saveRoutingRules(input.rules)})};}
 }
 if(path==='/api/pipeline-routing/preview'&&method==='POST'){ return {value:respond(crm.previewRouting(await read()))}; }
}
