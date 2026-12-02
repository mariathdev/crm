import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { simpleParser } from 'mailparser';
import { createEmailService,normalizeEmail } from '../../src/email/service.js';
import { assertPrivateStorageFiles, temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const settings={name:'Vendas',email:'vendas@example.com',imap:{host:'imap.example.com',port:993,secure:true,user:'vendas@example.com',password:'imap-private-password'},smtp:{host:'smtp.example.com',port:587,secure:false,user:'vendas@example.com',password:'smtp-private-password'}};

test('normalização IDNA preserva um domínio de caixa inteiro',()=>{
 assert.equal(normalizeEmail('Pessoa@ｅｘａｍｐｌｏ.test'),'pessoa@examplo.test');
 assert.equal(normalizeEmail('pessoa@exémplo.test'.normalize('NFD')),'pessoa@xn--exmplo-cva.test');
 for(const domain of ['example.test/caminho','example.test\\caminho','example.test?consulta','example.test#fragmento',
  '%65xample.test','example.test／caminho','example.test＃fragmento']){
  assert.throws(()=>normalizeEmail('pessoa@'+domain),{code:'invalid_email_address'});
 }
});

async function rawMail({from='Cliente <cliente@example.com>',to='vendas@example.com',subject='Proposta',text='Olá, quero conhecer o serviço.',id='<incoming@example.com>',attachments=[]}={}){return new MailComposer({from,to,subject,text,messageId:id,date:new Date('2026-11-13T12:00:00Z'),attachments}).compile().build();}
function fixture(t,{leadMatches=true,createLeads=false,privateStorage=false}={}){
 const {directory,resources}=temporaryDirectory(t,'crm-email-test-',{privateStorage});let clock=Date.parse('2026-11-13T12:00:00Z');
 const state={smtpVerify:true,smtpError:null,sendError:null,rejected:false,appendError:false,sent:[],connections:[],folders:new Map([['INBOX',{uidValidity:'1',messages:[]}],['Sent',{uidValidity:'1',messages:[]}]])};
 const leads=new Map(leadMatches?[[1,{id:1,name:'Cliente',email:'cliente@example.com',channel:'email',address:'cliente@example.com'}]]:[]);let nextLead=2;
 const crm={get:id=>leads.get(id),leadsByEmail:email=>[...leads.values()].filter(lead=>lead.email===email),captureLead:input=>{const lead={id:nextLead++,...input};leads.set(lead.id,lead);return lead;}};
 const transportFactory=options=>({async verify(){state.connections.push({type:'smtp',options});if(state.smtpError)throw state.smtpError;return state.smtpVerify;},async sendMail(input){state.sent.push(input);if(state.sendError)throw state.sendError;return {accepted:state.rejected?[]:input.envelope.to,messageId:'safe-id'};},close(){}});
 const imapFactory=options=>{
  let folder='INBOX';
  return {on(){},async connect(){state.connections.push({type:'imap',options});},async logout(){},close(){},async list(){return [{path:'INBOX'},{path:'Sent',specialUse:'\\Sent'}];},async getMailboxLock(path){folder=path;return {release(){}};},get mailbox(){const data=state.folders.get(folder);return {uidValidity:data.uidValidity,exists:data.messages.length,uidNext:Math.max(0,...data.messages.map(item=>item.uid))+1};},async search(query){const rows=state.folders.get(folder).messages;if(query.header)return rows.filter(row=>row.source.toString().includes(query.header['message-id'])).map(row=>row.uid);const from=Number(String(query.uid).split(':')[0]);return rows.filter(row=>row.uid>=from).map(row=>row.uid);},async fetchAll(range,fields,options){const rows=state.folders.get(folder).messages;let selected;if(range.includes(',')){const ids=range.split(',').map(Number);selected=rows.filter(row=>ids.includes(row.uid));}else{const [startRaw,endRaw]=range.split(':'),start=Number(startRaw),end=endRaw==='*'?Infinity:Number(endRaw||startRaw);selected=rows.filter((row,index)=>{const value=options.uid?row.uid:index+1;return value>=start&&value<=end;});}return selected.map(row=>({uid:row.uid,size:row.size??row.source.length,envelope:{subject:'Mensagem grande',from:[{address:'cliente@example.com'}],to:[{address:'vendas@example.com'}]}}));},async fetchOne(uid){return state.folders.get(folder).messages.find(row=>row.uid===uid);},async append(path,raw){if(state.appendError)throw new Error('contains secret credentials');const rows=state.folders.get(path).messages;rows.push({uid:Math.max(0,...rows.map(row=>row.uid))+1,source:raw});}}
 };
 const service=createEmailService({directory,workspaceId:'company-a',crm,transportFactory,imapFactory,now:()=>clock});resources.defer(()=>service.close());
 return {service,state,leads,crm,directory,resources,transportFactory,imapFactory,advance:ms=>clock+=ms,async account(extra={}){return service.createAccount({...settings,createLeads,...extra},{userId:'user-a',userName:'Pessoa'});}};
}

test('connection validates IMAP and SMTP before encrypted persistence, masks credentials and requires secure transport',async t=>{
 const f=fixture(t,{privateStorage:true}),account=await f.account();assert.equal(account.verified,true);assert.equal(account.ownerUserId,'user-a');assert.equal(account.createLeads,false);assert.equal(account.smtp.userMasked,'v***@example.com');assert.equal(account.smtp.passwordConfigured,true);assert.ok(!JSON.stringify(account).includes('private-password'));
 using db=new DatabaseSync(join(f.directory,'email.sqlite'));
 const row=db.prepare('SELECT encrypted FROM email_accounts').get();assert.ok(!row.encrypted.includes('private-password'));
 assertPrivateStorageFiles(f.directory,'email-vault.key');
 assert.equal(f.state.connections[0].options.tls.rejectUnauthorized,true);assert.equal(f.state.connections[1].options.requireTLS,true);assert.equal(f.state.connections[1].options.ignoreTLS,false);
});

test('failed replacement preserves the validated configuration and blank secrets preserve existing authentication',async t=>{
 const f=fixture(t),account=await f.account();f.state.smtpError=Object.assign(new Error('smtp-private-password'),{code:'EAUTH'});await assert.rejects(f.service.updateAccount(account.id,{smtp:{host:'replacement.example.com',password:'new-password'}}),{code:'email_authentication'});assert.equal(f.service.getAccount(account.id).smtp.host,'smtp.example.com');assert.ok(!f.service.getAccount(account.id).lastError);
 f.state.smtpError=null;const changed=await f.service.updateAccount(account.id,{name:'Comercial',imap:{user:'',password:''},smtp:{password:''}});assert.equal(changed.name,'Comercial');assert.equal(changed.smtp.passwordConfigured,true);assert.equal(f.state.connections.at(-1).options.auth.pass,'smtp-private-password');
});

test('public host enforcement blocks private SMTP/IMAP targets and sanitizes provider failures',async t=>{
 const f=fixture(t);for(const host of ['localhost','127.0.0.1','169.254.169.254','10.0.0.1','mail.internal','mail.example.test'])await assert.rejects(f.account({imap:{...settings.imap,host}}),{code:'invalid_email_host'});
 const service=createEmailService({directory:join(f.directory,'dns'),crm:f.crm,workspaceId:'company-a',resolver:async()=>[{address:'127.0.0.1',family:4}]});f.resources.defer(()=>service.close());await assert.rejects(service.createAccount(settings,{id:'u'}),{code:'invalid_email_host'});
 f.state.smtpError=Object.assign(new Error('smtp-private-password token'),{code:'EAUTH'});await assert.rejects(f.account(),error=>error.code==='email_authentication'&&!error.message.includes('private-password'));assert.equal(f.service.listAccounts().length,0);
});

test('IMAP synchronization parses MIME, links exact normalized emails and preserves safe attachment history',async t=>{
 const f=fixture(t),account=await f.account();f.state.folders.get('INBOX').messages.push({uid:1,source:await rawMail({from:'Cliente <CLIENTE@example.com>',attachments:[{filename:'proposta.txt',content:'informação',contentType:'text/plain'}]})});const synced=await f.service.syncAccount(account.id);assert.equal(synced.imported,1);const rows=f.service.listMessages({leadId:1});assert.equal(rows.total,1);assert.equal(rows.messages[0].leadId,1);const message=f.service.getMessage(rows.messages[0].id);assert.match(message.text,/conhecer/);assert.equal(message.attachments.length,1);assert.equal(f.service.attachment(message.attachments[0].id).bytes.toString(),'informação');assert.equal(f.service.attachment(message.attachments[0].id).leadId,1);
 const again=await f.service.syncAccount(account.id);assert.equal(again.imported,0);assert.equal(f.service.listMessages().total,1);
});

test('HTML is exposed only as plain text and unknown/ambiguous addresses remain unmatched until explicitly linked',async t=>{
 const f=fixture(t,{leadMatches:false}),account=await f.account();const raw=await new MailComposer({from:'cliente@example.com',to:'vendas@example.com',subject:'HTML',html:'<p>Olá <b>cliente</b></p><script>alert(1)</script>',messageId:'<html@example.com>'}).compile().build();f.state.folders.get('INBOX').messages.push({uid:1,source:raw});await f.service.syncAccount(account.id);const row=f.service.listMessages({unmatched:'1'}).messages[0],message=f.service.getMessage(row.id);assert.equal(message.leadId,null);assert.equal(message.html,undefined);assert.match(message.text,/Olá/);assert.ok(!message.text.includes('<script>'));
 f.leads.set(7,{id:7,email:'cliente@example.com'});f.leads.set(8,{id:8,email:'cliente@example.com'});f.state.folders.get('INBOX').messages.push({uid:2,source:await rawMail({id:'<ambiguous@example.com>'})});await f.service.syncAccount(account.id);assert.equal(f.service.listMessages({unmatched:true}).total,2);assert.equal(f.service.linkMessage(row.id,7).leadId,7);await assert.rejects(async()=>f.service.linkMessage(row.id,999),{status:404});
});

test('creating email leads is explicit and never fabricates WhatsApp messages',async t=>{
 const f=fixture(t,{leadMatches:false,createLeads:true}),account=await f.account();f.state.folders.get('INBOX').messages.push({uid:1,source:await rawMail()});await f.service.syncAccount(account.id);const message=f.service.listMessages().messages[0],lead=f.crm.get(message.leadId);assert.equal(lead.channel,'email');assert.equal(lead.email,'cliente@example.com');assert.equal(lead.source,'email');assert.equal(lead.emailAccountId,account.id);
});

test('SMTP acceptance is persisted with authorship; Sent append and later IMAP sync do not duplicate history',async t=>{
 const f=fixture(t),account=await f.account();const sent=await f.service.send({accountId:account.id,leadId:1,subject:'Seguimento',text:'Vamos conversar?',attachments:[{name:'arquivo.txt',mime:'text/plain',base64:Buffer.from('arquivo').toString('base64')}]},{userId:'user-a',userName:'Ana'});assert.equal(sent.accepted,true);assert.equal(sent.message.status,'accepted');assert.equal(sent.sentCopyStatus,'stored');assert.equal(sent.message.actorUserName,'Ana');assert.equal(sent.message.attachments.length,1);const parsed=await simpleParser(f.state.sent[0].raw);assert.equal(parsed.to.value[0].address,'cliente@example.com');assert.equal(parsed.from.value[0].address,'vendas@example.com');assert.equal(parsed.attachments[0].filename,'arquivo.txt');await f.service.syncAccount(account.id);assert.equal(f.service.listMessages({leadId:1}).total,1);
});

test('SMTP rejection and ambiguous network failures are never presented as sent or automatically retried',async t=>{
 const f=fixture(t),account=await f.account();f.state.rejected=true;await assert.rejects(f.service.send({accountId:account.id,leadId:1,subject:'Recusado',text:'Olá'}),{code:'email_recipient_rejected'});assert.equal(f.service.listMessages().messages[0].status,'failed');assert.equal(f.state.sent.length,1);
 f.state.rejected=false;f.state.sendError=Object.assign(new Error('secret server response'),{code:'ECONNRESET'});await assert.rejects(f.service.send({accountId:account.id,leadId:1,subject:'Sem confirmação',text:'Olá'}),error=>error.code==='email_send_uncertain'&&!error.message.includes('secret'));assert.equal(f.service.listMessages().messages.find(row=>row.subject==='Sem confirmação').status,'uncertain');assert.equal(f.state.sent.length,2);
});

test('Sent-folder failure preserves accepted local history with an honest warning',async t=>{
 const f=fixture(t),account=await f.account();f.state.appendError=true;const result=await f.service.send({accountId:account.id,leadId:1,subject:'Enviado',text:'Mensagem aceita'});assert.equal(result.accepted,true);assert.equal(result.message.status,'accepted');assert.equal(result.sentCopyStatus,'failed');assert.match(result.warning,/cópia local/);assert.ok(!result.warning.includes('secret'));
});

test('UIDVALIDITY changes preserve history and metadata imports oversized emails without fetching the body',async t=>{
 const f=fixture(t),account=await f.account();f.state.folders.get('INBOX').messages.push({uid:1,source:await rawMail()});await f.service.syncAccount(account.id);const box=f.state.folders.get('INBOX');box.uidValidity='2';box.messages=[{uid:1,source:Buffer.from('large'),size:20*1024*1024}];const result=await f.service.syncAccount(account.id);assert.equal(result.skipped,1);const rows=f.service.listMessages();assert.equal(rows.total,2);assert.ok(rows.messages.some(row=>row.importStatus==='oversized'));
});

test('incremental new-message batches are lossless and manual sync progressively backfills older history',async t=>{
 const f=fixture(t),account=await f.account(),box=f.state.folders.get('INBOX');for(let index=1;index<=205;index++)box.messages.push({uid:index,source:await rawMail({id:`<old-${index}@example.com>`})});let result=await f.service.syncAccount(account.id);assert.equal(result.imported,100);assert.equal(result.remainingBackfill,105);result=await f.service.syncAccount(account.id);assert.equal(result.imported,100);assert.equal(result.remainingBackfill,5);await f.service.syncAccount(account.id);assert.equal(f.service.listMessages().total,205);
 for(let index=206;index<=355;index++)box.messages.push({uid:index,source:await rawMail({id:`<new-${index}@example.com>`})});await f.service.syncAccount(account.id,{backfill:false});assert.equal(f.service.listMessages().total,305);await f.service.syncAccount(account.id,{backfill:false});assert.equal(f.service.listMessages().total,355);
});

test('workspace encryption cannot be decrypted under another company and account removal preserves prior messages',async t=>{
 const f=fixture(t),account=await f.account();await f.service.send({accountId:account.id,leadId:1,subject:'Histórico',text:'Não apagar'});f.service.removeAccount(account.id);assert.equal(f.service.listAccounts().length,0);assert.equal(f.service.getAccount(account.id,{includeArchived:true}).active,false);assert.equal(f.service.listMessages({leadId:1}).total,1);await assert.rejects(f.service.send({accountId:account.id,leadId:1,subject:'Bloqueado',text:'Não enviar'}),{status:404});
 const second=createEmailService({directory:f.directory,workspaceId:'company-b',crm:f.crm,transportFactory:f.transportFactory,imapFactory:f.imapFactory});f.resources.defer(()=>second.close());assert.throws(()=>second.listAccounts({includeArchived:true}),{code:'email_storage'});
});

test('validation rejects header injection, malformed recipients and oversized attachments before sending',async t=>{
 const f=fixture(t),account=await f.account();assert.equal(normalizeEmail('CLIENTE@EXAMPLE.COM'),'cliente@example.com');for(const value of ['a@example.com,b@example.com','a@example.com\r\nBcc:x@example.com','a@localhost'])assert.throws(()=>normalizeEmail(value),{status:400});
 await assert.rejects(f.service.send({accountId:account.id,leadId:1,subject:'Assunto\r\nBcc:outro@example.com',text:'Olá'}),{status:400});await assert.rejects(f.service.send({accountId:account.id,leadId:1,subject:'Anexo',text:'Olá',attachments:[{name:'x',base64:'not base64!'}]}),{code:'invalid_email_attachment'});await assert.rejects(f.service.send(null),{status:400});assert.equal(f.state.sent.length,0);
});

test('internal account/lead filters apply before pagination totals and historical unmatched mail links when email becomes known',async t=>{
 const f=fixture(t,{leadMatches:false}),account=await f.account();f.state.folders.get('INBOX').messages.push({uid:1,source:await rawMail()});await f.service.syncAccount(account.id);assert.equal(f.service.listMessages({allowedAccountIds:[],allowUnmatched:true,allowedLeadIds:[]}).total,0);assert.equal(f.service.listMessages({allowedAccountIds:[account.id],allowUnmatched:true,allowedLeadIds:[]}).total,1);assert.equal(f.service.listMessages({allowedAccountIds:[account.id],allowedLeadIds:[]}).total,0);
 f.leads.set(9,{id:9,email:'cliente@example.com'});assert.equal(f.service.linkKnownMessagesForLead(9).linked,1);const result=f.service.listMessages({allowedAccountIds:[account.id],allowedLeadIds:[9],limit:1.5});assert.equal(result.total,1);assert.equal(result.messages.length,1);assert.equal(result.messages[0].leadId,9);assert.equal(f.service.listMessages({search:'Proposta'}).total,1);assert.equal(f.service.listMessages({search:'%'}).total,0);
});

test('OAuth2 access tokens are accepted only in the selected auth mode and disconnection forgets stored credentials',async t=>{
 const f=fixture(t);const cfg={...settings,imap:{...settings.imap,authType:'oauth2',password:'',accessToken:'imap-oauth-private-token'},smtp:{...settings.smtp,authType:'oauth2',password:'',accessToken:'smtp-oauth-private-token'}};const account=await f.account(cfg);assert.equal(account.imap.authType,'oauth2');assert.equal(account.imap.passwordConfigured,false);assert.equal(account.imap.accessTokenConfigured,true);assert.equal(f.state.connections[0].options.auth.accessToken,'imap-oauth-private-token');assert.equal(f.state.connections[1].options.auth.type,'OAuth2');assert.ok(!JSON.stringify(account).includes('oauth-private-token'));f.service.removeAccount(account.id);const archived=f.service.getAccount(account.id,{includeArchived:true});assert.equal(archived.imap.accessTokenConfigured,false);assert.equal(archived.smtp.accessTokenConfigured,false);assert.equal(archived.verified,false);
});

test('replies accept internal IDs or RFC Message-ID only within the chosen account and lead',async t=>{
 const f=fixture(t),account=await f.account();f.state.folders.get('INBOX').messages.push({uid:1,source:await rawMail()});await f.service.syncAccount(account.id);const incoming=f.service.listMessages({direction:'in'}).messages[0];for(const inReplyTo of [incoming.id,incoming.messageId]){await f.service.send({accountId:account.id,leadId:1,subject:'Re: Proposta',text:'Resposta vinculada',inReplyTo});const parsed=await simpleParser(f.state.sent.at(-1).raw);assert.equal(parsed.inReplyTo,'<incoming@example.com>');}
 f.leads.set(2,{id:2,email:'outra@example.com'});await assert.rejects(f.service.send({accountId:account.id,leadId:2,subject:'Conta errada',text:'Não enviar',inReplyTo:incoming.id}),{code:'invalid_email_reply'});const another=await f.account({name:'Outra caixa'});await assert.rejects(f.service.send({accountId:another.id,leadId:1,subject:'Conta errada',text:'Não enviar',inReplyTo:incoming.messageId}),{code:'invalid_email_reply'});assert.equal(f.state.sent.length,2);
});

test('changing connection destination requires a fresh credential instead of forwarding a saved password',async t=>{
 const f=fixture(t),account=await f.account(),before=f.state.connections.length;for(const imap of [{host:'different.example.com'},{port:143,secure:false}])await assert.rejects(f.service.updateAccount(account.id,{imap}),{code:'email_credential_required'});assert.equal(f.state.connections.length,before);assert.equal(f.service.getAccount(account.id).imap.host,'imap.example.com');await f.service.updateAccount(account.id,{imap:{host:'different.example.com',password:'fresh-explicit-password'}});assert.equal(f.service.getAccount(account.id).imap.host,'different.example.com');
});

test('definite SMTP envelope refusal remains a failed, correctable send rather than an uncertain delivery',async t=>{
 const f=fixture(t),account=await f.account();f.state.sendError=Object.assign(new Error('smtp-private-password refused'),{code:'EENVELOPE'});await assert.rejects(f.service.send({accountId:account.id,leadId:1,subject:'Recusa conhecida',text:'Não aceito'}),{status:400,code:'email_send_failed'});assert.equal(f.service.listMessages().messages[0].status,'failed');assert.equal(f.state.sent.length,1);
});
