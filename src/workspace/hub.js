import { createWorkspaceRuntime } from './runtime.js';
import { RequestError, writeAuthorizedInboxEvent } from '../http/utils.js';

// Runtimes por empresa e acompanhamento das requisições ativas de cada sessão.
export function createWorkspaceHub({ auth, demoWriter, platformOAuthApps, port, whatsappEnabled, clearPrivateBootstrap }) {
  const runtimes=new Map();
  const workspaceRequests=new Map();
  function getRuntime(id){
    auth.getWorkspace(id);
    if(!runtimes.has(id)){
      const options={workspaceId:id,directory:auth.workspaceDirectory(id),auth};
      runtimes.set(id,demoWriter?demoWriter.attach(options):createWorkspaceRuntime({ ...options,port,whatsappEnabled,appRegistry:platformOAuthApps }));
    }
    return runtimes.get(id);
  }
  async function trackWorkspaceRequest(request, response) {
    const binding=await auth.sessionBinding(request);
    if(!binding||response.destroyed)throw new RequestError(401,'A sessão ou conta ativa foi alterada.');
    const state={active:true,binding};
    const requests=workspaceRequests.get(binding)??new Set();
    requests.add(state);
    workspaceRequests.set(binding,requests);
    response.once('close',()=>{
      state.active=false;
      requests.delete(state);
      if(!requests.size&&workspaceRequests.get(binding)===requests)workspaceRequests.delete(binding);
    });
    return state;
  }
  function closeStaleAccess(previousBinding, response, recheckOtherSessions = false) {
    const cookies = [response.getHeader('Set-Cookie') ?? []].flat();
    const changed = cookies.some(cookie => typeof cookie === 'string' && cookie.startsWith('follow_leadz_session='));
    if(changed&&previousBinding){
      for(const state of workspaceRequests.get(previousBinding)??[])state.active=false;
      workspaceRequests.delete(previousBinding);
    }
    for (const runtime of runtimes.values()) for (const stream of runtime.subscribers) {
      if (changed && previousBinding && stream.crmSessionBinding === previousBinding) stream.end();
      else if (!changed || recheckOtherSessions) void writeAuthorizedInboxEvent(stream);
    }
  }
  function onOwnerRecovered() {
    clearPrivateBootstrap();
    for (const requests of workspaceRequests.values()) for (const state of requests) state.active = false;
    workspaceRequests.clear();
    for (const runtime of runtimes.values()) for (const stream of runtime.subscribers) stream.end();
  }
  return { runtimes, getRuntime, trackWorkspaceRequest, closeStaleAccess, onOwnerRecovered };
}
