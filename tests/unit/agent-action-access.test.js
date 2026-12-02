import test from 'node:test';
import assert from 'node:assert/strict';
import { visibleAction, requireActionBindingAccess } from '../../src/ai/action-access.js';
import { enforceRoutePermissions } from '../../src/auth/route-permissions.js';

test('AI viewers receive metadata but no request configuration, even when new secret fields appear', () => {
  const action={id:'a',name:'book',title:'Agendar',fields:[],url:'https://calendar.example/api?token=secret',headers:{Authorization:'masked'},bodyTemplate:'secret',futureSecret:'credential'};
  const view=visibleAction({permissions:['ai.view']},action);
  assert.deepEqual(view,{id:'a',name:'book',title:'Agendar',fields:[]});
  assert.equal(visibleAction({permissions:['integrations.manage']},action),action);
});

test('external action binding and activation require integration permission while unrelated agent edits remain available', () => {
  const user={permissions:['ai.manage']},prior={actionIds:['a','b'],enabled:false,isDefault:false};
  for(const input of [{actionIds:['c']},{actionIds:[]},{enabled:true},{enabled:true,isDefault:true}])assert.throws(()=>requireActionBindingAccess(user,input,prior),{status:403,code:'permission_denied'});
  assert.doesNotThrow(()=>requireActionBindingAccess(user,{name:'Novo nome',responseDelaySeconds:9},prior));
  assert.doesNotThrow(()=>requireActionBindingAccess(user,{actionIds:['b','a']},prior));
  assert.doesNotThrow(()=>requireActionBindingAccess({permissions:['integrations.manage']},{enabled:true,actionIds:['c']},prior));
  assert.doesNotThrow(()=>requireActionBindingAccess(user,{enabled:true},{actionIds:[]}));
  assert.throws(()=>requireActionBindingAccess(user,{isDefault:true},{actionIds:['a'],enabled:true,isDefault:false}),{status:403});
  for(const input of [null,[],false])assert.throws(()=>requireActionBindingAccess(user,input,prior),{status:400});
});

test('action writes and previews require both management capabilities; readers cannot invoke tools by a guessed API', () => {
  const check=(permissions,path,method)=>enforceRoutePermissions({user:{permissions},path,method});
  assert.doesNotThrow(()=>check(['ai.view'],'/api/ai/actions','GET'));
  for(const permissions of [[],['ai.view'],['ai.manage'],['integrations.manage']]) {
    for(const [path,method] of [['/api/ai/actions','POST'],['/api/ai/actions/id','PATCH'],['/api/ai/actions/id/preview','POST']])assert.throws(()=>check(permissions,path,method),{status:403});
  }
  assert.doesNotThrow(()=>check(['ai.manage','integrations.manage'],'/api/ai/actions/id/preview','POST'));
});
