import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCrm } from '../../src/crm.js';
import { createOperations } from '../../src/operations/index.js';
import { createAiActions } from '../../src/ai/actions.js';
import { allPermissions } from '../../src/auth/permissions.js';
import { buildCalendarActionConfig,createCalendarActionExecutor,ensureCalendarActions,requireNativeCalendarActionBinding } from '../../src/calendar/ai-actions.js';

const owner={id:'owner-qa',name:'Ana QA',email:'ana@example.test',active:true,permissions:allPermissions};
const now=()=>Date.parse('2026-11-17T12:00:00Z');
const args={start:'2026-11-18T14:00:00-03:00',end:'2026-11-18T14:30:00-03:00',timezone:'America/Sao_Paulo'};
function fixture(t,{operations:provided,team:providedTeam}={}){
 const directory=mkdtempSync(join(tmpdir(),'follow-native-ai-')),crm=openCrm(join(directory,'crm.sqlite'),{externalAutomations:true});
 let people=providedTeam||[owner];const team=()=>people;
 const ops=provided||createOperations({directory,workspaceId:'default',crm,team,now});
 const lead=crm.captureLead({channel:'email',address:'buyer@example.test',email:'buyer@example.test',name:'Cliente QA'});crm.assignLead(lead.id,{id:owner.id,name:owner.name});
 const calendar=provided?provided.calendar():ops.createCalendar({name:'Agenda CRM QA',timezone:'America/Sao_Paulo'},owner);
 const executor=createCalendarActionExecutor({operations:ops,crm,team,now});
 const registry=createAiActions({directory,workspaceId:'default',nativeExecutor:executor,now});
 t.after(()=>{registry.close();ops.close?.();crm.close();rmSync(directory,{recursive:true,force:true});});
 const context=turnId=>({leadId:lead.id,account:'demo',turnId,isCurrent:()=>true});
 return {registry,ops,lead,calendar,context,setPeople:value=>people=value,executor,crm};
}

test('native tools use fixed schemas, no HTTP destination and require a later explicit booking confirmation',async t=>{
 const f=fixture(t),actions=ensureCalendarActions({registry:f.registry,calendar:f.calendar,kinds:['calendar_availability','calendar_book'],actor:owner});
 assert.equal(actions.length,2);assert.equal(ensureCalendarActions({registry:f.registry,calendar:f.calendar,kinds:['calendar_availability','calendar_book'],actor:owner}).length,2);assert.equal(f.registry.list().length,2);
 const booking=actions.find(action=>action.nativeKind==='calendar_book');assert.equal(booking.url,'');assert.deepEqual(booking.headers,{});assert.equal(booking.requireConfirmation,true);
 assert.deepEqual(booking.fields.map(field=>field.name),['start','end','timezone','title','name','email']);
 await assert.rejects(f.registry.execute({actionId:booking.id,arguments:{...args,calendarId:'other'},context:f.context('1')}),{code:'invalid_action_arguments'});
 const preview=await f.registry.execute({actionId:booking.id,arguments:args,dryRun:true,context:f.context('1')});assert.equal(preview.status,'preview');assert.equal(f.ops.events({},owner).length,0);
 const first=await f.registry.execute({actionId:booking.id,arguments:args,context:f.context('1')});assert.equal(first.status,'confirmation_required');assert.equal(f.ops.events({},owner).length,0);
 const sameTurn=await f.registry.execute({actionId:booking.id,arguments:args,context:{...f.context('1'),confirmationText:'sim'}});assert.equal(sameTurn.status,'confirmation_required');
 const second=await f.registry.execute({actionId:booking.id,arguments:args,context:{...f.context('2'),confirmationText:'sim'}});assert.equal(second.status,'succeeded');assert.equal(second.data.externalConfirmed,false);assert.match(second.data.message,/agenda local/);assert.equal(f.ops.events({},owner).length,1);assert.equal(f.ops.events({},owner)[0].leadId,f.lead.id);assert.equal(f.ops.events({},owner)[0].attendees[0].email,'buyer@example.test');
 const repeated=await f.registry.execute({actionId:booking.id,arguments:args,context:{...f.context('3'),confirmationText:'sim'}});assert.equal(repeated.replayed,true);assert.equal(f.ops.events({},owner).length,1);
});

