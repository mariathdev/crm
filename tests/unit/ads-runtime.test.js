import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaceRuntime } from '../../src/workspace/runtime.js';

test('workspace ticks export a captured won sale automatically to its company account without a WhatsApp send',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'follow-ads-runtime-')),calls=[];
 const make=(workspaceId,datasetId)=>{
  const runtime=createWorkspaceRuntime({workspaceId,directory:join(directory,workspaceId),auth:{team:()=>[]},whatsappEnabled:false,adsOptions:{transport:async(url,options)=>{calls.push({workspaceId,url,payload:JSON.parse(options.body)});return {ok:true,status:200,data:{events_received:1}};}}});
  runtime.adsConversions.createConnection({provider:'meta',name:'Meta '+workspaceId,datasetId,accessToken:'fixture-private-'+workspaceId,enabled:true});runtime.adsConversions.updateSettings({enabled:true});return runtime;
 };
 const a=make('company-a','123456789'),b=make('company-b','987654321');
 try{
  const lead=a.incomingContact({phone:'5511999999999',name:'Cliente QA',email:'buyer@example.test',landing_url:'https://example.test/?utm_source=meta&utm_campaign=b2b&fbclid=fixture-click&fbp=fb.1.1794830400000.fixture-cookie'},true);
  a.crm.setOutcome(lead.id,{status:'open',value:1450});a.crm.move(lead.id,'ganho');await a.tick();assert.equal(a.adsConversions.listDeliveries()[0].status,'pending');assert.equal(calls.length,0);
  await Promise.all([a.serviceTick(),a.serviceTick()]);assert.equal(calls.length,1);assert.match(calls[0].url,/\/123456789\/events$/);assert.equal(calls[0].payload.data[0].custom_data.value,1450);assert.equal(calls[0].payload.data[0].event_name,'Purchase');assert.match(calls[0].payload.data[0].user_data.em[0],/^[0-9a-f]{64}$/);assert.equal(b.adsConversions.listDeliveries().length,0);
  const other=b.incomingContact({phone:'5511999999999',name:'Cliente QA B',utm_source:'meta'},true);b.crm.setOutcome(other.id,{status:'won',value:320});await b.tick();await b.serviceTick();assert.equal(calls.length,2);assert.equal(calls[1].workspaceId,'company-b');assert.match(calls[1].url,/\/987654321\/events$/);assert.notEqual(calls[0].payload.data[0].event_id,calls[1].payload.data[0].event_id);
  a.crm.setOutcome(lead.id,{status:'open'});a.crm.setOutcome(lead.id,{status:'won',value:1500});await a.tick();await a.serviceTick();assert.equal(calls.length,2);assert.equal(a.adsConversions.listDeliveries().length,1);assert.equal(a.adsConversions.listDeliveries()[0].value,1450);
  assert.equal(a.crm.messages(lead.id).length,0);assert.notEqual(a.whatsapp.status().state,'online');
 }finally{await Promise.all([a.close(),b.close()]);await rm(directory,{recursive:true,force:true});}
});
