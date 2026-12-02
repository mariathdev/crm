import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkedWebhookUrl,isPublicAddress } from '../workflow/index.js';

export class CalendarConnectorError extends Error {
  constructor(status,message,code='calendar_connector'){super(message);this.status=status;this.code=code;}
}
const fail=(status,message,code)=>{throw new CalendarConnectorError(status,message,code);};
const MASK='••••••••';
const own=(value,key)=>Object.hasOwn(value,key);
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
function requireFreshHeadersForOrigin(input,previous,retained) {
  for(const[name,value]of Object.entries(previous||{})) {
    if(name.toLowerCase()==='content-type'&&/^(?:application\/(?:json|xml|x-www-form-urlencoded|octet-stream)|text\/(?:plain|xml|calendar))(?:\s*;\s*charset=(?:utf-8|us-ascii))?$/i.test(value))continue;
    if(!Object.keys(retained).some(key=>key.toLowerCase()===name.toLowerCase()))continue;
    const fresh=Object.entries(input||{}).some(([key,current])=>key.toLowerCase()===name.toLowerCase()&&typeof current==='string'&&current.trim()&&current.trim()!==MASK);
    if(!fresh)fail(400,'Ao alterar o domínio de um endpoint da agenda, informe novamente os valores protegidos dos cabeçalhos ou remova os cabeçalhos anteriores.','calendar_credential_required');
  }
}
export function normalizeCalendarConnector(input={},previous={}) {
  if(!plain(input))fail(400,'Configure uma conexão de agenda válida.');
  const config={};
  for(const key of ['listUrl','createUrl','updateUrl','cancelUrl']) {
    const value=input[key]===undefined?previous[key]||'':input[key];
    if(typeof value!=='string'||value.length>2048)fail(400,'Informe endereços HTTPS válidos para a agenda.');
    if(value.trim()){try{config[key]=checkedWebhookUrl(value.trim()).href;}catch{fail(400,'A agenda exige endpoints HTTPS públicos, sem credenciais no endereço.');}}
    else config[key]='';
  }
  if(!config.listUrl)fail(400,'Informe o endpoint de consulta da agenda.');
  config.headers={...(previous.headers||{})};
  if(input.clearHeaders===true)config.headers={};
  if(input.removeHeaders!==undefined){if(!Array.isArray(input.removeHeaders))fail(400,'Selecione cabeçalhos válidos para remover.');for(const name of input.removeHeaders)for(const key of Object.keys(config.headers))if(key.toLowerCase()===String(name).toLowerCase())delete config.headers[key];}
  if(input.headers!==undefined){
    if(!plain(input.headers)||Object.keys(input.headers).length>20)fail(400,'Use até 20 cabeçalhos na conexão.');
    for(const[name,value]of Object.entries(input.headers)){
      if(!/^[a-zA-Z0-9!#$%&'*+.^_`|~-]{1,80}$/.test(name)||/^(host|cookie|set-cookie|connection|content-length|transfer-encoding|proxy-authorization|idempotency-key)$/i.test(name)||['__proto__','prototype','constructor'].includes(name.toLowerCase()))fail(400,'Cabeçalho de conexão não permitido.');
      if(typeof value!=='string'||value.length>8192||/[\r\n\x00]/.test(value))fail(400,'Informe um valor válido para o cabeçalho.');
      if(!value||value===MASK)continue;
      for(const key of Object.keys(config.headers))if(key.toLowerCase()===name.toLowerCase())delete config.headers[key];
      config.headers[name]=value;
    }
  }
  const endpoints=['listUrl','createUrl','updateUrl','cancelUrl'];
  const previousOrigins=new Set(endpoints.filter(key=>previous[key]).map(key=>new URL(previous[key]).origin));
  const changedOrigin=endpoints.some(key=>config[key]&&(previous[key]?new URL(previous[key]).origin!==new URL(config[key]).origin:!previousOrigins.has(new URL(config[key]).origin)));
  if(changedOrigin)requireFreshHeadersForOrigin(input.headers,previous.headers,config.headers);
  return config;
}
export function safeCalendarConnector(config={}) {
  return {...config,headers:Object.fromEntries(Object.keys(config.headers||{}).map(name=>[name,MASK])),headersConfigured:Boolean(Object.keys(config.headers||{}).length)};
}
export async function requestCalendarConnector(urlValue,options={}, {resolver=lookup}={}) {
  const url=checkedWebhookUrl(urlValue),host=url.hostname.replace(/^\[|\]$/g,'');
  const records=isIP(host)?[{address:host,family:isIP(host)}]:await resolver(host,{all:true,verbatim:true});
  if(!records.length||records.some(value=>!isPublicAddress(value.address)))fail(400,'A conexão da agenda precisa usar um endereço público.','calendar_invalid_destination');
  const record=records[0];
  return new Promise((resolve,reject)=>{
    const request=httpsRequest(url,{method:options.method||'GET',headers:options.headers,servername:isIP(host)?undefined:host,lookup:(_hostname,lookupOptions,callback)=>callback(null,lookupOptions?.all?[record]:record.address,lookupOptions?.all?undefined:record.family),timeout:15000,signal:AbortSignal.timeout(15000)},response=>{
      let bytes=0;const chunks=[];
      response.on('data',chunk=>{bytes+=chunk.length;if(bytes>1024*1024){response.destroy();reject(new Error('calendar_response_limit'));}else chunks.push(chunk);});
      response.on('end',()=>{if(response.statusCode>=300&&response.statusCode<400){reject(new Error('calendar_redirect'));return;}let data;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{reject(new Error('calendar_invalid_json'));return;}resolve({ok:response.statusCode>=200&&response.statusCode<300,status:response.statusCode,data});});response.on('error',reject);
    });
    request.on('timeout',()=>request.destroy(new Error('calendar_timeout')));request.on('error',reject);if(options.body)request.write(options.body);request.end();
  });
}
export async function callCalendarConnector(config,operation,payload={}, {transport=requestCalendarConnector,idempotencyKey}={}) {
  const endpoint=config[{list:'listUrl',create:'createUrl',update:'updateUrl',cancel:'cancelUrl'}[operation]];
  if(!endpoint)fail(409,'Este conector não tem um endpoint para esta operação.','calendar_operation_unavailable');
  checkedWebhookUrl(endpoint);
  const isRead=operation==='list',url=new URL(endpoint);
  if(isRead)for(const key of ['from','to','calendarId'])if(payload[key])url.searchParams.set(key,String(payload[key]));
  const options={method:isRead?'GET':'POST',headers:{'Content-Type':'application/json',...(config.headers||{}),...(!isRead&&idempotencyKey?{'Idempotency-Key':idempotencyKey}:{})},...(!isRead?{body:JSON.stringify({operation,...payload})}:{})};
  let response;try{response=await transport(url.href,options);}catch{fail(502,isRead?'Não foi possível consultar a agenda. Confira a conexão.':'A agenda não confirmou a operação. Confira o provedor antes de tentar novamente.',isRead?'calendar_unavailable':'calendar_uncertain');}
  const data=response?.data??response?.body;
  if(!response?.ok||response.status>=300||data?.success===false||data?.ok===false||data?.error){
    const uncertain=!isRead&&(response?.status>=500||response?.status===408);
    fail(uncertain?502:400,uncertain?'O provedor não confirmou a conclusão. Confira a agenda antes de repetir.':'O provedor recusou a operação de agenda.',uncertain?'calendar_uncertain':'calendar_rejected');
  }
  if(isRead){const events=Array.isArray(data)?data:data?.events;if(!Array.isArray(events)||events.length>1000)fail(502,'O conector deve retornar um JSON com a lista events, com até mil eventos.','calendar_response_invalid');return{events,confirmed:true};}
  const event=plain(data?.event)?data.event:plain(data?.data)?data.data:plain(data)?data:{};
  const externalId=event.id||event.externalId||data?.eventId;
  const confirmed=response.status!==202&&(data?.success===true||data?.ok===true||['confirmed','created','updated','cancelled','deleted','scheduled'].includes(String(data?.status||event.status||'').toLowerCase()))&&(operation==='cancel'||Boolean(externalId));
  if(!confirmed)fail(502,'O conector recebeu a solicitação, mas não confirmou a conclusão. Confira a agenda antes de repetir.','calendar_uncertain');
  return{event,externalId:String(externalId||payload.externalId||''),confirmed:true};
}

const escape=value=>String(value??'').replaceAll('\\','\\\\').replace(/\r\n|[\r\n]/g,'\\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'').replaceAll(';','\\;').replaceAll(',','\\,');
// Parameter values use RFC 6868 caret encoding, not the TEXT backslash rules.
const parameter=value=>'"'+String(value??'').replaceAll('^','^^').replace(/\r\n|[\r\n]/g,'^n').replaceAll('"',"^'").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,'')+'"';
const unescape=value=>value.replace(/\\([nN\\;,])/g,(_,char)=>char==='n'||char==='N'?'\n':char);
function separatorOutsideQuotes(value,separator){let quoted=false;for(let index=0;index<value.length;index++){if(value[index]==='"')quoted=!quoted;else if(!quoted&&value[index]===separator)return index;}return -1;}
function parameterValue(property,name){let rest=property;for(let start=separatorOutsideQuotes(rest,';');start>=0;start=separatorOutsideQuotes(rest,';')){rest=rest.slice(start+1);const end=separatorOutsideQuotes(rest,';'),part=end<0?rest:rest.slice(0,end),equal=part.indexOf('=');if(equal>0&&part.slice(0,equal).toUpperCase()===name){let value=part.slice(equal+1);if(value.startsWith('"')&&value.endsWith('"'))value=value.slice(1,-1);return value.replace(/\^([nN'^])/g,(_,char)=>char==='^'?'^':char==="'"?'"':'\n');}}return undefined;}
const dateStamp=value=>new Date(value).toISOString().replace(/[-:]/g,'').replace(/\.\d{3}Z$/,'Z');
function fold(line){let result='',bytes=0;for(const char of line){const size=Buffer.byteLength(char);if(bytes+size>73){result+='\r\n ';bytes=1;}result+=char;bytes+=size;}return result;}
export function eventsToIcs(events,{name='Follow Leadz CRM',now=Date.now,requirePortableUids=false}={}) {
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Follow Leadz//CRM//PT-BR','CALSCALE:GREGORIAN','X-WR-CALNAME:'+escape(name)];
  const uids=new Set();
  for(const event of events){
    const sourceUid=event.icsUid||event.id+'@followleadz-crm',uid=escape(sourceUid);
    if(requirePortableUids){
      if(sourceUid.length>300||!sourceUid.isWellFormed()||unescape(uid)!==sourceUid){
        fail(422,'Um identificador iCalendar do período não pode ser exportado integralmente.','invalid_ics_uid');
      }
      if(uids.has(uid))fail(409,'Há identificadores iCalendar duplicados neste período. Confira os compromissos.','duplicate_ics_uid');
      uids.add(uid);
    }
    const status = event.status==='cancelled'?'CANCELLED':event.status==='tentative'?'TENTATIVE':'CONFIRMED';
    lines.push('BEGIN:VEVENT','UID:'+uid,'DTSTAMP:'+dateStamp(now()),'DTSTART:'+dateStamp(event.start),'DTEND:'+dateStamp(event.end),'SUMMARY:'+escape(event.title),'DESCRIPTION:'+escape(event.description||''),'STATUS:'+status);
    if(event.location)lines.push('LOCATION:'+escape(event.location));
    if(event.meetingUrl&&!/[\x00-\x20\x7f]/.test(event.meetingUrl)){try{const url=new URL(event.meetingUrl);if(url.protocol==='https:'&&!url.username&&!url.password)lines.push('URL:'+url.href);}catch{}}
    for(const attendee of event.attendees||[]){const email=String(attendee.email||'');if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||/[\x00-\x1f\x7f]/.test(email))continue;lines.push('ATTENDEE;CN='+parameter(attendee.name||email)+':mailto:'+email);}
    lines.push('END:VEVENT');
  }
  return lines.concat('END:VCALENDAR').map(fold).join('\r\n')+'\r\n';
}
function utcMillis(year,month,day,hours,minutes,seconds) {
  const date=new Date(0);
  date.setUTCFullYear(year,month-1,day);
  date.setUTCHours(hours,minutes,seconds);
  return date.getTime();
}
function localDateTime(text,timezone) {
  const match=/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/.exec(text);
  if(!match)throw new Error('Data iCalendar inválida.');
  const[y,m,d,h='00',mi='00',s='00',utc]=match.slice(1),parts=[y,m,d,h,mi,s].map(Number);
  const target=utcMillis(...parts),check=new Date(target);
  if([check.getUTCFullYear(),check.getUTCMonth()+1,check.getUTCDate(),check.getUTCHours(),check.getUTCMinutes(),check.getUTCSeconds()].some((value,index)=>value!==parts[index]))throw new Error('Data iCalendar inválida.');
  if(utc)return new Date(target).toISOString();
  const fmt=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  let guess=target;
  for(let i=0;i<3;i++){const actual=Object.fromEntries(fmt.formatToParts(guess).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));const represented=utcMillis(+actual.year,+actual.month,+actual.day,+actual.hour,+actual.minute,+actual.second);guess+=target-represented;}
  const round=Object.fromEntries(fmt.formatToParts(guess).filter(p=>p.type!=='literal').map(p=>[p.type,p.value]));
  if([+round.year,+round.month,+round.day,+round.hour,+round.minute,+round.second].some((value,index)=>value!==parts[index]))throw new Error('Horário inválido ou inexistente no fuso da agenda.');
  return new Date(guess).toISOString();
}
function checkedCalendarLines(lines) {
  const singleProperties=new Set(['UID','DTSTART','DTEND','SUMMARY','DESCRIPTION','LOCATION','STATUS','URL']);
  const recurrence=new Set(['RRULE','RDATE','EXDATE','EXRULE','RECURRENCE-ID']);
  const textLimits=new Map([['SUMMARY',200],['DESCRIPTION',10000],['LOCATION',500],['UID',300]]);
  const calendarProperties=new Map();
  const scope=[];
  let opened=false, properties;
  const normalized=lines.map(line=>{
    if(!line)return line;
    const boundary=/^(BEGIN|END):([A-Z]+)$/i.exec(line);
    if(boundary){
      const [,direction,component]=boundary.map(value=>value.toUpperCase());
      if(direction==='BEGIN'){
        if(scope.length?scope.length!==1||component!=='VEVENT':opened||component!=='VCALENDAR'){
          fail(422,'O arquivo contém componentes iCalendar aninhados ou incompatíveis.','invalid_ics_components');
        }
        scope.push(component);
        opened=true;
        if(component==='VEVENT')properties=new Set();
      }else if(scope.pop()!==component)fail(422,'O arquivo iCalendar está incompleto.','invalid_ics_components');
      return direction+':'+component;
    }
    const separator=separatorOutsideQuotes(line,':');
    if(!scope.length||separator<1)fail(422,'O arquivo iCalendar está incompleto.','invalid_ics_components');
    const property=line.slice(0,separator),value=line.slice(separator+1),key=property.split(';')[0].toUpperCase();
    if(key==='BEGIN'||key==='END')fail(422,'O arquivo contém um delimitador iCalendar inválido.','invalid_ics_components');
    if(scope.at(-1)==='VCALENDAR'&&(key==='VERSION'||key==='PRODID')){
      if(calendarProperties.has(key))fail(422,'O arquivo contém propriedades iCalendar duplicadas.','invalid_ics_properties');
      calendarProperties.set(key,value);
    }
    if(scope.at(-1)==='VEVENT'){
      if(singleProperties.has(key)&&properties.has(key))fail(422,'Um compromisso contém propriedades duplicadas.','invalid_ics_properties');
      properties.add(key);
      if(recurrence.has(key)||key==='DURATION'||(['DTSTART','DTEND'].includes(key)&&/^\d{8}$/.test(value))){
        fail(422,'Use compromissos com início e término, sem recorrência.','unsupported_ics_schedule');
      }
      if(textLimits.has(key)&&unescape(value).length>textLimits.get(key)){
        fail(422,'Um campo do compromisso excede o limite do iCalendar.','invalid_ics_properties');
      }
      if(key==='ATTENDEE'&&(!/^mailto:[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(value)||value.length>261
        ||(parameterValue(property,'CN')?.length??0)>100)){
        fail(422,'O arquivo contém um participante inválido.','invalid_ics_attendee');
      }
      if(key==='STATUS'&&!['CONFIRMED','TENTATIVE','CANCELLED'].includes(value.toUpperCase())){
        fail(422,'Um compromisso contém um estado iCalendar inválido.','invalid_ics_status');
      }
    }
    return line;
  });
  if(!opened||scope.length)fail(422,'O arquivo iCalendar está incompleto.','invalid_ics_components');
  if(calendarProperties.get('VERSION')!=='2.0'||!calendarProperties.get('PRODID')){
    fail(422,'O arquivo precisa identificar a versão 2.0 e o produto iCalendar.','invalid_ics_properties');
  }
  return normalized;
}
export function parseIcs(content,{timezone='America/Sao_Paulo',strict=false}={}) {
  if(typeof content!=='string'||Buffer.byteLength(content)>1024*1024
    ||!(strict?/BEGIN:VCALENDAR/i.test(content):content.includes('BEGIN:VCALENDAR')))fail(400,'Envie um arquivo iCalendar válido de até 1 MB.','invalid_ics');
  if(strict&&(!content.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(content))){
    fail(422,'O arquivo contém caracteres incompatíveis com iCalendar.','invalid_ics_properties');
  }
  const unfolded=content.replace(/^\uFEFF/,'').replace(/\r?\n[ \t]/g,'').split(/\r?\n/);
  const lines=strict?checkedCalendarLines(unfolded):unfolded,events=[],errors=[];let current;
  for(const line of lines){
    if(line==='BEGIN:VEVENT'){current={attendees:[]};continue;}
    if(line==='END:VEVENT'){
      if(current)try{if(current.invalidMessage)throw new Error(current.invalidMessage);if(current.recurring)throw new Error('Eventos recorrentes precisam ser expandidos pelo conector da agenda.');if(!current.start||!current.end||!current.title)throw new Error('Evento sem título, início ou fim.');if(Date.parse(current.end)<=Date.parse(current.start))throw new Error('O fim deve ocorrer depois do início.');events.push(current);}catch(error){errors.push(error.message);}
      current=undefined;continue;
    }
    if(!current)continue;
    const colon=separatorOutsideQuotes(line,':');if(colon<1)continue;
    const property=line.slice(0,colon),value=line.slice(colon+1),key=property.split(';')[0].toUpperCase();
    try{
      if(key==='UID')current.icsUid=unescape(value).slice(0,300);
      else if(key==='SUMMARY')current.title=unescape(value).slice(0,200);
      else if(key==='DESCRIPTION')current.description=unescape(value).slice(0,10000);
      else if(key==='LOCATION')current.location=unescape(value).slice(0,500);
      else if(key==='URL')current.meetingUrl=value;
      else if(key==='STATUS'){const status=value.toUpperCase();current.status=status==='CANCELLED'?'cancelled':status==='TENTATIVE'?'tentative':'scheduled';}
      else if(key==='RRULE'||key==='RECURRENCE-ID')current.recurring=true;
      else if(key==='DTSTART'||key==='DTEND'){const zone=parameterValue(property,'TZID')||timezone;current[key==='DTSTART'?'start':'end']=localDateTime(value,zone);current.timezone=zone;}
      else if(key==='ATTENDEE'){const email=value.replace(/^mailto:/i,'').trim().toLowerCase();if(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))current.attendees.push({name:parameterValue(property,'CN')||'',email});}
    }catch(error){current.invalidMessage=error.message;}
  }
  if(events.length>500)fail(400,'Importe até 500 eventos por arquivo.','invalid_ics');
  return{events,errors,skipped:errors.length};
}
