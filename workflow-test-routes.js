import { RequestError,json,readJson as readRequestJson } from './server-utils.js';
import { requireCapability,serviceActor } from './workspace-service-access.js';

export async function handleWorkflowTestRoutes({runtime,user,path,method,request,response,readJson=readRequestJson}){
 if(!/^\/api\/workflow-test-sessions(?:\/|$)/.test(path))return false;
 requireCapability(user,'automations.manage');
 const service=runtime.workflowTests,actor=serviceActor(user);
 const read=async()=>{const value=await readJson(request,512*1024);if(!value||typeof value!=='object'||Array.isArray(value))throw new RequestError(400,'Preencha uma sessão de teste válida.');return value;};
 const respond=(session,status=200)=>{json(response,status,{session});return true;};
 if(path==='/api/workflow-test-sessions'&&method==='POST'){
  const input=await read(),flow=input.flowId?runtime.workflows.get(input.flowId):null,graph=input.graph||flow?.graph;
  if(input.mode!=='scripted'&&graph?.nodes?.some(node=>node.type==='ai'))requireCapability(user,'ai.manage');
  return respond(await service.create(input,actor),201);
 }
 const match=/^\/api\/workflow-test-sessions\/([a-f0-9-]{36})(?:\/(messages|advance))?$/.exec(path);
 if(match){const id=match[1],current=await service.get(id,actor);
  if(current.mode==='real'&&current.hasAi)requireCapability(user,'ai.manage');
  if(!match[2]&&method==='GET')return respond(current);
  if(!match[2]&&method==='DELETE'){await service.remove(id,actor);json(response,200,{removed:true});return true;}
  if(match[2]==='messages'&&method==='POST')return respond(await service.send(id,await read(),actor));
  if(match[2]==='advance'&&method==='POST')return respond(await service.advance(id,await read(),actor));
 }
 throw new RequestError(404,'Sessão de teste indisponível para este acesso.');
}
