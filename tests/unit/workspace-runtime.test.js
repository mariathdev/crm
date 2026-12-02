import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createAuth } from '../../src/auth/index.js';
import { createWorkspaceRuntime } from '../../src/workspace/runtime.js';

const ACCOUNT_A = '551100000001@s.whatsapp.net';
const ACCOUNT_B = '551100000002@s.whatsapp.net';
const CLIENT = '551199999999@s.whatsapp.net';
const fakeAuth = { team: () => [{ id: 'attendant-1', name: 'Ana', role: 'agent' }] };
function fakeNumbers() {
 const adapters = [];
 return {
  adapters,
  factory(options) {
   let status={state:'offline',history:{state:'waiting'}}, identity;
   const adapter={
    options, sent: [],
    status:()=>({...status}),account:()=>status.state==='online'?identity:undefined,
    async connect(){status={...status,state:'connecting'};options.onState(status);},
    async disconnect(){status={...status,state:'offline'};options.onState(status);},
    online(account){identity=account;status={state:'online',history:{state:'received'}};options.onState(status,account);},
    incoming(events){options.sync(events,identity);},
    async send(...args){assert.equal(status.state,'online');this.sent.push(args);return 'out-'+identity.split('@')[0]+'-'+this.sent.length;},
    async changeNativeLabel(address){return address;}
   };
   adapters.push(adapter);return adapter;
  }
 };
}
async function runtimeFixture({workspaceId='default',directory,auth=fakeAuth,now}={}) {
 const root=directory||await mkdtemp(join(tmpdir(),'crm-runtime-numbers-'));
 const numbers=fakeNumbers();
 const runtime=createWorkspaceRuntime({workspaceId,directory:root,auth,port:3199,whatsappEnabled:true,createChannel:numbers.factory,now});
 const second=runtime.pool.listChannels().find(channel=>channel.id!=='primary')||runtime.pool.create({name:'Vendas'});
 await runtime.pool.connect('primary');await runtime.pool.connect(second.id);
 numbers.adapters[0].online(ACCOUNT_A);numbers.adapters[1].online(ACCOUNT_B);
 return {runtime,numbers,second,directory:root,async close(){await runtime.close();if(!directory)await rm(root,{recursive:true,force:true});}};
}
const inbound=(body,externalId='same-id',extra={})=>({channel:'whatsapp',address:CLIENT,name:'Cliente unificado',body,externalId,direction:'in',live:true,...extra});

// These tests exercise the real pool -> CRM -> workspace orchestration path. Only transport sockets are fake.
test('two active numbers merge one phone lead while retaining channel provenance and distinct external IDs',async()=>{
 const f=await runtimeFixture();
 try{
  const [a,b]=f.numbers.adapters;
  a.incoming([inbound('Mensagem recebida pelo número A')]);
  b.incoming([inbound('Mensagem recebida pelo número B')]);
  await sleep(0);
  const leads=f.runtime.crm.leads();assert.equal(leads.length,1);
  const messages=f.runtime.crm.messages(leads[0].id);
  assert.equal(messages.length,2);
  assert.deepEqual(messages.map(message=>message.channel_id).sort(),['primary',f.second.id].sort());
  assert.deepEqual(new Set(messages.map(message=>message.account)),new Set([ACCOUNT_A,ACCOUNT_B]));
  assert.ok(messages.every(message=>message.raw_external_id==='same-id'));
  assert.notEqual(messages[0].external_id,messages[1].external_id);
  assert.ok(messages.every(message=>message.sender_kind==='customer'));
  assert.equal(f.runtime.crm.getLeadChannels(leads[0].id).length,2);
  a.incoming([inbound('Mensagem recebida pelo número A')]);await sleep(0);
  assert.equal(f.runtime.crm.messages(leads[0].id).length,2,'replayed events from one channel stay idempotent');
  assert.equal(a.sent.length+b.sent.length,0,'receiving without an active flow or default agent does not invent replies');
 }finally{await f.close();}
});

const scheduledCapabilities = ['inbox.view', 'inbox.reply', 'leads.view'];

