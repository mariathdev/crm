import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeCalendarConnector,safeCalendarConnector,callCalendarConnector,requestCalendarConnector,eventsToIcs,parseIcs} from '../../src/calendar/connectors.js';

test('calendar endpoints reject private/nonHTTPS destinations and secrets cannot be cleared by a masked form',()=>{
 for(const listUrl of ['http://example.com/api','https://localhost/calendar','https://127.0.0.1/api','https://user:password@example.com/calendar','https://calendar.example.com:8080/list'])assert.throws(()=>normalizeCalendarConnector({listUrl}),{status:400});
 const original=normalizeCalendarConnector({listUrl:'https://calendar.example.com/list',headers:{Authorization:'Bearer secret'}}),safe=safeCalendarConnector(original);
 assert.equal(safe.headers.Authorization,'••••••••');assert.equal(normalizeCalendarConnector({headers:{Authorization:''}},original).headers.Authorization,'Bearer secret');assert.equal(normalizeCalendarConnector({headers:safe.headers},original).headers.Authorization,'Bearer secret');assert.deepEqual(normalizeCalendarConnector({removeHeaders:['authorization']},original).headers,{});
 for(const name of ['Host','Cookie','Idempotency-Key','constructor'])assert.throws(()=>normalizeCalendarConnector({headers:{[name]:'value'}},original),{status:400});
});

test('real calendar transport validates every DNS address before attempting a socket',async()=>{
 for(const records of [[{address:'127.0.0.1',family:4}],[{address:'93.184.216.34',family:4},{address:'169.254.169.254',family:4}],[]])await assert.rejects(()=>requestCalendarConnector('https://calendar.example.com/list',{}, {resolver:async()=>records}),{status:400,code:'calendar_invalid_destination'});
});

test('connector operations use real JSON business confirmation and never mistake a queued job for an event',async()=>{
 const config=normalizeCalendarConnector({listUrl:'https://calendar.example.com/list',createUrl:'https://calendar.example.com/create',cancelUrl:'https://calendar.example.com/cancel',headers:{Authorization:'Bearer protected'}});let call;
 const read=await callCalendarConnector(config,'list',{from:'2030-01-01T00:00:00Z',to:'2030-02-01T00:00:00Z'}, {transport:async(url,options)=>{call={url,options};return{ok:true,status:200,data:{events:[{id:'x'}]}};}});
 assert.equal(read.events.length,1);assert.equal(new URL(call.url).searchParams.get('from'),'2030-01-01T00:00:00Z');assert.equal(call.options.method,'GET');
 const created=await callCalendarConnector(config,'create',{event:{title:'Meeting'}},{idempotencyKey:'op-1',transport:async(url,options)=>{call={url,options};return{ok:true,status:201,data:{success:true,event:{id:'created-1'}}};}});assert.equal(created.externalId,'created-1');assert.equal(call.options.headers['Idempotency-Key'],'op-1');assert.equal(JSON.parse(call.options.body).operation,'create');
 for(const response of [{ok:true,status:202,data:{success:true,event:{id:'job'}}},{ok:true,status:200,data:{id:'not-confirmed'}},{ok:false,status:500,data:{error:'unknown'}}])await assert.rejects(()=>callCalendarConnector(config,'create',{}, {transport:async()=>response}),{code:'calendar_uncertain'});
 await assert.rejects(()=>callCalendarConnector(config,'create',{}, {transport:async()=>({ok:true,status:200,data:{success:false}})}),{code:'calendar_rejected'});
 await assert.rejects(()=>callCalendarConnector(config,'update',{}, {transport:async()=>{throw new Error('must not run');}}),{code:'calendar_operation_unavailable'});
});

