import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { openCrm } from '../../src/crm.js';
import { createEmailService } from '../../src/email/service.js';
import { handleWorkspaceServices } from '../../src/workspace/services.js';
import { allPermissions } from '../../src/auth/permissions.js';
import { enforceRoutePermissions } from '../../src/auth/route-permissions.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

// Tests exercise route object-level scope; server route-capability policy is checked separately.
const alice={id:'alice',name:'Alice',email:'alice@example.com',permissions:['email.view','email.send','leads.view']};
const admin={id:'admin',name:'Admin',email:'admin@example.com',permissions:allPermissions};
const config=email=>({name:email,email,shared:false,createLeads:false,imap:{host:'imap.example.com',port:993,secure:true,password:'private-imap'},smtp:{host:'smtp.example.com',port:465,secure:true,password:'private-smtp'}});
async function fixture(t){
 const {directory,resources}=temporaryDirectory(t,'crm-mail-routes-');const crm=openCrm(':memory:',{externalAutomations:true});resources.defer(()=>crm.close());const own=crm.captureLead({channel:'email',address:'visible@example.com',email:'visible@example.com',name:'Visible'}),foreign=crm.captureLead({channel:'email',address:'hidden@example.com',email:'hidden@example.com',name:'Hidden'});crm.assignLead(own.id,{id:'alice',name:'Alice'});crm.assignLead(foreign.id,{id:'bob',name:'Bob'});
 const mailboxRows=new Map(),sent=[];let sendError;
 const imapFactory=options=>{const rows=()=>mailboxRows.get(options.auth.user)||[];return {on(){},async connect(){},async logout(){},async list(){return [{path:'INBOX'}];},async getMailboxLock(){return {release(){}};},get mailbox(){return {uidValidity:1,exists:rows().length,uidNext:rows().length+1};},async search(query){return rows().map((_,index)=>index+1).filter(uid=>uid>=Number(query.uid?.split(':')[0]||0));},async fetchAll(range){const selected=range.includes(',')?range.split(',').map(Number):rows().map((_,i)=>i+1).filter(uid=>uid>=Number(range.split(':')[0]));return selected.map(uid=>({uid,size:rows()[uid-1].length}));},async fetchOne(uid){return {source:rows()[uid-1]};}};};
 const service=createEmailService({directory,workspaceId:'default',crm,imapFactory,transportFactory:()=>({async verify(){return true;},async sendMail(input){sent.push(input);if(sendError)throw sendError;return {accepted:input.envelope.to};},close(){}})});resources.defer(()=>service.close());
 const a=await service.createAccount(config('alicebox@example.com'),{id:'alice'}),b=await service.createAccount(config('bobbox@example.com'),{id:'bob'}),shared=await service.createAccount({...config('shared@example.com'),shared:true},{id:'bob'});
 async function raw(from,subject,id){return new MailComposer({from,to:'alicebox@example.com',subject,text:subject,messageId:`<${id}@example.com>`,attachments:[{filename:id+'.txt',content:'Attachment '+subject}]}).compile().build();}
 mailboxRows.set(a.email,[await raw(own.email,'Visible mail','own'),await raw(foreign.email,'Foreign lead secret','foreign'),await raw('unknown@example.com','Unmatched mail','unmatched')]);mailboxRows.set(b.email,[await raw(own.email,'Private mailbox secret','private')]);mailboxRows.set(shared.email,[await raw(own.email,'Shared visible mail','shared')]);for(const account of [a,b,shared])await service.syncAccount(account.id);
 const runtime={crm,emailService:service,operations:{},team:()=>[],publishUpdate(){}};
 async function call(user,path,method='GET',body){const [pathname,query]=path.split('?');const request=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);request.headers={'content-type':'application/json'};let status,payload,headers;const response={writeHead(code,value){status=code;headers=value;},end(value){payload=value;}};const handled=await handleWorkspaceServices({runtime,user,path:pathname,method,params:new URLSearchParams(query),request,response,port:3340});assert.equal(handled,true);return {status,headers,data:headers?.['Content-Type']==='application/octet-stream'?payload:JSON.parse(payload)};}
 return {crm,service,own,foreign,a,b,shared,call,sent,setSendError:error=>sendError=error};
}

test('mail routing filters both private accounts and linked leads before pagination counts',async t=>{
 const f=await fixture(t),result=await f.call(alice,'/api/email/messages?limit=1');assert.equal(result.data.total,3);assert.equal(result.data.messages.length,1);assert.ok(!JSON.stringify(result.data).includes('Foreign lead secret'));const leadHistory=await f.call(alice,'/api/email/messages?leadId='+f.own.id);assert.equal(leadHistory.data.total,2);assert.deepEqual(leadHistory.data.messages.map(row=>row.subject).sort(),['Shared visible mail','Visible mail']);
 await assert.rejects(f.call(alice,'/api/email/messages?leadId='+f.foreign.id),{status:404});await assert.rejects(f.call(alice,'/api/email/messages?accountId='+f.b.id),{status:404});assert.equal((await f.call(admin,'/api/email/messages')).data.total,5);
});

