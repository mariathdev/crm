import test from 'node:test';
import assert from 'node:assert/strict';
import {canReadMailbox,safeMailbox,canReadCalendar,canEditCalendar,safeCalendar,canReadTask,canEditTask,visibleLinkedRecord} from '../../src/workspace/service-access.js';

test('private communication accounts and connector configuration are not granted by a role label',()=>{
 const user={id:'u',workspaceRole:'admin',permissions:['email.view','calendar.view']};
 const mail={id:'m',ownerUserId:'other',shared:false,imap:{host:'secret'},smtp:{user:'private'},email:'mail@example.com'};
 assert.equal(canReadMailbox(user,mail),false);assert.equal(canReadMailbox(user,{...mail,shared:true}),true);
 assert.equal(safeMailbox(user,mail).imap,undefined);
 const calendar={id:'c',ownerUserId:'other',shared:true,connector:{listUrl:'https://example.com/private-token',headers:{Authorization:'secret'}}};
 assert.equal(canReadCalendar(user,calendar),true);assert.equal(canEditCalendar(user,calendar),false);
 assert.deepEqual(safeCalendar(user,calendar).connector,{configured:true});
});

test('task delegation and calendar team visibility remain independent from lead data visibility',()=>{
 const user={id:'u',permissions:['tasks.view','tasks.create','calendar.view_team']},task={assigneeId:'u',ownerUserId:'other',leadId:2};
 assert.equal(canReadTask(user,task),true);assert.equal(canEditTask(user,task),true);
 assert.equal(canReadTask(user,{assigneeId:'other'}),false);
 assert.equal(canReadCalendar(user,{ownerUserId:'other',shared:false}),true);
 const runtime={crm:{get:()=>({id:2,assigned_user_id:'other'})}};
 assert.equal(visibleLinkedRecord(runtime,user,task),false);
 assert.equal(visibleLinkedRecord(runtime,user,{leadId:null}),true);
});
