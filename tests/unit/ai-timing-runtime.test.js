import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWorkspaceRuntime } from '../../src/workspace/runtime.js';
import { createWorkflowEngine } from '../../src/workflow/index.js';
import { createAiResponseQueue,DEFAULT_HANDOFF_MESSAGE } from '../../src/ai/response-queue.js';

const A='551100000001@s.whatsapp.net',B='551100000002@s.whatsapp.net',CONTACT='551199999999@s.whatsapp.net';
const token='fixture-credential-never-a-real-key';
const fakeProvider=async(url,init)=>({ok:true,status:200,json:async()=>init.method==='GET'?{data:[{id:'gpt-4.1-mini'}]}:{output:[{content:[{type:'output_text',text:'OK'}]}]}});
async function flush(){await sleep(0);await sleep(0);}
async function until(check){for(let n=0;n<60&&!check();n++)await sleep(2);assert.ok(check(),'asynchronous operation started');}
async function runtimeFixture(t,{directory,generate=async()=>({reply:'Tudo certo'}),delay=5}={}){
 const root=directory||await mkdtemp(join(tmpdir(),'crm-ai-turns-'));let clock=Date.parse('2026-11-13T12:00:00Z');
 const adapters=[];let runtime;
 const factory=options=>{let state={state:'offline',history:{state:'waiting'}},identity;const adapter={sent:[],options,status:()=>({...state}),account:()=>state.state==='online'?identity:undefined,
  async connect(){state={state:'connecting',history:{state:'waiting'}};options.onState(state);},async disconnect(){state={state:'offline',history:{state:'waiting'}};options.onState(state);},
  online(account){identity=account;state={state:'online',history:{state:'received'}};options.onState(state,account);},incoming(body,id,extra={}){options.sync([{channel:'whatsapp',address:CONTACT,name:'Cliente',body,externalId:id,direction:'in',live:true,...extra}],identity);},
  async send(address,body){assert.equal(state.state,'online');this.sent.push({address,body,handoffAtSend:runtime.crm.leads()[0]?.handoff});return 'out-'+identity+'-'+this.sent.length;},async changeNativeLabel(address){return address;}};adapters.push(adapter);return adapter;};
 function open(){runtime=createWorkspaceRuntime({workspaceId:'default',directory:root,auth:{team:()=>[]},port:3997,whatsappEnabled:true,createChannel:factory,now:()=>clock,aiOptions:{fetcher:fakeProvider,generate}});return runtime;}
 open();await runtime.pool.connect('primary');adapters.at(-1).online(A);const second=runtime.pool.listChannels().find(item=>item.id!=='primary')||runtime.pool.create({name:'Segundo número'});await runtime.pool.connect(second.id);adapters.at(-1).online(B);
 if(!runtime.aiPlatform.providers().some(item=>item.id==='openai'&&item.configured))await runtime.aiPlatform.saveCredential('openai',token);
 let agent=runtime.aiPlatform.defaultAgent();if(!agent)agent=runtime.aiPlatform.createAgent({name:'Agente com tempo',provider:'openai',enabled:true,isDefault:true,responseDelaySeconds:delay,handoffMessage:'Vou transferir você para a nossa equipe.'});
 const cleanup=async()=>{await runtime.close();if(!directory)await rm(root,{recursive:true,force:true});};t.after(cleanup);
 return {get runtime(){return runtime;},get first(){return adapters[0];},get second(){return adapters[1];},agent,directory:root,advance(seconds){clock+=seconds*1000;},
  async restart(){await runtime.close();adapters.length=0;open();await runtime.pool.connect('primary');adapters.at(-1).online(A);await runtime.pool.connect(second.id);adapters.at(-1).online(B);}};
}

