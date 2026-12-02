import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../../src/crm.js';
import { createAnalytics } from '../../src/analytics.js';
import { handleWorkspaceServices } from '../../src/workspace/services.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const wa=(address='5511999999999@s.whatsapp.net',extra={})=>({channel:'whatsapp',address,name:'Contato',body:'Olá',externalId:Math.random().toString(),account:'main@s.whatsapp.net',channelId:'primary',...extra});
const rule=(pipelineId,conditions,extra={})=>({name:'Rota de entrada',pipelineId,conditions,enabled:true,...extra});
const condition=(field,value,operator='equals',extra={})=>({field,operator,value,...extra});
const fresh=t=>{const crm=openCrm(':memory:',{externalAutomations:true});t.after(()=>crm.close());return crm;};

function pipelineConnections(t) {
 const { directory, resources } = temporaryDirectory(t, 'follow-crm-pipeline-concurrency-');
 const file = join(directory, 'inbox.sqlite');
 const first = openCrm(file);
 resources.defer(() => first.close());
 const second = openCrm(file);
 resources.defer(() => second.close());
 return { first, second };
}

function beforeNextWrite(t, competingWrite) {
 const originalExec = DatabaseSync.prototype.exec;
 let pending = true;
 // Run an independent commit immediately before the first connection acquires its write lock.
 t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
  if (pending && sql === 'BEGIN IMMEDIATE') {
   pending = false;
   competingWrite();
  }
  return originalExec.call(this, sql);
 });
}

for (const [method, archive] of [
 ['arquivar', (crm, id) => crm.archivePipeline(id)],
 ['arquivar pela edição', (crm, id) => crm.updatePipeline(id, { active: false })]
]) {
 test(`uma segunda conexão pode gravar um lead antes de ${method} e impede o arquivamento`, t => {
  const { first, second } = pipelineConnections(t);
  const business = first.createPipeline({ name: 'Vendas' });
  beforeNextWrite(t, () => second.captureLead({ channel: 'email', address: 'concorrencia@example.test', pipelineId: business.id }));
  assert.throws(() => archive(first, business.id), { status: 400, code: 'invalid_pipeline', message: /Transfira os leads/ });
  assert.equal(first.getPipeline(business.id).active, true);
  assert.equal(first.getPipeline(business.id).leadCount, 1);
 });
}

test('a gravação concorrente de regras confere o destino já arquivado', t => {
 const { first, second } = pipelineConnections(t);
 const business = first.createPipeline({ name: 'Vendas' });
 const [original] = first.saveRoutingRules([rule(business.id, [condition('channel', 'email')], { id: 'entrada' })]);
 beforeNextWrite(t, () => second.archivePipeline(business.id));
 const proposed = { ...original, name: 'Tentativa de reativar' };
 assert.throws(() => first.saveRoutingRules([proposed]), { status: 400, code: 'invalid_pipeline_rule' });
 assert.deepEqual(first.routingRules(), [{ ...original, enabled: false }]);
 assert.equal(first.captureLead({ channel: 'email', address: 'fallback@example.test' }).pipeline_id, 'default');

 second.updatePipeline(business.id, { active: true });
 assert.equal(first.saveRoutingRules([proposed])[0].enabled, true);
 assert.equal(first.captureLead({ channel: 'email', address: 'roteado@example.test' }).pipeline_id, business.id);
});

test('uma edição de metadados não reativa um funil arquivado por outra conexão', t => {
 const { first, second } = pipelineConnections(t);
 const business = first.createPipeline({ name: 'Vendas' });
 beforeNextWrite(t, () => second.archivePipeline(business.id));
 const renamed = first.updatePipeline(business.id, { name: 'Comercial' });
 assert.equal(renamed.name, 'Comercial');
 assert.equal(renamed.active, false);
});

test('a criação do funil recusa um ID de etapa que outra conexão gravou primeiro', t => {
 const { first, second } = pipelineConnections(t);
 const stages = [{ id: 'etapa-compartilhada', name: 'Entrada' }];
 beforeNextWrite(t, () => second.createPipeline({ name: 'Catálogo confirmado', stages }));
 assert.throws(() => first.createPipeline({ name: 'Catálogo concorrente', isDefault: true, stages }),
  { status: 400, code: 'invalid_pipeline', message: /pertence a outro funil/ });
 assert.equal(first.defaultPipelineId(), 'default');
 const others = first.listPipelines().filter(pipeline => pipeline.id !== 'default');
 assert.deepEqual(others.map(pipeline => [pipeline.name, pipeline.stages]), [['Catálogo confirmado', [['etapa-compartilhada', 'Entrada']]]]);
});

