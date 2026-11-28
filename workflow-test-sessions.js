import { randomUUID } from 'node:crypto';
import { mkdirSync,readdirSync,statSync,rmSync } from 'node:fs';
import { join } from 'node:path';
import { createWorkflowEngine,validateGraph,WorkflowError } from './workflow.js';

const copy=value=>JSON.parse(JSON.stringify(value));
const text=(value,max=4000)=>typeof value==='string'?value.trim().slice(0,max):'';
const missing=()=>{throw new WorkflowError(404,'Sessão de teste indisponível para este usuário.');};
const terminal=new Set(['completed','handed_off','cancelled','failed','uncertain']);

/** Each test executes the production engine against a private lead and captured transports. */
export function createWorkflowTestSessions({directory,workspaceId='default',workflows,aiPlatform,crm,now=Date.now,onUpdate=()=>{},isActorAllowed=()=>true,sessionTtlMs=2*60*60*1000}={}){
  if(!directory||!workflows)throw new Error('Workflow test sessions require a workspace and workflow catalog.');
  const base=join(directory,'workflow-tests');mkdirSync(base,{recursive:true,mode:0o700});
  const sessions=new Map();let closed=false;
  const owner=actor=>actor?.id||actor?.userId;
  function notify(){if(!closed)onUpdate();}
  function dispose(session){if(session.cleaned)return;session.cleaned=true;session.engine?.close();rmSync(session.directory,{recursive:true,force:true});}
  function finish(session){session.closed=true;session.engine?.cancelLead(1);sessions.delete(session.id);if(!session.job)dispose(session);else void session.job.catch(()=>{}).finally(()=>dispose(session));}
  function syncClock(session){session.clock=Math.max(session.clock,now()+session.offset);}
  function prune({runDue=true}={}){
    if(closed)return;
    for(const session of sessions.values()){
      if(session.expiresAt<=now()||!isActorAllowed({id:session.owner},{hasAi:session.hasAi,mode:session.mode})){finish(session);continue;}
      syncClock(session);
      const run=session.flow&&session.engine.runs(session.flow.id)[0];
      if(runDue&&!session.job&&run?.status==='waiting_delay'&&Date.parse(run.dueAt)<=session.clock)void perform(session,()=>session.engine.tick()).catch(()=>{if(!session.closed)append(session,{direction:'system',kind:'warning',body:'O teste não pôde concluir a etapa. Revise o estado e inicie outra sessão se necessário.'});});
    }
    for(const entry of readdirSync(base,{withFileTypes:true}))if(entry.isDirectory()&&/^[a-f0-9-]{36}$/.test(entry.name)&&!sessions.has(entry.name)){
      const path=join(base,entry.name);if(statSync(path).mtimeMs+sessionTtlMs<=now())rmSync(path,{recursive:true,force:true});
    }
  }
  function requireSession(id,actor){if(closed)throw new WorkflowError(503,'O ambiente de testes está encerrado.');prune({runDue:false});const session=sessions.get(String(id));if(!session||session.closed||session.owner!==owner(actor))missing();return session;}
  function snapshot(session){
    const run=session.flow?session.engine.runs(session.flow.id)[0]||null:null;
    const current=run&&session.graph.nodes.find(node=>node.id===run.nodeId);
    return copy({id:session.id,workspaceId,flowId:session.sourceFlowId,hasAi:session.hasAi,mode:session.mode,createdAt:new Date(session.createdAt).toISOString(),expiresAt:new Date(session.expiresAt).toISOString(),clock:new Date(session.clock).toISOString(),clockMode:'wall_time_with_manual_advance',lead:session.lead,run,messages:session.messages,logs:session.engine.logs(session.flow.id).reverse(),actions:session.actions,choices:run?.status==='waiting_input'&&current?.type==='choice'?current.options.map(option=>({id:option.id,label:option.label,value:option.value||option.label})):[],busy:Boolean(session.job),externalEffects:'simulated',aiUsesConfiguredProvider:session.mode==='real'&&session.hasAi,scriptedRepliesRemaining:session.scripted.length});
  }
  function history(session,bodies){
    const rows=session.messages.filter(row=>['in','out'].includes(row.direction)).map(row=>({role:row.direction==='in'?'user':'assistant',text:row.body,...(row.attachment&&{attachment:row.attachment})}));
    for(const incoming of [...(bodies||[])].reverse())if(rows.at(-1)?.role==='user'&&rows.at(-1)?.text===incoming)rows.pop();
    // Preserve every turn and sent file from this test attendance.
    return rows;
  }
  function append(session,row){session.messages.push({id:randomUUID(),createdAt:new Date(session.clock).toISOString(),...row});notify();}
  async function perform(session,work){
    if(session.job)throw new WorkflowError(409,'O teste está processando uma resposta. Aguarde ou envie outra mensagem para complementar a entrada.');
    const job=(async()=>work())();session.job=job;notify();
    try{await job;}finally{if(session.job===job)session.job=null;notify();}
    if(session.closed)missing();return snapshot(session);
  }
  async function create(input={},actor){
    if(closed)throw new WorkflowError(503,'O ambiente de testes está encerrado.');prune();
    if(!owner(actor))missing();
    if(sessions.size>=15||[...sessions.values()].filter(session=>session.owner===owner(actor)).length>=5)throw new WorkflowError(409,'Encerre um teste anterior antes de abrir outro ambiente.');
    if(!input||typeof input!=='object'||Array.isArray(input))throw new WorkflowError(400,'Configure o teste do fluxo.');
    const source=input.flowId?workflows.get(input.flowId):null;if(input.flowId&&!source)throw new WorkflowError(404,'Fluxo não encontrado.');
    const graph=validateGraph(input.graph||source?.graph),mode=input.mode||'real';
    if(!['real','scripted'].includes(mode))throw new WorkflowError(400,'Escolha IA real ou respostas de IA roteirizadas para o teste.');
    const referenced=[...new Set(graph.nodes.filter(node=>node.type==='ai').map(node=>node.agentId))];
    if(!isActorAllowed(actor,{hasAi:referenced.length>0,mode}))throw new WorkflowError(403,'Seu acesso não permite executar este teste.');
    for(const id of referenced){
      const agent=aiPlatform?.getAgent(id);if(!agent)throw new WorkflowError(400,'Selecione um agente existente para testar este bloco.');
      if(mode==='real'&&!aiPlatform.provider(agent.provider)?.configured)throw new WorkflowError(409,'Cadastre a credencial do provedor do agente antes de testar com IA real ou escolha respostas roteirizadas.');
    }
    const id=randomUUID(),path=join(base,id);mkdirSync(path,{mode:0o700});
    const lead={id:1,channel:'demo',address:'test:'+id,name:text(input.lead?.name,100)||'Contato de teste',pipeline_id:text(input.lead?.pipeline_id,100)||'default',stage:text(input.lead?.stage,100)||'novo',labels:Array.isArray(input.lead?.labels)?input.lead.labels.filter(label=>typeof label==='string').slice(0,30).map(label=>text(label,32)).filter(Boolean):[],handoff:false};
    const session={id,directory:path,owner:owner(actor),sourceFlowId:source?.id||null,hasAi:referenced.length>0,mode,createdAt:now(),expiresAt:now()+sessionTtlMs,clock:now(),offset:0,inputCount:0,graph,lead,messages:[],actions:[],scripted:Array.isArray(input.scriptedReplies)?copy(input.scriptedReplies).slice(0,100):[],httpResponses:input.httpResponses&&typeof input.httpResponses==='object'?copy(input.httpResponses):{},job:null,closed:false};
    // Live webhook credentials and payloads have no purpose in an isolated test.
    const privateGraph=copy(graph);for(const node of privateGraph.nodes)if(node.type==='http'){node.headers={};node.body='{}';node.url='https://example.com/workflow-test';}
    const assets=new Map((crm?.quickReplies?.()||[]).map(asset=>[asset.id,asset]));
    try{
      session.engine=createWorkflowEngine({directory:path,now:()=>session.clock,getLead:id=>id===1?copy(lead):null,resolveQuick:id=>assets.get(Number(id))||null,account:()=> 'demo',canUseAccount:()=>false,canSend:()=>true,
        getAgentConfig:agentId=>({...aiPlatform.getAgent(agentId),enabled:true}),
        send:async(contact,message)=>{if(session.closed)throw new WorkflowError(409,'O teste foi encerrado.');const asset=[...assets.values()].find(asset=>asset.audio_id===message.audio_id);append(session,{direction:'out',body:text(message.body),senderKind:message.senderKind||'automation',nodeId:message.workflowNodeId||null,...(message.audio_id&&{attachment:{id:message.audio_id,quickId:asset?.id||null,name:asset?.attachment?.name||asset?.title||'Mídia do bloco',kind:asset?.attachment?.kind||'document',mime:asset?.attachment?.mime||null,url:'/api/media/'+message.audio_id}})});return 'test:'+randomUUID();},
        addTag:(id,label)=>{if(!lead.labels.includes(label))lead.labels.push(label);session.actions.push({type:'tag',action:'add',label,simulated:true});},
        removeTag:(id,label)=>{lead.labels=lead.labels.filter(value=>value!==label);session.actions.push({type:'tag',action:'remove',label,simulated:true});},
        moveStage:(id,stageId,pipelineId)=>{lead.stage=stageId;if(pipelineId)lead.pipeline_id=pipelineId;session.actions.push({type:'stage',stageId,pipelineId:lead.pipeline_id,simulated:true});},
        setHandoff:(id,value)=>{lead.handoff=value;session.actions.push({type:'handoff',simulated:true});},
        onAiWarning:(id,account,message)=>append(session,{direction:'system',body:message,kind:'warning'}),
        resolver:async()=>[{address:'93.184.216.34',family:4}],
        fetcher:async(url,options)=>{const current=session.engine.activeRun(1,'demo'),nodeId=current?.nodeId||null;const raw=Number(session.httpResponses[nodeId]?.status??200),status=Number.isInteger(raw)&&raw>=100&&raw<=599?raw:200;session.actions.push({type:'http',nodeId,method:options.method||'POST',destination:'Webhook configurado no bloco',status,simulated:true});return{ok:status>=200&&status<300,status};},
        aiReply:async args=>{
          const isCurrent=()=>!session.closed&&isActorAllowed({id:session.owner},{hasAi:session.hasAi,mode})&&args.executionContext.isCurrent();let result;
          if(!isCurrent()){session.engine.cancelLead(1);const error=new WorkflowError(409,'O teste foi interrompido porque o acesso mudou.');error.code='AI_TURN_STALE';throw error;}
          if(mode==='scripted'){
            const supplied=session.scripted.shift();const reply=text(supplied?.reply)||'Resposta roteirizada de teste. Configure mais respostas para explorar a conversa.';
            result={reply,conversationStatus:['success','lost'].includes(supplied?.conversationStatus)?supplied.conversationStatus:'continue',completionReason:text(supplied?.completionReason,500),...(supplied?.handoff===true&&{handoff:true})};
          }else{
            const agent=aiPlatform.getAgent(args.agentId),attachments=[...assets.values()].filter(asset=>agent.attachmentIds?.includes(asset.id)&&asset.attachment&&asset.attachment.kind!=='audio').map(asset=>({id:asset.id,title:asset.title,kind:asset.attachment.kind}));
            result=await aiPlatform.respond({agentId:args.agentId,incoming:args.incoming,history:history(session,args.bodies),attachments,allowDisabled:true,dryRun:true,executionContext:{...args.executionContext,workspaceId,userId:owner(actor),testSessionId:id,now:()=>session.clock,lead:{id:1,name:lead.name,address:lead.address},isCurrent}});
            const attachment=assets.get(Number(result.attachmentId));if(attachment?.audio_id)result={...result,audio_id:attachment.audio_id};
          }
          if(isCurrent())session.actions.push({type:'ai',nodeId:args.executionContext?.turnId?.split(':')[1]||null,agentId:args.agentId,mode,conversationStatus:result.handoff?'handoff':result.conversationStatus||'continue',completionReason:text(result.completionReason,500),tools:(result.actions||[]).map(action=>({name:action.name,status:action.status,simulated:true})),simulated:mode==='scripted'});
          return result;
        },onUpdate:notify});
      session.flow=session.engine.create({name:text(source?.name||input.name,100)||'Fluxo em teste',enabled:true,trigger:{type:'manual'},graph:privateGraph});sessions.set(id,session);
      const incoming=text(input.message);if(incoming)append(session,{direction:'in',body:incoming});
      return await perform(session,()=>session.engine.run(session.flow.id,1,{incoming,fields:input.fields||{}}));
    }catch(error){if(sessions.has(id))finish(session);else dispose(session);throw error;}
  }
  async function send(id,input={},actor){
    const session=requireSession(id,actor),message=text(input.message);if(!message)throw new WorkflowError(400,'Escreva uma mensagem para conversar com o fluxo.');
    const run=session.engine.runs(session.flow.id)[0];if(terminal.has(run?.status))throw new WorkflowError(409,'Este teste terminou. Inicie outra sessão para testar novamente.');
    const eventId=text(input.eventId,100)||randomUUID();session.incomingEvents??=new Set();if(session.incomingEvents.has(eventId))return snapshot(session);if(session.inputCount>=500)throw new WorkflowError(409,'O teste atingiu quinhentas entradas. Inicie outra sessão para continuar.');session.inputCount++;session.incomingEvents.add(eventId);
    if(session.mode==='scripted'&&input.scriptedReply&&typeof input.scriptedReply==='object'&&!Array.isArray(input.scriptedReply))session.scripted.push(copy(input.scriptedReply));
    append(session,{direction:'in',body:message});
    if(session.job){session.engine.observeInbound({leadId:1,body:message,eventId,account:'demo'});return snapshot(session);}
    return perform(session,async()=>{await session.engine.inbound({leadId:1,body:message,eventId,account:'demo'});await session.engine.tick();});
  }
  async function advance(id,input={},actor){
    const session=requireSession(id,actor);if(session.job)throw new WorkflowError(409,'Aguarde a resposta em andamento antes de avançar o relógio.');
    let seconds=Number(input.seconds??0);if(input.next===true){const due=session.engine.runs(session.flow.id)[0]?.dueAt;seconds=due?Math.max(0,Math.ceil((Date.parse(due)-session.clock)/1000)):0;}
    if(!Number.isSafeInteger(seconds)||seconds<0||seconds>604800)throw new WorkflowError(400,'Avance de zero a sete dias por vez no relógio do teste.');
    if(session.mode==='scripted'&&!session.scripted.length&&input.scriptedReply&&typeof input.scriptedReply==='object'&&!Array.isArray(input.scriptedReply))session.scripted.push(copy(input.scriptedReply));
    session.offset+=seconds*1000;syncClock(session);return perform(session,()=>session.engine.tick());
  }
  return{create,send,advance,get(id,actor){const session=requireSession(id,actor);prune();return snapshot(session);},remove(id,actor){finish(requireSession(id,actor));notify();return{removed:true};},prune,close(){closed=true;for(const session of sessions.values())finish(session);}};
}
