import { hasPermission,canAccessLead } from '../auth/permissions.js';
import { RequestError } from '../http/utils.js';

export const serviceActor=user=>({...user,userId:user.id,userName:user.name||user.email});
export function requireCapability(user,cap){if(!hasPermission(user,cap)){const error=new RequestError(403,'Seu acesso não permite esta operação.');error.code='permission_denied';throw error;}}
export function requireServiceLead(runtime,user,id){const lead=runtime.crm.get(Number(id));if(!canAccessLead(user,lead))throw new RequestError(404,'Lead indisponível para este acesso.');return lead;}
export function visibleLinkedRecord(runtime,user,record){return !record.leadId||canAccessLead(user,runtime.crm.get(Number(record.leadId)));}
export function canReadMailbox(user,account){return Boolean(account)&&(account.ownerUserId===user.id||account.shared||hasPermission(user,'email.manage')&&hasPermission(user,'integrations.manage'));}
export function safeMailbox(user,account){
  if(hasPermission(user,'email.manage')&&hasPermission(user,'integrations.manage'))return account;
  const fields=['id','name','email','ownerUserId','shared','syncEnabled','status','lastSyncAt','lastError','busy','verified','verifiedAt','active','provider','native'];
  return Object.fromEntries(fields.filter(field=>Object.hasOwn(account,field)).map(field=>[field,account[field]]));
}
export function canReadCalendar(user,calendar){return Boolean(calendar)&&(calendar.ownerUserId===user.id||calendar.shared||hasPermission(user,'calendar.view_team'));}
export function canEditCalendar(user,calendar){return Boolean(calendar)&&(calendar.ownerUserId===user.id||hasPermission(user,'calendar.view_team'));}
export function safeCalendar(user,calendar){
  if(hasPermission(user,'integrations.manage'))return calendar;
  const fields=['id','name','color','ownerUserId','shared','timezone','provider','active','syncEnabled','lastSyncAt','lastError','createdAt','updatedAt','native','writable'];
  return {...Object.fromEntries(fields.filter(field=>Object.hasOwn(calendar,field)).map(field=>[field,calendar[field]])),connector:{configured:Boolean(calendar.connector?.configured||calendar.connector?.listUrl||calendar.connector?.createUrl||calendar.connector?.url)}};
}
export function canReadTask(user,task){return task.assigneeId===user.id||task.ownerUserId===user.id||task.createdBy===user.id||hasPermission(user,'tasks.view_team')||hasPermission(user,'tasks.manage');}
export function canEditTask(user,task){return hasPermission(user,'tasks.manage')||hasPermission(user,'tasks.create')&&(task.assigneeId===user.id||task.ownerUserId===user.id||task.createdBy===user.id);}