test('a edição de etapas confere o funil após outra conexão arquivá-lo', t => {
 const { first, second } = pipelineConnections(t);
 const business = first.createPipeline({ name: 'Vendas' });
 const stages = [...business.stageDetails, { id: 'retorno', name: 'Retorno' }];
 beforeNextWrite(t, () => second.archivePipeline(business.id));
 assert.throws(() => first.savePipeline(stages, business.id),
  { status: 400, code: 'invalid_pipeline', message: /Reative o funil/ });
 assert.deepEqual(first.getPipeline(business.id).stageDetails, business.stageDetails);
});

test('a inicialização preserva as etapas que outra conexão semeou e editou', t => {
 const { directory, resources } = temporaryDirectory(t, 'follow-crm-pipeline-bootstrap-');
 const file = join(directory, 'inbox.sqlite');
 beforeNextWrite(t, () => {
  const other = openCrm(file);
  try {
   other.savePipeline(other.pipeline().map(([id, name]) => [id, id === 'novo' ? 'Entrada confirmada' : name]));
  } finally { other.close(); }
 });
 const crm = openCrm(file);
 resources.defer(() => crm.close());
 assert.equal(crm.pipeline().length, 4);
 assert.deepEqual(crm.pipeline()[0], ['novo', 'Entrada confirmada']);
});

test('o PUT de etapas retorna a mesma versão do catálogo quando outra conexão grava após o commit', async t => {
 const { first, second } = pipelineConnections(t);
 const rename = next => first.pipeline().map(([id, name]) => [id, id === 'novo' ? next : name]);
 const input = { stages: rename('Primeira edição') };
 const runtime = { crm: first, publishUpdate() { second.savePipeline(rename('Segunda edição')); } };
 let status;
 let payload;
 const response = { writeHead(value) { status = value; }, end(value) { payload = JSON.parse(value); } };
 assert.equal(await handleWorkspaceServices({
  runtime, user: { id: 'owner' }, path: '/api/pipelines/default/stages', method: 'PUT', params: new URLSearchParams(),
  readJson: async () => input, response
 }), true);
 assert.equal(status, 200);
 assert.deepEqual(payload.stages, input.stages);
 assert.deepEqual(payload.pipeline.stages, input.stages);
 assert.equal(payload.pipeline.stageDetails[0].name, 'Primeira edição');
 assert.deepEqual(first.pipeline()[0], ['novo', 'Segunda edição']);
});