async function scheduledFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'crm-scheduled-auth-'));
  const email = 'owner@example.test';
  const password = 'Fixture de agendamento 2026!';
  const auth = createAuth({ directory, ownerEmail: email });
  t.after(async () => { auth.close(); await rm(directory, { recursive: true, force: true }); });
  const request = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  const sessionRequest = session => ({ ...request, headers: { cookie: session.cookie.split(';')[0] } });
  const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
  const owner = sessionRequest(auth.setup({ email, token, password }, request));
  const secondary = auth.createWorkspace({ name: 'Segunda empresa' }, owner).workspace;
  const secondaryOwner = sessionRequest(auth.switchWorkspace(secondary.id, sessionRequest(auth.login({ email, password }, request))));
  const memberInput = { name: 'Atendente original', email: 'agent@example.test', password, permissions: scheduledCapabilities };
  const { member } = auth.createTeamMember(memberInput, owner);
  const otherMember = auth.createTeamMember({ ...memberInput, name: 'Atendente da segunda empresa', permissions: ['inbox.view', 'leads.view'] }, secondaryOwner).member;
  assert.equal(member.id, otherMember.id);
  let timestamp = Date.parse('2026-11-28T12:00:00.000Z');
  const options = workspaceId => ({ workspaceId, directory: auth.workspaceDirectory(workspaceId), auth, now: () => timestamp });
  return { auth, owner, secondaryOwner, member, secondary, options,
    advance: seconds => { timestamp += seconds * 1000; }, due: () => new Date(timestamp).toISOString() };
}

test('agendamentos avulsos usam os acessos vigentes da empresa e a autoria atual ao enviar', async t => {
  const f = await scheduledFixture(t);
  const one = await runtimeFixture(f.options('default'));
  const two = await runtimeFixture(f.options(f.secondary.id));
  try {
    const leadA = one.runtime.crm.receive(inbound('Conversa da empresa A', 'queue-a'));
    const leadB = two.runtime.crm.receive(inbound('Conversa da empresa B', 'queue-b'));
    assert.equal(leadA.id, leadB.id);
    for (const [fixture, lead, body] of [[one, leadA, 'Mensagem A'], [two, leadB, 'Mensagem B']]) {
      fixture.runtime.crm.assignLead(lead.id, f.member);
      fixture.runtime.crm.addSchedule(lead.id, f.due(), body, null, ACCOUNT_B, { channelId: fixture.second.id, userId: f.member.id });
    }
    f.auth.updateTeamMember(f.member.id, { name: 'Nome atualizado na empresa A' }, f.owner);
    await one.runtime.tick();
    await two.runtime.tick();
    assert.deepEqual(one.numbers.adapters[1].sent.map(message => message[1]), ['Mensagem A']);
    assert.equal(one.numbers.adapters[0].sent.length, 0);
    assert.equal(two.numbers.adapters[0].sent.length + two.numbers.adapters[1].sent.length, 0);
    const sent = one.runtime.crm.messages(leadA.id).find(message => message.direction === 'out');
    assert.deepEqual([sent.sender_kind, sent.sender_user_id, sent.sender_user_name, sent.channel_id, sent.account],
      ['human', f.member.id, 'Nome atualizado na empresa A', one.second.id, ACCOUNT_B]);
    const blocked = two.runtime.crm.schedules(leadB.id)[0];
    assert.deepEqual([blocked.status, blocked.blocked_reason, blocked.body], ['blocked', 'reply_denied', 'Mensagem B']);

    const revoked = one.runtime.crm.addSchedule(leadA.id, f.due(), 'Revogação antes da entrega', null, ACCOUNT_B, { channelId: one.second.id, userId: f.member.id });
    f.auth.updateTeamMember(f.member.id, { active: false }, f.owner);
    f.auth.updateTeamMember(f.member.id, { permissions: scheduledCapabilities }, f.secondaryOwner);
    await one.runtime.tick();
    await two.runtime.tick();
    assert.equal(one.runtime.crm.schedules(leadA.id).find(job => job.id === revoked.id).blocked_reason, 'membership_inactive');
    assert.equal(one.numbers.adapters[1].sent.length, 1);
    assert.equal(two.numbers.adapters[1].sent.length, 0, 'restoring permission does not replay a blocked job');
    assert.equal(two.runtime.crm.messages(leadB.id).filter(message => message.direction === 'out').length, 0);
  } finally {
    await one.close();
    await two.close();
  }
});

