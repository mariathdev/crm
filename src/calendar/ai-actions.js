import { hasPermission,canAccessLead } from '../auth/permissions.js';
import { canEditCalendar } from '../workspace/service-access.js';

export const calendarActionKinds=Object.freeze(['calendar_availability','calendar_book']);
const fail=(status,message,code='calendar_action_invalid')=>{throw Object.assign(new Error(message),{status,code});};
const ownerId=actor=>actor?.id||actor?.userId;
const kindFor=kind=>({availability:'calendar_availability',book:'calendar_book',booking:'calendar_book'}[kind]||kind);

/** Fixed schemas keep resource selection and authentication outside model-controlled arguments. */
export function nativeCalendarFields(kind){
 if(!calendarActionKinds.includes(kind))fail(400,'Escolha consultar horários ou agendar uma reunião.');
 const fields=[
  {name:'start',label:'Início',type:'string',required:true,maxLength:80,description:'Início do intervalo no formato ISO 8601 com offset, como 2026-11-17T14:00:00-03:00.'},
  {name:'end',label:'Fim',type:'string',required:true,maxLength:80,description:'Fim do intervalo no formato ISO 8601 com offset; deve ser posterior ao início.'},
  {name:'timezone',label:'Fuso horário',type:'string',required:true,maxLength:100,description:'Fuso IANA informado pelo cliente, como America/Sao_Paulo.'}
 ];
 if(kind==='calendar_book')fields.push(
  {name:'title',label:'Título da reunião',type:'string',required:false,maxLength:200,description:'Título confirmado com o cliente; não inclua dados de outros contatos.'},
  {name:'name',label:'Nome do participante',type:'string',required:false,maxLength:100,description:'Nome do cliente, se informado na conversa.'},
  {name:'email',label:'E-mail do participante',type:'string',required:false,maxLength:254,description:'E-mail informado pelo cliente para receber o convite. Não invente um endereço.'}
 );
 return fields;
}

export function requireNativeCalendarActionBinding(user,input,previous={},operations){
 const kind=kindFor(input?.nativeKind??previous.nativeKind);if(!kind)return input;
 if(!calendarActionKinds.includes(kind))fail(400,'O tipo de ação de agenda não está disponível.');
 for(const capability of ['ai.manage','integrations.manage','calendar.manage'])if(!hasPermission(user,capability))fail(403,'Gerenciar IA, integrações e agendas é necessário para configurar esta ação.','permission_denied');
 const calendarId=input.calendarId??previous.calendarId,calendar=operations.calendar(calendarId);
 if(!canEditCalendar(user,calendar)||calendar.active===false)fail(404,'Agenda indisponível para este acesso.','calendar_action_unavailable');
 if(kind==='calendar_book'&&calendar.writable===false)fail(409,'Esta agenda permite apenas consulta.');
 return {...input,nativeKind:kind,calendarId:calendar.id,nativeOwnerUserId:ownerId(user)};
}

export function buildCalendarActionConfig({calendar,kind,actor,name,title}={}){
 kind=kindFor(kind);if(!calendarActionKinds.includes(kind)||!calendar?.id||!ownerId(actor))fail(400,'Escolha uma agenda e o responsável pela ação.');
 const suffix=(calendar.id.replace(/[^a-zA-Z0-9]/g,'').slice(0,12)+'_'+String(ownerId(actor)).replace(/[^a-zA-Z0-9]/g,'').slice(0,8)).toLowerCase();
 const booking=kind==='calendar_book';
 return {nativeKind:kind,calendarId:calendar.id,nativeOwnerUserId:ownerId(actor),name:name||(booking?'agendar_reuniao_':'consultar_agenda_')+suffix,title:title||((booking?'Agendar reunião · ':'Consultar horários · ')+calendar.name).slice(0,100),
  description:booking?'Agendar na agenda já conectada ao CRM, depois de consultar a disponibilidade e obter confirmação explícita do cliente. A reunião será vinculada a este lead.':'Consultar se um intervalo está livre na agenda conectada ao CRM. Use o fuso e o período informados pelo cliente; não invente horários.',
  enabled:true};
}

/** Reuses a configured resource instead of creating duplicate tools each time the wizard opens. */
export function ensureCalendarActions({registry,calendar,kinds,actor,name,title}={}){
 const requested=[...new Set((Array.isArray(kinds)?kinds:[kinds||'calendar_availability']).map(kindFor))];
 if(requested.some(kind=>!calendarActionKinds.includes(kind))||requested.length>2)fail(400,'Escolha consultar horários, agendar ou as duas ações.');
 const actions=[];
 for(const kind of requested){
  const existing=registry.list().find(action=>action.nativeKind===kind&&action.calendarId===calendar.id&&action.nativeOwnerUserId===ownerId(actor));
  if(existing){actions.push(existing);continue;}
  actions.push(registry.create(buildCalendarActionConfig({calendar,kind,actor,...(requested.length===1?{name,title}:{})})));
 }
 return actions;
}

