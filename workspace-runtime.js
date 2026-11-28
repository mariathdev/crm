import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { openCrm } from './crm.js';
import { createAiPlatform,extractKnowledge } from './ai-platform.js';
import { createOperations } from './operations.js';
import { createEmailService } from './email-service.js';
import { createMeetingTranscriber } from './meeting-transcriber.js';
import { createAdsConversions } from './ads-conversions.js';
import { createIntegrationOAuth } from './integration-oauth.js';
import { createWorkflowTestSessions } from './workflow-test-sessions.js';
import { createCalendarActionExecutor } from './calendar-ai-actions.js';
import { createWorkflowEngine } from './workflow.js';
import { createWhatsAppPool } from './whatsapp-pool.js';
import { createAnalytics } from './analytics.js';
import { createMailer } from './mailer.js';
import { createAiActions } from './ai-actions.js';
import { createAiResponseQueue, DEFAULT_HANDOFF_MESSAGE, responseDelay } from './ai-response-queue.js';
import { RequestError, requiredText, uploadedAttachment } from './server-utils.js';
import { canAccessLead, hasPermission } from './permissions.js';

/** Every company owns its databases, queues, subscriptions, credentials and WhatsApp sessions. */
export function createWorkspaceRuntime({ workspaceId, directory, auth, port, whatsappEnabled = true, createChannel, aiOptions = {}, adsOptions = {}, oauthOptions = {}, appRegistry, now = Date.now } = {}) {
 mkdirSync(directory,{recursive:true,mode:0o700});
 const incomingQueues=new Map(),sending=new Set(),subscribers=new Set();
 let aiQueue,runtimeClosed=false;
 let pendingUpdate;
 function publishUpdate(){
  if(runtimeClosed||pendingUpdate)return;
  pendingUpdate=setTimeout(()=>{
   pendingUpdate=undefined;
   for(const response of subscribers){
    if(response.crmSessionCurrent&&!response.crmSessionCurrent())response.end();
    else if(response.writableNeedDrain)response.destroy();
    else response.write('event: inbox\ndata: updated\n\n');
   }
  },100);
 }
 const crm=openCrm(resolve(directory,'inbox.sqlite'),{externalAutomations:true,onInbound:event=>{
  if(runtimeClosed)return;
  aiQueue?.invalidate(event.leadId,event.account);
  if(workflows.observeInbound?.(event)){aiQueue?.cancel(event.leadId,event.account);return;}
  const queueKey=event.leadId+':'+event.account,previous=incomingQueues.get(queueKey)||Promise.resolve();
  const work=previous.catch(()=>{}).then(()=>handleIncoming(event));incomingQueues.set(queueKey,work);
  void work.catch(()=>console.error('Falha ao processar uma automação de entrada.')).finally(()=>{if(incomingQueues.get(queueKey)===work)incomingQueues.delete(queueKey);});
 }});
 let integrationOAuth;
 const operations=createOperations({directory,workspaceId,crm,team:()=>team(),now,onUpdate:publishUpdate,extractKnowledge,nativeCalendarAdapter:config=>integrationOAuth.nativeCalendarAdapter(config)});
 const emailService=createEmailService({directory,workspaceId,crm,now,onUpdate:publishUpdate,nativeAdapter:config=>integrationOAuth.nativeEmailAdapter(config)});
 const adsConversions=createAdsConversions({directory,workspaceId,crm,now,transport:adsOptions.transport,onUpdate:publishUpdate});
 integrationOAuth=createIntegrationOAuth({directory,workspaceId,appRegistry,emailService,operations,adsConversions,transport:oauthOptions.transport,now,onUpdate:publishUpdate,ownerActive:id=>team().some(member=>member.id===id&&member.active!==false)});
 const aiActions=createAiActions({directory,workspaceId,nativeExecutor:createCalendarActionExecutor({operations,crm,team:()=>team(),now})});
 const aiPlatform=createAiPlatform({directory,allowEnvironmentCredentials:workspaceId==='default',...aiOptions,actionRegistry:aiActions,companyContext:()=>operations.companyContext(),attachmentCatalog:()=>allowedAiAttachments()});
 const transcriber=createMeetingTranscriber({directory,platform:aiPlatform,operations});
 const mailer=createMailer({directory,workspaceId,localTestPort:Number(process.env.CRM_SMTP_LOCAL_TEST_PORT)});
 let lastLabelAccount='',lastCampaignAccount='';
 const pool=createWhatsAppPool({directory,enabled:whatsappEnabled,...(createChannel&&{createChannel}),
  wantsMedia:()=>aiPlatform.listAgents().some(agent=>agent.enabled),
  onSync(events,account,channelId){crm.sync(events.map(event=>({...event,account,channelId,senderKind:event.direction==='out'?'external':undefined})));publishUpdate();},
  onNativeLabel(account,change,channelId){lastLabelAccount=account;if(change.kind==='edit')crm.editNativeLabel(account,change);else crm.associateNativeLabel(account,{...change,channelId});publishUpdate();},
  onChange:publishUpdate
 });
 // Backward-compatible status surface: changing the default channel never filters the lead board.
 const whatsapp={
  account:()=>pool.defaultId()?pool.channel(pool.defaultId()).account():undefined,
  status:()=>pool.defaultId()?pool.status(pool.defaultId(),{includeQr:true}):{state:'offline'},
  connect:options=>pool.connect(pool.defaultId(),options),
  changeNativeLabel:(...args)=>pool.resolve({channelId:pool.defaultId()}).changeNativeLabel(...args)
 };
 const settingsPath=resolve(directory,'workspace-settings.json');
 let workspaceSettings=existsSync(settingsPath)?JSON.parse(readFileSync(settingsPath,'utf8')):{webhookBaseUrl:''};
 function persistSettings(){const temp=settingsPath+'.'+randomUUID()+'.tmp';writeFileSync(temp,JSON.stringify(workspaceSettings),{mode:0o600});renameSync(temp,settingsPath);}
 if(!workspaceSettings.captureToken){workspaceSettings.captureToken=randomBytes(32).toString('base64url');persistSettings();}
 function settings(){return {...workspaceSettings,captureToken:undefined};}
 function updateSettings(change){workspaceSettings={...workspaceSettings,...change};persistSettings();return settings();}
 function trafficOf(input={}){const nested=input.traffic||input.attribution||{};const result={...nested};delete result.wa_ad_id;delete result.wa_ad_title;delete result.ctwa_clid;for(const key of ['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','fbclid','gbraid','wbraid','fbc','fbp','referrer','landing_url','landingUrl','eventId','occurredAt'])if(input[key]!==undefined)result[key]=input[key];return result;}
 function incomingContact(payload={},capture=false){
  const channel=payload.channel==='demo'?'demo':payload.channel==='email'?'email':'whatsapp';
  if(channel==='email'&&!capture)throw new RequestError(400,'E-mails entram pela integração IMAP/SMTP. Use a captura de contato para cadastrar apenas os dados do lead.');
  let address=requiredText(payload.address||payload.phone,100);
  if(channel==='whatsapp'&&!address.includes('@'))address=address.replace(/\D/g,'')+'@s.whatsapp.net';
  if(channel==='whatsapp'&&!/^\d{8,18}@(s\.whatsapp\.net|lid)$/.test(address))throw new RequestError(400,'Informe o telefone com código do país.');
  const chosen=payload.channelId?pool.resolve({channelId:payload.channelId,account:payload.account,requireOnline:false}):payload.account?pool.resolve({account:payload.account,requireOnline:false}):null;
  const account=channel==='demo'?'demo':chosen?.account()||chosen?.status({includeQr:false}).account||undefined;
  const values={channel,address,name:payload.name?requiredText(payload.name,100):address.split('@')[0],email:payload.email,channelId:chosen?.id,account,traffic:trafficOf(payload),pipelineId:payload.pipelineId,source:payload.source||(capture?'capture':'webhook'),emailAccountId:payload.emailAccountId};
  if(capture){const lead=crm.captureLead(values);publishUpdate();return {...crm.get(lead.id),account};}
  const body=typeof payload.body==='string'&&payload.body.trim()?payload.body.slice(0,4000):'Contato recebido por integração';
  const lead=crm.receive({...values,body,externalId:'webhook:'+(payload.eventId||randomUUID()),suppressAutomation:true});publishUpdate();
  // A webhook may select the workspace default explicitly, but an invalid supplied number never falls through.
  const selectedAccount=account||(channel==='demo'?'demo':whatsapp.account());
  return {...lead,account:selectedAccount};
 }
 function deliveryFor(lead,{channelId,account,expectedAccount}={}){
  if(!['whatsapp','demo'].includes(lead.channel))throw new RequestError(409,'Use a seção de e-mails do lead para responder por e-mail.');
  if(lead.channel==='demo')return {channelId:channelId||'demo',account:'demo',adapter:null};
  let selectedId=channelId;
  const requestedAccount=account||expectedAccount;
  if(!selectedId&&!requestedAccount){const used=crm.getLeadChannels?.(lead.id)||[];selectedId=used.find(item=>item.channelId)?.channelId||pool.defaultId();}
  const adapter=pool.resolve({channelId:selectedId,account:requestedAccount,requireOnline:true});
  return {channelId:adapter.id,account:adapter.account(),adapter};
 }
 function readyForSend(lead,selection={}){try{deliveryFor(lead,selection);return true;}catch{return false;}}
 async function sendToLead(lead,{body,audio_id,media,menu,...selection}){
  const delivery=deliveryFor(lead,selection);
  if(lead.channel==='demo')return randomUUID();
  const attachment=media||(audio_id&&crm.attachment(audio_id));if(audio_id&&!attachment)throw new Error('Anexo indisponível.');
  const address=crm.getLeadAddress(lead.id,delivery.channelId);
  if(!address)throw new RequestError(409,'O telefone deste contato ainda não está disponível neste número. Use o canal de origem ou aguarde a sincronização.');
  return delivery.adapter.send(address,body,attachment,menu);
 }
 function historyBeforeInputs(leadId,account,bodies=[]){
  const history=crm.aiHistory(leadId,account),pending=[...bodies];
  while(history.length&&pending.length){const last=history.at(-1),incoming=String(pending.at(-1)||'');if(last.role!=='user'||last.text!==incoming)break;history.pop();pending.pop();}
  return history;
 }
 function allowedAiAttachments(){return crm.quickReplies().filter(item=>item.attachment&&item.attachment.kind!=='audio');}
 const workflows=createWorkflowEngine({directory,now,getAgentConfig:id=>aiPlatform.getAgent(id),onAiWarning:(leadId,account,message)=>aiQueue?.warning(leadId,account,message),getLead:id=>crm.get(id),account:()=>whatsapp.account()||(whatsappEnabled?'':'demo'),
  canUseAccount:(account,lead)=>lead?.channel==='demo'?account==='demo':Boolean(pool.findByAccount(account)),
  canSend:(lead,account)=>readyForSend(lead,{account})&&!sending.has(lead.id),
  isOptedOut:id=>crm.optedOut(id),resolveQuick:id=>crm.quickReply(id),
  addTag:(id,label)=>crm.label(id,'add',label),removeTag:(id,label)=>crm.label(id,'remove',label),
  moveStage:(id,stageId,pipelineId)=>{const current=crm.get(id);if(pipelineId){crm.moveLeadPipeline(id,pipelineId,stageId,{senderKind:'automation'});return;}if(!crm.pipeline(current?.pipeline_id||'default').some(([key])=>key===stageId))throw new RequestError(400,'Etapa do funil indisponível.');crm.move(id,stageId,{senderKind:'automation'});},
  setHandoff:(id,active)=>crm.handoff(id,active,{senderKind:'automation'}),send:sendWorkflowMessage,
  aiReply:async({agentId,lead,incoming,account,bodies=[incoming],mediaIds=[],executionContext={}})=>{
   const agent=aiPlatform.getAgent(agentId),approved=allowedAiAttachments().filter(item=>agent.attachmentIds?.includes(item.id));
   const channelId=lead.channel==='demo'?'demo':pool.findByAccount(account)?.id;
   const isCurrent=()=>{if(runtimeClosed||executionContext.isCurrent?.()===false)return false;const current=crm.get(lead.id);return Boolean(current&&!current.handoff&&!crm.optedOut(lead.id)&&aiPlatform.listAgents().some(item=>item.id===agentId&&item.enabled));};
   const result=await aiPlatform.respond({agentId,history:historyBeforeInputs(lead.id,account||'demo',bodies),incoming:incoming||'',mediaList:mediaIds.map(id=>crm.attachment(id)).filter(Boolean),attachments:approved.map(item=>({id:item.id,title:item.title,kind:item.attachment.kind})),executionContext:{...executionContext,leadId:lead.id,lead:{id:lead.id,name:lead.name,address:lead.address,email:lead.email||''},account,channelId,isCurrent}});
   return {...result,handoffMessage:agent.handoffMessage||DEFAULT_HANDOFF_MESSAGE,audio_id:approved.find(item=>item.id===result.attachmentId)?.audio_id||null};
  },resolveIncoming:payload=>incomingContact(payload),onUpdate:publishUpdate
 });
 for(const {account,config}of crm.configs()){aiPlatform.migrateLegacy(config.ai||{},account);workflows.migrateLegacy(config,account);}crm.retireLegacyAutomation();
 const workflowTests=createWorkflowTestSessions({directory,workspaceId,workflows,aiPlatform,crm,now,isActorAllowed:(actor,{hasAi,mode})=>{const member=team().find(value=>value.id===(actor.id||actor.userId));return Boolean(member&&member.active!==false&&hasPermission(member,'automations.manage')&&(!hasAi||mode!=='real'||hasPermission(member,'ai.manage')));}});
 const team=()=>{const result=auth.team(workspaceId),members=Array.isArray(result)?result:result.members||result.users||[];return members.map(member=>({...member,active:member.active!==false&&(!auth.isMember||auth.isMember(workspaceId,member.id))}));};
 const analytics=createAnalytics({crm,team,channels:()=>pool.listChannels()});
 async function sendWorkflowMessage(lead,outgoing){
  const selection={channelId:outgoing.channelId,account:outgoing.account||outgoing.expectedAccount};
  const delivery=deliveryFor(lead,selection),current=crm.get(lead.id);
  if(sending.has(lead.id))throw Object.assign(new Error('A conversa está ocupada.'),{code:'CHANNEL_BUSY'});
  if(!current||current.handoff&&!(outgoing.workflowRunId&&outgoing.workflowNodeId&&workflows.hasHandoffContinuation(lead.id,selection.account,outgoing.workflowRunId,outgoing.workflowNodeId))||crm.optedOut(lead.id))throw Object.assign(new Error('Automação interrompida nesta conversa.'),{code:'AUTOMATION_STOPPED'});
  sending.add(lead.id);
  try{const externalId=await sendToLead(current,{...outgoing,channelId:delivery.channelId,account:delivery.account});
   crm.recordOutbound(crm.canonicalId(current),externalId,outgoing.body||'',false,outgoing.audio_id,delivery.account,{channelId:delivery.channelId,senderKind:outgoing.senderKind||'automation'});publishUpdate();return externalId;
  }finally{sending.delete(lead.id);}
 }
 async function transferToHuman(lead,{account,channelId,message,isCurrent=()=>true,reason}={}){
  const latest=crm.get(lead.id);if(!latest||latest.handoff||crm.optedOut(lead.id)||!isCurrent())return;
  if(reason)aiQueue.warning(lead.id,account,reason);
  try{await sendWorkflowMessage(latest,{body:message||DEFAULT_HANDOFF_MESSAGE,account,channelId,senderKind:'ai'});}
  catch{aiQueue.warning(lead.id,account,'O atendimento foi transferido, mas o WhatsApp não confirmou o aviso ao cliente. Confira a conversa antes de reenviar.');}
  // Once notice delivery starts, finish the announced transfer even if another input arrives meanwhile.
  const current=crm.get(lead.id);if(current&&!current.handoff)crm.handoff(lead.id,true,{senderKind:'ai'});
  aiQueue.cancel(lead.id);workflows.cancelLead(lead.id);publishUpdate();
 }
 aiQueue=createAiResponseQueue({directory,now,onUpdate:publishUpdate,process:async(job,claimed)=>{
  const lead=crm.get(job.leadId),agent=aiPlatform.defaultAgent();
  if(!lead||lead.handoff||crm.optedOut(lead.id)||!agent||agent.id!==job.agentId||workflows.hasActiveLead?.(lead.id,job.account))return;
  if(!readyForSend(lead,{account:job.account,channelId:job.channelId})||sending.has(lead.id))return false;
  const isCurrent=()=>{if(runtimeClosed||!claimed())return false;const current=crm.get(lead.id);return Boolean(current&&!current.handoff&&!crm.optedOut(lead.id)&&aiPlatform.defaultAgent()?.id===agent.id&&!workflows.hasActiveLead?.(lead.id,job.account));};
  if(job.mediaUnavailable){await transferToHuman(lead,{account:job.account,channelId:job.channelId,message:agent.handoffMessage,isCurrent,reason:'A IA não pôde analisar um arquivo recebido e encaminhou o atendimento à equipe.'});return;}
  const approved=allowedAiAttachments().filter(item=>agent.attachmentIds?.includes(item.id));
  let result=job.result;
  try{if(!result)result=await aiPlatform.respond({agentId:agent.id,history:historyBeforeInputs(lead.id,job.account,job.bodies),incoming:job.incoming,mediaList:job.mediaIds.map(id=>crm.attachment(id)).filter(Boolean),attachments:approved.map(item=>({id:item.id,title:item.title,kind:item.attachment.kind})),executionContext:{leadId:lead.id,lead:{id:lead.id,name:lead.name,address:lead.address,email:lead.email||''},account:job.account,channelId:job.channelId,turnId:job.turnId,confirmationText:job.confirmationText,isCurrent}});}
  catch(error){if(error.code==='AI_TURN_STALE'||!isCurrent())return;await transferToHuman(lead,{account:job.account,channelId:job.channelId,message:agent.handoffMessage,isCurrent,reason:'O agente ficou indisponível e encaminhou o atendimento à equipe.'});return;}
  if(!isCurrent())return;
  aiQueue.rememberResult(job,result);
  if(result.handoff){await transferToHuman(lead,{account:job.account,channelId:job.channelId,message:result.handoffMessage||agent.handoffMessage,isCurrent,reason:result.operatorWarning});return;}
  if(!readyForSend(lead,{account:job.account,channelId:job.channelId})||sending.has(lead.id))return false;
  const attachment=approved.find(item=>item.id===result.attachmentId);
  try{if(result.reply||attachment)await sendWorkflowMessage(lead,{body:result.reply||'',audio_id:attachment?.audio_id,account:job.account,channelId:job.channelId,senderKind:'ai'});}
  catch{if(isCurrent())await transferToHuman(lead,{account:job.account,channelId:job.channelId,message:agent.handoffMessage,isCurrent,reason:'A resposta da IA ficou sem confirmação de envio. O atendimento foi encaminhado para revisão humana; não houve reenvio automático da resposta.'});}
 },onInterrupted:async(job,isCurrent)=>{
  const lead=crm.get(job.leadId);if(!lead||lead.handoff||crm.optedOut(lead.id))return;
  let message;try{message=aiPlatform.getAgent(job.agentId).handoffMessage;}catch{}
  await transferToHuman(lead,{account:job.account,channelId:job.channelId,message,isCurrent,reason:'Uma resposta da IA foi interrompida durante a execução. O atendimento foi transferido para evitar repetir mensagens ou ações externas.'});
 }});
 async function handleIncoming(event){
  const lead=crm.get(event.leadId);if(!lead)return;
  if(lead.channel==='whatsapp'&&(!event.account||!pool.findByAccount(event.account)))return;
  if(lead.handoff&&!workflows.hasHandoffContinuation(lead.id,event.account)||crm.optedOut(lead.id)){workflows.cancelLead(lead.id);aiQueue.cancel(lead.id);return;}
  const handled=await workflows.inbound(event);if(handled?.handled||workflows.hasActiveLead?.(lead.id,event.account)){aiQueue.cancel(lead.id,event.account);return;}
  if(crm.get(lead.id)?.handoff)return;
  const agent=aiPlatform.defaultAgent();if(!agent)return;
  aiQueue.enqueue({...event,agentId:agent.id,delaySeconds:responseDelay(agent)});
  if(responseDelay(agent)===0)void aiQueue.tick();
  publishUpdate();
 }
 function webhookDetails(id){const info=workflows.webhookInfo(id);const path=workspaceId==='default'?info.urlPath:info.urlPath.replace('/webhooks/','/webhooks/'+workspaceId+'/');const base=workspaceSettings.webhookBaseUrl||`http://127.0.0.1:${port}`;return {...info,path,url:base+path,localOnly:!workspaceSettings.webhookBaseUrl};}
 function trackingDetails(){const base=workspaceSettings.webhookBaseUrl||`http://127.0.0.1:${port}`;return {url:base+'/capture/'+workspaceId+'/'+workspaceSettings.captureToken,localOnly:!workspaceSettings.webhookBaseUrl,method:'POST',publicBaseUrl:workspaceSettings.webhookBaseUrl||'',example:{phone:'5511999999999',name:'Novo lead',email:'cliente@exemplo.com',utm_source:'google',utm_medium:'cpc',utm_campaign:'campanha',utm_content:'anuncio-a',utm_term:'busca',landing_url:'https://seusite.com/contato?utm_source=google',referrer:'https://google.com',eventId:'id-unico-do-formulario'}};}
 function rotateCapture(){workspaceSettings.captureToken=randomBytes(32).toString('base64url');persistSettings();return trackingDetails();}
 let runningSchedule=false;
 async function dispatchScheduled(){
  if (runningSchedule) return;
  runningSchedule = true;
  try {
   const accounts = ['demo', ...pool.listChannels().filter(item => item.state === 'online').map(item => item.currentAccount)];
   for (const account of new Set(accounts)) {
    const job = crm.nextSchedule(new Date(now()).toISOString(), account);
    if (!job) continue;
    const lead = crm.get(job.lead_id);
    const selection = { channelId: job.channel_id, account: job.account };
    if (!lead || sending.has(lead.id) || !readyForSend(lead, selection)) continue;
    let actor;
    if (job.is_manual) {
     actor = job.sender_user_id && auth.workspaceUser(workspaceId, job.sender_user_id);
     const reason = !job.sender_user_id ? 'actor_missing' : !actor ? 'membership_inactive'
       : !hasPermission(actor, 'inbox.reply') ? 'reply_denied' : !canAccessLead(actor, lead) ? 'lead_out_of_scope' : null;
     if (reason) {
      if (crm.blockSchedule(job.id, reason)) publishUpdate();
      continue;
     }
    }
    if (!crm.claimSchedule(job.id).changes) continue;
    sending.add(lead.id);
    publishUpdate();
    try {
     const delivery = deliveryFor(lead, selection);
     const outgoing = { ...job, channel_id: delivery.channelId, channelId: delivery.channelId, menu: crm.listForJob(job) };
     const id = await sendToLead(lead, outgoing);
     crm.finishSchedule(outgoing, id, now(), actor);
    } catch {
     crm.flagUncertain(job.id);
     console.error('Agendamento sem confirmação.');
    } finally {
     sending.delete(lead.id);
     publishUpdate();
    }
   }
  } finally { runningSchedule = false; }
 }
async function messagePayload(data) {
  if (data.upload && data.quickId !== undefined) throw new RequestError(400, 'Escolha um anexo por mensagem.');
  const saved = Number.isSafeInteger(data.quickId) && crm.quickReply(data.quickId);
  if (data.quickId !== undefined && !saved?.audio_id) throw new RequestError(400, 'Selecione uma mensagem salva com anexo.');
  const media = data.upload ? await uploadedAttachment(data.upload) : saved ? crm.attachment(saved.audio_id) : null;
  if (!media) return { body: requiredText(data.body, 4000), audio_id: null };
  const caption = data.body ?? saved?.body ?? '';
  if (typeof caption !== 'string' || caption.trim().length > 4000) throw new RequestError(400, 'Use até 4000 caracteres na legenda.');
  return {
    body: media.kind === 'audio' ? '[Áudio] ' + (saved?.title ?? media.name) : caption.trim(),
    audio_id: saved ? saved.audio_id : media,
    media
  };
}

function savedContent(input) {
  if (input?.quickId !== undefined) {
    const saved = Number.isSafeInteger(input.quickId) && crm.quickReply(input.quickId);
    if (!saved) throw new RequestError(400, 'Selecione uma mensagem salva válida.');
    return { body: saved.body, audio_id: saved.audio_id };
  }
  return { body: requiredText(input?.body, 4000), audio_id: null };
}

function checkedGraph(graph, previous) {
  if (!graph || !['first', 'keyword'].includes(graph.trigger) || !Array.isArray(graph.nodes)
      || graph.nodes.length < 1 || graph.nodes.length > 25) {
    throw new RequestError(400, 'Configure um gatilho e de 1 a 25 blocos.');
  }
  const matchWord = value => requiredText(value, 100).normalize('NFKC').toLocaleLowerCase('pt-BR');
  const nodes = graph.nodes.map(node => {
    if (!node || typeof node !== 'object') throw new RequestError(400, 'Configure os blocos do fluxo.');
    const options = node.options ?? [];
    if (!Array.isArray(options) || options.length > 10) throw new RequestError(400, 'Use até 10 opções por bloco.');
    const format = node.format ?? 'keywords';
    if (!['keywords', 'numbered', 'list'].includes(format)) throw new RequestError(400, 'Formato de resposta inválido.');
    const menu = format !== 'keywords';
    if (menu && (options.length === 0 || node.quickId !== undefined)) {
      throw new RequestError(400, 'Configure a pergunta em texto e pelo menos uma opção no menu.');
    }
    const branches = options.map((option, index) => {
      const label = requiredText(option?.word, menu ? 24 : 100);
      const word = matchWord(label);
      if (menu && (word === '*' || /[\r\n]/.test(label) || (/^\d+$/.test(word) && word !== String(index + 1)))) {
        throw new RequestError(400, 'Use um título descritivo ou o número correspondente à opção.');
      }
      return { word, ...(menu && { label }), next: option?.next || null };
    });
    if (new Set(branches.map(branch => branch.word)).size !== branches.length) throw new RequestError(400, 'Use palavras diferentes em cada opção.');
    const retained = node.quickId && !crm.quickReply(node.quickId)
      && previous?.nodes.find(item => item.id === node.id && item.quickId === node.quickId);
    return {
      format,
      id: requiredText(node.id, 64), title: requiredText(node.title, 64),
      x: Math.max(0, Math.min(1150, Number(node.x) || 0)), y: Math.max(0, Math.min(1250, Number(node.y) || 0)),
      ...(menu ? { body: requiredText(node.body, 1024), audio_id: null }
        : retained ? { body: retained.body, audio_id: retained.audio_id } : savedContent(node)), quickId: node.quickId,
      next: branches.length ? null : node.next || null, options: branches
    };
  });
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (byId.size !== nodes.length || !byId.has(graph.start)) throw new RequestError(400, 'Selecione o primeiro bloco.');
  const visiting = new Set();
  const done = new Set();
  function check(id) {
    if (id === null || done.has(id)) return;
    if (!byId.has(id) || visiting.has(id)) throw new RequestError(400, 'Corrija conexões inexistentes ou em círculo.');
    visiting.add(id);
    const node = byId.get(id);
    check(node.next);
    node.options.forEach(option => check(option.next));
    visiting.delete(id);
    done.add(id);
  }
  check(graph.start);
  if (done.size !== nodes.length) throw new RequestError(400, 'Conecte todos os blocos ao caminho iniciado pelo gatilho.');
  return { trigger: graph.trigger, keyword: graph.trigger === 'keyword' ? matchWord(graph.keyword) : '', start: graph.start, nodes };
}

 function checkedAi(input){const provider=aiPlatform.providers().find(item=>item.id===input?.provider);if(!provider)throw new RequestError(400,'Escolha um provedor válido.');return {...input,provider:provider.id,enabled:input.enabled===true,instructions:typeof input.instructions==='string'?input.instructions.slice(0,4000):'',attachmentIds:Array.isArray(input.attachmentIds)?input.attachmentIds.slice(0,30):[]};}
 crm.recoverSchedules();
 return {platformAppsCentralized:Boolean(appRegistry),canManagePlatformApps:user=>Boolean(auth.isPlatformAdmin?.(user.id)),workspaceId,directory,crm,aiPlatform,aiActions,operations,emailService,adsConversions,integrationOAuth,workflowTests,transcriber,mailer,pool,whatsapp,workflows,analytics,subscribers,sending,team,publishUpdate,settings,updateSettings,settingsPath,webhookDetails,trackingDetails,rotateCapture,incomingContact,trafficOf,
  get captureToken(){return workspaceSettings.captureToken;},
  get lastLabelAccount(){return lastLabelAccount;},set lastLabelAccount(value){lastLabelAccount=value;},get lastCampaignAccount(){return lastCampaignAccount;},set lastCampaignAccount(value){lastCampaignAccount=value;},
  deliveryFor,readyForSend,sendToLead,aiStateForLead:id=>aiQueue.stateForLead(id),messagePayload,savedContent,checkedGraph,checkedAi,
  async serviceTick(){await integrationOAuth.refreshDue();await Promise.allSettled([emailService.syncAllDue(),operations.syncAllDue(),adsConversions.processDue()]);},
  async tick(){operations.checkDue();adsConversions.scan();workflowTests.prune();await dispatchScheduled();await Promise.all([workflows.tick(),aiQueue.tick()]);},restore:()=>pool.restore(),
  async close(){runtimeClosed=true;if(pendingUpdate)clearTimeout(pendingUpdate);for(const response of subscribers)response.end();await workflowTests.close();aiQueue.close();workflows.close();await pool.close();await adsConversions.close();integrationOAuth.close();aiPlatform.close();aiActions.close();mailer.close();transcriber.close();emailService.close();operations.close();crm.close?.();}
 };
}