test('direct email and attachment IDs do not bypass mailbox or lead visibility',async t=>{
 const f=await fixture(t);for(const subject of ['Foreign lead secret','Private mailbox secret']){const item=f.service.listMessages({search:subject}).messages[0];await assert.rejects(f.call(alice,'/api/email/messages/'+item.id),{status:404});const file=f.service.getMessage(item.id).attachments[0];await assert.rejects(f.call(alice,'/api/email/attachments/'+file.id),{status:404});}
 const visible=f.service.listMessages({search:'Visible mail'}).messages.find(row=>row.subject==='Visible mail'),detail=await f.call(alice,'/api/email/messages/'+visible.id);assert.match(detail.data.message.text,/Visible mail/);const download=await f.call(alice,'/api/email/attachments/'+detail.data.message.attachments[0].id);assert.equal(download.headers['Content-Type'],'application/octet-stream');assert.match(download.headers['Content-Disposition'],/^attachment;/);
});

test('unmatched mail can only be linked to an accessible lead and disconnected history remains scoped',async t=>{
 const f=await fixture(t),message=f.service.listMessages({unmatched:true}).messages[0];await assert.rejects(f.call(alice,'/api/email/messages/'+message.id+'/link','PATCH',{leadId:f.foreign.id}),{status:404});assert.equal(f.service.getMessage(message.id).leadId,null);const linked=await f.call(alice,'/api/email/messages/'+message.id+'/link','PATCH',{leadId:f.own.id});assert.equal(linked.data.message.leadId,f.own.id);f.service.removeAccount(f.a.id);const history=await f.call(alice,'/api/email/messages?leadId='+f.own.id);assert.equal(history.data.total,3);assert.equal((await f.call(alice,'/api/email/accounts')).data.accounts.length,1);
});

test('account DTOs expose connection health but hide server configuration for ordinary readers',async t=>{
 const f=await fixture(t),result=await f.call(alice,'/api/email/accounts');assert.equal(result.data.canManage,false);assert.equal(result.data.accounts.length,2);for(const account of result.data.accounts){assert.equal(account.imap,undefined);assert.equal(account.smtp,undefined);assert.equal(account.verified,true);}const sync=await f.call(alice,'/api/email/accounts/'+f.a.id+'/sync','POST',{});assert.equal(sync.data.account.imap,undefined);assert.equal(sync.data.account.smtp,undefined);assert.equal(sync.data.account.verified,true);
});

test('send validates source mailbox and lead, and ambiguous SMTP failure is surfaced with no second send',async t=>{
 const f=await fixture(t);await assert.rejects(f.call(alice,'/api/email/messages/send','POST',{accountId:f.b.id,leadId:f.own.id,subject:'No',text:'No'}),{status:404});await assert.rejects(f.call(alice,'/api/email/messages/send','POST',{accountId:f.a.id,leadId:f.foreign.id,subject:'No',text:'No'}),{status:404});assert.equal(f.sent.length,0);f.setSendError(Object.assign(new Error('private-token echoed'),{code:'ECONNRESET'}));await assert.rejects(f.call(alice,'/api/email/messages/send','POST',{accountId:f.a.id,leadId:f.own.id,subject:'Unknown',text:'Legitimate message'}),error=>error.code==='email_send_uncertain'&&!error.message.includes('private-token'));assert.equal(f.sent.length,1);assert.equal(f.service.listMessages({search:'Unknown'}).messages[0].status,'uncertain');
});


test('relinking a message requires email view as well as lead or email edit permission',()=>{
 const path='/api/email/messages/00000000-0000-4000-a000-000000000001/link';
 for(const permissions of [['leads.edit','inbox.view'],['email.manage'],['email.view']])assert.throws(()=>enforceRoutePermissions({user:{permissions},path,method:'PATCH'}),{status:403});
 assert.doesNotThrow(()=>enforceRoutePermissions({user:{permissions:['email.view','leads.edit']},path,method:'PATCH'}));
});

test('explicitly creating a lead from an unmatched email routes it, assigns the creator and archives the message without fake WhatsApp history',async t=>{
 const f=await fixture(t),user={...alice,permissions:[...alice.permissions,'leads.create','leads.edit']};
 const target=f.crm.createPipeline({name:'B2B'});f.crm.saveRoutingRules([{name:'Caixa B2B',enabled:true,priority:0,pipelineId:target.id,conditions:[{field:'emailAccountId',operator:'equals',value:f.a.id}]}]);
 const original=f.service.listMessages({unmatched:true}).messages[0];
 const result=await f.call(user,'/api/email/messages/'+original.id+'/create-lead','POST',{name:'Contato recebido',email:'unknown@example.com'});
 assert.equal(result.status,201);assert.equal(result.data.created,true);assert.equal(result.data.lead.pipeline_id,target.id);
 const contact=f.crm.get(result.data.lead.id);assert.equal(contact.assigned_user_id,'alice');assert.equal(contact.channel,'email');assert.equal(f.crm.messages(contact.id).length,0);assert.equal(f.service.getMessage(original.id).leadId,contact.id);
 assert.equal(result.data.lead.attribution,undefined);
});

test('lead creation cannot be used to bypass the existing-message link permission',async t=>{
 const f=await fixture(t),user={...alice,permissions:[...alice.permissions,'leads.create']},original=f.service.listMessages({unmatched:true}).messages[0];
 await assert.rejects(f.call(user,'/api/email/messages/'+original.id+'/create-lead','POST',{name:'Ignored',email:f.own.email}),{status:403});
 assert.equal(f.service.getMessage(original.id).leadId,null);
 const path='/api/email/messages/'+original.id+'/create-lead';for(const permissions of [['email.view'],['leads.create']])assert.throws(()=>enforceRoutePermissions({user:{permissions},path,method:'POST'}),{status:403});
 assert.doesNotThrow(()=>enforceRoutePermissions({user:{permissions:['email.view','leads.create']},path,method:'POST'}));
});
