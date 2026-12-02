import { enforceRoutePermissions } from '../../auth/route-permissions.js';
import { RequestError } from '../../http/utils.js';
import { prepareCompanyFile } from '../../db/company/file-uploads.js';
import { uuid, match, writeDownload } from './shared.js';

// Perfil da empresa e materiais: leitura arquivada, envio, exclusão e download de arquivos.
export async function handleCompanyServices({ path, runtime, method, currentMember, request, params, respond, response, read, ops, actor }) {
  let found;
const archivedCompanyFile=match(path,'/api/company-files/([^/]{1,12288})/download');
 if(runtime.readCompanyArchive&&method==='GET'&&(path==='/api/company-profile'||path==='/api/company-files'||archivedCompanyFile)){
  const materialsVersion=runtime.companyMaterialsVersion?.();
  const requireViewer=async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  };
  if(!archivedCompanyFile){
   const data=await runtime.readCompanyArchive({includeProfile:path==='/api/company-profile'},requireViewer);
   await currentMember();
   runtime.assertCompanyMaterialsVersion?.(materialsVersion);
   return {value:respond(data)};
  }
  let id;
  try{id=decodeURIComponent(archivedCompanyFile[1]);}catch{throw new RequestError(400,'Informe um arquivo válido.');}
  const file=await runtime.readCompanyArchiveFile(id,requireViewer);
  const clear=()=>file.bytes.fill(0);
  let sent=false;
  try{
   await currentMember();
   runtime.assertCompanyMaterialsVersion?.(materialsVersion);
   if(response.destroyed||response.writableEnded){ return {value:true}; }
   response.setHeader('Cache-Control','private, no-store');
   response.once('finish',clear);
   response.once('close',clear);
   writeDownload(response,file,{inline:params.get('inline')==='1'});
   sent=true;
   return {value:true};
  }finally{if(!sent)clear();}
 }
 const companyMaterialRoute=match(path,'/api/company-files/([^/]{1,12288})');
 if(runtime.uploadCompanyMaterial&&((path==='/api/company-files'&&method==='POST')||(companyMaterialRoute&&method==='DELETE'))){
  const requireEditor=async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  };
  const commandId=request.headers['idempotency-key'];
  if(typeof commandId!=='string'||!new RegExp('^'+uuid+'$').test(commandId)){
   throw new RequestError(400,'Informe uma chave de operação válida.');
  }
  if(method==='DELETE'){
   let id;
   try{id=decodeURIComponent(companyMaterialRoute[1]);}catch{throw new RequestError(400,'Informe um arquivo válido.');}
   if(!id||id.length>1024||id.includes('\0')||!id.isWellFormed())throw new RequestError(400,'Informe um arquivo válido.');
   const result=await runtime.deleteCompanyMaterial(id,commandId,requireEditor);
   runtime.publishUpdate();
   await currentMember();
   return {value:respond(result)};
  }
  await requireEditor();
  const input=await read(12*1024*1024);
  const upload=await prepareCompanyFile(input);
  try{
   const result=await runtime.uploadCompanyMaterial(upload,commandId,input.profileVersion,requireEditor);
   runtime.publishUpdate();
   await currentMember();
   return {value:respond(result,201)};
  }finally{upload.bytes.fill(0);}
 }
 if(runtime.saveCompanyProfile&&path==='/api/company-profile'&&method==='PUT'){
  const input=await read(256*1024);
  const profile=await runtime.saveCompanyProfile(input,request.headers['idempotency-key'],async tx=>{
   const member=await currentMember(request,tx);
   enforceRoutePermissions({user:member,path,method,params});
   return member;
  });
  await currentMember();
  return {value:respond({profile})};
 }
 if(path==='/api/company-profile'){
  if(method==='GET'){ return {value:respond({profile:ops.getCompany(),files:ops.companyFiles()})}; }
  if(method==='PUT'){ return {value:respond({profile:ops.updateCompany(await read(256*1024),actor)})}; }
 }
 if(path==='/api/company-files'){
  if(method==='GET'){ return {value:respond({files:ops.companyFiles()})}; }
  if(method==='POST'){ return {value:respond({file:await ops.addCompanyFile(await read(12*1024*1024),actor),profile:ops.getCompany()},201)}; }
 }
 found=match(path,'/api/company-files/'+uuid+'(?:/(download))?');
 if(found){if(found[2]==='download'&&method==='GET'){writeDownload(response,ops.companyFile(found[1]),{inline:params.get('inline')==='1'});return {value:true};}if(!found[2]&&method==='DELETE'){ return {value:respond(ops.removeCompanyFile(found[1],actor))}; }}
}