test('roteiro retoma pelo canal original e verifica atribuição antes de cada etapa', async t => {
  const f = await scheduledFixture(t);
  const options = f.options('default');
  let instance = await runtimeFixture(options);
  try {
    let { runtime, second } = instance;
    const lead = runtime.crm.receive(inbound('Conversa com roteiro', 'sequence'));
    runtime.crm.assignLead(lead.id, f.member);
    const steps = ['Primeiro', 'Segundo', 'Terceiro'].map((body, index) => ({ body, audio_id: null, delay: index ? 30 : 0 }));
    const runId = runtime.crm.startFlow(lead.id, ACCOUNT_B, steps, f.due(), { channelId: second.id, userId: f.member.id });
    const channelId = second.id;
    await instance.close();
    instance = null;
    instance = await runtimeFixture(options);
    ({ runtime, second } = instance);
    assert.equal(second.id, channelId);
    const [firstNumber, chosenNumber] = instance.numbers.adapters;
    await runtime.pool.disconnect(second.id);
    await runtime.tick();
    const statuses = () => runtime.crm.schedules(lead.id).filter(job => job.run_id === runId).sort((a, b) => a.step_no - b.step_no).map(job => [job.status, job.blocked_reason]);
    assert.deepEqual(statuses(), [['pending', null], ['waiting', null], ['waiting', null]]);
    assert.equal(firstNumber.sent.length + chosenNumber.sent.length, 0);

    chosenNumber.online(ACCOUNT_B);
    await runtime.tick();
    assert.deepEqual(chosenNumber.sent.map(message => message[1]), ['Primeiro']);
    assert.deepEqual(statuses(), [['sent', null], ['pending', null], ['waiting', null]]);
    f.advance(29);
    await runtime.tick();
    assert.equal(chosenNumber.sent.length, 1);

    runtime.crm.assignLead(lead.id, { id: 'owner', name: 'Responsável pela empresa' });
    f.advance(1);
    await runtime.tick();
    assert.deepEqual(statuses(), [['sent', null], ['blocked', 'lead_out_of_scope'], ['blocked', 'lead_out_of_scope']]);
    assert.equal(firstNumber.sent.length, 0);
    assert.equal(chosenNumber.sent.length, 1);
    assert.deepEqual(runtime.crm.messages(lead.id).filter(message => message.direction === 'out').map(message => [message.body, message.sender_user_id]), [['Primeiro', f.member.id]]);
  } finally { await instance?.close(); }
});

test('explicit chat channel sends only on that number, fails closed offline and preserves human authorship on echoes',async()=>{
 const f=await runtimeFixture();
 try{
  const [a,b]=f.numbers.adapters;a.incoming([inbound('Olá pelo primeiro canal','incoming')]);await sleep(0);
  const lead=f.runtime.crm.leads()[0];
  const outgoing='Resposta escolhida pelo canal de vendas';
  const externalId=await f.runtime.sendToLead(lead,{body:outgoing,channelId:f.second.id});
  assert.equal(a.sent.length,0);assert.deepEqual(b.sent[0].slice(0,2),[CLIENT,outgoing]);
  f.runtime.crm.recordOutbound(lead.id,externalId,outgoing,false,null,ACCOUNT_B,{channelId:f.second.id,senderKind:'human',userId:'attendant-1',userName:'Ana'});
  b.incoming([inbound(outgoing,externalId,{direction:'out',createdAt:new Date().toISOString()})]);await sleep(0);
  const sent=f.runtime.crm.messages(lead.id).filter(message=>message.direction==='out');
  assert.equal(sent.length,1,'WhatsApp echoes do not duplicate a human-authored reply');
  assert.equal(sent[0].channel_id,f.second.id);assert.equal(sent[0].account,ACCOUNT_B);assert.equal(sent[0].sender_kind,'human');assert.equal(sent[0].sender_user_id,'attendant-1');assert.equal(sent[0].sender_user_name,'Ana');
  await f.runtime.pool.disconnect(f.second.id);
  await assert.rejects(f.runtime.sendToLead(lead,{body:'Não usar o outro número',channelId:f.second.id}),{status:409});
  assert.equal(a.sent.length,0);assert.equal(b.sent.length,1);
  assert.equal(f.runtime.readyForSend(lead,{channelId:f.second.id}),false);
  assert.equal(f.runtime.readyForSend(lead,{channelId:'primary'}),true);
 }finally{await f.close();}
});

test('identical LIDs from different channel sessions remain isolated and cannot be sent through the other session',async()=>{
 const f=await runtimeFixture();
 try{
  const [a,b]=f.numbers.adapters;
  a.incoming([inbound('Pessoa identificada apenas no canal A','a-lid',{address:'777@lid',name:'Pessoa A'})]);
  b.incoming([inbound('Outra pessoa identificada apenas no canal B','b-lid',{address:'777@lid',name:'Pessoa B'})]);
  await sleep(0);
  const leads=f.runtime.crm.leads();assert.equal(leads.length,2);
  const leadA=leads.find(lead=>lead.name==='Pessoa A'),leadB=leads.find(lead=>lead.name==='Pessoa B');
  assert.notEqual(leadA.id,leadB.id);
  assert.equal(f.runtime.crm.getLeadAddress(leadA.id,'primary'),'777@lid');
  assert.equal(f.runtime.crm.getLeadAddress(leadA.id,f.second.id),null);
  assert.equal(f.runtime.crm.getLeadAddress(leadB.id,f.second.id),'777@lid');
  assert.equal(f.runtime.crm.getLeadAddress(leadB.id,'primary'),null);
  await assert.rejects(f.runtime.sendToLead(leadA,{body:'Não entregar à pessoa B',channelId:f.second.id}),{status:409});
  await assert.rejects(f.runtime.sendToLead(leadB,{body:'Não entregar à pessoa A',channelId:'primary'}),{status:409});
  assert.equal(a.sent.length+b.sent.length,0);
  await f.runtime.sendToLead(leadA,{body:'Entrega segura A',channelId:'primary'});
  await f.runtime.sendToLead(leadB,{body:'Entrega segura B',channelId:f.second.id});
  assert.equal(a.sent[0][1],'Entrega segura A');assert.equal(b.sent[0][1],'Entrega segura B');
 }finally{await f.close();}
});

