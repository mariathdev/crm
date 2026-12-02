import { match, uuid, unavailable, writeDownload } from './shared.js';
import { enforceRoutePermissions } from '../../auth/route-permissions.js';
import { canReadMailbox, safeMailbox } from '../service-access.js';
import { hasPermission, canAccessLead } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';

// E-mail: caixas, sincronização, mensagens arquivadas, envio, vínculo a contatos e anexos.
export async function handleEmailServices({ path, runtime, method, currentMember, request, params, respond, email, user, read, actor, mailbox, query, lead, crm, response }) {
  let found;
const emailDirectoryRoute=match(path,'/api/email/accounts(?:/'+uuid+')?');
 if(runtime.listEmailDirectory&&method==='GET'&&emailDirectoryRoute){
  const accountId=emailDirectoryRoute[1]??null;
  const accounts=await runtime.listEmailDirectory(accountId,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  if(accountId){
   if(!accounts.length)unavailable();
   return {value:respond({account:accounts[0]})};
  }
  return {value:respond({accounts,canManage:false,archiveOnly:true})};
 }
 if(path==='/api/email/accounts'){
  if(method==='GET'){ return {value:respond({accounts:email.listAccounts().filter(value=>canReadMailbox(user,value)).map(value=>safeMailbox(user,value)),canManage:hasPermission(user,'email.manage')&&hasPermission(user,'integrations.manage')})}; }
  if(method==='POST'){ return {value:respond({account:await email.createAccount(await read(),actor)},201)}; }
 }
 found=match(path,'/api/email/accounts/'+uuid+'(?:/(test|sync))?');
 if(found&&found[2]==='sync'&&method==='POST'&&runtime.listEmailDirectory){
  if(found[1]!==runtime.imapEmailAccountId||!runtime.syncImapEmail)unavailable();
  const input=await read(4096);
  if(Object.keys(input).length)throw new RequestError(400,'A sincronização usa a caixa selecionada.');
  const result=await runtime.syncImapEmail(async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  return {value:respond(result)};
 }
 if(found){const id=found[1];mailbox(id);
  if(found[2]==='test'&&method==='POST'){ return {value:respond({account:await email.testAccount(id)})}; }
  if(found[2]==='sync'&&method==='POST'){const result=await email.syncAccount(id);return {value:respond({...result,...(result.account&&{account:safeMailbox(user,result.account)})})};}
  if(!found[2]&&method==='GET'){ return {value:respond({account:safeMailbox(user,mailbox(id))})}; }
  if(!found[2]&&['PUT','PATCH'].includes(method)){ return {value:respond({account:await email.updateAccount(id,await read(),actor)})}; }
  if(!found[2]&&method==='DELETE'){ return {value:respond(email.removeAccount(id))}; }
 }
 const emailArchiveRoute=match(path,'/api/email/messages(?:/'+uuid+')?');
 const archiveCreateRoute=match(path,'/api/email/messages/'+uuid+'/create-lead');
 if(runtime.createLeadFromArchivedEmail&&archiveCreateRoute&&method==='POST'){
  const input=await read(4096);
  const name=typeof input.name==='string'?input.name.trim():'';
  if(!name||name.length>100||!name.isWellFormed()||/[\u0000-\u001f\u007f]/.test(name)
    ||Object.keys(input).some(key=>!['name','email','pipelineId'].includes(key))
    ||(input.email!==undefined&&(typeof input.email!=='string'||input.email.length>254))
    ||(input.pipelineId!==undefined&&(typeof input.pipelineId!=='string'||input.pipelineId.length>100))){
    throw new RequestError(400,'Confira o nome, o e-mail e o funil do contato.');
  }
  const accessVersion=runtime.leadAccessVersion();
  const {lead,message,created,changed}=await runtime.createLeadFromArchivedEmail({id:archiveCreateRoute[1],name,
    email:input.email,pipelineId:input.pipelineId},async tx=>{
      const member=await currentMember(request,tx);
      enforceRoutePermissions({user:member,path,method,params});
      return member;
    });
  if(changed)runtime.publishUpdate();
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  return {value:respond({lead,message,created},created?201:200)};
 }
 const archivedLinkRoute=match(path,'/api/email/messages/'+uuid+'/link');
 if(runtime.linkArchivedEmail&&archivedLinkRoute&&['PATCH','PUT'].includes(method)){
  const input=await read(4096);
  const {leadId}=input;
  if(Object.keys(input).some(key=>key!=='leadId')||!Number.isSafeInteger(leadId)||leadId<1){
    throw new RequestError(400,'Escolha um contato válido para vincular o e-mail.');
  }
  const accessVersion=runtime.leadAccessVersion();
  const {message,changed}=await runtime.linkArchivedEmail({id:archivedLinkRoute[1],leadId},async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
  });
  if(changed)runtime.publishUpdate();
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  return {value:respond({message})};
 }
 if(runtime.readArchivedEmail&&method==='GET'&&emailArchiveRoute){
  const accessVersion=runtime.leadAccessVersion();
  const mailVersion=runtime.archiveMailVersion();
  const result=await runtime.readArchivedEmail({...query,id:emailArchiveRoute[1]??null},async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  runtime.assertArchiveMailVersion(mailVersion);
  if(!result)unavailable();
  return {value:respond(result)};
 }
 if(path==='/api/email/messages'&&method==='GET'){
  const allowedAccounts=email.listAccounts({includeArchived:true}).filter(value=>canReadMailbox(user,value));
  if(query.accountId&&!allowedAccounts.some(value=>value.id===query.accountId))unavailable();
  if(query.leadId){lead(query.leadId);email.linkKnownMessagesForLead(Number(query.leadId));}
  const allowedLeadIds=crm.leads().filter(value=>canAccessLead(user,value)).map(value=>value.id);
  return {value:respond(email.listMessages({...query,allowedAccountIds:allowedAccounts.map(value=>value.id),allowedLeadIds,allowUnmatched:true}))};
 }
 if(path==='/api/email/messages/send'&&method==='POST'){
  if(runtime.sendOutboundEmail){
   const input=await read(320*1024);
   const accessVersion=runtime.leadAccessVersion();
   const result=await runtime.sendOutboundEmail(input,request.headers['idempotency-key'],async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   runtime.publishUpdate();
   try {
    await currentMember();
    runtime.assertLeadAccessVersion(accessVersion);
   } catch {
    throw Object.assign(new RequestError(409,'O acesso mudou durante o envio. Confira a caixa antes de tentar novamente.'),
     {code:'email_send_uncertain'});
   }
   return {value:respond(result,result.replayed?200:202)};
  }
  const input=await read(16*1024*1024);lead(input.leadId);mailbox(input.accountId);
  const result=await email.send({...input,leadId:Number(input.leadId)},actor);runtime.publishUpdate();return {value:respond(result,201)};
 }
 found=match(path,'/api/email/messages/'+uuid+'(?:/(link|create-lead))?');
 if(found){const value=email.getMessage(found[1]);mailbox(value.accountId);if(value.leadId)lead(value.leadId);
  if(found[2]==='create-lead'&&method==='POST'){
    const input=await read(),address=String(input.email||((value.direction==='in'?value.from:value.to)||[])[0]?.address||'').trim().toLowerCase();
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)||address.length>254)throw new RequestError(400,'Informe um e-mail válido para o contato.');
    const existing=crm.leadsByEmail(address);if(existing.length>1)throw new RequestError(409,'Há mais de um lead com este e-mail. Escolha o contato na opção Vincular lead.');
    let contact,created=false;
    if(existing.length){if(!hasPermission(user,'email.manage')&&!hasPermission(user,'leads.edit'))throw new RequestError(403,'O contato já existe. Seu acesso não permite vincular o e-mail a ele.');contact=lead(existing[0].id);}else{
      const name=String(input.name||'').trim();if(!name||name.length>100)throw new RequestError(400,'Informe um nome de até 100 caracteres para o lead.');
      contact=crm.captureLead({channel:'email',address,email:address,name,source:'email',emailAccountId:value.accountId,...(input.pipelineId&&{pipelineId:input.pipelineId})});crm.assignLead(contact.id,{id:user.id,name:user.name||user.email},actor);contact=crm.get(contact.id);created=true;
    }
    const message=email.linkMessage(value.id,contact.id);email.linkKnownMessagesForLead(contact.id);runtime.publishUpdate();return {value:respond({lead:{id:contact.id,name:contact.name,email:contact.email,channel:contact.channel,pipeline_id:contact.pipeline_id,stage:contact.stage},message,created},created?201:200)};
  }
  if(found[2]==='link'&&['PUT','PATCH'].includes(method)){const input=await read();lead(input.leadId);return {value:respond({message:email.linkMessage(value.id,Number(input.leadId))})};}
  if(!found[2]&&method==='GET'){ return {value:respond({message:value})}; }
 }
 found=match(path,'/api/email/attachments/'+uuid);
 if(found&&method==='GET'&&runtime.readArchivedEmailAttachment){
  const accessVersion=runtime.leadAccessVersion();
  const mailVersion=runtime.archiveMailVersion();
  const file=await runtime.readArchivedEmailAttachment(found[1],async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  if(!file)unavailable();
  let sent=false;
  const clear=()=>file.bytes.fill(0);
  try{
   await currentMember();
   runtime.assertLeadAccessVersion(accessVersion);
   runtime.assertArchiveMailVersion(mailVersion);
   if(response.destroyed||response.writableEnded){ return {value:true}; }
   response.setHeader('Cache-Control','no-store');
   response.once('finish',clear);
   response.once('close',clear);
   writeDownload(response,file);
   sent=true;
   return {value:true};
  }finally{if(!sent)clear();}
 }
 if(found&&method==='GET'){const file=email.attachment(found[1]);mailbox(file.accountId);if(file.leadId)lead(file.leadId);writeDownload(response,file);return {value:true};}
}
