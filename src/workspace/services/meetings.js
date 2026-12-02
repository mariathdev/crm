import { RequestError } from '../../http/utils.js';
import { randomUUID } from 'node:crypto';
import { hasPermission } from '../../auth/permissions.js';
import { enforceRoutePermissions } from '../../auth/route-permissions.js';
import { uuid, match, unavailable, meetingSettings } from './shared.js';

// Reuniões: configuração, token de webhook, sessões de transcrição e arquivo de transcrições.
export async function handleMeetingServices({ path, method, respond, runtime, user, port, read, ops, event, actor, query, currentMember, request, params, lead, linked }) {
  let found;
if(path==='/api/meeting-settings'){
  if(method==='GET'){ return {value:respond(meetingSettings(runtime,user,port))}; }
  if(method==='PUT'){const input=await read();if(!['auto','openai','gemini'].includes(input.transcriptionProvider))throw new RequestError(400,'Escolha OpenAI, Gemini ou automático.');runtime.updateSettings({transcriptionProvider:input.transcriptionProvider});return {value:respond(meetingSettings(runtime,user,port))};}
 }
 if(path==='/api/meeting-settings/rotate'&&method==='POST'){ops.rotateWebhookToken();return {value:respond(meetingSettings(runtime,user,port))};}
 found=match(path,'/api/meetings/'+uuid+'/(sessions|transcribe|transcripts)');
 if(found&&method==='POST'){
  const value=event(found[1]),input=await read(found[2]==='transcribe'?16*1024*1024:256*1024);
  if(found[2]==='sessions'){ return {value:respond({transcript:ops.beginTranscriptSession(value.id,actor,input)},201)}; }
  if(found[2]==='transcripts'){
   const session=ops.beginTranscriptSession(value.id,actor,{title:input.title||'Registro da reunião',requestId:input.requestId||randomUUID(),provider:input.provider||'manual'});ops.addTranscriptChunk(session.id,{sequence:0,text:input.text,provider:input.provider||'manual'});return {value:respond({transcript:ops.finishTranscriptSession(session.id,{status:'complete'})},201)};
  }
  if(input.sessionId){const session=ops.transcriptSession(input.sessionId);if(session.eventId!==value.id||session.createdBy!==user.id&&!hasPermission(user,'calendar.view_team'))unavailable();}
  return {value:respond(await runtime.transcriber.transcribe(value.id,input,actor,runtime.settings().transcriptionProvider||'auto'),201)};
 }
 const meetingArchiveRoute=match(path,'/api/transcripts(?:/([^/]{1,12288}))?');
 if(runtime.readMeetingArchive&&meetingArchiveRoute&&method==='GET'){
  let id;
  if(meetingArchiveRoute[1]){
   try{id=decodeURIComponent(meetingArchiveRoute[1]);}catch{throw new RequestError(400,'Informe uma transcrição válida.');}
  }
  const version=runtime.leadAccessVersion();
  const input=id?{id,after:query.after}:{eventId:query.eventId,leadId:query.leadId};
  const transcripts=await runtime.readMeetingArchive(input,async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  runtime.assertLeadAccessVersion(version);
  if(!id){ return {value:respond({transcripts,archiveOnly:true})}; }
  if(!transcripts.length)unavailable();
  return {value:respond({transcript:transcripts[0],archiveOnly:true})};
 }
 if(path==='/api/transcripts'&&method==='GET'){if(query.leadId)lead(query.leadId);if(query.eventId)event(query.eventId);return {value:respond({transcripts:ops.listTranscripts(query).filter(value=>{try{event(value.eventId);return linked(value);}catch{return false;}})})};}
 found=match(path,'/api/transcripts/'+uuid+'(?:/(finish))?');
 if(found){const value=ops.transcript(found[1]);event(value.eventId);if(!linked(value))unavailable();if(!found[2]&&method==='GET'){ return {value:respond({transcript:value})}; }if(found[2]==='finish'&&method==='POST'){if(value.createdBy!==user.id&&!hasPermission(user,'calendar.view_team'))unavailable();const input=await read();return {value:respond({transcript:ops.finishTranscriptSession(value.id,{status:input.status==='failed'?'failed':'complete'})})};}}
}