test('a delayed automation keeps its originating account when the workspace default changes',async()=>{
 const f=await runtimeFixture();
 try{
  const [a,b]=f.numbers.adapters;a.incoming([inbound('Quero acompanhar minha jornada','seed')]);await sleep(0);
  const lead=f.runtime.crm.leads()[0];
  const flow=f.runtime.workflows.create({name:'Espera no número de origem',enabled:true,trigger:{type:'manual'},graph:{start:'wait',nodes:[
   {id:'wait',type:'delay',title:'Aguardar',seconds:1,next:'reply'},
   {id:'reply',type:'message',title:'Continuar no mesmo número',body:'Retorno automatizado pelo número A'}
  ]}});
  const run=await f.runtime.workflows.run(flow.id,lead.id,{account:ACCOUNT_A,incoming:'Iniciar'});
  assert.equal(run.account,ACCOUNT_A);assert.equal(run.status,'waiting_delay');
  f.runtime.pool.setDefaultId(f.second.id);assert.equal(f.runtime.whatsapp.account(),ACCOUNT_B);
  await f.runtime.pool.disconnect('primary');await sleep(1100);await f.runtime.tick();
  assert.equal(a.sent.length+b.sent.length,0,'an offline originating number must not reroute to the online default');
  a.online(ACCOUNT_A);await f.runtime.tick();
  assert.equal(a.sent.length,1);assert.equal(b.sent.length,0);assert.equal(a.sent[0][1],'Retorno automatizado pelo número A');
  const outbound=f.runtime.crm.messages(lead.id).filter(message=>message.direction==='out');
  assert.equal(outbound.length,1);assert.equal(outbound[0].account,ACCOUNT_A);assert.equal(outbound[0].channel_id,'primary');assert.equal(outbound[0].sender_kind,'automation');assert.equal(outbound[0].sender_user_id,null);
  await f.runtime.tick();assert.equal(a.sent.length,1,'a completed delayed message is not replayed');
 }finally{await f.close();}
});

test('keyword automation and per-workspace incoming queues cannot cross companies with the same local lead IDs',async()=>{
 const one=await runtimeFixture({workspaceId:'company-one'}),two=await runtimeFixture({workspaceId:'company-two'});
 try{
  one.runtime.workflows.create({name:'Resposta da empresa um',enabled:true,trigger:{type:'keyword',keyword:'iniciar'},graph:{start:'reply',nodes:[{id:'reply',type:'message',body:'Exclusivo da empresa um'}]}});
  two.runtime.workflows.create({name:'Resposta da empresa dois',enabled:true,trigger:{type:'keyword',keyword:'iniciar'},graph:{start:'reply',nodes:[{id:'reply',type:'message',body:'Exclusivo da empresa dois'}]}});
  one.numbers.adapters[0].incoming([inbound('iniciar','parallel-event')]);
  two.numbers.adapters[1].incoming([inbound('iniciar','parallel-event')]);
  for(let n=0;n<40&&(!one.numbers.adapters[0].sent.length||!two.numbers.adapters[1].sent.length);n++)await sleep(5);
  const leadOne=one.runtime.crm.leads()[0],leadTwo=two.runtime.crm.leads()[0];assert.equal(leadOne.id,leadTwo.id);
  assert.deepEqual(one.numbers.adapters[0].sent.map(value=>value[1]),['Exclusivo da empresa um']);
  assert.deepEqual(two.numbers.adapters[1].sent.map(value=>value[1]),['Exclusivo da empresa dois']);
  assert.equal(one.numbers.adapters[1].sent.length,0);assert.equal(two.numbers.adapters[0].sent.length,0);
  assert.equal(one.runtime.crm.messages(leadOne.id).filter(message=>message.direction==='out')[0].account,ACCOUNT_A);
  assert.equal(two.runtime.crm.messages(leadTwo.id).filter(message=>message.direction==='out')[0].account,ACCOUNT_B);
  one.runtime.crm.label(leadOne.id,'add','Somente empresa um');assert.deepEqual(two.runtime.crm.get(leadTwo.id).labels,[]);
 }finally{await one.close();await two.close();}
});