test('availability returns occupied intervals without names, attendees or contact details',async t=>{
 const f=fixture(t);await f.ops.createEvent({calendarId:f.calendar.id,title:'Segredo de outro cliente',start:args.start,end:args.end,attendees:[{name:'Outro cliente',email:'secret@example.test'}]},owner);
 const action=f.registry.create(buildCalendarActionConfig({calendar:f.calendar,kind:'availability',actor:owner})),result=await f.registry.execute({actionId:action.id,arguments:args,context:f.context('availability')});
 assert.equal(result.status,'succeeded');assert.equal(result.data.available,false);assert.deepEqual(Object.keys(result.data.conflicts[0]).sort(),['end','start']);assert.equal(JSON.stringify(result).includes('Segredo'),false);assert.equal(JSON.stringify(result).includes('secret@example.test'),false);
});

test('native binding checks all capabilities and calendar access and overwrites an untrusted owner',t=>{
 const f=fixture(t),input={nativeKind:'calendar_book',calendarId:f.calendar.id,nativeOwnerUserId:'attacker'};
 const secured=requireNativeCalendarActionBinding(owner,input,{},f.ops);assert.equal(secured.nativeOwnerUserId,owner.id);
 for(const capability of ['ai.manage','integrations.manage','calendar.manage'])assert.throws(()=>requireNativeCalendarActionBinding({...owner,permissions:owner.permissions.filter(value=>value!==capability)},input,{},f.ops),{status:403});
 assert.throws(()=>requireNativeCalendarActionBinding({...owner,id:'other',permissions:owner.permissions.filter(value=>value!=='calendar.view_team')},input,{},f.ops),{status:404});
});

test('permissions revoked during native synchronization prevent a booking after the read completes',async t=>{
 let release,syncStarted;const entered=new Promise(resolve=>syncStarted=resolve);let writes=0;
 const cal={id:'00000000-0000-4000-a000-000000000011',name:'Google QA',ownerUserId:owner.id,native:true,provider:'google',active:true,writable:true};
 const ops={calendar:()=>cal,async syncCalendar(){syncStarted();await new Promise(resolve=>release=resolve);},availability:()=>({available:true,conflicts:[]}),async createEvent(){writes++;return{};}};
 const f=fixture(t,{operations:ops}),action=buildCalendarActionConfig({calendar:cal,kind:'book',actor:owner});
 const work=f.executor({action,args,context:f.context('revoke'),idempotencyKey:'fixed'});await entered;f.setPeople([{...owner,permissions:owner.permissions.filter(value=>value!=='integrations.manage')}]);release();await assert.rejects(work,{code:'calendar_action_revoked'});assert.equal(writes,0);
});

test('an uncertain native mutation is recorded and cannot be retried automatically with another turn',async t=>{
 let writes=0;const cal={id:'00000000-0000-4000-a000-000000000012',name:'Outlook QA',ownerUserId:owner.id,native:true,provider:'microsoft',active:true,writable:true};
 const ops={calendar:()=>cal,async syncCalendar(){return{};},availability:()=>({available:true,conflicts:[]}),async createEvent(){writes++;return{id:'event-private',syncStatus:'uncertain'};}};
 const f=fixture(t,{operations:ops}),action=f.registry.create(buildCalendarActionConfig({calendar:cal,kind:'book',actor:owner}));await f.registry.execute({actionId:action.id,arguments:args,context:f.context('prepare')});
 const result=await f.registry.execute({actionId:action.id,arguments:args,context:{...f.context('confirm'),confirmationText:'sim'}});assert.equal(result.status,'uncertain');assert.equal(writes,1);
 const again=await f.registry.execute({actionId:action.id,arguments:args,context:{...f.context('later'),confirmationText:'sim'}});assert.equal(again.status,'uncertain');assert.equal(again.replayed,true);assert.equal(writes,1);
});

test('malformed dates, missing offsets, past bookings and inaccessible leads never create a calendar event',async t=>{
 const f=fixture(t),action=buildCalendarActionConfig({calendar:f.calendar,kind:'book',actor:owner});
 for(const invalid of [{...args,start:'2026-11-18T14:00:00'},{...args,start:'2026-02-30T14:00:00Z'},{...args,start:'2026-11-16T14:00:00Z',end:'2026-11-16T15:00:00Z'},{...args,timezone:'Unknown/Zone'}])await assert.rejects(f.executor({action,args:invalid,context:f.context('invalid'),idempotencyKey:'invalid'}),{status:400});
 f.setPeople([{...owner,permissions:owner.permissions.filter(value=>value!=='leads.view_all'&&value!=='leads.view_unassigned')}]);f.crm.assignLead(f.lead.id,{id:'other',name:'Other'});await assert.rejects(f.executor({action,args,context:f.context('foreign'),idempotencyKey:'foreign'}),{status:404});assert.equal(f.ops.events({},owner).length,0);
});