test('real legacy schema migrates the existing funnel without changing lead, stage, message or relationship IDs',t=>{
 const folder=mkdtempSync(join(tmpdir(),'crm-pipelines-')),file=join(folder,'inbox.sqlite');t.after(()=>rmSync(folder,{recursive:true,force:true}));
 const old=new DatabaseSync(file);old.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY,channel TEXT NOT NULL,address TEXT NOT NULL,name TEXT NOT NULL,stage TEXT NOT NULL DEFAULT 'novo',handoff INTEGER NOT NULL DEFAULT 0,draft TEXT,UNIQUE(channel,address));CREATE TABLE messages(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id),external_id TEXT NOT NULL,direction TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(lead_id,direction,external_id));CREATE TABLE pipeline_stages(id TEXT PRIMARY KEY,name TEXT NOT NULL,position INTEGER NOT NULL);INSERT INTO pipeline_stages VALUES('novo','Entrada legada',0),('ganho','Venda concluída',1);INSERT INTO leads VALUES(42,'whatsapp','5511111111111@s.whatsapp.net','Legado','ganho',0,NULL);INSERT INTO messages VALUES(77,42,'original','in','Histórico','2026-04-10T12:00:00Z');`);old.close();
 let crm=openCrm(file);assert.deepEqual(crm.pipeline(),[['novo','Entrada legada'],['ganho','Venda concluída']]);assert.equal(crm.get(42).pipeline_id,'default');assert.equal(crm.messages(42)[0].id,77);assert.equal(crm.get(42).outcome,'won');assert.equal(crm.get(42).pipeline_routing_state,'legacy');
 crm.createPipeline({name:'B2B'});crm.close();crm=openCrm(file);assert.equal(crm.listPipelines().length,2);assert.equal(crm.analyticsSnapshot().events.length,0);assert.equal(crm.messages(42)[0].pipeline_id,'default');crm.close();
 const verify=new DatabaseSync(file);assert.deepEqual(verify.prepare('PRAGMA foreign_key_check').all(),[]);verify.close();
});

test('pipelines own independent globally unique stages and reject cross-funnel moves or historical stage deletion',t=>{
 const crm=fresh(t),b2b=crm.createPipeline({name:'B2B'}),b2c=crm.createPipeline({name:'B2C'}),lead=crm.receive(wa());
 assert.equal(new Set([...b2b.stages,...b2c.stages,...crm.pipeline()].map(([id])=>id)).size,12);
 assert.throws(()=>crm.move(lead.id,b2b.stages[0][0]),/funil/);
 crm.moveLeadPipeline(lead.id,b2b.id,b2b.stages[1][0],{userId:'manager'});assert.equal(crm.get(lead.id).pipeline_id,b2b.id);assert.equal(crm.get(lead.id).pipeline_pinned,1);
 assert.throws(()=>crm.savePipeline(b2b.stages.slice(1),b2b.id),/Mantenha/);
 assert.throws(()=>crm.savePipeline([{id:'novo',name:'Tentativa'}],b2b.id),/outro funil/);
 const saved=crm.savePipeline(b2b.stages.map(([id,name])=>({id,name})).concat({name:'Novo passo'}),b2b.id);assert.equal(saved.length,5);assert.equal(crm.pipeline().length,4);
});

test('default selection applies to new entries while archiving preserves data and prevents active rule destinations',t=>{
 const crm=fresh(t),business=crm.createPipeline({name:'B2B',isDefault:true});assert.equal(crm.defaultPipelineId(),business.id);
 const lead=crm.captureLead({channel:'whatsapp',address:'5511222222222@s.whatsapp.net'});assert.equal(lead.pipeline_id,business.id);
 assert.throws(()=>crm.archivePipeline(business.id),/padrão/);crm.updatePipeline('default',{isDefault:true});assert.throws(()=>crm.archivePipeline(business.id),/Transfira/);
 crm.moveLeadPipeline(lead.id,'default');const [saved]=crm.saveRoutingRules([rule(business.id,[condition('channel','email')])]);crm.archivePipeline(business.id);
 assert.equal(crm.routingRules()[0].enabled,false);assert.equal(crm.listPipelines().length,1);assert.equal(crm.listPipelines({includeArchived:true}).length,2);
 assert.equal(crm.saveRoutingRules([{...saved,enabled:false}])[0].pipelineId,business.id);assert.equal(crm.previewRouting({channel:'email'}).pipelineId,'default');
});

test('ordered source and UTM rules require all conditions and parse landing URL parameters without changing the URL',t=>{
 const crm=fresh(t),b2b=crm.createPipeline({name:'B2B'}),b2c=crm.createPipeline({name:'B2C'});
 crm.saveRoutingRules([rule(b2b.id,[condition('utm_source','GOOGLE'),condition('utm_campaign','corporativo','contains')]),rule(b2c.id,[condition('channel','whatsapp')])]);
 let result=crm.previewRouting({channel:'whatsapp',traffic:{landing_url:'https://example.com/landing?utm_source=google&utm_campaign=Plano_Corporativo&utm_id=ad-42'}});assert.equal(result.pipelineId,b2b.id);assert.equal(result.reason,'rule');
 result=crm.previewRouting({channel:'whatsapp',utm_source:'meta',utm_campaign:'Plano_Corporativo'});assert.equal(result.pipelineId,b2c.id);
 const lead=crm.captureLead({channel:'whatsapp',address:'5511333333333@s.whatsapp.net',traffic:{landing_url:'https://example.com/?utm_source=google&utm_campaign=Plano_Corporativo&utm_id=ad-42'}});assert.equal(lead.pipeline_id,b2b.id);assert.equal(lead.attribution.firstTouch.utm_id,'ad-42');
 assert.equal(crm.analyticsSnapshot().events.find(event=>event.lead_id===lead.id&&event.type==='created').pipeline_id,b2b.id);
});

test('routing conditions enforce explicit case matching, existence and safe destinations',t=>{
 const crm=fresh(t),b=crm.createPipeline({name:'B2B'});
 crm.saveRoutingRules([rule(b.id,[condition('utm_campaign','B2B','equals',{caseSensitive:true}),condition('utm_source','','exists')])]);
 assert.equal(crm.previewRouting({utm_campaign:'b2b',utm_source:'google'}).pipelineId,'default');assert.equal(crm.previewRouting({utm_campaign:'B2B',utm_source:'google'}).pipelineId,b.id);
 for(const rules of [[rule(b.id,[condition('unknown','x')])],[rule('foreign',[condition('channel','email')])],[rule(b.id,[])],[rule(b.id,[condition('source','x','regex')])]])assert.throws(()=>crm.saveRoutingRules(rules),{status:400});
 assert.throws(()=>crm.captureLead({channel:'email',address:'user@example.com',pipelineId:'foreign'}),{status:404});assert.equal(crm.leads().length,0);
});

test('a first late UTM resolves only untouched leads and does not double-count their first pipeline classification',t=>{
 const crm=fresh(t),business=crm.createPipeline({name:'B2B'}),consumer=crm.createPipeline({name:'B2C'});
 crm.saveRoutingRules([rule(business.id,[condition('utm_campaign','b2b')]),rule(consumer.id,[condition('channel','whatsapp')])]);
 const lead=crm.receive(wa());assert.equal(lead.pipeline_id,consumer.id);crm.recordTouch(lead.id,{utm_campaign:'b2b',eventId:'first-touch'});assert.equal(crm.get(lead.id).pipeline_id,business.id);
 const history=crm.analyticsSnapshot();assert.equal(history.messages.find(message=>message.lead_id===lead.id).pipeline_id,business.id);assert.equal(history.events.find(event=>event.lead_id===lead.id&&event.type==='created').pipeline_id,business.id);assert.equal(history.events.filter(event=>event.lead_id===lead.id&&event.type==='routing').length,1);
 crm.recordTouch(lead.id,{utm_campaign:'b2c',eventId:'later-touch'});assert.equal(crm.get(lead.id).pipeline_id,business.id);
 const analytics=createAnalytics({crm});assert.equal(analytics.dashboard({pipelineId:consumer.id}).summary.leadsReceived,0);assert.equal(analytics.dashboard({pipelineId:business.id}).summary.leadsReceived,1);
});

test('manual pinning, stage work, assignment, human replies and legacy records protect against late automatic rerouting',t=>{
 const crm=fresh(t),business=crm.createPipeline({name:'B2B'});crm.saveRoutingRules([rule(business.id,[condition('utm_campaign','b2b')])]);
 const operations=[lead=>crm.moveLeadPipeline(lead.id,'default'),lead=>crm.move(lead.id,'qualificacao'),lead=>crm.assignLead(lead.id,{id:'alice',name:'Alice'}),lead=>crm.recordOutbound(lead.id,'out','Resposta',false,null,'main@s.whatsapp.net',{userId:'alice',senderKind:'human'})];
 operations.forEach((operation,index)=>{const lead=crm.receive(wa(`551144444444${index}@s.whatsapp.net`));operation(lead);crm.recordTouch(lead.id,{utm_campaign:'b2b',eventId:'utm'});assert.equal(crm.get(lead.id).pipeline_id,'default');});
 const explicit=crm.captureLead({channel:'whatsapp',address:'5511555555555@s.whatsapp.net',pipelineId:'default',traffic:{utm_campaign:'b2b'}});assert.equal(explicit.pipeline_pinned,1);assert.equal(explicit.pipeline_id,'default');
});

test('email-only contacts normalize identity and mailbox routing without creating WhatsApp messages or AI notifications',async t=>{
 const notifications=[],crm=openCrm(':memory:',{externalAutomations:true,onInbound:event=>notifications.push(event)});t.after(()=>crm.close());const business=crm.createPipeline({name:'B2B'});
 crm.saveRoutingRules([rule(business.id,[condition('emailAccountId','sales'),condition('channel','email')])]);
 const first=crm.captureLead({channel:'email',address:'  Ana@Example.com ',email:'ANA@EXAMPLE.COM',name:'Ana',emailAccountId:'sales',source:'email'}),again=crm.captureLead({channel:'email',address:'ana@example.com',source:'email'});
 assert.equal(first.id,again.id);assert.equal(first.pipeline_id,business.id);assert.equal(first.email,'ana@example.com');assert.equal(first.address,'ana@example.com');assert.deepEqual(crm.messages(first.id),[]);await new Promise(resolve=>queueMicrotask(resolve));assert.deepEqual(notifications,[]);
 const waLead=crm.receive(wa('5511666666666@s.whatsapp.net'));crm.updateLead(waLead.id,{email:'ANA@example.com',name:'Ana comercial'});assert.equal(crm.leadsByEmail('ANA@EXAMPLE.COM').length,2);assert.equal(crm.leadsByEmail('none@example.com').length,0);
 assert.throws(()=>crm.updateLead(waLead.id,{email:'invalid'}),/e-mail/);assert.equal(crm.get(waLead.id).email,'ana@example.com');
});

test('messages retain the pipeline where they happened and handling sessions split at a manual transfer',t=>{
 const crm=fresh(t),business=crm.createPipeline({name:'B2B'}),lead=crm.receive(wa(undefined,{createdAt:'2026-04-10T12:00:00Z'}));
 crm.recordOutbound(lead.id,'before','Resposta A',false,null,'main@s.whatsapp.net',{userId:'alice',userName:'Alice',senderKind:'human',createdAt:'2026-04-10T12:01:00Z'});
 crm.moveLeadPipeline(lead.id,business.id,undefined,{createdAt:'2026-04-10T12:05:00Z'});
 crm.receive(wa(lead.address,{createdAt:'2026-04-10T12:06:00Z'}));crm.recordOutbound(lead.id,'after','Resposta B',false,null,'main@s.whatsapp.net',{userId:'alice',senderKind:'human',createdAt:'2026-04-10T12:07:00Z'});
 const snapshot=crm.analyticsSnapshot();assert.equal(snapshot.messages.find(message=>message.raw_external_id==='before').pipeline_id,'default');assert.equal(snapshot.messages.find(message=>message.raw_external_id==='after').pipeline_id,business.id);
 const sessions=snapshot.sessions;assert.equal(sessions[0].pipeline_id,'default');assert.equal(sessions[0].ended_at,'2026-04-10T12:05:00.000Z');assert.equal(sessions[1].pipeline_id,business.id);
});

test('pipeline dashboards and CSV preserve historical conversions without importing another pipeline outcome',t=>{
 const crm=fresh(t),business=crm.createPipeline({name:'B2B'}),lead=crm.captureLead({channel:'whatsapp',address:'5511777777777@s.whatsapp.net',name:'Empresa Alfa',createdAt:'2026-04-10T12:00:00Z',traffic:{utm_source:'google',eventId:'ad',occurredAt:'2026-04-10T12:00:00Z'}});
 crm.setOutcome(lead.id,{outcome:'won',value:500},{createdAt:'2026-04-10T13:00:00Z',userId:'alice'});crm.moveLeadPipeline(lead.id,business.id,undefined,{createdAt:'2026-04-11T12:00:00Z'});crm.setOutcome(lead.id,{outcome:'open'},{createdAt:'2026-04-11T12:00:01Z'});crm.setOutcome(lead.id,{outcome:'won',value:1000},{createdAt:'2026-04-12T12:00:00Z',userId:'bob'});
 const analytics=createAnalytics({crm,now:()=>Date.parse('2026-04-13T12:00:00Z')}),a=analytics.dashboard({pipelineId:'default',from:'2026-04-10',to:'2026-04-10'}),b=analytics.dashboard({pipelineId:business.id,from:'2026-04-11',to:'2026-04-12'});
 assert.equal(a.summary.leadsReceived,1);assert.equal(a.summary.won,1);assert.equal(a.summary.totalLeads,0);assert.equal(a.sources[0].value,500);assert.equal(a.attendants[0].id,'alice');
 assert.equal(b.summary.leadsReceived,1);assert.equal(b.summary.won,1);assert.equal(b.summary.totalLeads,1);assert.equal(b.sources[0].value,1000);assert.equal(b.attendants[0].id,'bob');assert.equal(b.funnel.length,4);assert.ok(b.funnel.every(stage=>stage.id!=='novo'));
 const metrics=analytics.leadMetrics(lead.id,{from:'2026-04-11',to:'2026-04-12'});assert.equal(metrics.pipelineId,business.id);assert.equal(metrics.pipelineName,'B2B');assert.match(analytics.exportCsv({pipelineId:business.id,from:'2026-04-11',to:'2026-04-12'}),/B2B/);assert.throws(()=>analytics.dashboard({pipelineId:'foreign'}),/Funil/);
 assert.deepEqual(analytics.dashboard({pipelineId:'all'}).funnel,[]);
});

test('manual cross-pipeline transfers reopen the new context while preserving the prior win and potential value',t=>{
 const crm=fresh(t),business=crm.createPipeline({name:'B2B'}),lead=crm.captureLead({channel:'email',address:'deal@example.com',createdAt:'2026-04-01T12:00:00Z'});
 crm.setOutcome(lead.id,{outcome:'won',value:700},{createdAt:'2026-04-02T12:00:00Z'});
 let moved=crm.moveLeadPipeline(lead.id,business.id,undefined,{createdAt:'2026-04-03T12:00:00Z'});assert.equal(moved.outcome,'open');assert.equal(moved.value,700);assert.equal(moved.lost_reason,null);
 const events=crm.analyticsSnapshot().events.filter(event=>event.lead_id===lead.id&&event.type==='outcome');assert.equal(events.find(event=>event.pipeline_id==='default').outcome,'won');assert.equal(events.find(event=>event.pipeline_id===business.id).outcome,'open');
 moved=crm.moveLeadPipeline(lead.id,'default','ganho',{createdAt:'2026-04-04T12:00:00Z'});assert.equal(moved.outcome,'won');
 const closed=crm.analyticsSnapshot().events.filter(event=>event.lead_id===lead.id&&event.type==='outcome'&&event.pipeline_id==='default');assert.equal(closed.length,2);assert.equal(closed.at(-1).outcome,'won');
});

test('configured lost and won stages stay consistent with outcome controls and a lost bucket never becomes a positive conversion',t=>{
 const crm=fresh(t),sales=crm.createPipeline({name:'Vendas',stages:[{name:'Entrada'},{name:'Proposta'},{name:'Ganho',outcome:'won'},{name:'Perdido',outcome:'lost'}]}),lead=crm.captureLead({channel:'email',address:'sales@example.com',pipelineId:sales.id,createdAt:'2026-04-01T12:00:00Z'});
 crm.move(lead.id,sales.stages[1][0],{createdAt:'2026-04-01T12:01:00Z'});crm.setOutcome(lead.id,{outcome:'lost',lostReason:'Prazo'},{createdAt:'2026-04-01T12:02:00Z'});assert.equal(crm.get(lead.id).stage,sales.stages[3][0]);
 const analytics=createAnalytics({crm}),report=analytics.dashboard({pipelineId:sales.id,from:'2026-04-01',to:'2026-04-01'}),proposal=report.funnel.find(stage=>stage.id===sales.stages[1][0]),lost=report.funnel.find(stage=>stage.id===sales.stages[3][0]);assert.equal(proposal.progressed,0);assert.equal(proposal.lost,1);assert.equal(proposal.conversionRate,0);assert.equal(lost.conversionRate,null);
 crm.setOutcome(lead.id,{outcome:'open'},{createdAt:'2026-04-02T12:00:00Z'});assert.equal(crm.get(lead.id).stage,sales.stages[0][0]);assert.equal(crm.get(lead.id).lost_reason,null);
 crm.setOutcome(lead.id,{outcome:'won'},{createdAt:'2026-04-02T12:01:00Z'});assert.equal(crm.get(lead.id).stage,sales.stages[2][0]);crm.setOutcome(lead.id,{outcome:'open'},{createdAt:'2026-04-02T12:02:00Z'});assert.equal(crm.get(lead.id).stage,sales.stages[0][0]);
 const defaultLead=crm.captureLead({channel:'email',address:'no-loss-stage@example.com',pipelineId:'default'});crm.setOutcome(defaultLead.id,{outcome:'lost'});assert.equal(crm.get(defaultLead.id).stage,'novo');assert.equal(crm.get(defaultLead.id).outcome,'lost');
 assert.equal(crm.analyticsSnapshot().events.filter(event=>event.lead_id===lead.id&&event.type==='outcome'&&event.outcome==='lost').length,1);
});
