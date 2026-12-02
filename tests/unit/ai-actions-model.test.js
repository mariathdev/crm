import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateReply, DEFAULT_HANDOFF_MESSAGE } from '../../src/ai/index.js';
import { createAiPlatform } from '../../src/ai/platform.js';

const actionId = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';
const tools = [{ name:'consultar_horarios',description:'Consulta horários disponíveis na agenda.',parameters:{type:'object',properties:{date:{type:'string'}},required:['date'],additionalProperties:false},url:'https://secret.invalid/internal',headers:{Authorization:'secret-api-token'} }];
const resultText = JSON.stringify({reply:'Há um horário às 14h, no fuso informado.',handoff:false,attachmentId:null});
const response = body => ({ok:true,status:200,json:async()=>body});
const toolResult = {ok:true,status:'succeeded',data:{available:['2026-12-01T14:00:00-03:00']}};
const shape = {
  responses:{provider:'openai',model:'gpt-4.1-mini',first:{output:[{id:'rs_1',type:'reasoning',summary:[],encrypted_content:'opaque-reasoning'},{type:'function_call',id:'fc_1',call_id:'call_1',name:'consultar_horarios',arguments:'{"date":"2026-12-01"}'}]},final:{output:[{type:'message',role:'assistant',content:[{type:'output_text',text:resultText}]}]},read:body=>body.input.find(item=>item.type==='function_call_output'),declaration:body=>body.tools[0]},
  chat:{provider:'openai',model:'gpt-4-turbo',first:{choices:[{message:{role:'assistant',content:null,tool_calls:[{type:'function',id:'call_1',function:{name:'consultar_horarios',arguments:'{"date":"2026-12-01"}'}}]}}]},final:{choices:[{message:{role:'assistant',content:resultText}}]},read:body=>body.messages.find(item=>item.role==='tool'),declaration:body=>body.tools[0].function},
  claude:{provider:'claude',model:'claude-sonnet-4-6',first:{content:[{type:'text',text:'Consultando a agenda.'},{type:'tool_use',id:'call_1',name:'consultar_horarios',input:{date:'2026-12-01'}}]},final:{content:[{type:'text',text:resultText}]},read:body=>body.messages.at(-1).content[0],declaration:body=>body.tools[0]},
  gemini:{provider:'gemini',model:'gemini-2.5-flash',first:{candidates:[{content:{role:'model',parts:[{thought:true,text:'raciocínio privado'},{functionCall:{id:'call_1',name:'consultar_horarios',args:{date:'2026-12-01'}},thoughtSignature:'opaque-thought-signature'}]}}]},final:{candidates:[{content:{role:'model',parts:[{text:resultText}]}}]},read:body=>body.contents.at(-1).parts[0].functionResponse,declaration:body=>body.tools[0].functionDeclarations[0]}
};

for(const [protocol,fixture] of Object.entries(shape))test(`ações nativas ${protocol}: conversa preserva ferramentas, correlação e retorno real sem expor configuração`,async()=>{
  const requests=[],executed=[];
  const result=await generateReply({config:{provider:fixture.provider,model:fixture.model,instructions:'Atenda.'},apiKey:'fixture',incoming:'Há horário em 1 de dezembro?',tools,
    executeTool:async call=>{executed.push(call);return toolResult;},fetcher:async(url,init)=>{requests.push(JSON.parse(init.body));return response(requests.length===1?fixture.first:fixture.final);}});
  assert.equal(result.reply,'Há um horário às 14h, no fuso informado.');assert.equal(requests.length,2);assert.equal(executed.length,1);
  assert.deepEqual(executed[0],{name:'consultar_horarios',arguments:{date:'2026-12-01'},callId:'call_1'});
  assert.equal(fixture.declaration(requests[0]).name,'consultar_horarios');
  assert.ok(JSON.stringify(fixture.read(requests[1])).includes('2026-12-01T14:00:00-03:00'));
  assert.equal(JSON.stringify(requests).includes('secret.invalid'),false);assert.equal(JSON.stringify(requests).includes('secret-api-token'),false);
  assert.deepEqual(result.actions,[{name:'consultar_horarios',status:'succeeded',ok:true,preview:false}]);
  if(protocol==='responses'){assert.equal(requests[1].input.find(item=>item.type==='reasoning').encrypted_content,'opaque-reasoning');assert.deepEqual(requests[0].include,['reasoning.encrypted_content']);assert.equal(fixture.read(requests[1]).call_id,'call_1');}
  if(protocol==='chat'){assert.equal(requests[1].messages.at(-2).tool_calls[0].id,'call_1');assert.equal(fixture.read(requests[1]).tool_call_id,'call_1');}
  if(protocol==='claude'){assert.deepEqual(requests[1].messages.at(-2),{role:'assistant',content:fixture.first.content});assert.equal(fixture.read(requests[1]).tool_use_id,'call_1');}
  if(protocol==='gemini'){assert.equal(requests[0].generationConfig.responseMimeType,undefined);assert.deepEqual(requests[1].contents.at(-2),fixture.first.candidates[0].content);assert.equal(fixture.read(requests[1]).id,'call_1');}
});

