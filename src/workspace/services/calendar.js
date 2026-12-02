import { match, uuid, calendarFile, unavailable } from './shared.js';
import { RequestError } from '../../http/utils.js';
import { enforceRoutePermissions } from '../../auth/route-permissions.js';
import { operationInstant } from '../../operations/validation.js';
import { hasPermission } from '../../auth/permissions.js';
import { requireCapability, canReadCalendar, safeCalendar } from '../service-access.js';

// Agendas e compromissos: catálogo, importação e exportação iCalendar, disponibilidade e alterações.
export async function handleCalendarServices({ path, runtime, method, read, currentMember, request, params, respond, query, response, ops, actor, user, calendar, linked, lead, event }) {
  let found;
const calendarImportRoute=match(path,'/api/calendars/'+uuid+'/import');
 if(runtime.importCalendarIcs&&calendarImportRoute&&method==='POST'){
  const input=await read(2*1024*1024+1024);
  if(Object.keys(input).length!==1||typeof input.content!=='string')throw new RequestError(400,'Escolha um arquivo iCalendar.');
  const result=await runtime.importCalendarIcs(calendarImportRoute[1],input.content,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  if(result.imported)runtime.publishUpdate();
  await currentMember();
  return {value:respond(result)};
 }
 const periodExportRoute=match(path,'/api/calendars/([^/]{1,6144})/export');
 if(runtime.readCalendarPeriodExport&&periodExportRoute&&method==='GET'){
  let calendarId;
  try{calendarId=decodeURIComponent(periodExportRoute[1]);}catch{throw new RequestError(400,'Informe uma agenda válida.');}
  if(calendarId.length>512||calendarId.includes('\0'))throw new RequestError(400,'Informe uma agenda válida.');
  const from=operationInstant(query.from,'Início'),to=operationInstant(query.to,'Término');
  const span=Date.parse(to)-Date.parse(from);
  if(span<=0||span>366*86400000)throw new RequestError(400,'Escolha um período de exportação de até 366 dias.');
  const requireViewer=async tx=>{
   const member=await currentMember(request,tx);
   if(!hasPermission(member,'calendar.view_team'))requireCapability(member,'calendar.view');
   return member;
  };
  const leadVersion=runtime.leadAccessVersion(),calendarVersion=runtime.calendarAccessVersion();
  const {name,events}=await runtime.readCalendarPeriodExport(calendarId,{from,to},requireViewer);
  await requireViewer();
  runtime.assertLeadAccessVersion(leadVersion);
  runtime.assertCalendarAccessVersion(calendarVersion);
  if(!events.length)throw new RequestError(404,'Nenhum compromisso visível no período selecionado.');
  return {value:calendarFile(response,events,{name,filename:'agenda.ics',maximumBytes:1024*1024,requirePortableUids:true})};
 }
 const calendarAvailabilityRoute=match(path,'/api/calendars/'+uuid+'/availability');
 if(runtime.readCalendarAvailability&&calendarAvailabilityRoute&&method==='GET'){
  const leadVersion=runtime.leadAccessVersion(),calendarVersion=runtime.calendarAccessVersion();
  const availability=await runtime.readCalendarAvailability(calendarAvailabilityRoute[1],query,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(leadVersion);
  runtime.assertCalendarAccessVersion(calendarVersion);
  return {value:respond(availability)};
 }
 const calendarCatalogRoute=match(path,'/api/calendars(?:/'+uuid+')?');
 if(runtime.readCalendarCatalog&&calendarCatalogRoute){
  const id=calendarCatalogRoute[1]??null;
  const authorize=async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  };
  if(method==='GET'){
   const version=runtime.calendarAccessVersion();
   const calendars=await runtime.readCalendarCatalog(id,authorize);
   await currentMember();
   runtime.assertCalendarAccessVersion(version);
   if(!id){ return {value:respond({calendars,archiveOnly:false})}; }
   if(!calendars.length)unavailable();
   return {value:respond({calendar:calendars[0]})};
  }
  const creating=!id&&method==='POST';
  if(creating||id&&['PUT','PATCH','DELETE'].includes(method)){
   const input=await read();
   const calendar=await runtime.mutateCalendar({id,input,commandId:request.headers['idempotency-key'],archive:method==='DELETE'},authorize);
   runtime.publishUpdate();
   await currentMember();
   return {value:respond({calendar},creating?201:200)};
  }
 }
 const calendarExportRoute=match(path,'/api/calendar-events/([^/]{1,6144})/export');
 const calendarArchiveRoute=calendarExportRoute??match(path,'/api/calendar-events(?:/([^/]{1,6144}))?');
 if(runtime.readCalendarArchive&&method==='GET'&&(path==='/api/calendars'||calendarArchiveRoute)){
  const version=runtime.leadAccessVersion();
  const calendarVersion=runtime.calendarAccessVersion?.();
  let id;
  if(calendarArchiveRoute?.[1]){
   try{id=decodeURIComponent(calendarArchiveRoute[1]);}catch{throw new RequestError(400,'Informe um compromisso válido.');}
  }
  const values=await runtime.readCalendarArchive(calendarArchiveRoute?(id?{id}:query):null,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  },{includeIcsUid:Boolean(calendarExportRoute)});
  await currentMember();
  runtime.assertLeadAccessVersion(version);
  runtime.assertCalendarAccessVersion?.(calendarVersion);
  if(!calendarArchiveRoute){ return {value:respond({calendars:values,archiveOnly:true})}; }
  if(!id){ return {value:respond({events:values,archiveOnly:!runtime.mutateCalendarEvent})}; }
  if(!values.length)unavailable();
  if(calendarExportRoute){ return {value:calendarFile(response,[values[0]],{filename:'compromisso.ics',maximumBytes:128*1024,requirePortableUids:true})}; }
  return {value:respond({event:values[0],archiveOnly:!runtime.mutateCalendarEvent})};
 }
 const nativeEventRoute=match(path,'/api/calendar-events(?:/'+uuid+')?');
 if(runtime.mutateCalendarEvent&&nativeEventRoute){
  const id=nativeEventRoute[1]??null,creating=!id&&method==='POST';
  if(creating||id&&['PUT','PATCH','DELETE'].includes(method)){
   const input=await read();
   const commandId=request.headers['idempotency-key']??(creating?input.requestId:undefined);
   const leadVersion=runtime.leadAccessVersion();
   const event=await runtime.mutateCalendarEvent({id,input,commandId,cancel:method==='DELETE'},async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
   });
   runtime.publishUpdate();
   await currentMember();
   runtime.assertLeadAccessVersion(leadVersion);
   return {value:respond({event},creating?201:200)};
  }
 }
 if(path==='/api/calendars'){
  if(method==='GET'){ return {value:respond({calendars:ops.calendars(actor).filter(value=>canReadCalendar(user,value)).map(value=>safeCalendar(user,value))})}; }
  if(method==='POST'){const input=await read();if(input.connector||input.provider&&input.provider!=='local')requireCapability(user,'integrations.manage');return {value:respond({calendar:safeCalendar(user,ops.createCalendar(input,actor))},201)};}
 }
 found=match(path,'/api/calendars/'+uuid+'(?:/(sync|import|export|availability))?');
 if(found){const id=found[1],action=found[2];calendar(id,['PATCH','PUT','DELETE'].includes(method)||['sync','import'].includes(action));
  if(!action&&['PATCH','PUT'].includes(method)){const input=await read();if(input.connector||input.provider&&input.provider!=='local')requireCapability(user,'integrations.manage');return {value:respond({calendar:safeCalendar(user,ops.updateCalendar(id,input,actor))})};}
  if(!action&&method==='DELETE'){ return {value:respond({calendar:safeCalendar(user,ops.removeCalendar(id,actor))})}; }
  if(action==='sync'&&method==='POST'){const result=await ops.syncCalendar(id,actor);return {value:respond({...result,...(result.calendar&&{calendar:safeCalendar(user,result.calendar)}),...(result.events&&{events:result.events.filter(value=>linked(value)&&canReadCalendar(user,ops.calendar(value.calendarId)))})})};}
  if(action==='import'&&method==='POST'){const input=await read(2*1024*1024);const result=ops.importIcs(id,input.content,actor);return {value:respond({...result,events:result.events.filter(linked)})};}
  if(action==='export'&&method==='GET'){
   if(ops.events({calendarId:id},actor).some(value=>!linked(value)))throw new RequestError(403,'A agenda contém compromissos fora do seu acesso.');
   response.writeHead(200,{'Content-Type':'text/calendar; charset=utf-8','Content-Disposition':'attachment; filename="agenda.ics"'});response.end(ops.exportIcs(id,query,actor));return {value:true};
  }
  if(action==='availability'&&method==='GET'){const result=ops.availability(id,query);return {value:respond({...result,conflicts:result.conflicts.map(value=>linked(value)?value:{start:value.start,end:value.end,title:'Ocupado'})})};}
 }
 if(path==='/api/calendar-events'){
  if(method==='GET'){if(query.leadId)lead(query.leadId);return {value:respond({events:ops.events(query,actor).filter(value=>linked(value)&&canReadCalendar(user,ops.calendar(value.calendarId)))})};}
  if(method==='POST'){const input=await read();calendar(input.calendarId,true);if(input.leadId)lead(input.leadId);const result=await ops.createEvent(input,actor);if(!linked(result))unavailable();return {value:respond({event:result},201)};}
 }
 found=match(path,'/api/calendar-events/'+uuid);
 if(found){const value=event(found[1],method!=='GET');if(method==='GET'){ return {value:respond({event:value})}; }if(['PUT','PATCH'].includes(method)){const input=await read();if(input.calendarId)calendar(input.calendarId,true);if(input.leadId)lead(input.leadId);return {value:respond({event:await ops.updateEvent(value.id,input,actor)})};}if(method==='DELETE'){ return {value:respond({event:await ops.cancelEvent(value.id,actor)})}; }}
}