test('iCalendar export preserves imported UIDs and folds UTF8 text without data corruption',()=>{
 const event={id:'local-id',icsUid:'original@provider.example',title:'Reunião de planejamento e inteligência '.repeat(4),description:'Primeira linha\nSegunda, com ponto e vírgula; e barra\\',start:'2030-01-01T15:00:00Z',end:'2030-01-01T16:00:00Z',status:'scheduled',attendees:[{name:'José',email:'jose@example.com'}]};
 const content=eventsToIcs([event],{now:()=>Date.parse('2030-01-01T00:00:00Z')});for(const line of content.split('\r\n'))assert.ok(Buffer.byteLength(line)<=75);const parsed=parseIcs(content);assert.equal(parsed.events[0].title,event.title);assert.equal(parsed.events[0].description,event.description);assert.equal(parsed.events[0].icsUid,event.icsUid);assert.equal(parseIcs(eventsToIcs(parsed.events)).events[0].icsUid,event.icsUid);
});

test('iCalendar preserves tentative status, literal backslashes and UTC years before 0100',()=>{
 const event={icsUid:'path\\name@example.test',title:'Tarefa C:\\notes',
  description:'Linha literal\\n e quebra\nreal',status:'tentative',start:'0005-01-02T03:04:05.000Z',end:'0005-01-02T03:04:06.000Z'};
 const {events,errors}=parseIcs(eventsToIcs([event]));
 assert.deepEqual(errors,[]);
 assert.deepEqual(events,[{attendees:[],timezone:'America/Sao_Paulo',...event}]);
});

test('strict period export refuses a stored UID colliding with a generated UID',()=>{
 const base={start:'2027-01-01T00:00:00.000Z',end:'2027-01-01T01:00:00.000Z'};
 const events=[{...base,id:'native',title:'Primeiro'},{...base,icsUid:'native@followleadz-crm',title:'Segundo'}];
 assert.throws(()=>eventsToIcs(events,{requirePortableUids:true}),{status:409,code:'duplicate_ics_uid'});
 assert.throws(()=>eventsToIcs([{...base,title:'UID longo',icsUid:'a'.repeat(301)}],{requirePortableUids:true}),
  {status:422,code:'invalid_ics_uid'});
 assert.equal(parseIcs(eventsToIcs(events)).events.length,2);
});

test('strict import rejects truncated, nested and ambiguous components before opening a partial batch',()=>{
 const base={start:'2027-01-01T00:00:00.000Z',end:'2027-01-01T01:00:00.000Z',title:'Compromisso',icsUid:'one@example.test'};
 const content=eventsToIcs([base]);
 for(const invalid of [
  content.replace('END:VCALENDAR','BEGIN:VEVENT'),
  content.replace('END:VEVENT','BEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VEVENT'),
  content.replace('END:VEVENT','BEGIN:VALARM\r\nDESCRIPTION:Alarme\r\nEND:VALARM\r\nEND:VEVENT'),
  content.replace('BEGIN:VEVENT','BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT'),
  content.replace('END:VEVENT','RDATE:20270102T000000Z\r\nEND:VEVENT'),
  content.replace('END:VEVENT','ATTENDEE:mailto:incorreto\r\nEND:VEVENT'),
  content.replace('SUMMARY:Compromisso','SUMMARY:'+'x'.repeat(201)),
  content.replace('STATUS:CONFIRMED','STATUS:UNKNOWN'),
  content.replace('STATUS:CONFIRMED','STATUS:CONFIRMED\r\nSTATUS:CANCELLED'),
  content.replace('DTSTART:20270101T000000Z','DTSTART:20270101T000000Z\r\nDTSTART:20270101T000001Z')
 ]) assert.throws(()=>parseIcs(invalid,{strict:true}),{status:422});
 assert.equal(parseIcs(content.replaceAll('BEGIN:','begin:').replaceAll('END:','end:'),{strict:true}).events.length,1);
});

