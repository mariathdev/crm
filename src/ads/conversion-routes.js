import { hasPermission,canAccessLead } from '../auth/permissions.js';
import { RequestError,json,readJson as readRequestJson } from '../http/utils.js';
import { requireCapability,requireServiceLead,serviceActor } from '../workspace/service-access.js';

const unavailable=()=>{throw new RequestError(404,'Envio indisponível para este acesso.');};
const management=user=>hasPermission(user,'ads.manage')&&hasPermission(user,'integrations.manage');
const uuid='([a-f0-9-]{36})';
const match=(path,pattern)=>new RegExp('^'+pattern+'$').exec(path);
const safeConnection=({id,name,provider,enabled,currency,active})=>({id,name,provider,enabled,currency,active});

/** Route checks supplement the server capability gate with independent lead visibility. */
export async function handleAdsConversionRoutes({runtime,user,path,method,params,request,response,currentMember,readJson=readRequestJson}){
 if(!/^\/api\/ads-conversions(?:\/|$)/.test(path))return false;
 const respond=(value,status=200)=>{json(response,status,value);return true;};
 if(runtime.readAdConversionArchive){
  const perLead=path==='/api/ads-conversions/deliveries'&&runtime.readAdConversionLead;
  if((path!=='/api/ads-conversions'&&!perLead)||method!=='GET')throw new RequestError(409,'O histórico está disponível para consulta.');
  const requireViewer=async tx=>{
   const member=await currentMember(request,tx);
   if(!hasPermission(member,'ads.view')&&!hasPermission(member,'ads.manage'))requireCapability(member,'ads.view');
   return member;
  };
  let archive;
  if(perLead){
   const rawLead=params.get('leadId')||'';
   if(!/^[1-9]\d{0,15}$/.test(rawLead)||!Number.isSafeInteger(Number(rawLead)))throw new RequestError(400,'Informe um contato válido.');
   const version=runtime.leadAccessVersion();
   archive=await runtime.readAdConversionLead(rawLead,requireViewer);
   await requireViewer();
   runtime.assertLeadAccessVersion(version);
  }else{
   archive=await runtime.readAdConversionArchive(requireViewer);
   await requireViewer();
  }
  response.setHeader('Cache-Control','no-store');
  return respond(archive);
 }
 const service=runtime.adsConversions,actor=serviceActor(user),query=Object.fromEntries(params);
 const read=async()=>{const value=await readJson(request,128*1024);if(!value||typeof value!=='object'||Array.isArray(value))throw new RequestError(400,'Preencha os campos da operação.');return value;};
 const manage=()=>{requireCapability(user,'ads.manage');requireCapability(user,'integrations.manage');};
 const allowedLeadIds=()=>runtime.crm.leads().filter(lead=>canAccessLead(user,lead)).map(lead=>lead.id);
 const deliveries=()=>{if(query.leadId)requireServiceLead(runtime,user,query.leadId);return service.listDeliveries({leadId:query.leadId,status:query.status,limit:Math.min(500,Math.max(1,Number(query.limit)||100)),allowedLeadIds:allowedLeadIds()});};
 const delivery=id=>{const value=service.delivery(id);if(!value?.leadId)unavailable();requireServiceLead(runtime,user,value.leadId);return value;};
 if(path==='/api/ads-conversions'&&method==='GET'){
  const rows=deliveries(),values=Array.isArray(rows)?rows:rows.deliveries||[];
  const summary={total:values.length,pending:0,sending:0,sent:0,blocked:0,failed:0,uncertain:0,cancelled:0};
  for(const item of values)summary[item.status]=(summary[item.status]||0)+1;
  const scopedSummary=service.summary?.({allowedLeadIds:allowedLeadIds(),leadId:query.leadId})||summary;
  return respond({settings:service.settings(),connections:service.listConnections().map(value=>management(user)?value:safeConnection(value)),rules:management(user)?service.rules():[],deliveries:values,summary:scopedSummary,summaryScope:'accessible_leads',canManage:management(user),historyLimit:Math.min(500,Math.max(1,Number(query.limit)||100))});
 }
 if(path==='/api/ads-conversions/connections'){
  manage();if(method==='GET')return respond({connections:service.listConnections()});
  if(method==='POST')return respond({connection:await service.createConnection(await read(),actor)},201);
 }
 let found=match(path,'/api/ads-conversions/connections/'+uuid+'(?:/(test))?');
 if(found){manage();const id=found[1];
  if(found[2]==='test'&&method==='POST')return respond(await service.testConnection(id));
  if(!found[2]&&method==='GET')return respond({connection:service.connection(id)});
  if(!found[2]&&['PUT','PATCH'].includes(method))return respond({connection:await service.updateConnection(id,await read(),actor)});
  if(!found[2]&&method==='DELETE')return respond(await service.removeConnection(id,actor));
 }
 if(path==='/api/ads-conversions/settings'&&['GET','PUT'].includes(method)){manage();return respond({settings:method==='GET'?service.settings():service.updateSettings(await read(),actor)});}
 if(path==='/api/ads-conversions/rules'&&['GET','PUT'].includes(method)){manage();return respond({rules:method==='GET'?service.rules():service.saveRules(await read(),actor)});}
 if(path==='/api/ads-conversions/preview'&&method==='POST'){manage();const input=await read();requireServiceLead(runtime,user,input.leadId);return respond(await service.preview(input));}
 if(path==='/api/ads-conversions/deliveries'&&method==='GET'){const result=deliveries();return respond(Array.isArray(result)?{deliveries:result}:result);}
 found=match(path,'/api/ads-conversions/deliveries/'+uuid+'(?:/(retry))?');
 if(found){delivery(found[1]);if(!found[2]&&method==='GET')return respond({delivery:delivery(found[1])});if(found[2]==='retry'&&method==='POST'){manage();const input=await read();return respond({delivery:await service.retryDelivery(found[1],{confirmUncertain:input.confirmUncertain===true,...actor})});}}
 throw new RequestError(404,'Operação não encontrada.');
}
