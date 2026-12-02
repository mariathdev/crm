import { timingSafeEqual } from 'node:crypto';
import { hasPermission } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';
import { routingFields } from '../../pipelines/routing.js';
import { eventsToIcs } from '../../calendar/connectors.js';

// Auxiliares compartilhados pelos grupos de rotas dos serviços da empresa.
export const uuid='([a-f0-9-]{36})';
export const match=(path,pattern)=>new RegExp('^'+pattern+'$').exec(path);
export const unavailable=()=>{throw new RequestError(404,'Registro indisponível para este acesso.');};
export function calendarFile(response,events,{name,filename,maximumBytes,requirePortableUids=false}){
 const exportable=events.map(event=>{
  const start=new Date(event.start);
  const end=new Date(Math.ceil(Date.parse(event.end)/1000)*1000);
  if(start.getUTCFullYear()<0||end.getUTCFullYear()>9999)throw new RequestError(422,'O horário está fora do intervalo do iCalendar.');
  return {...event,end:end.toISOString()};
 });
 const bytes=Buffer.from(eventsToIcs(exportable,{name,requirePortableUids}),'utf8');
 if(bytes.length>maximumBytes)throw new RequestError(422,'O arquivo excede o limite de exportação. Escolha um período menor.');
 response.writeHead(200,{'Content-Type':'text/calendar; charset=utf-8','Cache-Control':'no-store',
  'Content-Disposition':'attachment; filename="'+filename+'"','Content-Length':bytes.length});
 response.end(bytes);
 return true;
}
const object=value=>value&&typeof value==='object'&&!Array.isArray(value);
export function checkedObject(value){if(!object(value))throw new RequestError(400,'Preencha os campos da operação.');return value;}
const routingRequestFields = new Set(['channel', 'channelId', 'emailAccountId', 'source']);
export function routingArchiveInput(input) {
 const { traffic, ...fields } = input;
 const valid = ([key, value], allowed) => allowed.includes(key) && typeof value === 'string' && value.length <= 2000 && value.isWellFormed();
 if (Object.entries(fields).some(entry => !valid(entry, [...routingRequestFields]))
  || traffic !== undefined && (!object(traffic) || Object.entries(traffic).some(entry =>
   routingRequestFields.has(entry[0]) || !valid(entry, routingFields)))) {
  throw new RequestError(400, 'Confira os parâmetros de origem da simulação.');
 }
 return input;
}
export function tokenEquals(actual,expected){const a=Buffer.from(String(actual||'')),b=Buffer.from(String(expected||''));return a.length===b.length&&timingSafeEqual(a,b);}
export function meetingSettings(runtime,user,port){
 const base=runtime.settings().webhookBaseUrl||runtime.mailer.status().publicBaseUrl||`http://127.0.0.1:${port}`;
 return {transcription:runtime.transcriber.status(runtime.settings().transcriptionProvider||'auto'),...(hasPermission(user,'integrations.manage')&&{incomingUrl:base+'/meeting-events/'+runtime.workspaceId+'/'+runtime.operations.webhookToken(),localOnly:!base.startsWith('https://')})};
}
export function writeDownload(response,file,{inline=false}={}){
 const name=encodeURIComponent(file.name||'arquivo').replace(/['()*]/g,char=>'%'+char.charCodeAt(0).toString(16));
 const image=inline&&['image/png','image/jpeg','image/webp'].includes(file.mime);
 response.writeHead(200,{'Content-Type':image?file.mime:'application/octet-stream','Content-Length':file.bytes.length,'Content-Disposition':`${image?'inline':'attachment'}; filename*=UTF-8''${name}`});response.end(file.bytes);
}
