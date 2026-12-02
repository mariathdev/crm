import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCrm } from '../../src/crm.js';
import { createOperations } from '../../src/operations/index.js';
import { createMeetingTranscriber } from '../../src/meetings/transcriber.js';
import { allPermissions } from '../../src/auth/permissions.js';

function wav(){const bytes=Buffer.alloc(52);bytes.write('RIFF');bytes.writeUInt32LE(44,4);bytes.write('WAVE',8);bytes.write('fmt ',12);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(16000,24);bytes.writeUInt32LE(32000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(8,40);return bytes.toString('base64');}
async function fixture(t,{provider='openai',configured=true,fetcher}={}){
 const directory=mkdtempSync(join(tmpdir(),'crm-transcriber-')),crm=openCrm(join(directory,'inbox.sqlite'));
 const alice={id:'alice',name:'Alice',permissions:allPermissions},bob={id:'bob',name:'Bob',permissions:['calendar.view','meetings.transcribe']};
 const operations=createOperations({directory,workspaceId:'default',crm,team:()=>[alice,bob]});
 const calendar=operations.createCalendar({name:'Equipe',shared:true},alice);
 const event=await operations.createEvent({calendarId:calendar.id,title:'Conversa comercial',start:'2026-11-20T13:00:00-03:00',end:'2026-11-20T14:00:00-03:00',timezone:'America/Sao_Paulo',meetingUrl:'https://meet.example.com/sala'},alice);
 const calls=[];const platform={providers:()=>[{id:provider,configured,name:provider}],key:()=>configured?'fake-provider-token':null};
 const transcriber=createMeetingTranscriber({directory,platform,operations,fetcher:async(...args)=>{calls.push(args);return fetcher?fetcher(...args):{ok:true,json:async()=>({text:'Vamos enviar a proposta na sexta-feira.'})};}});
 t.after(()=>{transcriber.close();operations.close();crm.close();rmSync(directory,{recursive:true,force:true});});
 return{directory,crm,operations,event,alice,bob,transcriber,calls};
}

test('real audio transcription archives the result in its meeting and replays duplicate upload without another provider charge',async t=>{
 const f=await fixture(t),input={data:wav(),mime:'audio/wav',name:'trecho.wav'};
 const first=await f.transcriber.transcribe(f.event.id,input,f.alice);
 assert.equal(first.transcript.status,'complete');assert.match(first.transcript.text,/proposta/);assert.equal(f.calls.length,1);
 assert.equal(f.calls[0][0],'https://api.openai.com/v1/audio/transcriptions');assert.ok(f.calls[0][1].body instanceof FormData);
 const replay=await f.transcriber.transcribe(f.event.id,input,f.alice);assert.equal(replay.replayed,true);assert.equal(replay.transcript.id,first.transcript.id);assert.equal(f.calls.length,1);
});

test('shared calendar access does not allow editing another person recording session',async t=>{
 const f=await fixture(t),session=f.operations.beginTranscriptSession(f.event.id,f.alice);
 await assert.rejects(f.transcriber.transcribe(f.event.id,{data:wav(),sessionId:session.id,sequence:0},f.bob),{status:404});
 assert.equal(f.calls.length,0);
});

test('quota failures require an explicit retry and never silently charge a second request',async t=>{
 let failing=true;const f=await fixture(t,{fetcher:async()=>failing?{ok:false,status:429}:{ok:true,json:async()=>({text:'Confirmado com a equipe.'})}}),session=f.operations.beginTranscriptSession(f.event.id,f.alice),input={data:wav(),sessionId:session.id,sequence:0};
 await assert.rejects(f.transcriber.transcribe(f.event.id,input,f.alice),{status:429,code:'transcription_quota'});
 await assert.rejects(f.transcriber.transcribe(f.event.id,input,f.alice),{status:409,code:'transcription_retry_required'});assert.equal(f.calls.length,1);
 failing=false;const result=await f.transcriber.transcribe(f.event.id,{...input,retry:true,final:true},f.alice);assert.match(result.transcript.text,/Confirmado/);assert.equal(result.transcript.status,'complete');assert.equal(f.calls.length,2);
});

test('missing provider and malformed audio do not create a fictional recording or make a request',async t=>{
 const f=await fixture(t,{configured:false});await assert.rejects(f.transcriber.transcribe(f.event.id,{data:wav()},f.alice),{status:409});
 assert.equal(f.operations.listTranscripts({eventId:f.event.id}).length,0);assert.equal(f.calls.length,0);
 const good=await fixture(t);await assert.rejects(good.transcriber.transcribe(good.event.id,{data:Buffer.from('not audio').toString('base64')},good.alice),{status:415});assert.equal(good.calls.length,0);
});

test('Gemini reads audio and ignores thinking parts while meeting transcript chunks remain ordered',async t=>{
 const f=await fixture(t,{provider:'gemini',fetcher:async()=>({ok:true,json:async()=>({candidates:[{content:{parts:[{thought:true,text:'internal'},{text:'{"text":"O cliente pediu uma demonstração."}'}]}}]})})});
 const session=f.operations.beginTranscriptSession(f.event.id,f.alice),result=await f.transcriber.transcribe(f.event.id,{data:wav(),sessionId:session.id,sequence:2,final:true},f.alice);
 assert.match(result.transcript.text,/demonstração/);assert.equal(result.transcript.text.includes('internal'),false);assert.equal(result.transcript.chunks[0].sequence,2);
 const payload=JSON.parse(f.calls[0][1].body);assert.equal(payload.contents[0].parts[0].inlineData.mimeType,'audio/wav');assert.equal(payload.generationConfig.responseMimeType,'application/json');
});
