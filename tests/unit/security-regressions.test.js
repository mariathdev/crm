import test from 'node:test';
import assert from 'node:assert/strict';
import {openCrm} from '../../src/crm.js';
import {createAnalytics} from '../../src/analytics.js';
import {eventsToIcs,parseIcs} from '../../src/calendar/connectors.js';
import {applySecurityHeaders} from '../../src/http/headers.js';
import {createAuth} from '../../src/auth/index.js';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';

test('CSV export treats externally supplied control-prefixed, whitespace-prefixed and fullwidth formulas as text',()=>{
 const crm=openCrm(':memory:',{externalAutomations:true});
 const names=['=1+2','+SUM(1,2)','-1+2','@SUM(1,2)','\t=1+2','\r=1+2','\n=1+2','  =1+2','\u0000\t=1+2','\u200b=1+2','＝1+2','＋1+2','－1+2','＠SUM(1,2)','=1+2";=1+2'];
 try{
  for(const[index,name]of names.entries())crm.receive({channel:'whatsapp',address:`551199990${String(index).padStart(4,'0')}@s.whatsapp.net`,name,body:'Olá',externalId:'csv-'+index,direction:'in',live:true,createdAt:'2026-11-17T12:00:00Z'});
  crm.receive({channel:'whatsapp',address:'5511888899999@s.whatsapp.net',name:'Nome comum, com "aspas"',body:'Olá',externalId:'normal',direction:'in',live:true,createdAt:'2026-11-17T12:00:00Z'});
  const csv=createAnalytics({crm}).exportCsv({from:'2026-11-17',to:'2026-11-17'});
  for(const name of names)assert.ok(csv.includes('"\''+name.replaceAll('"','""')+'"'),'Formula must be prefixed before CSV quoting');
  assert.ok(csv.includes('"Nome comum, com ""aspas"""'));assert.equal(crm.leads().find(lead=>lead.name==='\t=1+2').name,'\t=1+2','The protective prefix belongs to export, not stored customer data');
 }finally{crm.close();}
});

test('iCalendar export cannot turn bare CR, CRLF or LF from customer text into new properties',()=>{
 const event={id:'meeting',icsUid:'original\rUID:injected',title:'Reunião\rATTENDEE:mailto:injected@example.test',description:'Linha um\r\nEND:VEVENT\nBEGIN:VEVENT',location:'Sala\rLOCATION:injetada',meetingUrl:'https://example.com/room\rATTENDEE:mailto:injected@example.test',start:'2026-11-17T12:00:00Z',end:'2026-11-17T13:00:00Z',attendees:[{name:'Cliente\rATTENDEE:injetado',email:'client@example.test'},{name:'Não incluir',email:'bad@example.test\rATTENDEE:mailto:other@example.test'}]};
 const ics=eventsToIcs([event]),unfolded=ics.replace(/\r\n[ \t]/g,'');
 assert.equal((unfolded.match(/^BEGIN:VEVENT$/gm)||[]).length,1);assert.equal((unfolded.match(/^ATTENDEE/gm)||[]).length,1);assert.equal(unfolded.includes('\rATTENDEE'),false);assert.equal(unfolded.includes('URL:'),false);
 const parsed=parseIcs(ics);assert.equal(parsed.events.length,1);assert.equal(parsed.events[0].title,event.title.replaceAll('\r','\n'));assert.equal(parsed.events[0].attendees.length,1);assert.equal(parsed.events[0].attendees[0].name,'Cliente\nATTENDEE:injetado');
});

test('iCalendar quoted attendee parameters round-trip semicolons, colons, quotes, carets and Unicode',()=>{
 const name='José: Comercial; "Equipe A", ^ vendas\nBrasil',event={id:'meeting',title:'Planejamento',start:'2026-11-17T12:00:00Z',end:'2026-11-17T13:00:00Z',attendees:[{name,email:'jose@example.test'}]};
 const ics=eventsToIcs([event]),parsed=parseIcs(ics);assert.equal(parsed.events.length,1);assert.deepEqual(parsed.events[0].attendees,[{name,email:'jose@example.test'}]);
 const imported=parseIcs('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:quoted-zone\r\nSUMMARY:Meeting\r\nDTSTART;TZID="America/Sao_Paulo":20261117T090000\r\nDTEND;TZID="America/Sao_Paulo":20261117T100000\r\nEND:VEVENT\r\nEND:VCALENDAR');assert.equal(imported.events[0].start,'2026-11-17T12:00:00.000Z');
});

