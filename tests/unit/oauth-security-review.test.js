import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtempSync,rmSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createIntegrationOAuth} from '../../src/oauth/integration.js';
import {handleIntegrationOAuthRoutes} from '../../src/oauth/routes.js';
import {createWorkflowTestSessions} from '../../src/workflow/trial-sessions.js';
import {handleWorkflowTestRoutes} from '../../src/workflow/trial-routes.js';
import {enforceRoutePermissions} from '../../src/auth/route-permissions.js';
import {allPermissions} from '../../src/auth/permissions.js';

const actor={id:'alice',workspaceId:'company-a',name:'Alice',permissions:allPermissions},binding='fixture-browser-binding';
const app={clientId:'fixture-client',clientSecret:'fixture-secret',publicBaseUrl:'https://crm.example.com'};
function oauthFixture(t){
 const directory=mkdtempSync(join(tmpdir(),'follow-oauth-review-')),calls=[],updates=[],connections=new Map();let active=true;
 const service=createIntegrationOAuth({directory,workspaceId:actor.workspaceId,ownerActive:id=>id===actor.id&&active,adsConversions:{createConnection(config){const value={...config,id:'00000000-0000-4000-a000-000000000001'};connections.set(value.id,value);return value;},connection:id=>connections.get(id),updateConnection(id,input){updates.push({id,input});connections.set(id,{...connections.get(id),...input});}},transport:async(url,options)=>{calls.push({url,options});if(url.includes('/token'))return{ok:true,status:200,data:{access_token:'fixture-access',refresh_token:'fixture-refresh',expires_in:3600}};if(url.includes('userinfo'))return{ok:true,status:200,data:{sub:'remote-alice',email:'alice@example.test',email_verified:true,name:'Alice'}};throw new Error('Unexpected external destination in isolated fixture');}});
 service.configureApp('google',app);t.after(()=>{service.close();rmSync(directory,{force:true,recursive:true});});
 return{service,calls,updates,connections,setActive:value=>active=value,start(services=['email']){return service.start({provider:'google',services},actor,binding);},stage(start){return service.stageCallback({provider:'google',state:new URL(start.url).searchParams.get('state'),code:'fixture-code'});},async complete(services){const started=this.start(services),staged=this.stage(started);return service.finishCallback({ticket:staged.ticket,actor,sessionId:binding});}};
}
async function route(handler,runtime,user,path,method='GET',body,extra={}){
 const [pathname,query]=path.split('?'),params=new URLSearchParams(query);enforceRoutePermissions({user,path:pathname,method,params});
 const request=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);request.headers={'content-type':'application/json'};let status,data;
 const response={writeHead:code=>status=code,end:value=>data=JSON.parse(value)};assert.equal(await handler({runtime,user,path:pathname,method,params,request,response,sessionId:binding,...extra}),true);return{status,data};
}

test('OAuth HTTP authorization carries current actor/session and finalization revalidates requested permissions before token exchange',async t=>{
 const f=oauthFixture(t),runtime={integrationOAuth:f.service};
 const started=(await route(handleIntegrationOAuthRoutes,runtime,actor,'/api/integration-oauth/authorize','POST',{provider:'google',services:['email']})).data;
 assert.equal(new URL(started.url).origin,'https://accounts.google.com');assert.equal(f.calls.length,0);
 const ticket=f.stage(started).ticket,revoked={...actor,permissions:actor.permissions.filter(value=>value!=='email.manage')};
 await assert.rejects(route(handleIntegrationOAuthRoutes,runtime,revoked,'/api/integration-oauth/finalize','POST',{ticket}),{status:403,code:'oauth_permission'});assert.equal(f.calls.length,0);
 const completed=await route(handleIntegrationOAuthRoutes,runtime,actor,'/api/integration-oauth/finalize','POST',{ticket});assert.equal(completed.data.account.ownerUserId,actor.id);assert.equal(f.calls.length,2);
 await assert.rejects(route(handleIntegrationOAuthRoutes,runtime,actor,'/api/integration-oauth/finalize','POST',{ticket}),{code:'oauth_state'});
});

test('OAuth grants stop cached-token access and pause copied ads credentials immediately after owner membership revocation',async t=>{
 const f=oauthFixture(t),completed=await f.complete(['ads']),account=completed.account;
 const linked=await f.service.connect(account.id,{service:'ads',customerId:'1234567890',conversionActionId:'123456789'},actor);f.connections.get(linked.result.id).enabled=true;
 assert.equal(await f.service.accessToken(account.id,{service:'ads'}),'fixture-access');const before=f.calls.length;f.setActive(false);
 await assert.rejects(f.service.accessToken(account.id,{service:'ads'}),{status:403,code:'oauth_owner_inactive'});assert.equal(f.calls.length,before);assert.equal(f.connections.get(linked.result.id).enabled,false);assert.equal(f.service.account(account.id,actor).status,'reconnect_required');
});

test('background revocation checks do not wait for token expiration before pausing ads destinations',async t=>{
 const f=oauthFixture(t),account=(await f.complete(['ads'])).account,linked=await f.service.connect(account.id,{service:'ads',customerId:'1234567890',conversionActionId:'123456789'},actor);f.connections.get(linked.result.id).enabled=true;f.setActive(false);const before=f.calls.length;
 await f.service.refreshDue();assert.equal(f.calls.length,before);assert.equal(f.connections.get(linked.result.id).enabled,false);assert.ok(f.updates.some(value=>value.id===linked.result.id&&value.input.enabled===false));
});

