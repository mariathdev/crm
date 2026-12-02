import { json } from '../http/utils.js';
import { requireNativeCalendarActionBinding, ensureCalendarActions } from '../calendar/ai-actions.js';
import { visibleAction, requireActionBindingAccess } from './action-access.js';
import { hasPermission } from '../auth/permissions.js';

// Ações, agentes e provedores de IA. Devolve true quando a rota respondeu.
export async function handleAiRoutes({ path, method, response, runtime, readWorkspaceJson, request, user, aiPlatform }) {
    if(path==='/api/ai/actions/templates'&&method==='GET'){ json(response,200,{templates:runtime.aiActions.templates()}); return true; }
    if(path==='/api/ai/calendar-actions'&&method==='POST'){
      const input=await readWorkspaceJson(request,16*1024),kinds=input.kind==='both'?['calendar_availability','calendar_book']:[input.kind||'calendar_availability'];
      const calendar=runtime.operations.calendar(input.calendarId);
      for(const kind of kinds)requireNativeCalendarActionBinding(user,{nativeKind:kind,calendarId:calendar.id},{},runtime.operations);
      json(response,201,{actions:ensureCalendarActions({registry:runtime.aiActions,calendar,kinds,actor:user,name:input.name,title:input.title})}); return true;
    }
    if(path==='/api/ai/actions'){
      if(method==='GET'){ json(response,200,{actions:runtime.aiActions.list().map(action=>visibleAction(user,action)),canManage:hasPermission(user,'ai.manage')&&hasPermission(user,'integrations.manage')}); return true; }
      if(method==='POST'){const input=requireNativeCalendarActionBinding(user,await readWorkspaceJson(request,128*1024),{},runtime.operations);json(response,201,{action:visibleAction(user,runtime.aiActions.create(input))}); return true;}
    }
    const aiActionMatch=/^\/api\/ai\/actions\/([a-f0-9-]{36})(?:\/(preview))?$/.exec(path);
    if(aiActionMatch){const id=aiActionMatch[1];
      if(!aiActionMatch[2]&&method==='GET'){ json(response,200,{action:visibleAction(user,runtime.aiActions.get(id))}); return true; }
      if(!aiActionMatch[2]&&['PUT','PATCH'].includes(method)){const previous=runtime.aiActions.get(id),input=requireNativeCalendarActionBinding(user,await readWorkspaceJson(request,128*1024),previous,runtime.operations);json(response,200,{action:visibleAction(user,runtime.aiActions.update(id,input))}); return true;}
      if(!aiActionMatch[2]&&method==='DELETE'){
        runtime.aiActions.get(id);
        const retained=new Set(runtime.aiActions.list().map(action=>action.id).filter(value=>value!==id));
        for(const agent of aiPlatform.listAgents())if(agent.actionIds?.includes(id))aiPlatform.updateAgent(agent.id,{actionIds:agent.actionIds.filter(value=>retained.has(value))});
        json(response,200,runtime.aiActions.remove(id)); return true;
      }
      if(aiActionMatch[2]==='preview'&&method==='POST'){const input=await readWorkspaceJson(request,64*1024);json(response,200,await runtime.aiActions.preview(id,input.arguments??input,{leadId:0,account:'preview',channelId:'preview',turnId:'preview',lead:{id:0,name:'Contato de teste',address:'simulacao'},isCurrent:()=>true})); return true;}
    }
    if(path.startsWith('/api/ai/')){
      let aiReadJson=readWorkspaceJson;
      const agentWrite=/^\/api\/ai\/agents(?:\/([a-f0-9-]{36}))?$/.exec(path);
      if(agentWrite&&['POST','PUT','PATCH'].includes(method)){
        const input=await readWorkspaceJson(request,128*1024);
        const previous=agentWrite[1]?aiPlatform.getAgent(agentWrite[1]):{};
        requireActionBindingAccess(user,input,previous);
        const before=previous.actionIds||[],after=input.actionIds??before,changed=Array.isArray(after)&&JSON.stringify([...new Set(after)].sort())!==JSON.stringify([...new Set(before)].sort());
        const activating=(input.enabled===true&&!previous.enabled)||(input.isDefault===true&&!previous.isDefault&&(input.enabled??previous.enabled));
        if((changed||activating)&&Array.isArray(after))for(const id of after){const action=runtime.aiActions.get(id);if(action.nativeKind)requireNativeCalendarActionBinding(user,action,action,runtime.operations);}
        aiReadJson=async()=>input;
      }
      if(await aiPlatform.handleRoute({path,method,request,response,readJson:aiReadJson,json,ownerId:user.id})){ return true; }
    }
  return false;
}
