import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, cpSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAiActions, requestAction } from '../../src/ai/actions.js';

const booking = {
  name:'agendar_reuniao',title:'Agendar reunião',description:'Criar a reunião na agenda configurada.',
  url:'https://calendar.example.com/book?api_key=query-secret-123',headers:{Authorization:'Bearer private-header-123'},method:'POST',effect:'write',
  fields:[{name:'start',label:'Início',type:'string',required:true},{name:'duration',label:'Duração',type:'number',required:true,minimum:5,maximum:120},{name:'online',label:'Online',type:'boolean',required:false}],
  bodyTemplate:'{"start":"{{args.start}}","duration":"{{args.duration}}","lead":"{{lead.id}}","account":"{{context.account}}"}',
  requireConfirmation:true
};
const args = {start:'2026-11-20T10:00:00-03:00',duration:30,online:true};
const context = (turnId='turn-1',extra={}) => ({leadId:12,account:'551100001111@s.whatsapp.net',channelId:'wa-1',turnId,...extra});
function fixture(t, options={}) {
  const directory=mkdtempSync(join(tmpdir(),'follow-actions-test-'));
  let actions=createAiActions({directory,workspaceId:'company-a',...options});
  t.after(()=>{try{actions.close();}catch{}rmSync(directory,{recursive:true,force:true});});
  return {directory,get actions(){return actions;},restart(){actions.close();actions=createAiActions({directory,workspaceId:'company-a',...options});return actions;}};
}

function expectError(callback,code){assert.throws(callback,error=>error.code===code);}

test('connection secrets are encrypted at rest; safe DTO masks headers and catalog omits connection config',t=>{
  const f=fixture(t), action=f.actions.create(booking);
  assert.equal(action.headers.Authorization,'••••••••');assert.equal(action.headersConfigured,true);
  const catalog=f.actions.catalogFor([action.id]);assert.equal(catalog.length,1);
  assert.deepEqual(Object.keys(catalog[0]).sort(),['description','name','parameters']);
  const serialized=JSON.stringify(catalog);assert(!serialized.includes('private-header'));assert(!serialized.includes('calendar.example.com'));assert(!serialized.includes('query-secret'));
  assert.equal(catalog[0].parameters.additionalProperties,false);assert.deepEqual(catalog[0].parameters.required,['start','duration']);
  if(process.platform!=='win32')assert.equal(statSync(join(f.directory,'action-vault.key')).mode&0o777,0o600);
  for(const path of readdirSync(f.directory).filter(path=>path.endsWith('.sqlite')||path.endsWith('-wal'))){const bytes=readFileSync(join(f.directory,path));for(const secret of ['private-header-123','query-secret-123','calendar.example.com','{{args.start}}'])assert(!bytes.includes(Buffer.from(secret)),path);}
  f.restart();assert.equal(f.actions.get(action.id).headers.Authorization,'••••••••');
  assert.equal(f.actions.get(action.id,{includeSecrets:true}).headers.Authorization,'Bearer private-header-123');
});

test('blank/masked header updates preserve credentials and explicit removal is supported',t=>{
  const f=fixture(t), action=f.actions.create(booking);
  f.actions.update(action.id,{headers:{Authorization:'', 'X-Customer-Key':'another-secret-123'}});
  assert.equal(f.actions.get(action.id,{includeSecrets:true}).headers.Authorization,'Bearer private-header-123');
  f.actions.update(action.id,{headers:{Authorization:'••••••••'}});
  assert.equal(f.actions.get(action.id,{includeSecrets:true}).headers.Authorization,'Bearer private-header-123');
  f.actions.update(action.id,{removeHeaders:['authorization']});
  assert(!('Authorization'in f.actions.get(action.id).headers));
  f.actions.update(action.id,{clearHeaders:true});assert.equal(f.actions.get(action.id).headersConfigured,false);
});