test('service arrays cannot authorize a different actual resource connection, and personal grants remain inaccessible to another actor',async t=>{
 const f=oauthFixture(t),account=(await f.complete(['email','calendar'])).account,limited={...actor,permissions:actor.permissions.filter(value=>value!=='email.manage')},runtime={integrationOAuth:f.service};
 await assert.rejects(route(handleIntegrationOAuthRoutes,runtime,limited,`/api/integration-oauth/accounts/${account.id}/connect`,'POST',{services:['calendar'],service:'email'}),{status:403,code:'oauth_permission'});
 await assert.rejects(route(handleIntegrationOAuthRoutes,runtime,{...actor,id:'bob'},`/api/integration-oauth/accounts/${account.id}`),{status:404,code:'oauth_account_not_found'});
});

function workflowFixture(t){
 const directory=mkdtempSync(join(tmpdir(),'follow-workflow-review-'));let allowed=true,calls=0;
 const graph={start:'ai',nodes:[{id:'ai',type:'ai',agentId:'agent',next:'after'},{id:'after',type:'message',body:'Concluído'}]},source={id:'source',name:'Source',graph};
 const service=createWorkflowTestSessions({directory,workspaceId:actor.workspaceId,workflows:{get:()=>source},crm:{quickReplies:()=>[]},isActorAllowed:()=>allowed,aiPlatform:{getAgent:()=>({id:'agent',provider:'fixture',enabled:true,responseDelaySeconds:0,attachmentIds:[]}),provider:()=>({configured:true}),respond:async()=>{calls++;return{reply:'Pergunta de teste',conversationStatus:'continue'};}}});
 t.after(()=>{service.close();rmSync(directory,{force:true,recursive:true});});
 return{service,source,directory,setAllowed:value=>allowed=value,get calls(){return calls;},runtime:{workflowTests:service,workflows:{get:()=>source}}};
}

test('interactive workflow routes prevent cross-owner reads and upgrading a scripted session into a live AI call',async t=>{
 const f=workflowFixture(t),editor={...actor,permissions:['automations.manage']};
 await assert.rejects(route(handleWorkflowTestRoutes,f.runtime,editor,'/api/workflow-test-sessions','POST',{flowId:'source',mode:'real'}),{status:403});
 const created=await route(handleWorkflowTestRoutes,f.runtime,editor,'/api/workflow-test-sessions','POST',{flowId:'source',mode:'scripted',scriptedReplies:[{reply:'Primeira'}]}),id=created.data.session.id;
 await assert.rejects(route(handleWorkflowTestRoutes,f.runtime,{...editor,id:'bob'},'/api/workflow-test-sessions/'+id),{status:404});
 await route(handleWorkflowTestRoutes,f.runtime,editor,'/api/workflow-test-sessions/'+id+'/messages','POST',{message:'Olá',mode:'real',scriptedReply:{reply:'Ainda roteirizado'}});assert.equal(f.calls,0);assert.equal(f.service.get(id,editor).mode,'scripted');
});

test('live workflow sessions are cancelled by current capability revocation even when the source flow changes later',async t=>{
 const f=workflowFixture(t),created=await route(handleWorkflowTestRoutes,f.runtime,actor,'/api/workflow-test-sessions','POST',{flowId:'source',mode:'real'}),id=created.data.session.id;assert.equal(f.calls,1);
 f.source.graph={start:'stop',nodes:[{id:'stop',type:'stop'}]};
 const revoked={...actor,permissions:actor.permissions.filter(value=>value!=='ai.manage')};await assert.rejects(route(handleWorkflowTestRoutes,f.runtime,revoked,'/api/workflow-test-sessions/'+id),{status:403});assert.equal(f.calls,1);
 f.setAllowed(false);assert.throws(()=>f.service.get(id,actor),{status:404});assert.equal(f.calls,1);
});

test('testing a stored HTTP block never reveals its protected destination, request body or headers',async t=>{
 const f=workflowFixture(t);f.source.graph={start:'http',nodes:[{id:'http',type:'http',url:'https://private-account-token.example.com/protected?key=fixture-secret',headers:{Authorization:'Bearer private-header'},body:'{"private":"private-body"}',next:'done'},{id:'done',type:'message',body:'Teste encerrado'}]};
 const editor={...actor,permissions:['automations.manage']},created=await route(handleWorkflowTestRoutes,f.runtime,editor,'/api/workflow-test-sessions','POST',{flowId:'source',mode:'scripted'}),snapshot=JSON.stringify(created.data);
 for(const value of['private-account-token','fixture-secret','private-header','private-body'])assert.equal(snapshot.includes(value),false);
 const files=readdirSync(join(f.directory,'workflow-tests',created.data.session.id));for(const filename of files){const contents=readFileSync(join(f.directory,'workflow-tests',created.data.session.id,filename));for(const value of['private-account-token','fixture-secret','private-header','private-body'])assert.equal(contents.includes(Buffer.from(value)),false,'Protected request configuration must not be copied into the private test database');}
 assert.equal(f.calls,0);
});