test('default agent waits for the last message and sends one combined turn on its originating number',async t=>{
 const inputs=[],f=await runtimeFixture(t,{generate:async input=>{inputs.push(input);return {reply:'Resposta para o conjunto'};}});
 f.first.incoming('Olá','one');await flush();await f.runtime.tick();assert.equal(inputs.length,0);
 f.advance(4);f.first.incoming('Quero saber sobre o plano','two');await flush();f.advance(4);await f.runtime.tick();assert.equal(inputs.length,0);
 f.runtime.pool.setDefaultId(f.runtime.pool.listChannels()[1].id);f.advance(1);await f.runtime.tick();
 assert.equal(inputs.length,1);assert.equal(inputs[0].incoming,'Olá\nQuero saber sobre o plano');assert.equal(inputs[0].history.length,0,'current batch is not duplicated in conversation history');assert.equal(inputs[0].executionContext.confirmationText,'Quero saber sobre o plano');
 assert.equal(inputs[0].executionContext.account,A);assert.equal(inputs[0].executionContext.channelId,'primary');assert.equal(f.first.sent.length,1);assert.equal(f.second.sent.length,0);
 await f.runtime.tick();assert.equal(f.first.sent.length,1);assert.deepEqual(f.runtime.aiStateForLead(f.runtime.crm.leads()[0].id).pending,[]);
});

test('new inbound during default generation suppresses the old response and all messages enter the replacement turn',async t=>{
 const calls=[];let finish;
 const f=await runtimeFixture(t,{delay:0,generate:async input=>{calls.push(input);if(calls.length===1)return new Promise(resolve=>{finish=()=>resolve({reply:'Resposta antiga'});});return {reply:'Resposta atual'};}});
 f.first.incoming('Primeira parte','one');await until(()=>finish);
 f.first.incoming('Segunda parte','two');await flush();finish();await flush();assert.equal(f.first.sent.length,0);
 await f.runtime.tick();assert.equal(calls.length,2);assert.equal(calls[1].incoming,'Primeira parte\nSegunda parte');assert.equal(f.first.sent[0].body,'Resposta atual');
});

test('quiet windows persist across restart and simultaneous numbers keep independent batches',async t=>{
 const calls=[],f=await runtimeFixture(t,{generate:async input=>{calls.push(input);return {reply:'Retorno '+input.executionContext.account};}});
 f.first.incoming('Canal A','one');f.second.incoming('Canal B','one');await flush();
 await f.restart();f.advance(5);await f.runtime.tick();await f.runtime.tick();
 assert.equal(calls.length,2);assert.deepEqual(new Set(calls.map(input=>input.executionContext.account)),new Set([A,B]));
 assert.deepEqual(calls.map(input=>input.incoming).sort(),['Canal A','Canal B']);assert.equal(f.first.sent.length,1);assert.equal(f.second.sent.length,1);
});

test('automatic handoff sends the configured notice before changing to human, and records a failed notice',async t=>{
 const f=await runtimeFixture(t,{delay:0,generate:async()=>({handoff:true})});
 f.first.incoming('Quero falar com uma pessoa','one');await until(()=>f.first.sent.length);
 const lead=f.runtime.crm.leads()[0];assert.equal(f.first.sent[0].body,f.agent.handoffMessage);assert.equal(f.first.sent[0].handoffAtSend,0);assert.equal(f.runtime.crm.get(lead.id).handoff,1);
 f.runtime.crm.handoff(lead.id,false);f.first.send=async()=>{throw new Error('transport uncertain');};
 f.first.incoming('Me transfira','two');await flush();await f.runtime.tick();assert.equal(f.runtime.crm.get(lead.id).handoff,1);
 assert.ok(f.runtime.aiStateForLead(lead.id).warnings.some(row=>row.message.includes('não confirmou o aviso')));
});