test('public HTTPS fixed targets, headers and schema keys are validated before saving',t=>{
  const f=fixture(t);
  for(const url of ['http://calendar.example.com','https://127.0.0.1','https://localhost/x','https://10.1.2.3/x','https://foo.internal/x','https://foo.test/x','https://user:pass@calendar.example.com','https://calendar.example.com:8443/x','https://calendar.example.com/{{args.start}}'])expectError(()=>f.actions.create({...booking,url}),'invalid_action_url');
  for(const headers of [{Host:'override'},{Authorization:'secret\r\nX-Test:bad'}, {'Idempotency-Key':'override'}, {Authorization:'{{args.start}}'},JSON.parse('{"__proto__":"bad"}')])expectError(()=>f.actions.create({...booking,headers}),'invalid_action');
  for(const name of ['Bad_Name','constructor','prototype','_hidden','with-hyphen'])expectError(()=>f.actions.create({...booking,name}),'invalid_action');
  expectError(()=>f.actions.create({...booking,fields:[{name:'constructor',type:'string'}]}),'invalid_action');
  expectError(()=>f.actions.create({...booking,bodyTemplate:'{"test":"{{args.unknown}}"}'}),'invalid_action');
  expectError(()=>f.actions.create({...booking,bodyTemplate:'{"{{args.start}}":"value"}'}),'invalid_action');
});

test('typed arguments reject missing, unknown, wrong type and out of bounds values',async t=>{
  let count=0;const f=fixture(t,{transport:async()=>{count++;return{ok:true,status:200,data:{id:'event-1'}};}}), action=f.actions.create(booking);
  for(const input of [{start:'x'}, {...args,extra:'not allowed'}, {...args,duration:'30'}, {...args,duration:1}, {...args,online:'true'}, {...args,start:'a'.repeat(1001)}])await assert.rejects(f.actions.execute({actionId:action.id,arguments:input,context:context()}),error=>error.code==='invalid_action_arguments');
  assert.equal(count,0);
});

test('playground previews validate inputs without secrets, ledger entries or network',async t=>{
  let count=0;const f=fixture(t,{transport:async()=>{count++;throw Error('never');}}), action=f.actions.create(booking);
  const result=await f.actions.execute({name:action.name,arguments:args,dryRun:true});
  assert.equal(result.status,'preview');assert.equal(result.ok,true);assert.deepEqual(result.arguments,args);assert.equal(count,0);assert.deepEqual(f.actions.executions(),[]);
  for(const secret of ['private-header','query-secret','calendar.example.com','bodyTemplate','headers'])assert(!JSON.stringify(result).includes(secret));
});

test('writes require a previous pending operation and a later actual affirmative message',async t=>{
  const calls=[];const f=fixture(t,{transport:async(url,options)=>{calls.push({url,options});return{ok:true,status:200,data:{success:true,bookingId:'event-1'}};}}), action=f.actions.create(booking);
  const first=await f.actions.execute({name:action.name,arguments:args,context:context('one',{confirmationText:'sim'})});
  assert.equal(first.status,'confirmation_required');assert.match(first.confirmationPrompt,/Início/);assert.equal(calls.length,0);
  const same=await f.actions.execute({name:action.name,arguments:args,context:context('one',{confirmationText:'sim'})});assert.equal(same.status,'confirmation_required');assert.equal(same.replayed,true);
  const result=await f.actions.execute({name:action.name,arguments:args,context:context('two',{confirmationText:'Sim, pode agendar!'})});
  assert.equal(result.status,'succeeded');assert.equal(result.reference,'event-1');assert.equal(calls.length,1);
  assert.deepEqual(JSON.parse(calls[0].options.body),{start:args.start,duration:30,lead:12,account:context().account});
  assert.equal(calls[0].options.headers.Authorization,'Bearer private-header-123');
});

test('negation, quoted consent, changed arguments, other leads and other WhatsApp accounts do not approve a pending write',async t=>{
  let count=0;const f=fixture(t,{transport:async()=>{count++;return{ok:true,status:200,data:{id:'event-1'}};}}), action=f.actions.create(booking);
  await f.actions.execute({name:action.name,arguments:args,context:context('pending')});
  for(const [index,confirmationText]of ['não confirmo','ele disse sim','"sim"','não, pode agendar','talvez'].entries())assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('negative-'+index,{confirmationText})})).status,'confirmation_required');
  assert.equal((await f.actions.execute({name:action.name,arguments:{...args,duration:45},context:context('changed',{confirmationText:'sim'})})).status,'confirmation_required');
  assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('lead-change',{leadId:13,confirmationText:'sim'})})).status,'confirmation_required');
  assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('account-change',{account:'55112222@s.whatsapp.net',confirmationText:'sim'})})).status,'confirmation_required');
  assert.equal(count,0);
});

