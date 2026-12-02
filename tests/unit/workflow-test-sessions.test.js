import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm,readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkflowTestSessions } from '../../src/workflow/trial-sessions.js';

const alice={id:'alice'},bob={id:'bob'};
const graph=nodes=>({start:nodes[0].id,nodes});
const aiGraph=graph([{id:'ai',type:'ai',agentId:'agent-one',next:'after'},{id:'after',type:'message',body:'Após concluir'}]);
async function fixture(t,{respond=async()=>({reply:'Como posso ajudar?'}),configured=true,delay=0,sessionTtlMs=7200000,isActorAllowed=()=>true}={}){
 const directory=await mkdtemp(join(tmpdir(),'follow-workflow-sandbox-')),calls=[],source={id:'source-flow',name:'Fluxo original pausado',enabled:false,graph:aiGraph};let now=Date.now();
 const agent={id:'agent-one',provider:'openai',enabled:false,responseDelaySeconds:delay,training:{success:'Cliente confirmou o diagnóstico.',loss:'Cliente fora do perfil.'},attachmentIds:[]};
 const crm={quickReplies:()=>[]};
 const platform={getAgent:id=>{assert.equal(id,'agent-one');return{...agent};},provider:()=>({configured}),respond:async input=>{calls.push(input);return respond(input,calls.length);}};
 const service=createWorkflowTestSessions({directory,workspaceId:'company-a',workflows:{get:id=>id==='source-flow'?source:null},aiPlatform:platform,crm,now:()=>now,sessionTtlMs,isActorAllowed});
 t.after(async()=>{service.close();await rm(directory,{recursive:true,force:true});});return{directory,service,calls,agent,source,advanceWall:ms=>now+=ms};
}
test('interactive testing runs the actual engine with choices, timers, conditions, tags, HTTP and pipeline movement in isolation',async t=>{
 const f=await fixture(t),draft=graph([{id:'tag',type:'tag',label:'Teste',next:'choice'},{id:'choice',type:'choice',body:'Qual caminho?',options:[{label:'Comercial',next:'wait'},{label:'Sair',next:'stop'}]},{id:'wait',type:'delay',seconds:5,next:'http'},{id:'http',type:'http',url:'https://example.com/hook?token=private-source',headers:{Authorization:'Bearer private-source'},body:'{"token":"private-source"}',next:'stage'},{id:'stage',type:'stage',stageId:'qualificado',pipelineId:'b2b',next:'condition'},{id:'condition',type:'condition',field:'tag',operator:'equals',value:'Teste',yes:'done',no:'stop'},{id:'done',type:'message',body:'Olá {{name}}, seu lead está em {{stage}}.'},{id:'stop',type:'stop'}]);
 let session=await f.service.create({graph:draft,mode:'scripted',lead:{id:999,channel:'whatsapp',address:'real-customer',name:'Alice QA'}},alice);
 assert.equal(session.run.status,'waiting_input');assert.equal(session.choices[0].label,'Comercial');assert.deepEqual(session.lead.labels,['Teste']);assert.equal(session.lead.id,1);assert.equal(session.lead.channel,'demo');assert.match(session.lead.address,/^test:/);
 session=await f.service.send(session.id,{message:'1',eventId:'option'},alice);assert.equal(session.run.status,'waiting_delay');session=await f.service.advance(session.id,{seconds:4},alice);assert.equal(session.actions.some(action=>action.type==='http'),false);session=await f.service.advance(session.id,{next:true},alice);
 assert.equal(session.run.status,'completed');assert.equal(session.lead.stage,'qualificado');assert.equal(session.lead.pipeline_id,'b2b');assert.equal(session.actions.find(action=>action.type==='http').simulated,true);assert.match(session.messages.at(-1).body,/Alice QA/);assert.equal(JSON.stringify(session).includes('private-source'),false);assert.equal(f.source.enabled,false);assert.deepEqual(f.source.graph,aiGraph);assert.equal(f.calls.length,0);
});
test('HTTP failure fixtures follow the real error branch without a network request',async t=>{
 const f=await fixture(t),draft=graph([{id:'http',type:'http',url:'https://example.com/hook',next:'okay',error:'bad'},{id:'okay',type:'message',body:'Sucesso'},{id:'bad',type:'message',body:'Falha prevista'}]);
 const session=await f.service.create({graph:draft,mode:'scripted',httpResponses:{http:{status:503}}},alice);assert.equal(session.messages.at(-1).body,'Falha prevista');assert.equal(session.actions[0].status,503);assert.ok(session.logs.some(log=>log.status==='error_branch'));
});
test('real AI uses the configured agent with conversation history while every external action remains in dry-run mode',async t=>{
 const f=await fixture(t,{respond:async(input,turn)=>turn===1?{reply:'Qual seu objetivo?'}:{reply:'Diagnóstico confirmado.',conversationStatus:'success',completionReason:'O cliente confirmou o diagnóstico.'}});
 let session=await f.service.create({flowId:'source-flow',mode:'real',message:'Olá'},alice);assert.equal(session.run.nodeId,'ai');assert.equal(session.run.status,'waiting_input');assert.equal(f.calls[0].allowDisabled,true);assert.equal(f.calls[0].dryRun,true);assert.deepEqual(f.calls[0].history,[]);assert.equal(f.calls[0].executionContext.lead.address,session.lead.address);assert.ok(f.calls[0].executionContext.now()>=Date.now()-1000);
 session=await f.service.send(session.id,{message:'Confirmo o diagnóstico',scriptedReply:{handoff:true}},alice);assert.equal(session.run.status,'completed');assert.equal(session.lead.handoff,false);assert.deepEqual(f.calls[1].history,[{role:'user',text:'Olá'},{role:'assistant',text:'Qual seu objetivo?'}]);assert.equal(session.messages.at(-1).body,'Após concluir');assert.equal(session.actions.filter(action=>action.type==='ai').at(-1).conversationStatus,'success');
});
test('scripted replies are explicitly separated from live AI and repeated input IDs do not enqueue another scripted answer',async t=>{
 const f=await fixture(t,{configured:false});let session=await f.service.create({flowId:'source-flow',mode:'scripted',message:'Olá',scriptedReplies:[{reply:'Resposta um'}]},alice);assert.equal(session.aiUsesConfiguredProvider,false);assert.equal(session.mode,'scripted');assert.equal(session.messages.at(-1).body,'Resposta um');
 session=await f.service.send(session.id,{message:'Outra pergunta',eventId:'repeat',scriptedReply:{reply:'Resposta dois'}},alice);assert.equal(session.messages.at(-1).body,'Resposta dois');const count=session.messages.length;
 session=await f.service.send(session.id,{message:'Outra pergunta',eventId:'repeat',scriptedReply:{reply:'Não deve ser consumida'}},alice);assert.equal(session.messages.length,count);assert.equal(session.scriptedRepliesRemaining,0);assert.equal(f.calls.length,0);
 await assert.rejects(f.service.create({flowId:'source-flow',mode:'real'},alice),{status:409});
});
test('tests are owner-scoped, expire with wall time and delete their private execution files',async t=>{
 const f=await fixture(t,{sessionTtlMs:1000}),session=await f.service.create({flowId:'source-flow',mode:'scripted'},alice);assert.throws(()=>f.service.get(session.id,bob),{status:404});await assert.rejects(f.service.send(session.id,{message:'Privado'},bob),{status:404});assert.equal((await readdir(join(f.directory,'workflow-tests'))).length,1);
 f.advanceWall(1001);assert.throws(()=>f.service.get(session.id,alice),{status:404});assert.deepEqual(await readdir(join(f.directory,'workflow-tests')),[]);
});
test('consecutive input during live generation invalidates the stale reply and is preserved for the replacement turn',async t=>{
 let release,started;const start=new Promise(resolve=>started=resolve);const f=await fixture(t,{respond:async(input,turn)=>turn===1?{reply:'Primeira resposta.'}:turn===2?new Promise(resolve=>{release=()=>resolve({reply:'Resposta velha.',conversationStatus:'success',completionReason:'Concluído antes da informação nova.'});started();}):{reply:'Considerando todas as informações.'}});
 const session=await f.service.create({flowId:'source-flow',mode:'real',message:'Olá'},alice),running=f.service.send(session.id,{message:'Parte um',eventId:'one'},alice);await start;
 const buffered=await f.service.send(session.id,{message:'Parte dois',eventId:'two'},alice);assert.equal(buffered.busy,true);release();await running;const result=await f.service.advance(session.id,{seconds:0},alice);assert.equal(f.calls.length,3);assert.equal(f.calls[2].incoming,'Parte um\nParte dois');assert.equal(result.messages.some(message=>message.body==='Resposta velha.'),false);assert.equal(result.run.status,'waiting_input');
});
test('closing a busy test prevents a late model response and deletes the private data after the request settles',async t=>{
 let release,started;const start=new Promise(resolve=>started=resolve),f=await fixture(t,{respond:async(input,turn)=>turn===1?{reply:'Começo'}:new Promise(resolve=>{release=()=>resolve({reply:'Não deve aparecer'});started();})});
 const session=await f.service.create({flowId:'source-flow',mode:'real'},alice),pending=f.service.send(session.id,{message:'Consulta longa'},alice);await start;assert.deepEqual(f.service.remove(session.id,alice),{removed:true});release();await assert.rejects(pending,{status:404});await new Promise(resolve=>setTimeout(resolve,0));assert.throws(()=>f.service.get(session.id,alice),{status:404});assert.deepEqual(await readdir(join(f.directory,'workflow-tests')),[]);
});
test('test timers progress with wall time without requiring manual acceleration',async t=>{
 const f=await fixture(t),session=await f.service.create({graph:graph([{id:'wait',type:'delay',seconds:2,next:'done'},{id:'done',type:'message',body:'Tempo real cumprido'}]),mode:'real'},alice);
 assert.equal(session.hasAi,false);assert.equal(session.aiUsesConfiguredProvider,false);assert.equal(session.run.status,'waiting_delay');f.advanceWall(2100);f.service.prune();await new Promise(resolve=>setTimeout(resolve,0));const updated=f.service.get(session.id,alice);assert.equal(updated.run.status,'completed');assert.equal(updated.messages.at(-1).body,'Tempo real cumprido');
});
test('a revoked actor cannot spend provider credits through a pending test timer',async t=>{
 let authorized=true;const f=await fixture(t,{delay:5,isActorAllowed:()=>authorized}),session=await f.service.create({flowId:'source-flow',mode:'real'},alice);assert.equal(session.hasAi,true);assert.equal(f.calls.length,0);authorized=false;f.advanceWall(6000);f.service.prune();await new Promise(resolve=>setTimeout(resolve,0));assert.equal(f.calls.length,0);assert.throws(()=>f.service.get(session.id,alice),{status:404});
});