test('provider outage and unsupported media notify and transfer, while human takeover or paused agent cancels pending AI',async t=>{
 const f=await runtimeFixture(t,{delay:0,generate:async()=>{throw new Error('provider down');}});
 f.first.incoming('Pergunta','one');await until(()=>f.first.sent.length);let lead=f.runtime.crm.leads()[0];assert.equal(f.runtime.crm.get(lead.id).handoff,1);assert.equal(f.first.sent[0].body,f.agent.handoffMessage);
 f.runtime.crm.handoff(lead.id,false);f.first.incoming('[arquivo não disponível]','two',{mediaUnavailable:true});await until(()=>f.first.sent.length===2);assert.equal(f.runtime.crm.get(lead.id).handoff,1);
 f.runtime.crm.handoff(lead.id,false);f.runtime.aiPlatform.updateAgent(f.agent.id,{responseDelaySeconds:5});f.first.incoming('Nova pergunta','three');await flush();f.runtime.crm.handoff(lead.id,true);f.advance(5);await f.runtime.tick();assert.equal(f.first.sent.length,2);
 f.runtime.crm.handoff(lead.id,false);f.first.incoming('Outra pergunta','four');await flush();f.runtime.aiPlatform.updateAgent(f.agent.id,{enabled:false});f.advance(5);await f.runtime.tick();assert.equal(f.first.sent.length,2);
});

async function flowFixture(t,{delay=5,training={},reply=async()=>({reply:'Resposta reunida'})}={}){
 const directory=await mkdtemp(join(tmpdir(),'crm-flow-ai-turns-'));const lead={id:1,name:'Contato',channel:'demo',handoff:false,labels:[],stage:'novo'};let clock=Date.parse('2026-11-13T12:00:00Z'),enabled=true,engine;
 const sent=[],calls=[],warnings=[];const options={directory,now:()=>clock,getLead:()=>({...lead}),getAgentConfig:()=>({enabled,training,responseDelaySeconds:delay,handoffMessage:'A equipe vai continuar por aqui.'}),setHandoff:(id,value)=>{lead.handoff=value;},send:async(contact,message)=>{sent.push({...message,handoffAtSend:lead.handoff});},aiReply:async input=>{calls.push(input);return reply(input);},onAiWarning:(...args)=>warnings.push(args)};
 engine=createWorkflowEngine(options);t.after(async()=>{engine.close();await rm(directory,{recursive:true,force:true});});
 return {get engine(){return engine;},directory,lead,sent,calls,warnings,advance(seconds){clock+=seconds*1000;},pause(){enabled=false;},restart(){engine.close();engine=createWorkflowEngine(options);}};
}
const flow=nodes=>({name:'Fluxo IA',enabled:true,trigger:{type:'manual'},graph:{start:nodes[0].id,nodes}});

test('AI flow nodes buffer consecutive inputs, reset their deadline and recover the quiet window after restart',async t=>{
 const f=await flowFixture(t),saved=f.engine.create(flow([{id:'ai',type:'ai',agentId:'agent'}]));
 const run=await f.engine.run(saved.id,1,{incoming:'Primeira mensagem'});assert.equal(run.status,'waiting_delay');
 f.advance(4);await f.engine.inbound({leadId:1,body:'Outra informação',eventId:'two',account:'demo'});f.restart();f.advance(4);await f.engine.tick();assert.equal(f.calls.length,0);
 f.advance(1);await f.engine.tick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].incoming,'Primeira mensagem\nOutra informação');assert.equal(f.calls[0].executionContext.confirmationText,'Outra informação');assert.equal(f.sent.length,1);
});

test('AI flow observes new inbound during generation and suppresses the stale output',async t=>{
 let finish;const f=await flowFixture(t,{delay:0,reply:async()=>f.calls.length===1?new Promise(resolve=>{finish=()=>resolve({reply:'Antiga'});}):{reply:'Atual'}});
 const saved=f.engine.create(flow([{id:'ai',type:'ai',agentId:'agent'}]));const running=f.engine.run(saved.id,1,{incoming:'Parte um'});await until(()=>finish);
 assert.equal(f.engine.observeInbound({leadId:1,body:'Parte dois',account:'demo',eventId:'two'}),true);finish();await running;assert.equal(f.sent.length,0);
 await f.engine.tick();assert.equal(f.calls.length,2);assert.equal(f.calls[1].incoming,'Parte um\nParte dois');assert.equal(f.sent[0].body,'Atual');
});