test('expired pending confirmation requires a new review even when customer says yes',async t=>{
  let clock=Date.now(),calls=0;const f=fixture(t,{now:()=>clock,transport:async()=>{calls++;return{ok:true,status:200,data:{id:'x'}};}}),action=f.actions.create(booking);
  await f.actions.execute({name:action.name,arguments:args,context:context('one')});clock+=16*60000;
  assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('two',{confirmationText:'sim'})})).status,'confirmation_required');assert.equal(calls,0);
});

test('same write replays successful results across concurrent and later turns, with operation-stable idempotency',async t=>{
  const calls=[];let release;const wait=new Promise(resolve=>release=resolve);
  const f=fixture(t,{transport:async(url,options)=>{calls.push({url,options});await wait;return{ok:true,status:200,data:{id:'event-77'}};}}), action=f.actions.create({...booking,requireConfirmation:false});
  const first=f.actions.execute({name:action.name,arguments:args,context:context('one')});const concurrent=f.actions.execute({name:action.name,arguments:args,context:context('one')});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(calls.length,1);release();
  assert.equal((await first).status,'succeeded');assert.equal((await concurrent).status,'succeeded');
  const later=await f.actions.execute({name:action.name,arguments:args,context:context('two')});assert.equal(later.replayed,true);assert.equal(later.reference,'event-77');assert.equal(calls.length,1);
  f.restart();const restart=await f.actions.execute({name:action.name,arguments:args,context:context('three')});assert.equal(restart.replayed,true);assert.equal(calls.length,1);assert.match(calls[0].options.headers['Idempotency-Key'],/^flz-[a-f0-9]{64}$/);
});

test('uncertain writes are not retried after timeouts, a new turn or a restart',async t=>{
  let count=0;const f=fixture(t,{transport:async()=>{count++;throw new Error('secret provider error private-header-123');}}), action=f.actions.create({...booking,requireConfirmation:false});
  const result=await f.actions.execute({name:action.name,arguments:args,context:context('one')});assert.equal(result.status,'uncertain');assert(!JSON.stringify(result).includes('private-header'));
  assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('two')})).status,'uncertain');f.restart();assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('three')})).status,'uncertain');assert.equal(count,1);
});

test('real business failure is not accepted as booking success; empty/async write responses remain uncertain',async t=>{
  for(const [index,response]of [{ok:true,status:200,data:{success:false,error:'private-header-123'}},{ok:true,status:200,data:{ok:false}},{ok:true,status:200,data:{status:'failed'}},{ok:false,status:401,data:{secret:'value'}},{ok:true,status:200,data:null},{ok:true,status:202,data:{id:'queued-job'}}].entries()){
    const f=fixture(t,{transport:async()=>response}),action=f.actions.create({...booking,name:'book_'+index,requireConfirmation:false});
    const result=await f.actions.execute({name:action.name,arguments:args,context:context()});assert.equal(result.ok,false);assert.equal(result.status,index>=4?'uncertain':'failed');assert(!JSON.stringify(result).includes('private-header'));
  }
});

test('mapping supports provider-specific payloads and missing booking reference remains unconfirmed',async t=>{
  const f=fixture(t,{transport:async()=>({ok:true,status:200,data:{response:{done:true,event:{calendarId:'id-123',title:'Reunião'}}}})}),action=f.actions.create({...booking,requireConfirmation:false,successPath:'response.done',referencePath:'response.event.calendarId',responsePath:'response.event'});
  const result=await f.actions.execute({name:action.name,arguments:args,context:context()});assert.equal(result.status,'succeeded');assert.equal(result.reference,'id-123');assert.deepEqual(result.data,{calendarId:'id-123',title:'Reunião'});
  const missing=f.actions.create({...booking,name:'missing_reference',requireConfirmation:false,referencePath:'booking.id'});
  assert.equal((await f.actions.execute({name:missing.name,arguments:args,context:context()})).status,'uncertain');
});

