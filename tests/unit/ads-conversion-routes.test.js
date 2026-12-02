import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { openCrm } from '../../src/crm.js';
import { allPermissions } from '../../src/auth/permissions.js';
import { enforceRoutePermissions } from '../../src/auth/route-permissions.js';
import { handleAdsConversionRoutes } from '../../src/ads/conversion-routes.js';
import { RequestError } from '../../src/http/utils.js';

const admin={id:'admin',name:'Administrator',permissions:allPermissions};
const reader={id:'alice',permissions:['ads.view','leads.view']};
const ids=['00000000-0000-4000-a000-000000000001','00000000-0000-4000-a000-000000000002'];
function fixture(t){
 const crm=openCrm(':memory:',{externalAutomations:true});t.after(()=>crm.close());
 const a=crm.captureLead({channel:'email',address:'alice@example.test',email:'alice@example.test',name:'Alice client'}),b=crm.captureLead({channel:'email',address:'bob@example.test',email:'bob@example.test',name:'Bob client'});
 crm.assignLead(a.id,{id:'alice',name:'Alice'});crm.assignLead(b.id,{id:'bob',name:'Bob'});
 const rows=[{id:ids[0],leadId:a.id,status:'sent',value:150},{id:ids[1],leadId:b.id,status:'failed',value:99999}],calls=[];
 const service={settings:()=>({enabled:true}),listConnections:()=>[{id:ids[0],name:'Meta Ads',provider:'meta',enabled:true,currency:'BRL',pixelId:'private-configuration',accessTokenConfigured:true}],rules:()=>[{name:'Corporate campaign',conditions:[]}],listDeliveries(query){calls.push(query);return rows.filter(row=>query.allowedLeadIds.includes(row.leadId)&&(!query.leadId||row.leadId===Number(query.leadId)));},delivery:id=>rows.find(row=>row.id===id),retryDelivery(id,input){calls.push({id,input});return rows.find(row=>row.id===id);},preview:input=>({leadId:input.leadId,valid:true}),updateSettings:input=>input};
 const runtime={crm,adsConversions:service};
 async function call(user,path,method='GET',body){const [pathname,query]=path.split('?');const params=new URLSearchParams(query);enforceRoutePermissions({user,path:pathname,method,params});const request=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);request.headers={'content-type':'application/json'};let code,data;const response={writeHead(status){code=status;},end(value){data=JSON.parse(value);}};assert.equal(await handleAdsConversionRoutes({runtime,user,path:pathname,method,params,request,response}),true);return {code,data};}
 return {a,b,rows,calls,call,runtime};
}
test('conversion history and summary expose only independently accessible leads, before limits',async t=>{
 const f=fixture(t),result=await f.call(reader,'/api/ads-conversions?allowedLeadIds='+f.b.id+'&limit=1');
 assert.deepEqual(result.data.deliveries.map(row=>row.leadId),[f.a.id]);assert.equal(result.data.summary.total,1);assert.equal(result.data.summary.sent,1);assert.equal(result.data.summary.failed,0);
 assert.deepEqual(f.calls.at(-1).allowedLeadIds,[f.a.id]);assert.equal(JSON.stringify(result.data).includes('99999'),false);
 assert.equal(result.data.connections[0].pixelId,undefined);assert.equal(result.data.connections[0].accessTokenConfigured,undefined);assert.deepEqual(result.data.rules,[]);
 await assert.rejects(f.call(reader,'/api/ads-conversions/deliveries?leadId='+f.b.id),{status:404});
 await assert.rejects(f.call(reader,'/api/ads-conversions/deliveries/'+ids[1]),{status:404});
});
test('managing ad connections does not independently grant customer history or preview access',async t=>{
 const f=fixture(t),manager={id:'manager',permissions:['ads.manage','integrations.manage']},result=await f.call(manager,'/api/ads-conversions');
 assert.equal(result.data.connections[0].pixelId,'private-configuration');assert.deepEqual(result.data.deliveries,[]);assert.equal(result.data.summary.total,0);
 await assert.rejects(f.call(manager,'/api/ads-conversions/preview','POST',{leadId:f.a.id}),{status:404});
 assert.equal((await f.call(admin,'/api/ads-conversions')).data.deliveries.length,2);
});
test('all conversion mutations require ad and integration management, and retries preserve explicit uncertainty acknowledgement',async t=>{
 const f=fixture(t),route='/api/ads-conversions/deliveries/'+ids[0]+'/retry';
 for(const permissions of [['ads.view','integrations.manage'],['ads.manage'],['integrations.manage']])await assert.rejects(f.call({id:'alice',permissions},route,'POST',{}),{status:403});
 const manager={...reader,permissions:[...reader.permissions,'ads.manage','integrations.manage']};await f.call(manager,route,'POST',{confirmUncertain:true});assert.equal(f.calls.at(-1).input.confirmUncertain,true);assert.equal(f.calls.at(-1).input.userId,'alice');
 await assert.rejects(f.call(manager,'/api/ads-conversions/deliveries/'+ids[1]+'/retry','POST',{}),{status:404});
 for(const [path,method]of [['/api/ads-conversions/settings','PUT'],['/api/ads-conversions/rules','PUT'],['/api/ads-conversions/connections','POST'],['/api/ads-conversions/connections/'+ids[0]+'/test','POST']])assert.throws(()=>enforceRoutePermissions({user:reader,path,method}),{status:403});
 for(const [path,method]of [['/api/ads-conversions','DELETE'],['/api/ads-conversions/settings','TRACE'],['/api/ads-conversions/not-registered','GET']])assert.throws(()=>enforceRoutePermissions({user:admin,path,method}),{status:403});
});