test('AI flow handoff, provider failure and explicit handoff always send a notice before human state',async t=>{
 const f=await flowFixture(t,{delay:0,reply:async()=>({handoff:true})});
 let saved=f.engine.create(flow([{id:'ai',type:'ai',agentId:'agent'}]));await f.engine.run(saved.id,1,{incoming:'Pessoa'});assert.equal(f.sent[0].body,'A equipe vai continuar por aqui.');assert.equal(f.sent[0].handoffAtSend,false);assert.equal(f.lead.handoff,true);
 f.lead.handoff=false;saved=f.engine.create(flow([{id:'human',type:'handoff',message:'Vou passar para um especialista.'}]));await f.engine.run(saved.id,1);assert.equal(f.sent[1].body,'Vou passar para um especialista.');assert.equal(f.sent[1].handoffAtSend,false);
 const outage=await flowFixture(t,{delay:0,reply:async()=>{throw new Error('down');}}),broken=outage.engine.create(flow([{id:'ai',type:'ai',agentId:'agent'}]));await outage.engine.run(broken.id,1);assert.equal(outage.lead.handoff,true);assert.equal(outage.sent[0].body,'A equipe vai continuar por aqui.');assert.ok(outage.warnings.length);
});

test('interrupted default generation is not replayed after restart and is handed to a human with an explicit notice',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'crm-ai-interrupted-'));let release;const completed=[];const queue=createAiResponseQueue({directory,now:()=>1,process:async()=>new Promise(resolve=>{release=resolve;})});
 queue.enqueue({leadId:1,account:'a',agentId:'agent',body:'Mensagem',delaySeconds:0});const executing=queue.tick();await until(()=>release);queue.close();release();await executing;
 const restored=createAiResponseQueue({directory,now:()=>1,process:async()=>{assert.fail('generation must not be replayed');},onInterrupted:async(job,isCurrent)=>{assert.equal(isCurrent(),true);completed.push(job.incoming);}});await restored.tick();assert.deepEqual(completed,['Mensagem']);assert.equal(restored.pending().length,0);restored.close();await rm(directory,{recursive:true,force:true});
});

test('an interrupted AI flow transfers on restart without calling the provider again',async t=>{
 const f=await flowFixture(t),saved=f.engine.create(flow([{id:'ai',type:'ai',agentId:'agent'}]));const run=await f.engine.run(saved.id,1,{incoming:'Pergunta'});
 const db=new DatabaseSync(join(f.directory,'workflows.sqlite'));db.prepare("UPDATE workflow_runs SET status='processing' WHERE id=?").run(run.id);db.close();f.restart();await f.engine.tick();
 assert.equal(f.calls.length,0);assert.equal(f.lead.handoff,true);assert.equal(f.sent[0].body,'A equipe vai continuar por aqui.');assert.ok(f.warnings.some(row=>row[2].includes('interrompida')));
});

test('a flow AI keeps the selected agent for confirmation and resumes only after the later confirmed turn',async t=>{
 const f=await flowFixture(t,{delay:0,training:{success:'Reunião confirmada pelo calendário após autorização do cliente.'},reply:async input=>f.calls.length===1?{reply:'Posso confirmar a reunião amanhã às 14h?',actions:[{name:'book_meeting',status:'confirmation_required'}],awaitReply:true}:{reply:'Reunião confirmada.',conversationStatus:'success',completionReason:'O calendário confirmou a reunião autorizada.',actions:[{name:'book_meeting',status:'succeeded'}]}});
 const saved=f.engine.create(flow([{id:'ai',type:'ai',agentId:'selected-non-default',next:'done'},{id:'done',type:'message',body:'Continuando o fluxo'}]));
 const first=await f.engine.run(saved.id,1,{incoming:'Quero agendar amanhã às 14h'});assert.equal(first.status,'waiting_input');assert.equal(first.nodeId,'ai');assert.equal(f.sent.length,1);
 await f.engine.inbound({leadId:1,body:'Sim, confirmo esse horário',eventId:'confirmation',account:'demo'});await f.engine.tick();
 assert.equal(f.calls.length,2);assert.ok(f.calls.every(input=>input.agentId==='selected-non-default'));assert.equal(f.calls[1].incoming,'Sim, confirmo esse horário');assert.equal(f.calls[1].executionContext.confirmationText,'Sim, confirmo esse horário');assert.notEqual(f.calls[0].executionContext.turnId,f.calls[1].executionContext.turnId);
 assert.deepEqual(f.sent.map(item=>item.body),['Posso confirmar a reunião amanhã às 14h?','Reunião confirmada.','Continuando o fluxo']);assert.equal(f.engine.runs(saved.id)[0].status,'completed');
});

