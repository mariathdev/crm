import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAiPlatform, AiPlatformError } from '../../src/ai/platform.js';
import { assertPrivateStorageFiles, temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const fakeToken = 'fixture-token-not-a-real-credential';
const catalog = {
  openai:{data:[{id:'gpt-4.1-mini'},{id:'gpt-5'},{id:'text-embedding-3-small'},{id:'gpt-image-1'},{id:'whisper-1'}]},
  claude:{data:[{id:'claude-haiku-4-5',display_name:'Claude Haiku 4.5'},{id:'claude-sonnet-4-6',display_name:'Claude Sonnet 4.6'}],has_more:false},
  gemini:{models:[{name:'models/gemini-2.5-flash',displayName:'Gemini Flash',supportedGenerationMethods:['generateContent']},{name:'models/gemini-2.5-pro',supportedGenerationMethods:['generateContent']},{name:'models/text-embedding-004',supportedGenerationMethods:['embedContent']}]}
};
function replyPayload(provider,value='OK') {
  if(provider==='openai')return {output:[{content:[{type:'output_text',text:value}]}]};
  if(provider==='claude')return {content:[{type:'text',text:value}]};
  return {candidates:[{content:{parts:[{text:value}]}}]};
}
function providerOf(url){return url.includes('openai.com')?'openai':url.includes('anthropic.com')?'claude':'gemini';}
function response(value,status=200){return {ok:status>=200&&status<300,status,json:async()=>value};}
function workspace(t,options={},fixtureOptions) {
  const {directory,resources}=temporaryDirectory(t,'leadz-ai-platform-',fixtureOptions);
  const platform=createAiPlatform({directory,...options});
  resources.defer(()=>platform.close());
  return {directory,platform};
}
function upload(name,body,mime='text/plain'){return {name,mime,data:Buffer.from(body).toString('base64')};}

for(const id of ['openai','claude','gemini'])test(`token ${id}: lista real + geração curta são exigidas antes de guardar`,async t=>{
  const calls=[];const {directory,platform}=workspace(t,{fetcher:async(url,init)=>{calls.push({url,init});const provider=providerOf(url);return response(init.method==='GET'?catalog[provider]:replyPayload(provider));}},{privateStorage:true});
  const saved=await platform.saveCredential(id,fakeToken);
  assert.equal(calls.length,2);assert.equal(saved.validationStatus,'valid');assert.equal(saved.configured,true);assert.ok(saved.validatedAt);
  assert.ok(saved.models.length>=2);assert.ok(saved.models.every(model=>model.powerLabel&&model.costLabel));
  assert.ok(!JSON.stringify(platform.providers()).includes(fakeToken));
  assert.equal(readFileSync(join(directory,'ai.sqlite')).includes(Buffer.from(fakeToken)),false);
  assert.equal(readFileSync(join(directory,'ai.sqlite-wal')).includes(Buffer.from(fakeToken)),false);
  assertPrivateStorageFiles(directory,'ai-vault.key');
  if(id==='openai')assert.ok(!saved.models.some(model=>model.id.includes('embedding')||model.id.includes('image')));
  if(id==='gemini')assert.ok(!calls[0].url.includes(fakeToken));
});

test('token inválido e cota preservam uma credencial já validada',async t=>{
  let status=200;
  const {platform}=workspace(t,{fetcher:async(url,init)=>response(status===200?(init.method==='GET'?catalog.openai:replyPayload('openai')):{error:{message:'sensitive echoed token '+fakeToken}},status)});
  await platform.saveCredential('openai',fakeToken);
  status=401;await assert.rejects(platform.saveCredential('openai','invalid-fixture-token'),error=>error.status===401&&!error.message.includes(fakeToken));
  assert.equal(platform.key('openai'),fakeToken);
  status=429;await assert.rejects(platform.testProvider('openai'),error=>error.status===429&&error.code==='provider_quota');
  assert.equal(platform.providers()[0].validationStatus,'error');
});

test('falha da geração não é anunciada como chave conectada',async t=>{
  const {platform}=workspace(t,{fetcher:async(url,init)=>init.method==='GET'?response(catalog.openai):response({error:{}},429)});
  await assert.rejects(platform.saveCredential('openai',fakeToken),error=>error.code==='provider_quota');
  assert.equal(platform.providers()[0].configured,false);
});

test('catálogo pagina Claude e Gemini sem perder modelos',async t=>{
  const calls=[];const {platform}=workspace(t,{fetcher:async(url,init)=>{calls.push(url);if(init.method==='POST')return response(replyPayload(providerOf(url)));if(url.includes('anthropic'))return response(url.includes('after_id')?{data:[{id:'claude-sonnet-4-6'}],has_more:false}:{data:[{id:'claude-haiku-4-5'}],has_more:true,last_id:'claude-haiku-4-5'});return response(url.includes('pageToken')?{models:[{name:'models/gemini-2.5-pro',supportedGenerationMethods:['generateContent']}]}:{models:[{name:'models/gemini-2.5-flash',supportedGenerationMethods:['generateContent']}],nextPageToken:'next'});}});
  const claude=await platform.saveCredential('claude',fakeToken);assert.equal(claude.models.length,2);assert.ok(calls.some(url=>url.includes('after_id=')));
  const gemini=await platform.saveCredential('gemini',fakeToken);assert.equal(gemini.models.length,2);assert.ok(calls.some(url=>url.includes('pageToken=next')));
});

test('agentes são independentes, duplicam conhecimento e têm um padrão único',async t=>{
  const {platform}=workspace(t);const first=platform.createAgent({name:'Vendas',enabled:true,isDefault:true,training:{identity:'Equipe Follow Leadz'}});
  const second=platform.createAgent({name:'Pós-venda',enabled:true,isDefault:true});
  assert.equal(platform.getAgent(first.id).isDefault,false);assert.equal(platform.defaultAgent().id,second.id);
  await platform.addKnowledge(first.id,upload('precos.txt','Serviço premium custa R$ 900.'));
  const duplicate=platform.duplicateAgent(first.id);
  assert.equal(duplicate.enabled,false);assert.equal(duplicate.isDefault,false);assert.equal(duplicate.knowledgeCount,1);
  assert.equal(duplicate.training.identity,first.training.identity);
  platform.deleteAgent(first.id);assert.equal(platform.listKnowledge(duplicate.id).length,1);
});

test('conhecimento é extraído, recuperado e passado à geração com origem',async t=>{
  let captured;
  const {platform}=workspace(t,{fetcher:async(url,init)=>response(init.method==='GET'?catalog.openai:replyPayload('openai')),generate:async value=>{captured=value;return {reply:'O plano custa R$ 900.',attachmentId:null};}});
  await platform.saveCredential('openai',fakeToken);
  const agent=platform.createAgent({name:'Comercial',enabled:true,provider:'openai',attachmentIds:[7],training:{identity:'Atendente'}});
  const doc=await platform.addKnowledge(agent.id,upload('catalogo.md','# Preços\nO plano premium custa R$ 900 mensais.\nSuporte de segunda a sexta.'));
  const result=await platform.respond({agentId:agent.id,incoming:'Quanto custa o plano premium?',attachments:[{id:7},{id:99}]});
  assert.ok(captured.knowledge.some(item=>item.text.includes('R$ 900')));assert.equal(captured.apiKey,fakeToken);assert.deepEqual(captured.attachments,[{id:7}]);
  assert.equal(result.knowledgeUsed[0].name,'catalogo.md');assert.equal(doc.status,'ready');assert.ok(doc.characters>10);
  platform.updateAgent(agent.id,{enabled:false});await assert.rejects(platform.respond({agentId:agent.id,incoming:'Oi'}),error=>error.status===409);
  await platform.testAgent(agent.id,'Oi');
});

function pdfFixture(message){
  const stream=`BT /F1 12 Tf 50 700 Td (${message}) Tj ET`;
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R] /Count 1 >>','<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let value='%PDF-1.4\n';const offsets=[0];objects.forEach((object,index)=>{offsets.push(Buffer.byteLength(value));value+=`${index+1} 0 obj\n${object}\nendobj\n`;});const xref=Buffer.byteLength(value);value+=`xref\n0 6\n0000000000 65535 f \n${offsets.slice(1).map(offset=>String(offset).padStart(10,'0')+' 00000 n ').join('\n')}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;return Buffer.from(value);
}

test('PDF tem extração real de texto em vez de apenas guardar anexo',async t=>{
  const {platform}=workspace(t);const agent=platform.createAgent({name:'PDF'});
  const doc=await platform.addKnowledge(agent.id,upload('servicos.pdf',pdfFixture('Consultoria de vendas e atendimento.')));
  assert.ok(doc.characters>20);assert.ok(platform.knowledgeFor(agent.id,'Consultoria').knowledge[0].text.includes('Consultoria de vendas'));
});

test('DOCX tem extração real e HTML é transformado em texto',async t=>{
  const {platform}=workspace(t);const agent=platform.createAgent({name:'Documentos'});
  const {default:JSZip}=await import('jszip');const zip=new JSZip();
  zip.file('[Content_Types].xml','<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Atendemos de segunda a sexta das nove as dezoito.</w:t></w:r></w:p></w:body></w:document>');
  const doc=await platform.addKnowledge(agent.id,upload('horarios.docx',await zip.generateAsync({type:'nodebuffer'})));
  assert.ok(doc.characters>20);assert.ok(platform.knowledgeFor(agent.id,'horarios').knowledge[0].text.includes('segunda a sexta'));
  await platform.addKnowledge(agent.id,upload('site.html','<h1>Serviços</h1><script>leak()</script><p>Consultoria &amp; CRM</p>'));
  assert.ok(!platform.knowledgeFor(agent.id,'CRM').knowledge.some(item=>item.text.includes('leak()')));
});

test('imagens são conhecimento visual e arquivos incompatíveis falham com mensagem clara',async t=>{
  const {platform}=workspace(t);const agent=platform.createAgent({name:'Materiais'});
  await platform.addKnowledge(agent.id,upload('tabela.png',Buffer.from('89504e470d0a1a0a00000000','hex')));
  assert.equal(platform.knowledgeFor(agent.id,'Tabela').knowledgeMedia.length,1);
  await assert.rejects(platform.addKnowledge(agent.id,upload('malware.exe','test')),error=>error.status===400);
  await assert.rejects(platform.addKnowledge(agent.id,upload('binary.txt',Buffer.from([0xff,0xfe,0x00]))),error=>error.status===400);
  await assert.rejects(platform.addKnowledge(agent.id,upload('invalid.pdf','not-pdf')),error=>error.status===400);
});

test('credenciais e agentes persistem; desconectar também bloqueia fallback do env',async t=>{
  const env=process.env.OPENAI_API_KEY;process.env.OPENAI_API_KEY='environment-fixture-token';t.after(()=>{if(env===undefined)delete process.env.OPENAI_API_KEY;else process.env.OPENAI_API_KEY=env;});
  const {directory,resources}=temporaryDirectory(t,'leadz-ai-reopen-');
  const fetcher=async(url,init)=>response(init.method==='GET'?catalog.openai:replyPayload('openai'));
  let platform=createAiPlatform({directory,fetcher});
  resources.defer(()=>platform?.close());
  await platform.saveCredential('openai',fakeToken);const agent=platform.createAgent({name:'Persistente'});
  platform.close();platform=null;
  platform=createAiPlatform({directory,fetcher});
  assert.equal(platform.key('openai'),fakeToken);assert.equal(platform.getAgent(agent.id).name,'Persistente');
  platform.removeCredential('openai');assert.equal(platform.key('openai'),null);assert.equal(platform.providers()[0].configured,false);
});

test('migração legada não duplica nem perde instruções',t=>{
  const {platform}=workspace(t);const config={provider:'claude',model:'claude-sonnet-4-6',instructions:'Mensagem antiga',enabled:true,attachmentIds:[4]};
  const first=platform.migrateLegacy(config,'conta1');const again=platform.migrateLegacy(config,'conta1');assert.equal(first.id,again.id);assert.equal(first.instructions,'Mensagem antiga');assert.equal(platform.listAgents().length,1);
});

test('runtime de cada provedor recebe token da interface, conhecimento e imagem sem usar env',async t=>{
  const {generateReply}=await import('../../src/ai/index.js');
  for(const provider of ['openai','claude','gemini']){
    let payload,headers;
    const result=await generateReply({apiKey:fakeToken,config:{provider,instructions:'Atenda de forma breve.'},history:[],incoming:'Qual o horário?',attachments:[],knowledge:[{name:'horarios.txt',text:'Atendimento até as 18h.'}],knowledgeMedia:[{kind:'image',mime:'image/png',name:'tabela.png',bytes:Buffer.from('png-fixture')}],fetcher:async(url,init)=>{headers=init.headers;payload=JSON.parse(init.body);return response(replyPayload(provider,JSON.stringify({reply:'Até as 18h.',attachmentId:null,handoff:false})));}});
    assert.equal(result.reply,'Até as 18h.');assert.ok(JSON.stringify(payload).includes('Atendimento até as 18h.'));assert.ok(JSON.stringify(payload).includes(Buffer.from('png-fixture').toString('base64')));
    assert.ok(Object.values(headers).some(value=>String(value).includes(fakeToken)));
  }
});

test('modelos OpenAI de chat legados usam endpoint compatível no teste e na resposta',async t=>{
  const {generateReply}=await import('../../src/ai/index.js');let called;
  const result=await generateReply({apiKey:fakeToken,config:{provider:'openai',model:'gpt-3.5-turbo',instructions:'Atenda.'},incoming:'Oi',history:[],attachments:[],fetcher:async(url,init)=>{called=url;assert.ok(JSON.parse(init.body).messages[0].content.includes('Atenda.'));return response({choices:[{message:{content:JSON.stringify({reply:'Olá!',handoff:false})}}]});}});
  assert.equal(result.reply,'Olá!');assert.ok(called.endsWith('/chat/completions'));
});

test('migração v0.9 restaura os campos guiados, preserva extras e mantém dados desconhecidos intactos',t=>{
  const {platform}=workspace(t);
  const legacy='Treinamento Follow Leadz (v1)\n'+JSON.stringify({'Identidade e tom':'Somos a Follow Leadz, com tom próximo.','Produtos e serviços':'CRM e automação comercial.','Regras do atendimento':'Atenda das 9h às 18h.','Transferência para pessoa':'Transfira reclamações para a equipe.','Instruções adicionais':'Não prometa descontos.'});
  const migrated=platform.migrateLegacy({provider:'openai',instructions:legacy,enabled:false},'legacy-guided');
  assert.deepEqual(migrated.training,{identity:'Somos a Follow Leadz, com tom próximo.',knowledge:'CRM e automação comercial.',rules:'Atenda das 9h às 18h.',transfer:'Transfira reclamações para a equipe.',success:'',loss:''});
  assert.equal(migrated.instructions,'Não prometa descontos.');
  const reopened=platform.getAgent(migrated.id);assert.deepEqual(reopened.training,migrated.training);assert.equal(platform.migrateLegacy({instructions:legacy},'legacy-guided').id,migrated.id);
  platform.updateAgent(migrated.id,{training:{identity:'Tom atualizado.'}});
  assert.equal(platform.getAgent(migrated.id).training.knowledge,'CRM e automação comercial.');
  for(const [source,instructions]of [
    ['unknown-prefix','Treinamento Follow Leadz (v9)\n{"Identidade e tom":"Nova"}'],
    ['malformed','Treinamento Follow Leadz (v1)\n{"Identidade e tom":'],
    ['unknown-field','Treinamento Follow Leadz (v1)\n{"Identidade e tom":"Nova","Campo futuro":"Preservar"}'],
    ['non-string-field','Treinamento Follow Leadz (v1)\n{"Identidade e tom":42}']
  ]){
    const agent=platform.migrateLegacy({instructions},source);
    assert.equal(agent.instructions,instructions);assert.deepEqual(agent.training,{identity:'',knowledge:'',rules:'',transfer:'',success:'',loss:''});
  }
});

test('recuperação usa history.text do CRM para continuar o assunto em perguntas curtas',async t=>{
  const {platform}=workspace(t);const agent=platform.createAgent({name:'Contexto'});
  await platform.addKnowledge(agent.id,upload('geral.txt','Quanto custa um atendimento geral? Há uma tabela de preços na recepção.'));
  await platform.addKnowledge(agent.id,upload('implantes.txt','Detalhes sobre implantes odontológicos incluem avaliação e acompanhamento especializado.'));
  const baseline=platform.knowledgeFor(agent.id,'Quanto custa?');
  const continued=platform.knowledgeFor(agent.id,'Quanto custa?',[{role:'user',text:'Estou procurando mais detalhes sobre implantes odontológicos.'}]);
  assert.equal(continued.knowledge[0].name,'implantes.txt');
  assert.equal(baseline.knowledge[0].name,'geral.txt');
});

for(const provider of ['openai','claude','gemini'])test(`agent test ${provider} receives only approved sendable files and returns a local preview`,async t=>{
 let captured;const assets=[{id:7,title:'Foto do produto',audio_id:31,attachment:{kind:'image',name:'produto.png',mime:'image/png'}},{id:8,title:'Documento não autorizado',audio_id:32,attachment:{kind:'document',name:'interno.pdf',mime:'application/pdf'}},{id:9,title:'Áudio não compartilhável pela IA',audio_id:33,attachment:{kind:'audio',name:'audio.ogg',mime:'audio/ogg'}}];
 const {platform}=workspace(t,{attachmentCatalog:()=>assets,fetcher:async(url,init)=>response(init.method==='GET'?catalog[providerOf(url)]:replyPayload(providerOf(url))),generate:async input=>{captured=input;return{reply:'Segue a foto.',attachmentId:7};}});
 await platform.saveCredential(provider,fakeToken);const agent=platform.createAgent({name:'Envios QA',provider,enabled:false,attachmentIds:[7,9]});
 let body;await platform.handleRoute({path:'/api/ai/agents/'+agent.id+'/test',method:'POST',request:{},response:{},readJson:async()=>({message:'Consegue me mandar uma foto?',attachments:[assets[1]]}),json:(res,status,result)=>{assert.equal(status,200);body=result;}});
 assert.deepEqual(captured.attachments,[{id:7,title:assets[0].title,kind:'image',name:'produto.png',mime:'image/png'}]);assert.equal(body.attachmentId,7);assert.equal(body.attachment.url,'/api/media/31');assert.equal(body.attachment.simulated,true);assert.equal(body.actionMode,'preview');assert.equal(body.attachment.name,'produto.png');assert.ok(!JSON.stringify(captured.attachments).includes('interno'));
});
for(const change of ['revoke','delete'])test(`agent test rejects an attachment if it is ${change}d during generation`,async t=>{
 let assets=[{id:7,title:'Foto',audio_id:31,attachment:{kind:'image',name:'foto.png',mime:'image/png'}}],agent;
 const {platform}=workspace(t,{attachmentCatalog:()=>assets,fetcher:async(url,init)=>response(init.method==='GET'?catalog.openai:replyPayload('openai')),generate:async()=>{if(change==='delete')assets=[];else platform.updateAgent(agent.id,{attachmentIds:[]});return{reply:'Segue a foto.',attachmentId:7};}});
 await platform.saveCredential('openai',fakeToken);agent=platform.createAgent({name:'Envios QA',attachmentIds:[7]});await assert.rejects(platform.testAgent(agent.id,'Envie uma foto'),{status:409,code:'attachment_unavailable'});
});
test('knowledge files alone are never granted as outbound files in an agent test',async t=>{
 let captured;const {platform}=workspace(t,{fetcher:async(url,init)=>response(init.method==='GET'?catalog.openai:replyPayload('openai')),generate:async input=>{captured=input;return{reply:'Não há foto autorizada para este pedido.',attachmentId:null};}});
 await platform.saveCredential('openai',fakeToken);const agent=platform.createAgent({name:'Somente conhecimento'});await platform.addKnowledge(agent.id,upload('interno.txt','Conhecimento interno da empresa para referência.'));
 const result=await platform.testAgent(agent.id,'Me envie o documento');assert.deepEqual(captured.attachments,[]);assert.equal(result.attachment,undefined);assert.ok(captured.knowledge.length);
});

test('individual agent retains every turn, long messages and sent file context across restart with owner isolation',async t=>{
 const {directory,resources}=temporaryDirectory(t,'crm-full-memory-'),calls=[],photo={id:7,title:'Foto',audio_id:31,attachment:{kind:'image',name:'foto.png',mime:'image/png'}};
 const options={directory,attachmentCatalog:()=>[photo],fetcher:async(url,init)=>response(init.method==='GET'?catalog.openai:replyPayload('openai')),generate:async input=>{calls.push(input);return{reply:calls.length===1?'Prefere a imagem ou o vídeo?':'Continuamos lembrando a conversa.',attachmentId:calls.length===1?7:null};}};
 let platform=createAiPlatform(options);resources.defer(()=>platform?.close());await platform.saveCredential('openai',fakeToken);const agent=platform.createAgent({name:'Memória completa',attachmentIds:[7]}),first='Meu nome é Mariana. '+ 'Informação importante. '.repeat(80)+'Código inicial: AZUL-751';
 let result=await platform.testAgent(agent.id,first,undefined,{ownerId:'alice'}),id=result.testSession.id;
 for(let n=0;n<15;n++)result=await platform.testAgent(agent.id,n===0?'A imagem':'Detalhe '+n,undefined,{ownerId:'alice',sessionId:id,eventId:'message-'+n});
 assert.equal(calls.at(-1).history.length,30);assert.equal(calls.at(-1).history[0].text,first);assert.equal(calls.at(-1).history[1].attachment.name,'foto.png');assert.equal(result.testSession.history.length,32);
 platform.close();platform=null;platform=createAiPlatform(options);result=await platform.testAgent(agent.id,'Qual era meu código inicial?',undefined,{ownerId:'alice',sessionId:id});assert.equal(calls.at(-1).history.length,32);assert.equal(calls.at(-1).history[0].text,first);
 assert.throws(()=>platform.testConversation(agent.id,id,'bob'),{status:404});const another=platform.createAgent({name:'Outro agente'});assert.throws(()=>platform.testConversation(another.id,id,'alice'),{status:404});
 assert.ok(!readFileSync(join(directory,'ai.sqlite')).includes(Buffer.from('AZUL-751')));platform.closeTestConversation(agent.id,id,'alice');await assert.rejects(platform.testAgent(agent.id,'Continuar',undefined,{ownerId:'alice',sessionId:id}),{code:'test_session_closed'});
 const fresh=await platform.testAgent(agent.id,'Novo atendimento',undefined,{ownerId:'alice'});assert.notEqual(fresh.testSession.id,id);assert.deepEqual(calls.at(-1).history,[]);
});
test('a failed model response preserves the attendance and never commits a disconnected or partial turn',async t=>{
 let broken=false;const {platform}=workspace(t,{fetcher:async(url,init)=>response(init.method==='GET'?catalog.openai:replyPayload('openai')),generate:async()=>{if(broken)throw new Error('provider failure');return{reply:'Estou acompanhando.'};}});await platform.saveCredential('openai',fakeToken);const agent=platform.createAgent({name:'Continuidade'}),first=await platform.testAgent(agent.id,'Meu nome é Ana'),id=first.testSession.id;
 broken=true;await assert.rejects(platform.testAgent(agent.id,'Sou a Ana',undefined,{sessionId:id}));assert.equal(platform.testConversation(agent.id,id).history.length,2);broken=false;const next=await platform.testAgent(agent.id,'Vamos continuar',undefined,{sessionId:id});assert.equal(next.testSession.history.length,4);assert.equal(next.testSession.history[0].text,'Meu nome é Ana');
});

test('closing an attendance during generation prevents a late response from reviving its history',async t=>{
 let release,started,block=false;const startedPromise=new Promise(resolve=>started=resolve),{platform}=workspace(t,{fetcher:async(url,init)=>response(init.method==='GET'?catalog.openai:replyPayload('openai')),generate:async()=>{if(block)await new Promise(resolve=>{release=resolve;started();});return{reply:'Estou aqui.'};}});
 await platform.saveCredential('openai',fakeToken);const agent=platform.createAgent({name:'Memória isolada'}),first=await platform.testAgent(agent.id,'Olá'),id=first.testSession.id;block=true;
 const pending=platform.testAgent(agent.id,'Resposta lenta',undefined,{sessionId:id});await startedPromise;
 await assert.rejects(platform.testAgent(agent.id,'Outra mensagem',undefined,{sessionId:id}),{code:'test_session_busy'});platform.closeTestConversation(agent.id,id);release();await assert.rejects(pending,{code:'test_session_closed'});assert.equal(platform.testConversation(agent.id,id).history.length,2);
});
test('provider context limit preserves the complete attendance instead of silently dropping its beginning',async t=>{
 let limited=false;const {platform}=workspace(t,{fetcher:async(url,init)=>{if(init.method==='GET')return response(catalog.openai);const input=JSON.parse(init.body).input;if(input==='Responda somente OK.')return response(replyPayload('openai'));if(limited)return response({error:{code:'context_length_exceeded',message:'Maximum context length exceeded'}},400);return response(replyPayload('openai',JSON.stringify({reply:'Seu código está registrado.',handoff:false})));}});
 await platform.saveCredential('openai',fakeToken);const agent=platform.createAgent({name:'Janela de contexto'}),first=await platform.testAgent(agent.id,'Meu código é ROXO-72'),id=first.testSession.id;limited=true;
 await assert.rejects(platform.testAgent(agent.id,'Continue',undefined,{sessionId:id}),{status:413,code:'context_limit'});assert.equal(platform.testConversation(agent.id,id).history[0].text,'Meu código é ROXO-72');assert.equal(platform.testConversation(agent.id,id).closed,false);
});
