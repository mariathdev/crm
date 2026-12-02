import { hasPermission } from '../auth/permissions.js';
import { requireCapability,serviceActor } from '../workspace/service-access.js';
import { RequestError,json,readJson as readRequestJson } from '../http/utils.js';

const providers=new Set(['google','microsoft','meta']);
const capabilities={email:'email.manage',calendar:'calendar.manage',ads:'ads.manage',actions:'ai.manage'};
const deny=()=>{throw new RequestError(403,'Seu acesso não permite configurar esta integração.');};
const checkedServices=input=>{const list=input.services??(input.service?[input.service]:[]);if(!Array.isArray(list)||!list.length||list.length>4||list.some(value=>!Object.hasOwn(capabilities,value)))throw new RequestError(400,'Escolha e-mail, agenda, tráfego ou ações de IA.');return [...new Set(list)];};
export function requireIntegrationServices(user,services){requireCapability(user,'integrations.manage');for(const service of services)requireCapability(user,capabilities[service]);}

/** OAuth codes/tokens never leave the server; callbacks finish in a first-party document. */
export async function handleIntegrationOAuthRoutes({runtime,user,path,method,params,request,response,sessionId,readJson=readRequestJson}){
 if(!/^\/api\/integration-oauth(?:\/|$)/.test(path))return false;
 const service=runtime.integrationOAuth,actor=serviceActor(user),query=Object.fromEntries(params);
 const respond=(value,status=200)=>{json(response,status,value);return true;};
 const read=async()=>{const value=await readJson(request,64*1024);if(!value||typeof value!=='object'||Array.isArray(value))throw new RequestError(400,'Preencha os campos da conexão.');return value;};
 const platformAdmin=runtime.platformAppsCentralized?runtime.canManagePlatformApps(user):hasPermission(user,'integrations.manage')&&hasPermission(user,'settings.manage');
 const ownAccount=id=>service.account(id,actor);
 if(path==='/api/integration-oauth'&&method==='GET')return respond({providers:await service.providers(actor),accounts:await service.accounts(actor),canManageApps:platformAdmin,centralized:runtime.platformAppsCentralized===true});
 const app=/^\/api\/integration-oauth\/apps\/([a-z]+)$/.exec(path);
 if(app&&providers.has(app[1])){if(!platformAdmin)deny();requireCapability(user,'integrations.manage');requireCapability(user,'settings.manage');if(method==='GET')return respond({app:service.appSettings(app[1])});if(method==='PUT')return respond({app:await service.configureApp(app[1],await read(),actor)});}
 if(path==='/api/integration-oauth/authorize'&&method==='POST'){
  const input=await read(),services=checkedServices(input);requireIntegrationServices(user,services);
  if(!providers.has(input.provider))throw new RequestError(400,'Escolha um provedor disponível.');
  const app=service.appSettings(input.provider),currentOrigin=request.headers?.origin||(request.headers?.host?(request.crmTrustedHttps?'https://':'http://')+request.headers.host:null);
  if(app.publicBaseUrl&&currentOrigin&&app.publicBaseUrl!==currentOrigin)throw new RequestError(409,'Abra o CRM em '+app.publicBaseUrl+' e entre na sua conta antes de autorizar este provedor. A conexão precisa retornar ao mesmo domínio da sua sessão.');
  return respond(await service.start({...input,services},actor,sessionId));
 }
 if(path==='/api/integration-oauth/finalize'&&method==='POST'){requireCapability(user,'integrations.manage');const input=await read();return respond(await service.finishCallback({ticket:input.ticket,actor,sessionId}));}
 const account=/^\/api\/integration-oauth\/accounts\/([a-f0-9-]{36})(?:\/(resources|connect))?$/.exec(path);
 if(account){requireCapability(user,'integrations.manage');const id=account[1];await ownAccount(id);
  if(account[2]==='resources'&&method==='GET'){const selected=query.service;requireIntegrationServices(user,checkedServices({service:selected}));return respond(await service.resources(id,selected,actor));}
  if(account[2]==='connect'&&method==='POST'){const input=await read();requireIntegrationServices(user,checkedServices(input));return respond(await service.connect(id,input,actor));}
  if(!account[2]&&method==='GET')return respond({account:await ownAccount(id)});
  if(!account[2]&&method==='DELETE')return respond(await service.removeAccount(id,actor));
 }
 deny();
}