test('awaitReply remains on the same agent across restart while a human takeover suppresses both reply and transfer notice',async t=>{
 let release;const f=await flowFixture(t,{delay:0,reply:async()=>f.calls.length===1?{reply:'Qual dia você prefere?',awaitReply:true}:new Promise(resolve=>{release=()=>resolve({handoff:true});})});
 const saved=f.engine.create(flow([{id:'ai',type:'ai',agentId:'agent'}]));await f.engine.run(saved.id,1,{incoming:'Quero agendar'});f.restart();
 assert.equal(f.engine.activeRun(1,'demo').status,'waiting_input');await f.engine.inbound({leadId:1,body:'Na sexta-feira',eventId:'reply',account:'demo'});
 const ticking=f.engine.tick();await until(()=>release);f.lead.handoff=true;f.engine.cancelLead(1);release();await ticking;
 assert.equal(f.sent.length,1,'manual takeover wins over slow handoff result');assert.equal(f.sent[0].body,'Qual dia você prefere?');
});

test('cached default AI results wait for the original offline channel without regenerating or falling through to another number',async t=>{
 const calls=[];let release;const f=await runtimeFixture(t,{delay:0,generate:async input=>{calls.push(input);return new Promise(resolve=>{release=()=>resolve({reply:'Resposta preparada'});});}});
 f.first.incoming('Pergunta no canal A','one');await until(()=>release);await f.runtime.pool.disconnect('primary');release();await flush();assert.equal(f.first.sent.length+f.second.sent.length,0);
 await f.runtime.tick();assert.equal(calls.length,1);f.first.online(A);f.advance(1);await f.runtime.tick();
 assert.equal(calls.length,1);assert.equal(f.first.sent[0].body,'Resposta preparada');assert.equal(f.second.sent.length,0);
});

test('production WhatsApp flow continues after AI handoff through a durable timer and choice on its original number',async t=>{
 let calls=0;const f=await runtimeFixture(t,{delay:0,generate:async()=>{calls++;return{handoff:true};}});
 f.first.incoming('Minha dúvida','handoff-flow-in');await flush();
 const lead=f.runtime.crm.leads()[0];
 // The default agent may have handled the initial inbound; start this specific workflow with a fresh lead state.
 f.runtime.crm.handoff(lead.id,false);f.first.sent.length=0;calls=0;
 const flow=f.runtime.workflows.create({name:'Transferência com continuidade',enabled:true,trigger:{type:'manual'},graph:{start:'ai',nodes:[
 {id:'ai',type:'ai',agentId:f.agent.id,next:'wait'},
 {id:'wait',type:'delay',seconds:10,next:'choice'},
 {id:'choice',type:'choice',body:'Escolha o retorno',options:[{label:'Manhã',next:'done'}]},
 {id:'done',type:'message',body:'Sua solicitação foi registrada.'}
 ]}});
 const run=await f.runtime.workflows.run(flow.id,lead.id,{account:A,incoming:'Minha dúvida'});
 assert.equal(run.status,'waiting_delay');assert.equal(Boolean(f.runtime.crm.get(lead.id).handoff),true);assert.equal(f.first.sent.length,1);assert.equal(Boolean(f.first.sent[0].handoffAtSend),false);
 await f.restart();f.advance(11);await f.runtime.workflows.tick();
 assert.equal(f.runtime.workflows.activeRun(lead.id,A).status,'waiting_input');assert.match(f.first.sent.at(-1).body,/Escolha o retorno/);
 f.first.incoming('1','choice-after-handoff');await until(()=>f.runtime.workflows.runs(flow.id)[0].status==='completed');
 assert.equal(f.first.sent.at(-1).body,'Sua solicitação foi registrada.');assert.equal(Boolean(f.first.sent.at(-1).handoffAtSend),true);assert.equal(f.second.sent.length,0);assert.equal(calls,1);
 f.first.incoming('Obrigado','after-completion-human');await flush();assert.equal(calls,1);assert.equal(Boolean(f.runtime.crm.get(lead.id).handoff),true);
});