test('AI handoff keeps the real tester active through timers and downstream customer choices',async t=>{
 const f=await fixture(t),draft=graph([{id:'ai',type:'ai',agentId:'agent-one',next:'delay'},{id:'delay',type:'delay',seconds:8,next:'choice'},{id:'choice',type:'choice',body:'Qual período prefere para a equipe retornar?',options:[{label:'Manhã',next:'done'}]},{id:'done',type:'message',body:'Retorno solicitado para a manhã.'}]);
 let session=await f.service.create({graph:draft,mode:'scripted',message:'Olá',scriptedReplies:[{handoff:true}]},alice);
 assert.equal(session.run.status,'waiting_delay');assert.equal(session.lead.handoff,true);assert.equal(session.messages.length,2);assert.equal(session.messages.at(-1).senderKind,'ai');
 session=await f.service.advance(session.id,{next:true},alice);assert.equal(session.run.status,'waiting_input');assert.match(session.messages.at(-1).body,/Qual período/);
 session=await f.service.send(session.id,{message:'1',eventId:'human-choice'},alice);assert.equal(session.run.status,'completed');assert.equal(session.lead.handoff,true);assert.equal(session.messages.at(-1).body,'Retorno solicitado para a manhã.');
});

test('workflow AI receives its first turn intact after more than twelve turns',async t=>{
 const f=await fixture(t);const first=('Meu código é VERDE-875. '+ 'Detalhe inicial. '.repeat(100)).trim();let session=await f.service.create({flowId:'source-flow',mode:'real',message:first},alice);
 for(let n=0;n<16;n++)session=await f.service.send(session.id,{message:'Parte '+n,eventId:'long-memory-'+n},alice);
 assert.equal(f.calls.at(-1).history.length,32);assert.equal(f.calls.at(-1).history[0].text,first);assert.equal(session.messages[0].body,first);
});