test('async stale checks cancel before reserving and immediately before transport',async t=>{
  let calls=0;const f=fixture(t,{transport:async()=>{calls++;return{ok:true,status:200,data:{id:'x'}};}}),action=f.actions.create({...booking,requireConfirmation:false});
  assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('early',{isCurrent:async()=>false})})).status,'cancelled');assert.equal(f.actions.executions().length,0);
  let checks=0;assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('late',{isCurrent:async()=>++checks===1})})).status,'cancelled');assert.equal(calls,0);assert.equal(f.actions.executions().at(-1).status,'cancelled');
  await assert.rejects(requestAction('https://8.8.8.8/action',{isCurrent:async()=>false}),error=>error.code==='action_cancelled');
});

test('DNS resolving to private or mixed addresses is rejected before a socket opens',async()=>{
  for(const addresses of [[{address:'127.0.0.1',family:4}],[{address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}],[]])await assert.rejects(requestAction('https://calendar.example.com/action',{}, {resolver:async()=>addresses}),error=>error.code==='invalid_action_url');
});

test('safe result strips echoed connection secrets and remains below model size limit',async t=>{
  const f=fixture(t,{transport:async()=>({ok:true,status:200,data:{success:true,id:'event-1',authorization:'Bearer private-header-123',nested:{refresh_token:'hidden'},message:'private-header-123 query-secret-123 body-secret-123 generic-token-123',huge:'漢'.repeat(50000)}})}),action=f.actions.create({...booking,url:booking.url+'&token=generic-token-123',requireConfirmation:false,bodyTemplate:'{"api_key":"body-secret-123","start":"{{args.start}}"}'}); // gitleaks:allow Synthetic redaction fixture.
  const result=await f.actions.execute({name:action.name,arguments:args,context:context()});assert.equal(result.status,'succeeded');assert(Buffer.byteLength(JSON.stringify(result))<=16384);
  const text=JSON.stringify(result);assert(!text.includes('private-header-123'));assert(!text.includes('query-secret-123'));assert(!text.includes('refresh_token'));assert(!text.includes('body-secret-123'));assert(!text.includes('generic-token-123'));assert.equal(result.data.truncated,true);
});

test('GET action arguments are URL-encoded and four-call turn budget cannot be bypassed with call IDs',async t=>{
  const calls=[];const f=fixture(t,{transport:async(url,options)=>{calls.push({url,options});return{ok:true,status:200,data:{slots:[]}};}}),action=f.actions.create({name:'availability',title:'Consultar',url:'https://calendar.example.com/slots',method:'GET',fields:[{name:'date',type:'string',required:true}],effect:'read'});
  for(let index=0;index<4;index++)assert.equal((await f.actions.execute({name:action.name,arguments:{date:'date '+index+'&key=evil'},context:context('one',{callId:'call-'+index})})).status,'succeeded');
  const rejected=await f.actions.execute({name:action.name,arguments:{date:'fifth'},context:context('one',{callId:'other'})});assert.equal(rejected.status,'failed');assert.equal(calls.length,4);assert.equal(new URL(calls[0].url).searchParams.get('date'),'date 0&key=evil');assert.equal(new URL(calls[0].url).searchParams.has('key'),false);assert.equal(calls[0].options.body,undefined);
});

test('JSON templates preserve scalar types and cannot be broken by quoted user strings',async t=>{
  let received;const f=fixture(t,{transport:async(_url,options)=>{received=JSON.parse(options.body);return{ok:true,status:200,data:{ok:true}};}}),action=f.actions.create({...booking,requireConfirmation:false});
  const dangerous={...args,start:'hello"},"url":"https://attacker.invalid'};
  assert.equal((await f.actions.execute({name:action.name,arguments:dangerous,context:context()})).status,'succeeded');assert.equal(received.start,dangerous.start);assert.equal(received.duration,30);assert.equal(Object.hasOwn(received,'url'),false);
});