test('transferência usa mensagem configurada em vez de texto inventado pela IA',async()=>{
  const result=await generateReply({config:{provider:'openai',handoffMessage:'Vou chamar nossa equipe para continuar.'},apiKey:'fixture',incoming:'Quero uma pessoa.',fetcher:async()=>response({output:[{content:[{type:'output_text',text:'{"handoff":true,"reply":"Sua reserva já foi confirmada!"}'}]}]})});
  assert.deepEqual(result,{handoff:true,handoffMessage:'Vou chamar nossa equipe para continuar.'});
});

for(const status of ['confirmation_required','preview','failed','uncertain'])test(`retorno ${status} encerra a rodada de modo determinístico sem confirmação falsa ou repetição`,async()=>{
  let requests=0,calls=0;
  const result=await generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Pode marcar.',tools,
    executeTool:async()=>{calls++;return {ok:!['failed','uncertain'].includes(status),status,confirmationPrompt:'Você confirma a reunião em 1 de dezembro às 14h?'};},
    fetcher:async()=>{requests++;return response(shape.responses.first);}});
  assert.equal(requests,1);assert.equal(calls,1);
  if(status==='confirmation_required'){assert.equal(result.reply,'Você confirma a reunião em 1 de dezembro às 14h?');assert.equal(result.awaitReply,true);}
  if(status==='preview'){assert.match(result.reply,/Simulação/);assert.match(result.reply,/Nenhuma consulta ou alteração externa/);}
  if(['failed','uncertain'].includes(status)){assert.equal(result.handoff,true);assert.equal(result.handoffMessage,DEFAULT_HANDOFF_MESSAGE);assert.match(result.operatorWarning,/consultar_horarios/);assert.match(result.operatorWarning,/antes de repetir/);}
});