test('browser headers prohibit embedded execution and cross-origin forms while retaining authorized meeting capture',()=>{
 const headers={},response={setHeader:(name,value)=>{headers[name]=value;}};applySecurityHeaders(response);
 assert.match(headers['Content-Security-Policy'],/object-src 'none'/);assert.match(headers['Content-Security-Policy'],/form-action 'self'/);assert.match(headers['Content-Security-Policy'],/frame-ancestors 'none'/);assert.match(headers['Content-Security-Policy'],/script-src 'self'/);assert.equal(headers['X-Frame-Options'],'DENY');assert.equal(headers['X-Content-Type-Options'],'nosniff');assert.equal(headers['Cross-Origin-Opener-Policy'],'same-origin-allow-popups');assert.match(headers['Permissions-Policy'],/microphone=\(self\)/);assert.match(headers['Permissions-Policy'],/display-capture=\(self\)/);assert.equal(headers['Strict-Transport-Security'],undefined);
 applySecurityHeaders(response,{trustedHttps:'true'});assert.equal(headers['Strict-Transport-Security'],undefined,'Unvalidated truthy strings do not enable HSTS');applySecurityHeaders(response,{trustedHttps:true});assert.equal(headers['Strict-Transport-Security'],'max-age=15552000');
});

function privateAuth(options={}){
 const directory=mkdtempSync(join(tmpdir(),'follow-security-auth-')),email='proprietario@example.test',auth=createAuth({directory,ownerEmail:email,...options}),password=randomBytes(24).toString('base64url');
 const request=(headers={},peer='127.0.0.1')=>({headers,socket:{remoteAddress:peer}}),token=new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
 const setup=auth.setup({email,password,token},request());
 return{auth,password,email,request,ownerRequest:request({cookie:setup.cookies.map(value=>value.split(';')[0]).join('; ')}),close(){auth.close();rmSync(directory,{recursive:true,force:true});}};
}

test('login throttling isolates employee identities behind a shared proxy and ignores spoofed forwarded IP headers',()=>{
 const f=privateAuth({maxAttempts:2});
 try{
  f.auth.createTeamMember({name:'Bob',email:'bob@example.test',password:f.password,jobRole:'atendente',permissions:['leads.view']},f.ownerRequest);
  for(let i=0;i<3;i++)assert.throws(()=>f.auth.login({email:'unknown'+i+'@example.test',password:'wrong'},f.request()),{status:401});
  assert.equal(f.auth.login({email:'bob@example.test',password:f.password},f.request()).user.email,'bob@example.test');
  for(const candidate of [f.email.toUpperCase(),' '+f.email+' '])assert.throws(()=>f.auth.login({email:candidate,password:'wrong'},f.request()),{status:401});
  assert.throws(()=>f.auth.login({email:f.email,password:f.password},f.request({'x-forwarded-for':'203.0.113.4','x-real-ip':'203.0.113.5'})),{status:429});
  assert.equal(f.auth.login({email:'bob@example.test',password:f.password},f.request()).user.email,'bob@example.test');
  assert.equal(f.auth.login({email:f.email,password:f.password},f.request({},'127.0.0.2')).user.email,f.email);
 }finally{f.close();}
});

test('rotating unknown identities still reaches a high aggregate peer limit and the window expires',()=>{
 let now=1000;const f=privateAuth({maxAttempts:1,clock:()=>now,attemptWindow:5000});
 try{
  for(let i=0;i<50;i++)assert.throws(()=>f.auth.login({email:'rotating'+i+'@example.test',password:'wrong'},f.request()),{status:401});
  assert.throws(()=>f.auth.login({email:'another@example.test',password:'wrong'},f.request({'x-forwarded-for':'198.51.100.4'})),{status:429});
  now+=5001;assert.equal(f.auth.login({email:f.email,password:f.password},f.request()).user.email,f.email);
 }finally{f.close();}
});
