import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createOperations } from '../../src/operations/index.js';
import { parseIcs,eventsToIcs } from '../../src/calendar/connectors.js';
import { assertPrivateStorageFiles, temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const owner={id:'owner',name:'Gestor',permissions:['tasks.manage','tasks.view_team','calendar.view_team','calendar.manage']};
const alice={id:'alice',name:'Alice',permissions:['tasks.view','tasks.create','calendar.view','calendar.manage']};
const bob={id:'bob',name:'Bob',permissions:['tasks.view','tasks.create','calendar.view','calendar.manage']};
function fixture(t,{privateStorage=false,...options}={}){const {directory,resources}=temporaryDirectory(t,'follow-ops-',{privateStorage});let clock=Date.parse('2030-01-10T12:00:00Z');const leads=[{id:1,name:'Contato um',email:'lead@example.com',stage:'novo',pipeline_id:'default',outcome:'open',created_at:'2030-01-09T12:00:00Z'},{id:2,name:'Contato dois',email:'second@example.com',stage:'proposta',pipeline_id:'default',outcome:'open'}];const crm={get:id=>leads.find(value=>value.id===id),messages:id=>id===1?[{direction:'in',created_at:'2030-01-10T11:00:00Z'}]:[],pipeline:()=>[['novo','Novo lead'],['proposta','Proposta enviada']],leadsByEmail:value=>leads.filter(lead=>lead.email===value)};const team=()=>[owner,alice,bob].map(value=>({...value,active:true}));let updates=0;const operations=createOperations({directory,workspaceId:'test-workspace',crm,team,now:()=>clock,onUpdate:()=>updates++,...options});resources.defer(()=>operations.close());return{operations,directory,resources,leads,crm,team,setTime:value=>clock=Date.parse(value),updates:()=>updates};}
const taskInput={title:'Retomar contato',description:'Confirmar interesse',dueAt:'2030-01-10T12:30:00Z',priority:'high',leadId:1};
const eventInput=calendarId=>({calendarId,title:'Reunião com lead',leadId:1,start:'2030-01-11T14:00:00-03:00',end:'2030-01-11T14:30:00-03:00',timezone:'America/Sao_Paulo',attendees:[{name:'Contato',email:'lead@example.com'}],meetingUrl:'https://meet.example.com/room'});

test('tasks persist named assignment, enforce delegation and filter personal versus team views',t=>{const f=fixture(t),op=f.operations;const own=op.createTask(taskInput,alice);assert.equal(own.assigneeId,'alice');assert.equal(own.assigneeName,'Alice');assert.equal(own.ownerUserId,'alice');assert.throws(()=>op.createTask({...taskInput,assigneeId:'bob'},alice),{status:403});const delegated=op.createTask({...taskInput,title:'Delegada',assigneeId:'bob'},owner);assert.equal(op.tasks({},alice).length,1);assert.equal(op.tasks({},bob)[0].id,delegated.id);assert.equal(op.tasks({},owner).length,2);assert.throws(()=>op.updateTask(delegated.id,{title:'Alterada'},bob),{status:403});assert.equal(op.updateTask(delegated.id,{status:'done'},bob).status,'done');assert.throws(()=>op.updateTask(own.id,{status:'done'},bob),{status:403});assert.throws(()=>op.createTask({...taskInput,assigneeId:'outsider'},owner),{status:400});assert.throws(()=>op.createTask({...taskInput,leadId:100},alice),{status:404});});

test('deadline alerts are durable, versioned, deduplicated and resolved when the task completes',t=>{const f=fixture(t),op=f.operations,value=op.createTask(taskInput,alice);assert.equal(op.checkDue().created,0);f.setTime('2030-01-10T12:20:00Z');assert.equal(op.checkDue().created,1);assert.equal(op.checkDue().created,0);assert.equal(op.notifications(alice)[0].type,'due_soon');assert.equal(op.notifications(bob).length,0);f.setTime('2030-01-10T12:31:00Z');op.checkDue();assert.equal(op.notifications(alice).length,2);assert.ok(op.task(value.id).isOverdue);const alert=op.notifications(alice)[0];assert.throws(()=>op.acknowledgeNotification(alert.id,bob),{status:404});assert.ok(op.acknowledgeNotification(alert.id,alice).acknowledged);op.updateTask(value.id,{status:'done'},alice);assert.equal(op.notifications(alice).length,0);assert.equal(op.checkDue().created,0);});

test('contextual suggestions require acceptance, create once and change with the lead journey',t=>{const f=fixture(t),op=f.operations;const suggestions=op.suggestionsForLead(1,alice);assert.ok(suggestions.some(value=>value.key.includes('qualification')));assert.ok(suggestions.some(value=>value.key.includes('reply')));assert.equal(op.tasks().length,0);const chosen=suggestions[0],a=op.acceptSuggestion(1,chosen.key,{},alice),b=op.acceptSuggestion(1,chosen.key,{},alice);assert.equal(a.id,b.id);assert.equal(op.tasks().length,1);assert.ok(!op.suggestionsForLead(1,alice).some(value=>value.key===chosen.key));f.leads[1].outcome='won';assert.ok(op.suggestionsForLead(2,alice)[0].key.includes('onboarding'));});

test('calendar visibility and event conflicts use real instants and exclusive ends',async t=>{const f=fixture(t),op=f.operations,calendar=op.createCalendar({name:'Agenda Alice',timezone:'America/Sao_Paulo'},alice);assert.equal(op.calendars(bob).length,0);assert.equal(op.calendars(owner).length,1);const value=await op.createEvent({...eventInput(calendar.id),requestId:'create-once'},alice);assert.equal(value.start,'2030-01-11T17:00:00.000Z');assert.equal(value.syncStatus,'local');assert.equal(value._requestFingerprint,undefined);assert.equal((await op.createEvent({...eventInput(calendar.id),requestId:'create-once'},alice)).id,value.id);await assert.rejects(()=>op.createEvent({...eventInput(calendar.id),requestId:'create-once',title:'Changed committed payload'},alice),{status:409,code:'calendar_request_changed'});assert.equal(op.events({},bob).length,0);await assert.rejects(()=>op.createEvent(eventInput(calendar.id),bob),{status:404});await assert.rejects(()=>op.createEvent({...eventInput(calendar.id),title:'Conflito'},alice),{status:409,code:'calendar_conflict'});assert.ok(op.availability(calendar.id,{start:value.end,end:'2030-01-11T18:00:00Z'}).available);assert.throws(()=>op.availability(calendar.id,{start:value.start,end:value.end.replace('17:30','16:30')}),{status:400});assert.throws(()=>op.createCalendar({name:'Outra',ownerUserId:'bob'},alice),{status:403});await op.cancelEvent(value.id,alice);assert.ok(op.availability(calendar.id,{start:value.start,end:value.end}).available);});

test('connector headers are encrypted and masked; blank edits retain authentication while updates propagate meeting flags',async t=>{const calls=[];const f=fixture(t,{privateStorage:true,connectorTransport:async(url,options)=>{calls.push({url,options});return options.method==='GET'?{ok:true,status:200,data:{events:[]}}:{ok:true,status:201,data:{success:true,event:{id:'provider-1',meetingUrl:'https://meet.example.com/new'}}};}}),op=f.operations;const selected=op.createCalendar({name:'Agenda conectada',provider:'connector',connector:{listUrl:'https://calendar.example.com/list',createUrl:'https://calendar.example.com/create',updateUrl:'https://calendar.example.com/update',cancelUrl:'https://calendar.example.com/cancel',headers:{Authorization:'Bearer private-secret-value'}}},alice);assert.equal(selected.connector.headers.Authorization,'••••••••');op.updateCalendar(selected.id,{connector:{headers:{Authorization:''}}},alice);const value=await op.createEvent({...eventInput(selected.id),recordingRequested:true,transcriptionRequested:true},alice);assert.equal(value.syncStatus,'synced');assert.equal(value.externalId,'provider-1');const body=JSON.parse(calls[0].options.body);assert.equal(body.transcriptionRequested,true);assert.equal(body.recordingRequested,true);assert.equal(calls[0].options.headers.Authorization,'Bearer private-secret-value');assert.ok(calls[0].options.headers['Idempotency-Key']);assert.ok(!readFileSync(join(f.directory,'operations.sqlite')).includes(Buffer.from('private-secret-value')));assertPrivateStorageFiles(f.directory,'operations-vault.key');});

test('ambiguous connector writes stay uncertain and are never silently repeated',async t=>{let calls=0;const f=fixture(t,{connectorTransport:async()=>{calls++;return{ok:true,status:202,data:{success:true,event:{id:'job-not-event'}}};}}),op=f.operations,selected=op.createCalendar({name:'Conector',provider:'connector',connector:{listUrl:'https://calendar.example.com/list',createUrl:'https://calendar.example.com/create'}},alice);const value=await op.createEvent({...eventInput(selected.id),requestId:'uncertain-once'},alice);assert.equal(value.syncStatus,'uncertain');assert.match(value.syncError,/confirm/);assert.equal((await op.createEvent({...eventInput(selected.id),requestId:'uncertain-once'},alice)).id,value.id);assert.equal(calls,1);await assert.rejects(()=>op.updateEvent(value.id,{title:'Tentar de novo'},alice),{status:409});assert.equal(calls,1);});

test('calendar synchronization is idempotent, matches a unique lead and does not erase associations',async t=>{let result={id:'external-1',title:'Importada',start:'2030-01-12T15:00:00Z',end:'2030-01-12T16:00:00Z',attendees:[{email:'lead@example.com'}]};const f=fixture(t,{connectorTransport:async()=>({ok:true,status:200,data:{events:[result]}})}),op=f.operations,selected=op.createCalendar({name:'Conector',provider:'connector',connector:{listUrl:'https://calendar.example.com/list'}},alice);const first=await op.syncCalendar(selected.id,alice),second=await op.syncCalendar(selected.id,alice);assert.equal(first.synced,1);assert.equal(first.events[0].leadId,1);assert.equal(second.events.length,1);assert.equal(second.events[0].id,first.events[0].id);result={...result,leadId:2};await op.syncCalendar(selected.id,alice);assert.equal(op.events()[0].leadId,1);assert.ok(op.calendar(selected.id).lastSyncAt);});

test('iCalendar import handles timezone values, folds and escaping without contacting providers',async t=>{const f=fixture(t),op=f.operations,selected=op.createCalendar({name:'Local',timezone:'America/Sao_Paulo'},alice);const content='BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:one\r\nDTSTART;TZID=America/Sao_Paulo:20300112T140000\r\nDTEND;TZID=America/Sao_Paulo:20300112T143000\r\nSUMMARY:Reunião\\, teste\r\nDESCRIPTION:Linha um\\nLinha dois\r\nATTENDEE:mailto:lead@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';const imported=op.importIcs(selected.id,content,alice);assert.equal(imported.imported,1);assert.equal(imported.events[0].start,'2030-01-12T17:00:00.000Z');assert.equal(imported.events[0].leadId,1);assert.equal(op.importIcs(selected.id,content,alice).events[0].id,imported.events[0].id);const exported=op.exportIcs(selected.id,{},alice);assert.match(exported,/Reunião\\, teste/);assert.match(exported,/DTSTART:20300112T170000Z/);assert.equal(parseIcs(exported).events.length,1);const recurring=parseIcs(content.replace('SUMMARY:','RRULE:FREQ=WEEKLY\r\nSUMMARY:'));assert.equal(recurring.events.length,0);assert.equal(recurring.skipped,1);});

test('transcript chunks are sequence-idempotent, ordered, archived on the right lead and durable',async t=>{const f=fixture(t),op=f.operations,selected=op.createCalendar({name:'Alice'},alice),meeting=await op.createEvent(eventInput(selected.id),alice);const session=op.beginTranscriptSession(meeting.id,alice,{requestId:'recording-1',provider:'openai'});assert.equal(op.beginTranscriptSession(meeting.id,alice,{requestId:'recording-1'}).id,session.id);op.addTranscriptChunk(session.id,{sequence:1,text:'Segunda parte',provider:'openai'});op.addTranscriptChunk(session.id,{sequence:0,text:'Primeira parte',provider:'openai'});assert.equal(op.addTranscriptChunk(session.id,{sequence:0,text:'Primeira parte'}).chunks.length,2);assert.throws(()=>op.addTranscriptChunk(session.id,{sequence:0,text:'Outra transcrição'}),{status:409});const completed=op.finishTranscriptSession(session.id);assert.equal(completed.text,'Primeira parte\n\nSegunda parte');assert.equal(completed.leadId,1);assert.equal(op.listTranscripts({leadId:2}).length,0);assert.equal(op.listTranscripts({leadId:1}).length,1);assert.throws(()=>op.addTranscriptChunk(session.id,{sequence:2,text:'Depois do fim'}),{status:409});assert.equal(op.finishTranscriptSession(session.id).id,session.id);op.close();const reopened=createOperations({directory:f.directory,workspaceId:'test-workspace',crm:f.crm,team:f.team});assert.equal(reopened.transcript(session.id).text,completed.text);reopened.close();});

test('meeting callbacks bind known provider events, ignore supplied foreign lead ids and deduplicate delivery',async t=>{const f=fixture(t,{connectorTransport:async()=>({ok:true,status:201,data:{success:true,event:{id:'provider-id'}}})}),op=f.operations,selected=op.createCalendar({name:'Connector',provider:'connector',connector:{listUrl:'https://calendar.example.com/list',createUrl:'https://calendar.example.com/create'}},alice),meeting=await op.createEvent(eventInput(selected.id),alice);const input={calendarId:selected.id,externalId:'provider-id',leadId:2,idempotencyKey:'transcript-event-1',transcript:{text:'Alice: Vamos continuar.\nLead: Combinado.',provider:'Meeting connector'}};const first=op.receiveMeetingEvent(input),again=op.receiveMeetingEvent(input);assert.equal(first.transcript.leadId,1);assert.equal(again.transcript.id,first.transcript.id);assert.ok(again.replayed);assert.equal(op.listTranscripts({eventId:meeting.id}).length,1);assert.throws(()=>op.receiveMeetingEvent({...input,externalId:'foreign',eventId:'not-here'}),{status:404});const token=op.webhookToken();assert.equal(token.length,43);assert.equal(op.webhookToken(),token);assert.notEqual(op.rotateWebhookToken(),token);});

test('company knowledge requires explicit publication, validates logo bytes, preserves files and bounds context',async t=>{const f=fixture(t),op=f.operations;assert.equal(op.companyContext(),'');op.updateCompany({name:'Bluevechub',services:['B2B','B2C'],billingModels:'Mensalidade',prospectingGoals:'Novas empresas',shareWithAgents:false},owner);const document=await op.addCompanyFile({name:'briefing.txt',mime:'text/plain',data:Buffer.from('Atendemos empresas de tecnologia.').toString('base64')},owner);assert.equal(op.companyContext(),'');op.updateCompany({shareWithAgents:true},owner);assert.match(op.companyContext(),/Bluevechub/);assert.match(op.companyContext(),/Atendemos empresas/);assert.equal((await op.addCompanyFile({name:'briefing.txt',mime:'text/plain',data:Buffer.from('Atendemos empresas de tecnologia.').toString('base64')},owner)).id,document.id);await assert.rejects(()=>op.addCompanyFile({name:'logo.svg',mime:'image/svg+xml',kind:'logo',data:Buffer.from('<svg><script>alert(1)</script></svg>').toString('base64')},owner),{status:422});const logo=await op.addCompanyFile({name:'logo.png',kind:'logo',data:Buffer.from('89504e470d0a1a0a01020304','hex').toString('base64')},owner);assert.equal(op.getCompany().logoId,logo.id);assert.ok(op.companyContext().length<=18000);op.removeCompanyFile(logo.id,owner);assert.equal(op.getCompany().logoId,null);assert.equal(op.companyFile(document.id).bytes.toString(),'Atendemos empresas de tecnologia.');});

test('protected workspace data rejects a different workspace identity and reopens for its owner',t=>{
 const {directory,resources,operations,crm,team}=fixture(t);
 const calendar=operations.createCalendar({name:'Private'},alice);
 operations.close();
 assert.throws(()=>createOperations({directory,workspaceId:'another-workspace',crm,team}),{code:'operations_storage'});
 const restored=createOperations({directory,workspaceId:'test-workspace',crm,team});
 resources.defer(()=>restored.close());
 assert.equal(restored.calendar(calendar.id).name,'Private');
});


test('relinking a meeting moves its existing transcript archive atomically without duplicating sessions or chunks',async t=>{
 const f=fixture(t),op=f.operations,selected=op.createCalendar({name:'Agenda de reunião importada'},alice);
 const meeting=await op.createEvent({...eventInput(selected.id),leadId:null},alice);
 const received=op.receiveMeetingEvent({eventId:meeting.id,idempotencyKey:'unmatched-transcript',transcript:{title:'Transcrição recebida antes do vínculo',text:'Cliente: Gostaria de uma proposta.',provider:'Meeting connector'}}).transcript;
 const recorded=op.beginTranscriptSession(meeting.id,alice,{requestId:'personal-recording',provider:'openai'});
 op.addTranscriptChunk(recorded.id,{sequence:1,text:'Consultora: Vamos avançar.',provider:'openai'});
 op.addTranscriptChunk(recorded.id,{sequence:0,text:'Cliente: Tudo certo.',provider:'openai'});
 op.finishTranscriptSession(recorded.id);
 const ids=[received.id,recorded.id].sort(),before=op.transcript(recorded.id);
 assert.equal(op.listTranscripts({leadId:1}).length,0);
 assert.equal(op.listTranscripts({leadId:2}).length,0);
 await op.updateEvent(meeting.id,{leadId:1},alice);
 assert.deepEqual(op.listTranscripts({leadId:1}).map(value=>value.id).sort(),ids);
 assert.equal(op.transcript(received.id).leadId,1);
 await op.updateEvent(meeting.id,{leadId:2},alice);
 assert.equal(op.listTranscripts({leadId:1}).length,0);
 assert.deepEqual(op.listTranscripts({leadId:2}).map(value=>value.id).sort(),ids);
 const after=op.transcript(recorded.id);
 assert.equal(after.createdBy,before.createdBy);
 assert.equal(after.createdAt,before.createdAt);
 assert.equal(after.completedAt,before.completedAt);
 assert.equal(after.provider,before.provider);
 assert.equal(after.text,before.text);
 assert.deepEqual(after.chunks,before.chunks);
 assert.equal(op.listTranscripts({eventId:meeting.id}).length,2);
 await op.updateEvent(meeting.id,{title:'Apenas o título mudou'},alice);
 assert.deepEqual(op.transcript(recorded.id),after);
 await op.updateEvent(meeting.id,{leadId:null},alice);
 assert.equal(op.listTranscripts({leadId:2}).length,0);
 assert.equal(op.transcript(recorded.id).leadId,null);
 assert.equal(op.listTranscripts({eventId:meeting.id}).length,2);
});


test('company context prioritizes approved rules and represents every filled category while retaining a document budget',async t=>{
 const f=fixture(t),op=f.operations;
 const guideline='Nunca prometa prazo ou desconto sem confirmação da equipe.';
 op.updateCompany({name:'Empresa com catálogo extenso',description:'Descrição extensa. '.repeat(300),services:'Serviço de implantação e consultoria. '.repeat(300),billingModels:'Faturamento aprovado e somente mediante contrato. '.repeat(100),prospectingGoals:'Prospectar empresas de médio porte. '.repeat(150),idealCustomer:'Empresas com operação B2B. '.repeat(150),differentiators:'Atendimento especializado. '.repeat(150),objections:'Converse com a equipe sobre condições especiais. '.repeat(100),tone:'Seja cordial e objetivo. '.repeat(100),guidelines:guideline,shareWithAgents:true},owner);
 await op.addCompanyFile({name:'informacoes-complementares.txt',mime:'text/plain',data:Buffer.from('CONHECIMENTO_COMPLEMENTAR_IMPORTANTE. '.repeat(400)).toString('base64')},owner);
 const context=op.companyContext();
 assert.ok(context.length<=18000);
 assert.ok(context.includes(guideline));
 assert.ok(context.indexOf('Orientações aprovadas:')<context.indexOf('Serviços e produtos:'));
 for(const label of ['Empresa:','Sobre a empresa:','Serviços e produtos:','Formas de faturamento:','Objetivos de prospecção:','Perfil ideal de cliente:','Diferenciais:','Objeções e respostas:','Tom de comunicação:'])assert.ok(context.includes(label),label);
 assert.ok(context.includes('CONHECIMENTO_COMPLEMENTAR_IMPORTANTE'));
 assert.ok(context.includes(' […]'));
 op.updateCompany({shareWithAgents:false},owner);
 assert.equal(op.companyContext(),'');
});


test('linking a read-only external meeting archives its existing transcript without attempting a provider update',async t=>{
 let calls=0;
 const f=fixture(t,{connectorTransport:async(_url,options)=>{calls++;assert.equal(options.method,'GET');return{ok:true,status:200,data:{events:[{id:'external-unmatched',title:'Reunião externa sem vínculo',start:'2030-01-14T14:00:00Z',end:'2030-01-14T15:00:00Z',attendees:[]}]}};}}),op=f.operations;
 const calendar=op.createCalendar({name:'Agenda externa de consulta',provider:'connector',connector:{listUrl:'https://calendar.example.com/list'}},alice);
 const meeting=(await op.syncCalendar(calendar.id,alice)).events[0];
 assert.equal(meeting.leadId,null);
 const archived=op.receiveMeetingEvent({calendarId:calendar.id,externalId:meeting.externalId,idempotencyKey:'readonly-transcript',transcript:{text:'Registro recebido pelo conector.',provider:'External meeting'}}).transcript;
 const first=await op.updateEvent(meeting.id,{leadId:1},alice);
 assert.equal(first.syncStatus,'synced');
 assert.equal(op.listTranscripts({leadId:1})[0].id,archived.id);
 const second=await op.updateEvent(meeting.id,{leadId:2},owner);
 assert.equal(second.syncStatus,'synced');
 assert.equal(op.listTranscripts({leadId:1}).length,0);
 assert.equal(op.listTranscripts({leadId:2})[0].id,archived.id);
 assert.equal(op.transcript(archived.id).text,archived.text);
 assert.equal(calls,1,'CRM archive linking never calls a missing external update endpoint');
});

test('calendar lookup reports a missing calendar when the ID is absent', t => {
  const { operations } = fixture(t);
  const calendar = operations.createCalendar({ name: 'Agenda de teste' }, alice);

  for (const id of [undefined, null]) {
    assert.throws(() => operations.calendar(id), {
      status: 400,
      message: 'Informe a agenda desta operação.',
    });
  }
  for (const id of ['missing-calendar']) {
    assert.throws(() => operations.calendar(id), {
      status: 404,
      message: 'Agenda não encontrada.',
    });
  }

  assert.equal(operations.calendar(calendar.id).id, calendar.id);
});

test('calendar releases its operation lock when saving pending fails before contacting the provider', async t => {
  const calls = [];
  const { operations, directory } = fixture(t, {
    connectorTransport: async url => {
      calls.push(url);
      return { ok: true, status: 200, data: { success: true, event: { id: 'provider-event' } } };
    },
  });
  const calendar = operations.createCalendar({
    name: 'Connector',
    provider: 'connector',
    connector: {
      listUrl: 'https://calendar.example.com/list',
      createUrl: 'https://calendar.example.com/create',
      updateUrl: 'https://calendar.example.com/update',
    },
  }, alice);
  const meeting = await operations.createEvent(eventInput(calendar.id), alice);
  assert.equal(meeting.syncStatus, 'synced');

  const sqlite = new DatabaseSync(join(directory, 'operations.sqlite'));
  try {
    sqlite.exec(`
      CREATE TRIGGER fail_pending_update BEFORE UPDATE ON op_events
      WHEN json_extract(NEW.payload, '$.syncStatus') = 'pending'
      BEGIN
        SELECT RAISE(ABORT, 'simulated pending write failure');
      END;
    `);
    await assert.rejects(operations.updateEvent(meeting.id, { title: 'First edit' }, alice),
      /simulated pending write failure/);
    assert.deepEqual(calls, ['https://calendar.example.com/create']);
    sqlite.exec('DROP TRIGGER fail_pending_update;');
  } finally {
    sqlite.close();
  }

  const retried = await operations.updateEvent(meeting.id, { title: 'Second edit' }, alice);
  assert.equal(retried.syncStatus, 'synced');
  assert.equal(retried.title, 'Second edit');
  assert.deepEqual(calls, ['https://calendar.example.com/create', 'https://calendar.example.com/update']);
});

test('calendar blocks a repeat when the provider confirms but the local receipt cannot be saved', async t => {
  const calls = [];
  const { operations, directory } = fixture(t, {
    connectorTransport: async (url, options) => {
      calls.push(url);
      const remote = {
        id: 'provider-event',
        title: 'Confirmed remotely',
        start: '2030-01-11T17:00:00Z',
        end: '2030-01-11T17:30:00Z',
      };
      return options.method === 'GET'
        ? { ok: true, status: 200, data: { events: [remote] } }
        : { ok: true, status: 200, data: { success: true, event: remote } };
    },
  });
  const calendar = operations.createCalendar({
    name: 'Connector',
    provider: 'connector',
    connector: {
      listUrl: 'https://calendar.example.com/list',
      createUrl: 'https://calendar.example.com/create',
      updateUrl: 'https://calendar.example.com/update',
    },
  }, alice);
  const input = { ...eventInput(calendar.id), requestId: 'receipt-write-failure' };

  const sqlite = new DatabaseSync(join(directory, 'operations.sqlite'));
  let created;
  try {
    sqlite.exec(`
      CREATE TRIGGER fail_calendar_receipt BEFORE UPDATE ON op_events
      WHEN json_extract(NEW.payload, '$.syncStatus') = 'synced'
      BEGIN
        SELECT RAISE(ABORT, 'simulated receipt write failure');
      END;
    `);
    created = await operations.createEvent(input, alice);
    assert.equal(created.syncStatus, 'uncertain');
    assert.equal(created.externalId, 'provider-event');
    assert.doesNotMatch(created.syncError, /simulated receipt/);
    assert.equal((await operations.createEvent(input, alice)).id, created.id);
    await assert.rejects(operations.updateEvent(created.id, { title: 'Repeat' }, alice), { status: 409 });
    assert.deepEqual(calls, ['https://calendar.example.com/create']);
    sqlite.exec('DROP TRIGGER fail_calendar_receipt;');
  } finally {
    sqlite.close();
  }

  await operations.syncCalendar(calendar.id, alice);
  assert.equal(operations.events({}, alice).length, 1);
  assert.equal(operations.event(created.id).syncStatus, 'synced');
  assert.equal(operations.event(created.id).title, 'Confirmed remotely');
  assert.deepEqual(calls.map(url => new URL(url).pathname), ['/create', '/list']);
});
