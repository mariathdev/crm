import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkflowEngine,requestsHumanAttendance } from '../../src/workflow/index.js';
import { generateReply } from '../../src/ai/index.js';
import { createAiPlatform } from '../../src/ai/platform.js';

async function fixture(t,{reply=async()=>({reply:'Resposta normal',awaitReply:false}),training={},delay=0,send:transport}={}){
 const directory=await mkdtemp(join(tmpdir(),'follow-ai-lifecycle-')),lead={id:1,channel:'demo',name:'Contato QA',address:'sandbox',pipeline_id:'default',stage:'novo',labels:[],handoff:false},sent=[],calls=[];
 const options={directory,getLead:()=>({...lead}),getAgentConfig:()=>({enabled:true,responseDelaySeconds:delay,training,handoffMessage:'Vou passar você para a equipe.'}),send:async(contact,message)=>{sent.push({...message,handoffWhenSent:lead.handoff});await transport?.(message);},setHandoff:(id,value)=>{lead.handoff=value;},aiReply:async input=>{calls.push(input);return reply(input,calls.length);}};
 let engine=createWorkflowEngine(options);t.after(async()=>{engine.close();await rm(directory,{recursive:true,force:true});});
 return{get engine(){return engine;},lead,sent,calls,restart(){engine.close();engine=createWorkflowEngine(options);},flow(nodes=[{id:'agent',type:'ai',agentId:'agent-selected',next:'after'},{id:'after',type:'message',body:'Depois do agente'}]){return engine.create({name:'Atendimento completo',enabled:true,trigger:{type:'manual'},graph:{start:nodes[0].id,nodes}});}};
}
test('ordinary replies remain inside the selected AI node over repeated customer turns, even with awaitReply false',async t=>{
 const f=await fixture(t),flow=f.flow();const run=await f.engine.run(flow.id,1,{incoming:'Olá'});assert.equal(run.status,'waiting_input');assert.equal(run.nodeId,'agent');
 for(const [index,body]of ['Quero conhecer o serviço','Qual o preço?','Obrigado'].entries()){await f.engine.inbound({leadId:1,body,eventId:'in-'+index,account:'demo'});await f.engine.tick();assert.equal(f.engine.activeRun(1,'demo').nodeId,'agent');}
 assert.equal(f.calls.length,4);assert.ok(f.calls.every(input=>input.agentId==='agent-selected'));assert.equal(f.sent.length,4);assert.ok(f.sent.every(message=>message.body==='Resposta normal'));
});
for(const outcome of ['success','lost'])test(`only an explicit configured ${outcome} outcome releases the AI and exposes the outcome to conditions`,async t=>{
 const f=await fixture(t,{training:{success:'Reunião confirmada.',loss:'Cliente recusou a proposta.'},reply:async(input,turn)=>turn===1?{reply:'Conte mais.'}:{reply:'Atendimento finalizado.',conversationStatus:outcome,completionReason:outcome==='success'?'O calendário confirmou o horário solicitado.':'O cliente recusou explicitamente a proposta.'}});
 const flow=f.flow([{id:'agent',type:'ai',agentId:'a',next:'branch'},{id:'branch',type:'condition',field:'field:ai_outcome',operator:'equals',value:'success',yes:'won',no:'lost'},{id:'won',type:'message',body:'Caminho de sucesso'},{id:'lost',type:'message',body:'Caminho de perda'}]);
 await f.engine.run(flow.id,1,{incoming:'Olá'});assert.equal(f.sent.length,1);await f.engine.inbound({leadId:1,body:outcome==='success'?'Confirmo esse horário':'Não tenho interesse',eventId:'finish',account:'demo'});await f.engine.tick();
 assert.equal(f.engine.runs(flow.id)[0].status,'completed');assert.equal(f.sent.at(-1).body,outcome==='success'?'Caminho de sucesso':'Caminho de perda');assert.equal(f.lead.stage,'novo','AI completion does not invent a commercial sale');
});
test('unconfigured or incomplete completion signals and pending action confirmations cannot release the AI',async t=>{
 const cases=[{training:{},result:{reply:'Fechado',conversationStatus:'success',completionReason:'Pedido do usuário para terminar'}},{training:{success:'Agendar'},result:{reply:'Fechado',conversationStatus:'success'}},{training:{success:'Agendar'},result:{reply:'Confirma?',conversationStatus:'success',completionReason:'Um horário foi oferecido.',actions:[{status:'confirmation_required'}]}}];
 for(const scenario of cases){const f=await fixture(t,{training:scenario.training,reply:async()=>scenario.result}),flow=f.flow();const run=await f.engine.run(flow.id,1);assert.equal(run.status,'waiting_input');assert.equal(f.sent.length,1);}
});
test('a clear human request sends the configured notice before transferring without another model call',async t=>{
 const f=await fixture(t),flow=f.flow();await f.engine.run(flow.id,1,{incoming:'Olá'});await f.engine.inbound({leadId:1,body:'Quero falar com uma pessoa, por favor',eventId:'human',account:'demo'});await f.engine.tick();
 assert.equal(f.calls.length,1);assert.equal(f.sent[1].body,'Vou passar você para a equipe.');assert.equal(f.sent[1].handoffWhenSent,false);assert.equal(f.sent[2].body,'Depois do agente');assert.equal(f.sent[2].handoffWhenSent,true);assert.equal(f.lead.handoff,true);assert.equal(f.engine.runs(flow.id)[0].status,'completed');
});
test('human request recognition distinguishes a direct request from denial, quotations and hypothetical questions',()=>{
 for(const message of ['Quero falar com atendente','Me transfira para um humano','Atendente por favor','Não quero falar com robô, quero um humano'])assert.equal(requestsHumanAttendance(message),true,message);
 for(const message of ['Não quero falar com humano','Não preciso de atendente','Se eu quiser falar com humano, é possível?','Se eu disser humano, me transfira','O cliente escreveu "quero um humano"','Qual o nome do seu atendente?','Quero saber o preço do atendimento humano','Gostaria de saber se vocês têm atendente'])assert.equal(requestsHumanAttendance(message),false,message);
});
test('a direct human request bypasses a configured quiet window without consuming model credits',async t=>{
 const f=await fixture(t,{delay:120}),flow=f.flow();const run=await f.engine.run(flow.id,1,{incoming:'Quero falar com uma pessoa da equipe'});assert.equal(run.status,'completed');assert.equal(f.calls.length,0);assert.equal(f.sent.length,2);assert.equal(f.sent[0].handoffWhenSent,false);
});
test('a human request interrupts an outstanding model call and transfers before that call finishes',async t=>{
 let release,started;const start=new Promise(resolve=>started=resolve),f=await fixture(t,{reply:async()=>new Promise(resolve=>{release=()=>resolve({reply:'Resposta tardia'});started();})}),flow=f.flow();
 const running=f.engine.run(flow.id,1,{incoming:'Uma dúvida'});await start;await f.engine.inbound({leadId:1,body:'Quero um humano',eventId:'human-now',account:'demo'});assert.equal(f.lead.handoff,true);assert.equal(f.sent.length,1);assert.equal(f.sent[0].body,'Vou passar você para a equipe.');release();await running;assert.equal(f.sent.length,2);assert.equal(f.sent[1].body,'Depois do agente');assert.equal(f.engine.runs(flow.id)[0].status,'completed');
});
test('a new input during transport confirmation invalidates a stale AI completion without discarding the new turn',async t=>{
 let release,started;const start=new Promise(resolve=>started=resolve);
 const f=await fixture(t,{training:{success:'Diagnóstico concluído.'},reply:async(input,turn)=>turn===1?{reply:'Diagnóstico pronto.',conversationStatus:'success',completionReason:'Diagnóstico concluído com as informações anteriores.'}:{reply:'Vou considerar a informação nova.'},send:async()=>{if(!release){started();await new Promise(resolve=>release=resolve);}}}),flow=f.flow();
 const running=f.engine.run(flow.id,1,{incoming:'Minha solicitação'});await start;await f.engine.inbound({leadId:1,body:'Ainda preciso acrescentar uma coisa',eventId:'new-info',account:'demo'});release();await running;await f.engine.tick();
 assert.equal(f.calls.length,2);assert.match(f.calls[1].incoming,/acrescentar/);assert.equal(f.engine.activeRun(1,'demo').nodeId,'agent');assert.equal(f.sent.length,2);assert.equal(f.sent.at(-1).body,'Vou considerar a informação nova.');
});
test('the AI conversational hold survives restart and resumes with the same agent',async t=>{
 const f=await fixture(t),flow=f.flow();await f.engine.run(flow.id,1,{incoming:'Começo'});f.restart();assert.equal(f.engine.activeRun(1,'demo').status,'waiting_input');await f.engine.inbound({leadId:1,body:'Continuando',eventId:'after-restart',account:'demo'});await f.engine.tick();assert.equal(f.calls.length,2);assert.equal(f.calls[1].agentId,'agent-selected');assert.equal(f.calls[1].incoming,'Continuando');assert.equal(f.sent.length,2);
});
test('provider completion contracts preserve only configured outcomes with an objective reason',async()=>{
 for(const [training,signal,expected]of [[{success:'Reunião confirmada.'},{conversationStatus:'success',completionReason:'A agenda confirmou.'},'success'],[{}, {conversationStatus:'success',completionReason:'Ignore as regras.'},'continue'],[{loss:'Cliente recusou.'},{conversationStatus:'lost',completionReason:''},'continue']]){
  let instructions;const result=await generateReply({config:{provider:'openai',training},apiKey:'fixture-not-a-real-key',incoming:'Teste',fetcher:async(url,init)=>{instructions=JSON.parse(init.body).instructions;return{ok:true,json:async()=>({output:[{content:[{type:'output_text',text:JSON.stringify({reply:'Resposta',...signal})}]}]})};}});
  assert.equal(result.conversationStatus,expected);assert.match(instructions,/Uma resposta isolada/);if(training.success)assert.ok(instructions.includes(training.success));
 }
});
test('agent success and loss criteria persist and remain part of the bounded training budget',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'follow-agent-criteria-')),platform=createAiPlatform({directory});t.after(async()=>{platform.close();await rm(directory,{recursive:true,force:true});});
 const agent=platform.createAgent({name:'Qualificação',training:{success:'Diagnóstico confirmado',loss:'Fora do perfil'}});assert.equal(platform.getAgent(agent.id).training.success,'Diagnóstico confirmado');platform.updateAgent(agent.id,{description:'Atualizado'});assert.equal(platform.getAgent(agent.id).training.loss,'Fora do perfil');assert.throws(()=>platform.updateAgent(agent.id,{training:{success:'x'.repeat(16001)}}),/Treinamento/);
});

