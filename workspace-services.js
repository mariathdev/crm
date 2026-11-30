import { randomUUID,timingSafeEqual } from 'node:crypto';
import { hasPermission,canAccessLead } from './permissions.js';
import { enforceRoutePermissions } from './route-permissions.js';
import { RequestError,json,readJson as readRequestJson } from './server-utils.js';
import { serviceActor,requireCapability,requireServiceLead,visibleLinkedRecord,canReadMailbox,safeMailbox,canReadCalendar,canEditCalendar,safeCalendar,canReadTask,canEditTask } from './workspace-service-access.js';
import { prepareCompanyFile } from './storage/company-file-uploads.js';
import { routingFields } from './pipeline-routing.js';
import { eventsToIcs } from './calendar-connectors.js';
import { operationInstant } from './operations-validation.js';

const uuid='([a-f0-9-]{36})';
const match=(path,pattern)=>new RegExp('^'+pattern+'$').exec(path);
const unavailable=()=>{throw new RequestError(404,'Registro indisponível para este acesso.');};
function calendarFile(response,events,{name,filename,maximumBytes,requirePortableUids=false}){
 const exportable=events.map(event=>{
  const start=new Date(event.start);
  const end=new Date(Math.ceil(Date.parse(event.end)/1000)*1000);
  if(start.getUTCFullYear()<0||end.getUTCFullYear()>9999)throw new RequestError(422,'O horário está fora do intervalo do iCalendar.');
  return {...event,end:end.toISOString()};
 });
 const bytes=Buffer.from(eventsToIcs(exportable,{name,requirePortableUids}),'utf8');
 if(bytes.length>maximumBytes)throw new RequestError(422,'O arquivo excede o limite de exportação. Escolha um período menor.');
 response.writeHead(200,{'Content-Type':'text/calendar; charset=utf-8','Cache-Control':'no-store',
  'Content-Disposition':'attachment; filename="'+filename+'"','Content-Length':bytes.length});
 response.end(bytes);
 return true;
}
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
function checkedObject(value){if(!object(value))throw new RequestError(400,'Preencha os campos da operação.');return value;}
const routingRequestFields = new Set(['channel', 'channelId', 'emailAccountId', 'source']);
function routingArchiveInput(input) {
 const { traffic, ...fields } = input;
 const valid = ([key, value], allowed) => allowed.includes(key) && typeof value === 'string' && value.length <= 2000 && value.isWellFormed();
 if (Object.entries(fields).some(entry => !valid(entry, [...routingRequestFields]))
  || traffic !== undefined && (!object(traffic) || Object.entries(traffic).some(entry =>
   routingRequestFields.has(entry[0]) || !valid(entry, routingFields)))) {
  throw new RequestError(400, 'Confira os parâmetros de origem da simulação.');
 }
 return input;
}
export function tokenEquals(actual,expected){const a=Buffer.from(String(actual||'')),b=Buffer.from(String(expected||''));return a.length===b.length&&timingSafeEqual(a,b);}
export function meetingSettings(runtime,user,port){
 const base=runtime.settings().webhookBaseUrl||runtime.mailer.status().publicBaseUrl||`http://127.0.0.1:${port}`;
 return {transcription:runtime.transcriber.status(runtime.settings().transcriptionProvider||'auto'),...(hasPermission(user,'integrations.manage')&&{incomingUrl:base+'/meeting-events/'+runtime.workspaceId+'/'+runtime.operations.webhookToken(),localOnly:!base.startsWith('https://')})};
}
export function writeDownload(response,file,{inline=false}={}){
 const name=encodeURIComponent(file.name||'arquivo').replace(/['()*]/g,char=>'%'+char.charCodeAt(0).toString(16));
 const image=inline&&['image/png','image/jpeg','image/webp'].includes(file.mime);
 response.writeHead(200,{'Content-Type':image?file.mime:'application/octet-stream','Content-Length':file.bytes.length,'Content-Disposition':`${image?'inline':'attachment'}; filename*=UTF-8''${name}`});response.end(file.bytes);
}

export async function handleWorkspaceServices({runtime,user,path,method,params,request,response,port,readJson=readRequestJson,
 currentMember,requirePipelineEditor}){
 if(!/^\/api\/(?:pipelines(?:\/|$)|pipeline-routing(?:\/|$)|workspace-context$|email(?:\/|$)|tasks(?:\/|$)|task-alerts(?:\/|$)|calendars(?:\/|$)|calendar-events(?:\/|$)|meetings(?:\/|$)|meeting-settings(?:\/|$)|transcripts(?:\/|$)|company-profile$|company-files(?:\/|$))/.test(path))return false;
 const {crm,emailService:email,operations:ops}=runtime,actor=serviceActor(user),query=Object.fromEntries(params);
 const read=(max=128*1024)=>readJson(request,max).then(checkedObject);
 const lead=id=>requireServiceLead(runtime,user,id);
 const linked=record=>visibleLinkedRecord(runtime,user,record);
 const mailbox=id=>{const value=email.getAccount(id,{includeArchived:true});if(!canReadMailbox(user,value))unavailable();return value;};
 const calendar=(id,edit=false)=>{const value=ops.calendar(id);if(!(edit?canEditCalendar(user,value):canReadCalendar(user,value)))unavailable();return value;};
 const event=(id,edit=false)=>{const value=ops.event(id);calendar(value.calendarId,edit);if(!linked(value))unavailable();return value;};
 const task=(id,edit=false)=>{const value=ops.task(id);if(!(edit?canEditTask(user,value):canReadTask(user,value))||!linked(value))unavailable();return value;};
 const safePipeline=value=>({...value,leadCount:crm.leads().filter(row=>row.pipeline_id===value.id&&canAccessLead(user,row)).length});
 const pipelines=()=>crm.listPipelines().map(safePipeline);
 const respond=(value,status=200)=>{json(response,status,value);return true;};

 if(runtime.savePipelineStages&&/^\/api\/pipelines(?:\/|$)/.test(path)){
  const route=match(path,'/api/pipelines(?:/([^/]+)(?:/(stages))?)?');
  if(!route)return false;
  const [,segment,stages]=route;
  let id;
  if(segment){
   try{id=decodeURIComponent(segment);}catch{throw new RequestError(400,'Informe um funil válido.');}
   if(!id||id.length>100||id.includes('\0'))throw new RequestError(400,'Informe um funil válido.');
  }
  const editing=method==='PUT'&&stages;
  if(!editing&&(method!=='GET'||stages))return false;
  const input=editing?await read():null;
  const member=await currentMember();
  const leadAccessVersion=runtime.leadAccessVersion();
  const {pipelines,defaultPipelineId,canManageCatalog,canManageRouting,routingArchive}=await runtime.readBoard({pipelineId:id,
   canRead:row=>canAccessLead(member,row),includeHistory:false,includeActivity:false,checkAccess:()=>currentMember()});
  await currentMember();
  runtime.assertLeadAccessVersion(leadAccessVersion);
  if(!id)return respond({pipelines,defaultPipelineId,canManageCatalog,canManageRouting,routingArchive});
  const pipeline=pipelines.find(row=>row.id===id);
  if(editing){
   const saved=await runtime.savePipelineStages(id,input.stages,requirePipelineEditor);
   runtime.publishUpdate();
   const result={...pipeline,...saved};
   if(runtime.leadAccessVersion()!==leadAccessVersion)delete result.leadCount;
   return respond({pipeline:result,stages:saved.stages});
  }
  if(!pipeline)unavailable();
  return respond({pipeline});
 }

 if (runtime.readPipelineRoutingArchive && (path === '/api/pipeline-routing' && method === 'GET'
  || path === '/api/pipeline-routing/preview' && method === 'POST')) {
  const input = method === 'POST' ? routingArchiveInput(await read(48 * 1024)) : null;
  const result = await runtime.readPipelineRoutingArchive(input, async tx => {
   const viewer = await currentMember(request, tx);
   enforceRoutePermissions({ user: viewer, path, method, params });
  });
  await currentMember();
  return respond(result);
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
   return respond({ draft });
  }
  const input = method === 'POST' ? routingArchiveInput(await read(48 * 1024)) : null;
  const result = await runtime.readPipelineRoutingDraft(input, authorize);
  await currentMember();
  return respond(result);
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
  return respond({ activation });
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
   return respond({members:team,leads:board.leads.map(leadOption),pipelines:board.pipelines,taskArchive:true,
    taskAlertsArchived:Boolean(runtime.readTaskAlerts),taskWrite:Boolean(runtime.mutateTask),
    calendarArchive:Boolean(runtime.readCalendarArchive),calendarWrite:Boolean(runtime.mutateCalendar),
    calendarEventWrite:Boolean(runtime.mutateCalendarEvent),
    meetingArchive:Boolean(runtime.readMeetingArchive)});
  }
  return respond({members:await members(),leads:crm.leads().filter(value=>canAccessLead(user,value)).map(leadOption),pipelines:pipelines()});
 }
 if(path==='/api/pipelines'){
  if(method==='GET')return respond({pipelines:pipelines(),defaultPipelineId:crm.defaultPipelineId()});
  if(method==='POST'){const value=crm.createPipeline(await read());runtime.publishUpdate();return respond({pipeline:safePipeline(value)},201);}
 }
 let found=match(path,'/api/pipelines/'+uuid+'(?:/(stages))?');
 // The migrated default ID is intentionally stable and is also accepted by pipeline routes.
 if(!found)found=match(path,'/api/pipelines/(default)(?:/(stages))?');
 if(found){const id=found[1];
  if (found[2] === 'stages' && method === 'PUT') {
   const input = await read();
   const pipeline = safePipeline(crm.savePipelineStages(input.stages, id));
   runtime.publishUpdate();
   return respond({ stages: pipeline.stages, pipeline });
  }
  if(!found[2]&&method==='GET'){const value=pipelines().find(row=>row.id===id);if(!value)unavailable();return respond({pipeline:safePipeline(value)});}
  if(!found[2]&&method==='PATCH'){const value=crm.updatePipeline(id,await read());runtime.publishUpdate();return respond({pipeline:safePipeline(value)});}
  if(!found[2]&&method==='DELETE'){const value=crm.archivePipeline(id);runtime.publishUpdate();return respond({pipeline:safePipeline(value)});}
 }
 if(path==='/api/pipeline-routing'){
  if(method==='GET')return respond({rules:crm.routingRules()});
  if(method==='PUT'){const input=await read(256*1024);return respond({rules:crm.saveRoutingRules(input.rules)});}
 }
 if(path==='/api/pipeline-routing/preview'&&method==='POST')return respond(crm.previewRouting(await read()));

 const emailDirectoryRoute=match(path,'/api/email/accounts(?:/'+uuid+')?');
 if(runtime.listEmailDirectory&&method==='GET'&&emailDirectoryRoute){
  const accountId=emailDirectoryRoute[1]??null;
  const accounts=await runtime.listEmailDirectory(accountId,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  if(accountId){
   if(!accounts.length)unavailable();
   return respond({account:accounts[0]});
  }
  return respond({accounts,canManage:false,archiveOnly:true});
 }
 if(path==='/api/email/accounts'){
  if(method==='GET')return respond({accounts:email.listAccounts().filter(value=>canReadMailbox(user,value)).map(value=>safeMailbox(user,value)),canManage:hasPermission(user,'email.manage')&&hasPermission(user,'integrations.manage')});
  if(method==='POST')return respond({account:await email.createAccount(await read(),actor)},201);
 }
 found=match(path,'/api/email/accounts/'+uuid+'(?:/(test|sync))?');
 if(found&&found[2]==='sync'&&method==='POST'&&runtime.listEmailDirectory){
  if(found[1]!==runtime.imapEmailAccountId||!runtime.syncImapEmail)unavailable();
  const input=await read(4096);
  if(Object.keys(input).length)throw new RequestError(400,'A sincronização usa a caixa selecionada.');
  const result=await runtime.syncImapEmail(async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  return respond(result);
 }
 if(found){const id=found[1];mailbox(id);
  if(found[2]==='test'&&method==='POST')return respond({account:await email.testAccount(id)});
  if(found[2]==='sync'&&method==='POST'){const result=await email.syncAccount(id);return respond({...result,...(result.account&&{account:safeMailbox(user,result.account)})});}
  if(!found[2]&&method==='GET')return respond({account:safeMailbox(user,mailbox(id))});
  if(!found[2]&&['PUT','PATCH'].includes(method))return respond({account:await email.updateAccount(id,await read(),actor)});
  if(!found[2]&&method==='DELETE')return respond(email.removeAccount(id));
 }
 const emailArchiveRoute=match(path,'/api/email/messages(?:/'+uuid+')?');
 const archiveCreateRoute=match(path,'/api/email/messages/'+uuid+'/create-lead');
 if(runtime.createLeadFromArchivedEmail&&archiveCreateRoute&&method==='POST'){
  const input=await read(4096);
  const name=typeof input.name==='string'?input.name.trim():'';
  if(!name||name.length>100||!name.isWellFormed()||/[\u0000-\u001f\u007f]/.test(name)
    ||Object.keys(input).some(key=>!['name','email','pipelineId'].includes(key))
    ||(input.email!==undefined&&(typeof input.email!=='string'||input.email.length>254))
    ||(input.pipelineId!==undefined&&(typeof input.pipelineId!=='string'||input.pipelineId.length>100))){
    throw new RequestError(400,'Confira o nome, o e-mail e o funil do contato.');
  }
  const accessVersion=runtime.leadAccessVersion();
  const {lead,message,created,changed}=await runtime.createLeadFromArchivedEmail({id:archiveCreateRoute[1],name,
    email:input.email,pipelineId:input.pipelineId},async tx=>{
      const member=await currentMember(request,tx);
      enforceRoutePermissions({user:member,path,method,params});
      return member;
    });
  if(changed)runtime.publishUpdate();
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  return respond({lead,message,created},created?201:200);
 }
 const archivedLinkRoute=match(path,'/api/email/messages/'+uuid+'/link');
 if(runtime.linkArchivedEmail&&archivedLinkRoute&&['PATCH','PUT'].includes(method)){
  const input=await read(4096);
  const {leadId}=input;
  if(Object.keys(input).some(key=>key!=='leadId')||!Number.isSafeInteger(leadId)||leadId<1){
    throw new RequestError(400,'Escolha um contato válido para vincular o e-mail.');
  }
  const accessVersion=runtime.leadAccessVersion();
  const {message,changed}=await runtime.linkArchivedEmail({id:archivedLinkRoute[1],leadId},async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
  });
  if(changed)runtime.publishUpdate();
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  return respond({message});
 }
 if(runtime.readArchivedEmail&&method==='GET'&&emailArchiveRoute){
  const accessVersion=runtime.leadAccessVersion();
  const mailVersion=runtime.archiveMailVersion();
  const result=await runtime.readArchivedEmail({...query,id:emailArchiveRoute[1]??null},async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  runtime.assertArchiveMailVersion(mailVersion);
  if(!result)unavailable();
  return respond(result);
 }
 if(path==='/api/email/messages'&&method==='GET'){
  const allowedAccounts=email.listAccounts({includeArchived:true}).filter(value=>canReadMailbox(user,value));
  if(query.accountId&&!allowedAccounts.some(value=>value.id===query.accountId))unavailable();
  if(query.leadId){lead(query.leadId);email.linkKnownMessagesForLead(Number(query.leadId));}
  const allowedLeadIds=crm.leads().filter(value=>canAccessLead(user,value)).map(value=>value.id);
  return respond(email.listMessages({...query,allowedAccountIds:allowedAccounts.map(value=>value.id),allowedLeadIds,allowUnmatched:true}));
 }
 if(path==='/api/email/messages/send'&&method==='POST'){
  if(runtime.sendOutboundEmail){
   const input=await read(320*1024);
   const accessVersion=runtime.leadAccessVersion();
   const result=await runtime.sendOutboundEmail(input,request.headers['idempotency-key'],async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   runtime.publishUpdate();
   try {
    await currentMember();
    runtime.assertLeadAccessVersion(accessVersion);
   } catch {
    throw Object.assign(new RequestError(409,'O acesso mudou durante o envio. Confira a caixa antes de tentar novamente.'),
     {code:'email_send_uncertain'});
   }
   return respond(result,result.replayed?200:202);
  }
  const input=await read(16*1024*1024);lead(input.leadId);mailbox(input.accountId);
  const result=await email.send({...input,leadId:Number(input.leadId)},actor);runtime.publishUpdate();return respond(result,201);
 }
 found=match(path,'/api/email/messages/'+uuid+'(?:/(link|create-lead))?');
 if(found){const value=email.getMessage(found[1]);mailbox(value.accountId);if(value.leadId)lead(value.leadId);
  if(found[2]==='create-lead'&&method==='POST'){
    const input=await read(),address=String(input.email||((value.direction==='in'?value.from:value.to)||[])[0]?.address||'').trim().toLowerCase();
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)||address.length>254)throw new RequestError(400,'Informe um e-mail válido para o contato.');
    const existing=crm.leadsByEmail(address);if(existing.length>1)throw new RequestError(409,'Há mais de um lead com este e-mail. Escolha o contato na opção Vincular lead.');
    let contact,created=false;
    if(existing.length){if(!hasPermission(user,'email.manage')&&!hasPermission(user,'leads.edit'))throw new RequestError(403,'O contato já existe. Seu acesso não permite vincular o e-mail a ele.');contact=lead(existing[0].id);}else{
      const name=String(input.name||'').trim();if(!name||name.length>100)throw new RequestError(400,'Informe um nome de até 100 caracteres para o lead.');
      contact=crm.captureLead({channel:'email',address,email:address,name,source:'email',emailAccountId:value.accountId,...(input.pipelineId&&{pipelineId:input.pipelineId})});crm.assignLead(contact.id,{id:user.id,name:user.name||user.email},actor);contact=crm.get(contact.id);created=true;
    }
    const message=email.linkMessage(value.id,contact.id);email.linkKnownMessagesForLead(contact.id);runtime.publishUpdate();return respond({lead:{id:contact.id,name:contact.name,email:contact.email,channel:contact.channel,pipeline_id:contact.pipeline_id,stage:contact.stage},message,created},created?201:200);
  }
  if(found[2]==='link'&&['PUT','PATCH'].includes(method)){const input=await read();lead(input.leadId);return respond({message:email.linkMessage(value.id,Number(input.leadId))});}
  if(!found[2]&&method==='GET')return respond({message:value});
 }
 found=match(path,'/api/email/attachments/'+uuid);
 if(found&&method==='GET'&&runtime.readArchivedEmailAttachment){
  const accessVersion=runtime.leadAccessVersion();
  const mailVersion=runtime.archiveMailVersion();
  const file=await runtime.readArchivedEmailAttachment(found[1],async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  if(!file)unavailable();
  let sent=false;
  const clear=()=>file.bytes.fill(0);
  try{
   await currentMember();
   runtime.assertLeadAccessVersion(accessVersion);
   runtime.assertArchiveMailVersion(mailVersion);
   if(response.destroyed||response.writableEnded)return true;
   response.setHeader('Cache-Control','no-store');
   response.once('finish',clear);
   response.once('close',clear);
   writeDownload(response,file);
   sent=true;
   return true;
  }finally{if(!sent)clear();}
 }
 if(found&&method==='GET'){const file=email.attachment(found[1]);mailbox(file.accountId);if(file.leadId)lead(file.leadId);writeDownload(response,file);return true;}

 const taskArchiveRoute=match(path,'/api/tasks(?:/'+uuid+')?');
 if(runtime.readOperationalTasks&&method==='GET'&&taskArchiveRoute){
  const accessVersion=runtime.leadAccessVersion();
  const id=taskArchiveRoute[1]??null;
  const tasks=await runtime.readOperationalTasks(id?{id}:query,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  if(id){
   if(!tasks.length)unavailable();
   return respond({task:tasks[0],archiveOnly:!runtime.mutateTask});
  }
  return respond({tasks,archiveOnly:!runtime.mutateTask});
 }
 if(runtime.mutateTask&&taskArchiveRoute){
  const id=taskArchiveRoute[1]??null;
  const creating=!id&&method==='POST',updating=Boolean(id)&&['PATCH','PUT'].includes(method);
  if(creating||updating){
   const input=await read();
   const commandId=request.headers['idempotency-key'];
   const accessVersion=runtime.leadAccessVersion();
   const task=await runtime.mutateTask({id,input,commandId},async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   runtime.publishUpdate();
   await currentMember();
   runtime.assertLeadAccessVersion(accessVersion);
   return respond({task},creating?201:200);
  }
 }
 if(path==='/api/tasks'){
  if(method==='GET'){if(query.leadId)lead(query.leadId);const values=ops.tasks(query,actor).filter(value=>canReadTask(user,value)&&linked(value));return respond({tasks:values});}
  if(method==='POST'){const input=await read();if(input.leadId)lead(input.leadId);if(!hasPermission(user,'tasks.manage')&&input.assigneeId&&input.assigneeId!==user.id)throw new RequestError(403,'Seu acesso permite criar tarefas para você.');return respond({task:ops.createTask(input,actor)},201);}
 }
 if(path==='/api/tasks/suggestions'&&method==='GET'){
  if(query.leadId){lead(query.leadId);return respond({suggestions:ops.suggestionsForLead(Number(query.leadId),actor)});}
  const suggestions=crm.leads().filter(value=>canAccessLead(user,value)).slice(0,100).flatMap(value=>ops.suggestionsForLead(value.id,actor));
  return respond({suggestions:suggestions.slice(0,100)});
 }
 if(path==='/api/tasks/suggestions'&&method==='POST'){const input=await read();lead(input.leadId);const result=ops.acceptSuggestion(Number(input.leadId),input.key,input,actor);if(!linked(result)||!canReadTask(user,result))unavailable();return respond({task:result},201);}
 found=match(path,'/api/tasks/'+uuid);
 if(found){const value=task(found[1],method!=='GET');if(method==='GET')return respond({task:value});if(['PATCH','PUT'].includes(method)){const input=await read();if(input.leadId)lead(input.leadId);return respond({task:ops.updateTask(value.id,input,actor)});}}
 if(path==='/api/task-alerts'&&method==='GET'){
  if(runtime.readTaskAlerts){
   const accessVersion=runtime.leadAccessVersion();
   const alerts=await runtime.readTaskAlerts(async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   await currentMember();
   runtime.assertLeadAccessVersion(accessVersion);
   return respond({alerts,notifications:alerts,unreadCount:alerts.filter(value=>!value.readAt).length,archiveOnly:false});
  }
  ops.checkDue();const alerts=ops.notifications(actor).filter(value=>{try{return Boolean(task(value.taskId));}catch{return false;}});return respond({alerts,notifications:alerts,unreadCount:alerts.filter(value=>!value.readAt&&!value.read).length});
 }
 found=match(path,'/api/task-alerts/'+uuid);
 if(found&&runtime.acknowledgeTaskAlert&&['PATCH','POST'].includes(method)){
  const accessVersion=runtime.leadAccessVersion();
  const result=await runtime.acknowledgeTaskAlert(found[1],async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  return respond(result);
 }
 if(found&&['PATCH','POST'].includes(method)){const value=ops.notifications(actor).find(row=>row.id===found[1]);if(!value)unavailable();task(value.taskId);return respond(ops.acknowledgeNotification(value.id,actor));}

 const calendarImportRoute=match(path,'/api/calendars/'+uuid+'/import');
 if(runtime.importCalendarIcs&&calendarImportRoute&&method==='POST'){
  const input=await read(2*1024*1024+1024);
  if(Object.keys(input).length!==1||typeof input.content!=='string')throw new RequestError(400,'Escolha um arquivo iCalendar.');
  const result=await runtime.importCalendarIcs(calendarImportRoute[1],input.content,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  if(result.imported)runtime.publishUpdate();
  await currentMember();
  return respond(result);
 }
 const periodExportRoute=match(path,'/api/calendars/([^/]{1,6144})/export');
 if(runtime.readCalendarPeriodExport&&periodExportRoute&&method==='GET'){
  let calendarId;
  try{calendarId=decodeURIComponent(periodExportRoute[1]);}catch{throw new RequestError(400,'Informe uma agenda válida.');}
  if(calendarId.length>512||calendarId.includes('\0'))throw new RequestError(400,'Informe uma agenda válida.');
  const from=operationInstant(query.from,'Início'),to=operationInstant(query.to,'Término');
  const span=Date.parse(to)-Date.parse(from);
  if(span<=0||span>366*86400000)throw new RequestError(400,'Escolha um período de exportação de até 366 dias.');
  const requireViewer=async tx=>{
   const member=await currentMember(request,tx);
   if(!hasPermission(member,'calendar.view_team'))requireCapability(member,'calendar.view');
   return member;
  };
  const leadVersion=runtime.leadAccessVersion(),calendarVersion=runtime.calendarAccessVersion();
  const {name,events}=await runtime.readCalendarPeriodExport(calendarId,{from,to},requireViewer);
  await requireViewer();
  runtime.assertLeadAccessVersion(leadVersion);
  runtime.assertCalendarAccessVersion(calendarVersion);
  if(!events.length)throw new RequestError(404,'Nenhum compromisso visível no período selecionado.');
  return calendarFile(response,events,{name,filename:'agenda.ics',maximumBytes:1024*1024,requirePortableUids:true});
 }
 const calendarAvailabilityRoute=match(path,'/api/calendars/'+uuid+'/availability');
 if(runtime.readCalendarAvailability&&calendarAvailabilityRoute&&method==='GET'){
  const leadVersion=runtime.leadAccessVersion(),calendarVersion=runtime.calendarAccessVersion();
  const availability=await runtime.readCalendarAvailability(calendarAvailabilityRoute[1],query,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(leadVersion);
  runtime.assertCalendarAccessVersion(calendarVersion);
  return respond(availability);
 }
 const calendarCatalogRoute=match(path,'/api/calendars(?:/'+uuid+')?');
 if(runtime.readCalendarCatalog&&calendarCatalogRoute){
  const id=calendarCatalogRoute[1]??null;
  const authorize=async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  };
  if(method==='GET'){
   const version=runtime.calendarAccessVersion();
   const calendars=await runtime.readCalendarCatalog(id,authorize);
   await currentMember();
   runtime.assertCalendarAccessVersion(version);
   if(!id)return respond({calendars,archiveOnly:false});
   if(!calendars.length)unavailable();
   return respond({calendar:calendars[0]});
  }
  const creating=!id&&method==='POST';
  if(creating||id&&['PUT','PATCH','DELETE'].includes(method)){
   const input=await read();
   const calendar=await runtime.mutateCalendar({id,input,commandId:request.headers['idempotency-key'],archive:method==='DELETE'},authorize);
   runtime.publishUpdate();
   await currentMember();
   return respond({calendar},creating?201:200);
  }
 }
 const calendarExportRoute=match(path,'/api/calendar-events/([^/]{1,6144})/export');
 const calendarArchiveRoute=calendarExportRoute??match(path,'/api/calendar-events(?:/([^/]{1,6144}))?');
 if(runtime.readCalendarArchive&&method==='GET'&&(path==='/api/calendars'||calendarArchiveRoute)){
  const version=runtime.leadAccessVersion();
  const calendarVersion=runtime.calendarAccessVersion?.();
  let id;
  if(calendarArchiveRoute?.[1]){
   try{id=decodeURIComponent(calendarArchiveRoute[1]);}catch{throw new RequestError(400,'Informe um compromisso válido.');}
  }
  const values=await runtime.readCalendarArchive(calendarArchiveRoute?(id?{id}:query):null,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  },{includeIcsUid:Boolean(calendarExportRoute)});
  await currentMember();
  runtime.assertLeadAccessVersion(version);
  runtime.assertCalendarAccessVersion?.(calendarVersion);
  if(!calendarArchiveRoute)return respond({calendars:values,archiveOnly:true});
  if(!id)return respond({events:values,archiveOnly:!runtime.mutateCalendarEvent});
  if(!values.length)unavailable();
  if(calendarExportRoute)return calendarFile(response,[values[0]],{filename:'compromisso.ics',maximumBytes:128*1024,requirePortableUids:true});
  return respond({event:values[0],archiveOnly:!runtime.mutateCalendarEvent});
 }
 const nativeEventRoute=match(path,'/api/calendar-events(?:/'+uuid+')?');
 if(runtime.mutateCalendarEvent&&nativeEventRoute){
  const id=nativeEventRoute[1]??null,creating=!id&&method==='POST';
  if(creating||id&&['PUT','PATCH','DELETE'].includes(method)){
   const input=await read();
   const commandId=request.headers['idempotency-key']??(creating?input.requestId:undefined);
   const leadVersion=runtime.leadAccessVersion();
   const event=await runtime.mutateCalendarEvent({id,input,commandId,cancel:method==='DELETE'},async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   runtime.publishUpdate();
   await currentMember();
   runtime.assertLeadAccessVersion(leadVersion);
   return respond({event},creating?201:200);
  }
 }
 if(path==='/api/calendars'){
  if(method==='GET')return respond({calendars:ops.calendars(actor).filter(value=>canReadCalendar(user,value)).map(value=>safeCalendar(user,value))});
  if(method==='POST'){const input=await read();if(input.connector||input.provider&&input.provider!=='local')requireCapability(user,'integrations.manage');return respond({calendar:safeCalendar(user,ops.createCalendar(input,actor))},201);}
 }
 found=match(path,'/api/calendars/'+uuid+'(?:/(sync|import|export|availability))?');
 if(found){const id=found[1],action=found[2];calendar(id,['PATCH','PUT','DELETE'].includes(method)||['sync','import'].includes(action));
  if(!action&&['PATCH','PUT'].includes(method)){const input=await read();if(input.connector||input.provider&&input.provider!=='local')requireCapability(user,'integrations.manage');return respond({calendar:safeCalendar(user,ops.updateCalendar(id,input,actor))});}
  if(!action&&method==='DELETE')return respond({calendar:safeCalendar(user,ops.removeCalendar(id,actor))});
  if(action==='sync'&&method==='POST'){const result=await ops.syncCalendar(id,actor);return respond({...result,...(result.calendar&&{calendar:safeCalendar(user,result.calendar)}),...(result.events&&{events:result.events.filter(value=>linked(value)&&canReadCalendar(user,ops.calendar(value.calendarId)))})});}
  if(action==='import'&&method==='POST'){const input=await read(2*1024*1024);const result=ops.importIcs(id,input.content,actor);return respond({...result,events:result.events.filter(linked)});}
  if(action==='export'&&method==='GET'){
   if(ops.events({calendarId:id},actor).some(value=>!linked(value)))throw new RequestError(403,'A agenda contém compromissos fora do seu acesso.');
   response.writeHead(200,{'Content-Type':'text/calendar; charset=utf-8','Content-Disposition':'attachment; filename="agenda.ics"'});response.end(ops.exportIcs(id,query,actor));return true;
  }
  if(action==='availability'&&method==='GET'){const result=ops.availability(id,query);return respond({...result,conflicts:result.conflicts.map(value=>linked(value)?value:{start:value.start,end:value.end,title:'Ocupado'})});}
 }
 if(path==='/api/calendar-events'){
  if(method==='GET'){if(query.leadId)lead(query.leadId);return respond({events:ops.events(query,actor).filter(value=>linked(value)&&canReadCalendar(user,ops.calendar(value.calendarId)))});}
  if(method==='POST'){const input=await read();calendar(input.calendarId,true);if(input.leadId)lead(input.leadId);const result=await ops.createEvent(input,actor);if(!linked(result))unavailable();return respond({event:result},201);}
 }
 found=match(path,'/api/calendar-events/'+uuid);
 if(found){const value=event(found[1],method!=='GET');if(method==='GET')return respond({event:value});if(['PUT','PATCH'].includes(method)){const input=await read();if(input.calendarId)calendar(input.calendarId,true);if(input.leadId)lead(input.leadId);return respond({event:await ops.updateEvent(value.id,input,actor)});}if(method==='DELETE')return respond({event:await ops.cancelEvent(value.id,actor)});}

 if(path==='/api/meeting-settings'){
  if(method==='GET')return respond(meetingSettings(runtime,user,port));
  if(method==='PUT'){const input=await read();if(!['auto','openai','gemini'].includes(input.transcriptionProvider))throw new RequestError(400,'Escolha OpenAI, Gemini ou automático.');runtime.updateSettings({transcriptionProvider:input.transcriptionProvider});return respond(meetingSettings(runtime,user,port));}
 }
 if(path==='/api/meeting-settings/rotate'&&method==='POST'){ops.rotateWebhookToken();return respond(meetingSettings(runtime,user,port));}
 found=match(path,'/api/meetings/'+uuid+'/(sessions|transcribe|transcripts)');
 if(found&&method==='POST'){
  const value=event(found[1]),input=await read(found[2]==='transcribe'?16*1024*1024:256*1024);
  if(found[2]==='sessions')return respond({transcript:ops.beginTranscriptSession(value.id,actor,input)},201);
  if(found[2]==='transcripts'){
   const session=ops.beginTranscriptSession(value.id,actor,{title:input.title||'Registro da reunião',requestId:input.requestId||randomUUID(),provider:input.provider||'manual'});ops.addTranscriptChunk(session.id,{sequence:0,text:input.text,provider:input.provider||'manual'});return respond({transcript:ops.finishTranscriptSession(session.id,{status:'complete'})},201);
  }
  if(input.sessionId){const session=ops.transcriptSession(input.sessionId);if(session.eventId!==value.id||session.createdBy!==user.id&&!hasPermission(user,'calendar.view_team'))unavailable();}
  return respond(await runtime.transcriber.transcribe(value.id,input,actor,runtime.settings().transcriptionProvider||'auto'),201);
 }
 const meetingArchiveRoute=match(path,'/api/transcripts(?:/([^/]{1,12288}))?');
 if(runtime.readMeetingArchive&&meetingArchiveRoute&&method==='GET'){
  let id;
  if(meetingArchiveRoute[1]){
   try{id=decodeURIComponent(meetingArchiveRoute[1]);}catch{throw new RequestError(400,'Informe uma transcrição válida.');}
  }
  const version=runtime.leadAccessVersion();
  const input=id?{id,after:query.after}:{eventId:query.eventId,leadId:query.leadId};
  const transcripts=await runtime.readMeetingArchive(input,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(version);
  if(!id)return respond({transcripts,archiveOnly:true});
  if(!transcripts.length)unavailable();
  return respond({transcript:transcripts[0],archiveOnly:true});
 }
 if(path==='/api/transcripts'&&method==='GET'){if(query.leadId)lead(query.leadId);if(query.eventId)event(query.eventId);return respond({transcripts:ops.listTranscripts(query).filter(value=>{try{event(value.eventId);return linked(value);}catch{return false;}})});}
 found=match(path,'/api/transcripts/'+uuid+'(?:/(finish))?');
 if(found){const value=ops.transcript(found[1]);event(value.eventId);if(!linked(value))unavailable();if(!found[2]&&method==='GET')return respond({transcript:value});if(found[2]==='finish'&&method==='POST'){if(value.createdBy!==user.id&&!hasPermission(user,'calendar.view_team'))unavailable();const input=await read();return respond({transcript:ops.finishTranscriptSession(value.id,{status:input.status==='failed'?'failed':'complete'})});}}

 const archivedCompanyFile=match(path,'/api/company-files/([^/]{1,12288})/download');
 if(runtime.readCompanyArchive&&method==='GET'&&(path==='/api/company-profile'||path==='/api/company-files'||archivedCompanyFile)){
  const materialsVersion=runtime.companyMaterialsVersion?.();
  const requireViewer=async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  };
  if(!archivedCompanyFile){
   const data=await runtime.readCompanyArchive({includeProfile:path==='/api/company-profile'},requireViewer);
   await currentMember();
   runtime.assertCompanyMaterialsVersion?.(materialsVersion);
   return respond(data);
  }
  let id;
  try{id=decodeURIComponent(archivedCompanyFile[1]);}catch{throw new RequestError(400,'Informe um arquivo válido.');}
  const file=await runtime.readCompanyArchiveFile(id,requireViewer);
  const clear=()=>file.bytes.fill(0);
  let sent=false;
  try{
   await currentMember();
   runtime.assertCompanyMaterialsVersion?.(materialsVersion);
   if(response.destroyed||response.writableEnded)return true;
   response.setHeader('Cache-Control','private, no-store');
   response.once('finish',clear);
   response.once('close',clear);
   writeDownload(response,file,{inline:params.get('inline')==='1'});
   sent=true;
   return true;
  }finally{if(!sent)clear();}
 }
 const companyMaterialRoute=match(path,'/api/company-files/([^/]{1,12288})');
 if(runtime.uploadCompanyMaterial&&((path==='/api/company-files'&&method==='POST')||(companyMaterialRoute&&method==='DELETE'))){
  const requireEditor=async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  };
  const commandId=request.headers['idempotency-key'];
  if(typeof commandId!=='string'||!new RegExp('^'+uuid+'$').test(commandId)){
   throw new RequestError(400,'Informe uma chave de operação válida.');
  }
  if(method==='DELETE'){
   let id;
   try{id=decodeURIComponent(companyMaterialRoute[1]);}catch{throw new RequestError(400,'Informe um arquivo válido.');}
   if(!id||id.length>1024||id.includes('\0')||!id.isWellFormed())throw new RequestError(400,'Informe um arquivo válido.');
   const result=await runtime.deleteCompanyMaterial(id,commandId,requireEditor);
   runtime.publishUpdate();
   await currentMember();
   return respond(result);
  }
  await requireEditor();
  const input=await read(12*1024*1024);
  const upload=await prepareCompanyFile(input);
  try{
   const result=await runtime.uploadCompanyMaterial(upload,commandId,input.profileVersion,requireEditor);
   runtime.publishUpdate();
   await currentMember();
   return respond(result,201);
  }finally{upload.bytes.fill(0);}
 }
 if(runtime.saveCompanyProfile&&path==='/api/company-profile'&&method==='PUT'){
  const input=await read(256*1024);
  const profile=await runtime.saveCompanyProfile(input,request.headers['idempotency-key'],async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  return respond({profile});
 }
 if(path==='/api/company-profile'){
  if(method==='GET')return respond({profile:ops.getCompany(),files:ops.companyFiles()});
  if(method==='PUT')return respond({profile:ops.updateCompany(await read(256*1024),actor)});
 }
 if(path==='/api/company-files'){
  if(method==='GET')return respond({files:ops.companyFiles()});
  if(method==='POST')return respond({file:await ops.addCompanyFile(await read(12*1024*1024),actor),profile:ops.getCompany()},201);
 }
 found=match(path,'/api/company-files/'+uuid+'(?:/(download))?');
 if(found){if(found[2]==='download'&&method==='GET'){writeDownload(response,ops.companyFile(found[1]),{inline:params.get('inline')==='1'});return true;}if(!found[2]&&method==='DELETE')return respond(ops.removeCompanyFile(found[1],actor));}
 throw new RequestError(404,'Operação não encontrada.');
}