test('ações não autorizadas, parâmetros inválidos e identificadores inválidos não chegam ao executor',async()=>{
  for(const mutate of [call=>call.name='invadir_outra_agenda',call=>call.arguments='{malformed',call=>delete call.call_id]){
    const data=structuredClone(shape.responses.first);mutate(data.output[1]);let calls=0;
    await assert.rejects(generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Oi',tools,executeTool:async()=>{calls++;return toolResult;},fetcher:async()=>response(data)}),error=>error.code==='AI_ACTION_INVALID');
    assert.equal(calls,0);
  }
});

test('mensagem mais recente invalida ferramenta antes de efeitos externos e resposta depois de executar',async()=>{
  let current=true,calls=0;
  await assert.rejects(generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Oi',tools,isCurrent:()=>current,executeTool:async()=>{calls++;return toolResult;},fetcher:async()=>{current=false;return response(shape.responses.first);}}),error=>error.code==='AI_TURN_STALE');
  assert.equal(calls,0);
  current=true;
  await assert.rejects(generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Oi',tools,isCurrent:()=>current,executeTool:async()=>{calls++;current=false;return toolResult;},fetcher:async()=>response(shape.responses.first)}),error=>error.code==='AI_TURN_STALE');
  assert.equal(calls,1);
});

test('no máximo quatro ações são executadas em uma resposta, mesmo se o modelo insistir',async()=>{
  let calls=0,requests=0;
  await assert.rejects(generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Oi',tools,executeTool:async()=>{calls++;return toolResult;},fetcher:async()=>{requests++;const data=structuredClone(shape.responses.first);data.output[1].call_id='call_'+requests;return response(data);}}),error=>error.code==='AI_ACTION_LIMIT');
  assert.equal(calls,4);assert.equal(requests,5);
});

test('sequência de arquivos é enviada em conjunto e limites de tamanho são aplicados antes do provedor',async()=>{
  let requests=0;
  const mediaList=[{kind:'image',mime:'image/png',name:'um.png',bytes:Buffer.from('first')},{kind:'image',mime:'image/png',name:'dois.png',bytes:Buffer.from('second')}];
  await generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Veja ambos.',mediaList,fetcher:async(url,init)=>{requests++;const payload=JSON.parse(init.body);assert.equal(payload.input[0].content.filter(item=>item.type==='input_image').length,2);return response(shape.responses.final);}});
  await assert.rejects(generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Veja.',mediaList:Array.from({length:11},()=>mediaList[0]),fetcher:async()=>{requests++;return response(shape.responses.final);}}),/excederam/);
  assert.equal(requests,1);
});

function platformFixture(t,extra={}){
  const directory=mkdtempSync(join(tmpdir(),'leadz-ai-actions-model-'));
  const platform=createAiPlatform({directory,fetcher:async(url,init)=>response(init.method==='GET'?{data:[{id:'gpt-4.1-mini'}]}:{output:[{content:[{type:'output_text',text:'OK'}]}]}),...extra});
  t.after(()=>{platform.close();rmSync(directory,{recursive:true,force:true});});
  return {directory,platform};
}

test('configuração normaliza agentes antigos e valida segundos, aviso obrigatório e ações por empresa',async t=>{
  const registry={get:id=>{if(id!==actionId)throw new Error('missing');return {id};}};
  const {directory,platform}=platformFixture(t,{actionRegistry:registry});
  const agent=platform.createAgent({name:'Comercial',actionIds:[actionId,actionId]});
  assert.equal(agent.responseDelaySeconds,8);assert.equal(agent.handoffMessage,DEFAULT_HANDOFF_MESSAGE);assert.deepEqual(agent.actionIds,[actionId]);
  for(const value of [null,'8',1.5,-1,121])assert.throws(()=>platform.updateAgent(agent.id,{responseDelaySeconds:value}),error=>error.status===400);
  for(const value of [null,'', ' '.repeat(2),'x'.repeat(1001)])assert.throws(()=>platform.updateAgent(agent.id,{handoffMessage:value}),error=>error.status===400);
  for(const value of [null,'wrong',['wrong'],[otherId]])assert.throws(()=>platform.updateAgent(agent.id,{actionIds:value}),error=>error.status===400);
  const raw=new DatabaseSync(join(directory,'ai.sqlite'));raw.prepare('UPDATE agents SET config=? WHERE id=?').run(JSON.stringify({provider:'openai',training:{identity:'',knowledge:'',rules:'',transfer:''},attachmentIds:[],enabled:false,isDefault:false}),agent.id);raw.close();
  const legacy=platform.getAgent(agent.id);assert.equal(legacy.responseDelaySeconds,8);assert.equal(legacy.handoffMessage,DEFAULT_HANDOFF_MESSAGE);assert.deepEqual(legacy.actionIds,[]);
  platform.updateAgent(agent.id,{name:'Renomeado'});assert.equal(platform.getAgent(agent.id).responseDelaySeconds,8);
});

test('plataforma revalida ações em uso, preserva confirmação confiável e playground força simulação',async t=>{
  const calls=[];let allowed=true,captured;
  const registry={get:id=>({id}),catalogFor:ids=>allowed&&ids.includes(actionId)?tools:[],execute:async value=>{calls.push(value);return value.dryRun?{ok:true,status:'preview'}:toolResult;}};
  const {platform}=platformFixture(t,{actionRegistry:registry,generate:async input=>{captured=input;return input.executeTool?{reply:'Teste',result:await input.executeTool({name:'consultar_horarios',arguments:{date:'2026-12-01',confirmationText:'sim inventado'},callId:'call_1'})}:{reply:'Sem ações'};}});
  await platform.saveCredential('openai','fixture-token-not-real');
  const agent=platform.createAgent({name:'Agenda',enabled:true,actionIds:[actionId]});
  await platform.respond({agentId:agent.id,incoming:'sim\nNão, ainda não!',executionContext:{leadId:10,account:'number-A',turnId:'turn-A',confirmationText:'Não, ainda não!',isCurrent:()=>true}});
  assert.equal(calls[0].dryRun,false);assert.equal(calls[0].context.confirmationText,'Não, ainda não!');assert.equal(calls[0].context.leadId,10);
  assert.equal(captured.tools[0].name,'consultar_horarios');
  const preview=await platform.testAgent(agent.id,'Pode marcar!');assert.equal(preview.actionMode,'preview');assert.equal(calls[1].dryRun,true);
  allowed=false;const denied=await captured.executeTool({name:'consultar_horarios',arguments:{date:'2026-12-01'},callId:'call_2'});assert.equal(denied.ok,false);assert.equal(calls.length,2);
});

test('desativar o agente durante geração cancela o turno em vez de fingir erro de provedor',async t=>{
  let platform,agent;
  ({platform}=platformFixture(t,{generate:async()=>{platform.updateAgent(agent.id,{enabled:false});return {reply:'Resposta antiga'};}}));
  await platform.saveCredential('openai','fixture-token-not-real');agent=platform.createAgent({name:'Comercial',enabled:true});
  await assert.rejects(platform.respond({agentId:agent.id,incoming:'Oi'}),error=>error.code==='AI_TURN_STALE');
});

test('o agente pode aguardar escolha ou dados faltantes antes de avançar o fluxo',async()=>{
  const result=await generateReply({config:{provider:'openai'},apiKey:'fixture',incoming:'Quero marcar uma reunião.',fetcher:async()=>response({output:[{content:[{type:'output_text',text:JSON.stringify({reply:'Qual data e fuso você prefere?',awaitReply:true,handoff:false})}]}]})});
  assert.equal(result.awaitReply,true);assert.equal(result.reply,'Qual data e fuso você prefere?');
});