test('iCalendar rejects normalized invalid dates and nonexistent DST times with one clear skipped event',()=>{
 const wrapper=value=>'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:bad\r\nSUMMARY:Invalid\r\n'+value+'\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';
 const invalid=parseIcs(wrapper('DTSTART:20300231T120000Z\r\nDTEND:20300303T130000Z'));assert.equal(invalid.events.length,0);assert.equal(invalid.skipped,1);assert.match(invalid.errors[0],/inválida/);
 const dst=parseIcs(wrapper('DTSTART;TZID=America/New_York:20300310T023000\r\nDTEND;TZID=America/New_York:20300310T043000'));assert.equal(dst.events.length,0);assert.equal(dst.skipped,1);
 const allDay=parseIcs(wrapper('DTSTART;VALUE=DATE:20300110\r\nDTEND;VALUE=DATE:20300111'));assert.equal(allDay.events[0].start,'2030-01-10T03:00:00.000Z');assert.equal(allDay.events[0].end,'2030-01-11T03:00:00.000Z');
});

test('calendar origin changes require every retained protected header to be re-entered',()=>{
 const previous=normalizeCalendarConnector({listUrl:'https://calendar.example.com/list',createUrl:'https://calendar.example.com/create',updateUrl:'https://calendar.example.com/update',cancelUrl:'https://calendar.example.com/cancel',headers:{Authorization:'Bearer protected','X-Calendar-Token':'calendar-private-key','Content-Type':'application/json'}});
 for(const endpoint of ['listUrl','createUrl','updateUrl','cancelUrl'])for(const headers of [undefined,{Authorization:''},{Authorization:'••••••••','X-Calendar-Token':'••••••••'},{Authorization:'Bearer entered-again'}])assert.throws(()=>normalizeCalendarConnector({[endpoint]:'https://new-calendar.example.com/'+endpoint,...(headers&&{headers})},previous),{status:400,code:'calendar_credential_required'});
 const changed=normalizeCalendarConnector({createUrl:'https://new-calendar.example.com/create',headers:{authorization:'Bearer entered-again','x-calendar-token':'entered-token'}},previous);assert.equal(changed.headers.authorization,'Bearer entered-again');assert.equal(changed.headers['x-calendar-token'],'entered-token');assert.equal(changed.headers['Content-Type'],'application/json');assert.equal(previous.headers.Authorization,'Bearer protected');
});

test('calendar same-origin paths and explicit header removal preserve legitimate updates',()=>{
 const previous=normalizeCalendarConnector({listUrl:'https://calendar.example.com/list',headers:{Authorization:'Bearer protected','Content-Type':'application/json'}});
 const moved=normalizeCalendarConnector({listUrl:'https://calendar.example.com/v2/list',createUrl:'https://calendar.example.com/create',headers:{Authorization:''}},previous);assert.equal(moved.headers.Authorization,'Bearer protected');
 const removed=normalizeCalendarConnector({listUrl:'https://new-calendar.example.com/list',removeHeaders:['authorization']},previous);assert.deepEqual(removed.headers,{'Content-Type':'application/json'});
 const cleared=normalizeCalendarConnector({listUrl:'https://new-calendar.example.com/list',clearHeaders:true},previous);assert.deepEqual(cleared.headers,{});
 assert.throws(()=>normalizeCalendarConnector({createUrl:'https://foreign-calendar.example.com/create'},previous),{code:'calendar_credential_required'});
});

test('custom masked headers remain protected even when their names do not identify credentials',()=>{
 const previous=normalizeCalendarConnector({listUrl:'https://calendar.example.com/list',headers:{'X-Tenant-Context':'private-tenant-key'}});assert.throws(()=>normalizeCalendarConnector({listUrl:'https://foreign-calendar.example.com/list'},previous),{code:'calendar_credential_required'});assert.equal(normalizeCalendarConnector({listUrl:'https://foreign-calendar.example.com/list',headers:{'x-tenant-context':'new-explicit-value'}},previous).headers['x-tenant-context'],'new-explicit-value');
});

test('legacy protected headers without a known origin are not silently trusted for a newly configured endpoint',()=>{
 const legacy={headers:{Authorization:'Bearer unbound-secret'}};assert.throws(()=>normalizeCalendarConnector({listUrl:'https://calendar.example.com/list'},legacy),{status:400,code:'calendar_credential_required'});assert.equal(normalizeCalendarConnector({listUrl:'https://calendar.example.com/list',headers:{Authorization:'Bearer explicit-value'}},legacy).headers.Authorization,'Bearer explicit-value');
});