test('an approved photo reaches both the individual agent test and actual WhatsApp delivery',async t=>{
 const captured=[],f=await runtimeFixture(t,{delay:0,generate:async input=>{captured.push(input);return{reply:'Segue a foto autorizada.',attachmentId:input.attachments[0]?.id||null};}});
 const photo=f.runtime.crm.addQuickReply('Foto autorizada','Foto do produto',{kind:'image',name:'produto.png',mime:'image/png',bytes:Buffer.from('89504e470d0a1a0a','hex')});
 const other=f.runtime.crm.addQuickReply('Arquivo não liberado','Documento interno',{kind:'document',name:'interno.pdf',mime:'application/pdf',bytes:Buffer.from('%PDF-1.7')});
 f.runtime.aiPlatform.updateAgent(f.agent.id,{attachmentIds:[photo.id]});
 const result=await f.runtime.aiPlatform.testAgent(f.agent.id,'Consegue me mandar uma foto?');
 assert.equal(result.attachmentId,photo.id);assert.equal(result.attachment.id,photo.audio_id);assert.equal(f.first.sent.length,0);assert.deepEqual(captured[0].attachments.map(row=>row.id),[photo.id]);
 f.first.incoming('Consegue me mandar uma foto?','photo-request');await until(()=>f.first.sent.length===1);
 const lead=f.runtime.crm.leads()[0];assert.equal(f.runtime.crm.messages(lead.id).filter(row=>row.direction==='out')[0].audio_id,photo.audio_id);
 assert.ok(captured.every(input=>input.attachments.every(row=>row.id!==other.id)));
 const flow=f.runtime.workflows.create({name:'Foto no fluxo',enabled:true,trigger:{type:'manual'},graph:{start:'ai',nodes:[{id:'ai',type:'ai',agentId:f.agent.id}]}});
 await f.runtime.workflows.run(flow.id,lead.id,{incoming:'Envie a foto',account:A});assert.equal(f.first.sent.length,2);assert.equal(f.runtime.crm.messages(lead.id).filter(row=>row.direction==='out').at(-1).audio_id,photo.audio_id);
});

test('production agent keeps its first complete message beyond twelve turns and after restarting',async t=>{
 const inputs=[],f=await runtimeFixture(t,{delay:0,generate:async input=>{inputs.push(input);return{reply:'Continuo acompanhando.'};}});const first='Meu código é AMARELO-941. '+ 'Informação inicial. '.repeat(90);
 f.first.incoming(first,'first-long-memory');await until(()=>f.first.sent.length===1);
 for(let n=0;n<14;n++){f.first.incoming('Continuar '+n,'next-long-'+n);await until(()=>inputs.length===n+2);await flush();}
 assert.equal(inputs.at(-1).history[0].text,first);assert.equal(inputs.at(-1).history.length,28);
 await f.restart();f.first.incoming('Lembra o código inicial?','memory-after-restart');await until(()=>f.first.sent.length===1);assert.equal(inputs.at(-1).history[0].text,first);assert.equal(inputs.at(-1).history.length,30);assert.equal(inputs.at(-1).incoming,'Lembra o código inicial?');
});

test('a long consecutive message batch retains every body instead of cutting its first 16000 characters',async t=>{
 const inputs=[],f=await runtimeFixture(t,{delay:5,generate:async input=>{inputs.push(input);return{reply:'Recebi a sequência inteira.'};}}),bodies=Array.from({length:7},(_,n)=>'Parte '+n+': '+String(n).repeat(3000));
 for(const [n,body]of bodies.entries())f.first.incoming(body,'long-batch-'+n);await flush();f.advance(6);await f.runtime.tick();
 assert.equal(inputs.length,1);assert.equal(inputs[0].incoming,bodies.join('\n'));assert.deepEqual(inputs[0].history,[]);
});