test('the PostgreSQL archive checks membership before and after reading and accepts only the exact GET', async () => {
 const result={archiveOnly:true,dispatchPaused:true,connections:[],rules:[]};
 const archiveTx={};
 const seen=[];
 const runtime={async readAdConversionArchive(verify){
  await verify(archiveTx);
  return result;
 }};
 const invoke=async (path='/api/ads-conversions',method='GET',members=[reader,reader])=>{
  let body;
  const headers=new Map();
  const request={};
  const response={setHeader:(name,value)=>headers.set(name,value),writeHead(){},end(value){body=JSON.parse(value);}};
  const currentMember=async (input,tx)=>{
   assert.equal(input,request);
   seen.push(tx);
   const member=members.shift();
   if(!member)throw new RequestError(401,'Sessão encerrada.');
   return member;
  };
  await handleAdsConversionRoutes({runtime,user:reader,path,method,request,response,currentMember});
  return {body,headers};
 };
 const response=await invoke();
 assert.deepEqual(response.body,result);
 assert.equal(response.headers.get('Cache-Control'),'no-store');
 assert.deepEqual(seen,[archiveTx,undefined]);
 await assert.rejects(invoke('/api/ads-conversions','GET',[reader,{permissions:[]}]),{status:403});
 await assert.rejects(invoke('/api/ads-conversions','GET',[reader]),{status:401});
 await assert.rejects(invoke('/api/ads-conversions/settings','PUT'),{status:409});
 await assert.rejects(invoke('/api/ads-conversions/deliveries','GET'),{status:409});
});

test('the PostgreSQL lead summary validates the ID and checks lead access freshness before responding', async () => {
 const response={setHeader(){},writeHead(){},end(){}};
 let selected, reports=0, checked=0;
 const runtime={
  readAdConversionArchive(){ assert.fail('consulta do arquivo inteiro'); },
  async readAdConversionLead(id,verify){
   assert.equal((await verify({})).id,reader.id);
   selected=id;
   reports++;
   return {sales:[]};
  },
  leadAccessVersion:()=>17,
  assertLeadAccessVersion(version){assert.equal(version,17);checked++;if(checked===2)throw new RequestError(403,'A atribuição mudou.');}
 };
 const query=leadId=>handleAdsConversionRoutes({runtime,user:reader,path:'/api/ads-conversions/deliveries',method:'GET',
  params:new URLSearchParams(leadId?{leadId}:{}),request:{},response,currentMember:async()=>reader});
 for(const invalid of ['', '01', '1e3', '0', '9007199254740992']) await assert.rejects(query(invalid),{status:400});
 assert.equal(reports,0);
 assert.equal(await query('7'),true);
 assert.equal(selected,'7');
 await assert.rejects(query('7'),{status:403});
 assert.equal(reports,2);
});