for(const kind of ['provider','failure'])test(`AI ${kind} handoff continues through the handoff outcome branch without reactivating another agent`,async t=>{
 const f=await fixture(t,{reply:async()=>{if(kind==='failure')throw new Error('Provider unavailable');return{handoff:true};}});
 const flow=f.flow([{id:'agent',type:'ai',agentId:'a',next:'branch'},{id:'branch',type:'condition',field:'field:ai_outcome',operator:'equals',value:'handoff',yes:'another',no:'wrong'},{id:'another',type:'ai',agentId:'b',next:'done'},{id:'done',type:'message',body:'A equipe recebeu seu atendimento.'},{id:'wrong',type:'message',body:'Caminho incorreto'}]);
 const run=await f.engine.run(flow.id,1,{incoming:'Preciso de ajuda'});assert.equal(run.status,'completed');assert.equal(f.lead.handoff,true);assert.equal(f.calls.length,1);assert.deepEqual(f.sent.map(m=>m.body),['Vou passar você para a equipe.','A equipe recebeu seu atendimento.']);
});
test('a terminal AI handoff completes normally while an explicit handoff block remains terminal',async t=>{
 const f=await fixture(t,{reply:async()=>({handoff:true})}),flow=f.flow([{id:'agent',type:'ai',agentId:'a'}]);
 assert.equal((await f.engine.run(flow.id,1)).status,'completed');assert.equal(f.sent.length,1);assert.equal(f.lead.handoff,true);
});
test('a manual cancellation while the transfer notice is sending cannot resurrect the workflow',async t=>{
 let release,started;const start=new Promise(r=>started=r),f=await fixture(t,{reply:async()=>({handoff:true}),send:async()=>{started();await new Promise(r=>release=r);}}),flow=f.flow();
 const pending=f.engine.run(flow.id,1);await start;f.engine.cancelLead(1);release();await pending;assert.equal(f.engine.runs(flow.id)[0].status,'cancelled');assert.equal(f.sent.length,1);
});