function interval(args,now,booking){
 const parse=(value,label)=>{
  const match=typeof value==='string'&&/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  const timestamp=Date.parse(value);
  if(!match||!Number.isFinite(timestamp))fail(400,`${label}: informe uma data ISO 8601 com fuso explícito.`);
  const [,year,month,day,hour,minute,second='0',offset]=match,numbers=[year,month,day,hour,minute,second].map(Number),days=new Date(Date.UTC(numbers[0],numbers[1],0)).getUTCDate();
  if(numbers[1]<1||numbers[1]>12||numbers[2]<1||numbers[2]>days||numbers[3]>23||numbers[4]>59||numbers[5]>59||offset!=='Z'&&(Number(offset.slice(1,3))>14||Number(offset.slice(4,6))>59||Number(offset.slice(1,3))===14&&Number(offset.slice(4,6))!==0))fail(400,`${label}: confira a data e o fuso.`);
  return timestamp;
 };
 const start=parse(args.start,'Início'),end=parse(args.end,'Fim');
 if(end<=start||end-start>(booking?86400000:31*86400000))fail(400,booking?'A reunião deve durar até 24 horas e terminar depois do início.':'Consulte um intervalo de até 31 dias, com fim posterior ao início.');
 if(booking&&start<Number(now())-60000)fail(400,'Escolha um horário futuro para a reunião.');
 try{new Intl.DateTimeFormat('pt-BR',{timeZone:args.timezone}).format(new Date());}catch{fail(400,'Informe um fuso IANA válido, como America/Sao_Paulo.');}
 return {start:new Date(start).toISOString(),end:new Date(end).toISOString(),timezone:args.timezone};
}

export function createCalendarActionExecutor({operations,crm,team,now=Date.now}={}){
 if(!operations||!crm||!team)throw new TypeError('Calendar action executor requires operations, CRM and a current team directory.');
 const members=()=>{const value=typeof team==='function'?team():team;return Array.isArray(value)?value:value?.members||value?.users||[];};
 const authorized=(action,context)=>{
  const actor=members().find(person=>person.id===action.nativeOwnerUserId);
  if(!actor||actor.active===false||['ai.manage','integrations.manage','calendar.manage'].some(capability=>!hasPermission(actor,capability)))fail(403,'O responsável pela ação não tem mais os acessos necessários.','calendar_action_revoked');
  const calendar=operations.calendar(action.calendarId);
  if(!canEditCalendar(actor,calendar)||calendar.active===false)fail(404,'A agenda da ação não está mais liberada.','calendar_action_revoked');
  const lead=crm.get(Number(context.leadId));
  if(!canAccessLead(actor,lead))fail(404,'O lead não está liberado para o responsável pela ação.','calendar_action_revoked');
  if(action.nativeKind==='calendar_book'&&calendar.writable===false)fail(409,'Esta agenda permite apenas consulta.','calendar_action_revoked');
  return {actor:{...actor,userId:actor.id,userName:actor.name||actor.email},calendar,lead};
 };
 const checkCurrent=async context=>{if(typeof context.isCurrent==='function'&&!await context.isCurrent())fail(409,'A conversa mudou antes de executar a ferramenta.','action_cancelled');};
 return async ({action,args,context={},idempotencyKey}={})=>{
  if(!calendarActionKinds.includes(action?.nativeKind))fail(400,'A ação de agenda não está disponível.');
  let {actor,calendar,lead}=authorized(action,context);
  const range=interval(args,now,action.nativeKind==='calendar_book');await checkCurrent(context);
  if(calendar.native||calendar.provider==='connector'){
   // Refresh the requested interval before claiming availability; failures never turn into a free slot.
   await operations.syncCalendar(calendar.id,actor,{from:range.start,to:range.end});
   ({actor,calendar,lead}=authorized(action,context));await checkCurrent(context);
  }
  const availability=operations.availability(calendar.id,range),conflicts=(availability.conflicts||[]).map(({start,end})=>({start,end}));
  if(action.nativeKind==='calendar_availability')return {ok:true,status:200,data:{success:true,available:availability.available,start:range.start,end:range.end,timezone:range.timezone,conflicts,externalCalendar:Boolean(calendar.native||calendar.provider==='connector'),message:availability.available?'O intervalo está disponível na agenda consultada.':'Há compromissos neste intervalo. Escolha outro horário.'}};
  if(!availability.available)return {ok:false,status:409,data:{success:false,code:'calendar_conflict',message:'O intervalo está ocupado. Consulte outro horário antes de agendar.'}};
  if(typeof idempotencyKey!=='string'||!idempotencyKey||idempotencyKey.length>180)fail(400,'A operação precisa de um identificador estável.');
  const attendeeEmail=String(args.email||lead.email||'').trim().toLowerCase();
  if(attendeeEmail&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(attendeeEmail))fail(400,'Informe um e-mail válido para o participante.');
  ({actor,calendar,lead}=authorized(action,context));await checkCurrent(context);
  const event=await operations.createEvent({calendarId:calendar.id,leadId:lead.id,title:args.title?.trim()||'Reunião com '+lead.name,...range,attendees:attendeeEmail?[{name:args.name?.trim()||lead.name,email:attendeeEmail}]:[],requestId:'ai-'+idempotencyKey,transcriptionRequested:true},actor);
  const external=Boolean(calendar.native||calendar.provider==='connector');
  if(external&&(event.syncStatus!=='synced'||!event.externalId))return {ok:false,status:['uncertain','pending'].includes(event.syncStatus)?502:409,data:{success:false,eventId:event.id,status:event.syncStatus,message:'A agenda externa não confirmou a reunião. Confira o registro no CRM antes de repetir.'}};
  return {ok:true,status:200,data:{success:true,eventId:event.id,start:event.start,end:event.end,timezone:event.timezone,meetingUrl:event.meetingUrl||null,externalConfirmed:external,message:external?'Reunião confirmada pela agenda conectada.':'Reunião registrada na agenda local do CRM. Convite e sala externa não foram criados.'}};
 };
}