test('actions are workspace-key-bound and disabling/removal immediately removes model catalog access',t=>{
  const f=fixture(t),action=f.actions.create(booking);f.actions.update(action.id,{enabled:false});assert.deepEqual(f.actions.catalogFor([action.id]),[]);assert.throws(()=>f.actions.preview(action.id,args),error=>error.code==='action_disabled');f.actions.update(action.id,{enabled:true});assert.equal(f.actions.catalogFor([action.id]).length,1);
  const other=mkdtempSync(join(tmpdir(),'follow-actions-other-'));let foreign;t.after(()=>{foreign?.close();rmSync(other,{recursive:true,force:true});});f.actions.close();
  cpSync(join(f.directory,'ai-actions.sqlite'),join(other,'ai-actions.sqlite'));cpSync(join(f.directory,'action-vault.key'),join(other,'action-vault.key'));
  foreign=createAiActions({directory:other,workspaceId:'company-b'});assert.throws(()=>foreign.get(action.id),error=>error.code==='action_storage');
});


test('server failure after a write is uncertain and blocks retries across turns',async t=>{
 let calls=0;const f=fixture(t,{transport:async()=>{calls++;return{ok:false,status:500,data:{error:'failure'}};}}),action=f.actions.create({...booking,requireConfirmation:false});
 assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('one')})).status,'uncertain');
 assert.equal((await f.actions.execute({name:action.name,arguments:args,context:context('two')})).status,'uncertain');assert.equal(calls,1);
});


test('pause/resume or metadata-only saves cannot bypass booking deduplication',async t=>{
 let calls=0;const f=fixture(t,{transport:async()=>{calls++;return{ok:true,status:200,data:{id:'same-booking'}};}}),action=f.actions.create({...booking,requireConfirmation:false});
 await f.actions.execute({name:action.name,arguments:args,context:context('one')});
 f.actions.update(action.id,{enabled:false});f.actions.update(action.id,{enabled:true,title:'Nome atualizado',description:'Descrição revisada',successPath:'success',referencePath:'event.id',requireConfirmation:true});
 const result=await f.actions.execute({name:action.name,arguments:args,context:context('two')});assert.equal(result.replayed,true);assert.equal(calls,1);
});

test('changing an action origin cannot forward a stored protected header without explicit fresh input',t=>{
 const f=fixture(t),action=f.actions.create({...booking,headers:{Authorization:'Bearer saved-private-token','X-Api-Key':'saved-api-key','Content-Type':'application/json'}});
 const original=f.actions.get(action.id,{includeSecrets:true});
 for(const headers of [undefined,{Authorization:''},{Authorization:'••••••••','X-Api-Key':'••••••••'},{Authorization:'Bearer fresh-only-one'}])assert.throws(()=>f.actions.update(action.id,{url:'https://new-calendar.example.com/book',...(headers&&{headers})}),{status:400,code:'action_credential_required'});
 assert.equal(f.actions.get(action.id,{includeSecrets:true}).url,original.url);
 const changed=f.actions.update(action.id,{url:'https://new-calendar.example.com/book',headers:{authorization:'Bearer entered-again','x-api-key':'entered-api-key'}});
 assert.equal(changed.url,'https://new-calendar.example.com/book');assert.equal(f.actions.get(action.id,{includeSecrets:true}).headers.authorization,'Bearer entered-again');assert.equal(f.actions.get(action.id,{includeSecrets:true}).headers['Content-Type'],'application/json');
});

test('action same-origin path changes retain credentials, while explicit removal permits a new origin',t=>{
 const f=fixture(t),action=f.actions.create({...booking,headers:{Authorization:'Bearer saved-private-token','Content-Type':'application/json'}});
 f.actions.update(action.id,{url:'https://calendar.example.com/v2/book',headers:{Authorization:''}});assert.equal(f.actions.get(action.id,{includeSecrets:true}).headers.Authorization,'Bearer saved-private-token');
 f.actions.update(action.id,{url:'https://another-calendar.example.com/book',removeHeaders:['authorization']});assert.deepEqual(f.actions.get(action.id,{includeSecrets:true}).headers,{'Content-Type':'application/json'});
 const fresh=f.actions.create({...booking,name:'booking_clear_headers'});f.actions.update(fresh.id,{url:'https://new-calendar.example.com/empty',clearHeaders:true});assert.deepEqual(f.actions.get(fresh.id,{includeSecrets:true}).headers,{});
});
