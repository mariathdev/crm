import { match, uuid, unavailable } from './shared.js';
import { enforceRoutePermissions } from '../../auth/route-permissions.js';
import { canReadTask } from '../service-access.js';
import { hasPermission, canAccessLead } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';

// Tarefas e alertas: arquivo, criação e edição, sugestões e reconhecimento de alertas.
export async function handleTaskServices({ path, runtime, method, query, currentMember, request, params, respond, read, lead, ops, actor, user, linked, crm, task }) {
  let found;
const taskArchiveRoute=match(path,'/api/tasks(?:/'+uuid+')?');
 if(runtime.readOperationalTasks&&method==='GET'&&taskArchiveRoute){
  const accessVersion=runtime.leadAccessVersion();
  const id=taskArchiveRoute[1]??null;
  const tasks=await runtime.readOperationalTasks(id?{id}:query,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  if(id){
   if(!tasks.length)unavailable();
   return {value:respond({task:tasks[0],archiveOnly:!runtime.mutateTask})};
  }
  return {value:respond({tasks,archiveOnly:!runtime.mutateTask})};
 }
 if(runtime.mutateTask&&taskArchiveRoute){
  const id=taskArchiveRoute[1]??null;
  const creating=!id&&method==='POST',updating=Boolean(id)&&['PATCH','PUT'].includes(method);
  if(creating||updating){
   const input=await read();
   const commandId=request.headers['idempotency-key'];
   const accessVersion=runtime.leadAccessVersion();
   const task=await runtime.mutateTask({id,input,commandId},async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   runtime.publishUpdate();
   await currentMember();
   runtime.assertLeadAccessVersion(accessVersion);
   return {value:respond({task},creating?201:200)};
  }
 }
 if(path==='/api/tasks'){
  if(method==='GET'){if(query.leadId)lead(query.leadId);const values=ops.tasks(query,actor).filter(value=>canReadTask(user,value)&&linked(value));return {value:respond({tasks:values})};}
  if(method==='POST'){const input=await read();if(input.leadId)lead(input.leadId);if(!hasPermission(user,'tasks.manage')&&input.assigneeId&&input.assigneeId!==user.id)throw new RequestError(403,'Seu acesso permite criar tarefas para você.');return {value:respond({task:ops.createTask(input,actor)},201)};}
 }
 if(path==='/api/tasks/suggestions'&&method==='GET'){
  if(query.leadId){lead(query.leadId);return {value:respond({suggestions:ops.suggestionsForLead(Number(query.leadId),actor)})};}
  const suggestions=crm.leads().filter(value=>canAccessLead(user,value)).slice(0,100).flatMap(value=>ops.suggestionsForLead(value.id,actor));
  return {value:respond({suggestions:suggestions.slice(0,100)})};
 }
 if(path==='/api/tasks/suggestions'&&method==='POST'){const input=await read();lead(input.leadId);const result=ops.acceptSuggestion(Number(input.leadId),input.key,input,actor);if(!linked(result)||!canReadTask(user,result))unavailable();return {value:respond({task:result},201)};}
 found=match(path,'/api/tasks/'+uuid);
 if(found){const value=task(found[1],method!=='GET');if(method==='GET'){ return {value:respond({task:value})}; }if(['PATCH','PUT'].includes(method)){const input=await read();if(input.leadId)lead(input.leadId);return {value:respond({task:ops.updateTask(value.id,input,actor)})};}}
 if(path==='/api/task-alerts'&&method==='GET'){
  if(runtime.readTaskAlerts){
   const accessVersion=runtime.leadAccessVersion();
   const alerts=await runtime.readTaskAlerts(async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   await currentMember();
   runtime.assertLeadAccessVersion(accessVersion);
   return {value:respond({alerts,notifications:alerts,unreadCount:alerts.filter(value=>!value.readAt).length,archiveOnly:false})};
  }
  ops.checkDue();const alerts=ops.notifications(actor).filter(value=>{try{return Boolean(task(value.taskId));}catch{return false;}});return {value:respond({alerts,notifications:alerts,unreadCount:alerts.filter(value=>!value.readAt&&!value.read).length})};
 }
 found=match(path,'/api/task-alerts/'+uuid);
 if(found&&runtime.acknowledgeTaskAlert&&['PATCH','POST'].includes(method)){
  const accessVersion=runtime.leadAccessVersion();
  const result=await runtime.acknowledgeTaskAlert(found[1],async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(accessVersion);
  return {value:respond(result)};
 }
 if(found&&['PATCH','POST'].includes(method)){const value=ops.notifications(actor).find(row=>row.id===found[1]);if(!value)unavailable();task(value.taskId);return {value:respond(ops.acknowledgeNotification(value.id,actor))};}
}
