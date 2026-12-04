import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { createPlatformOAuthApps } from './oauth/platform-apps.js';
import { createAuth } from './auth/index.js';
import { configureMfaOrigin } from './auth/mfa.js';
import { openDemoPostgresWriter } from './db/demo/postgres-writer.js';
import { unavailableWorkflowInput } from './db/workflow/input-validation-profile.js';
import { acquireRuntimeWriterLock } from './db/core/runtime-writer-lock.js';
import { handleWorkspaceServices } from './workspace/services.js';
import { handleAdsConversionRoutes } from './ads/conversion-routes.js';
import { handleIntegrationOAuthRoutes, requireIntegrationServices } from './oauth/routes.js';
import { syntheticOAuthCalendarsPath } from './db/oauth/validation-provider.js';
import { handleWorkflowTestRoutes } from './workflow/trial-routes.js';
import { handleCampaignDraftRoutes } from './campaigns/draft-routes.js';
import { applySecurityHeaders } from './http/headers.js';
import { createPublicRoutes } from './http/public-routes.js';
import { createRequestContext } from './http/request-context.js';
import { handleBoardRoutes } from './leads/board-routes.js';
import { handleEventsRoutes } from './http/events-routes.js';
import { handleLeadRoutes } from './leads/lead-routes.js';
import { handleChannelRoutes } from './whatsapp/routes.js';
import { createChannelViews } from './whatsapp/views.js';
import { handleInboxRoutes } from './inbox/routes.js';
import { handleCampaignRoutes } from './campaigns/routes.js';
import { handleWorkflowRoutes } from './workflow/routes.js';
import { handleAiRoutes } from './ai/routes.js';
import { handleDashboardRoutes } from './dashboard/routes.js';
import { handleMailRoutes } from './email/routes.js';
import { handleContactRoutes } from './leads/contact-routes.js';
import { readConfig } from './config.js';
import { parseDemoArguments, runDemoOperation } from './demo-ops.js';
import { createVpsAccountRelay } from './email/mailer.js';
import { createOwnerTotp } from './db/auth/owner-totp.js';
import { readPrivateValidationSettings } from './db/core/private-validation-settings.js';
import { readDemoProfiles } from './demo-profiles.js';
import { assets, sendAsset, warmAssets } from './http/assets.js';
import { acceptCapture, tokenMatches } from './http/capture.js';
import { createWorkspaceHub } from './workspace/hub.js';
import { startFirstAccess } from './auth/first-access.js';
import { startWorkers } from './workspace/workers.js';
import { hasPermission,canAccessLead } from './auth/permissions.js';
import { enforceRoutePermissions } from './auth/route-permissions.js';
import { requireLeadAccess, scopedAnalytics } from './auth/scope.js';
import { RequestError, json, readJson, readJsonBytes } from './http/utils.js';

const {directory,port,bindAddress,originPolicy,mfaSetting,postgresRequired,postgresTlsRequired,syntheticInvites,vpsValidation,accountMailFile,ownerTotpFile,invitationRelayPort,outboundRelayPort,conversionCurrency,conversionRelayPort,conversionRelayCertificate,imapValidationFile,mailboxSmtpValidationFile,calendarValidationFile,workflowValidationFile,workflowInputFile,workflowInboxFile,oauthValidationPort,oauthValidationCertificate,usesOAuthValidation,postgresSetting}=readConfig();
const whatsappEnabled=process.env.WHATSAPP_ENABLED!=='0';
const releaseRuntimeWriter=acquireRuntimeWriterLock(directory);
const demoMfaOrigin=postgresSetting==='1' ? configureMfaOrigin(mfaSetting==='1',originPolicy.origin) : null;
const {authRelay,outboundRelay,conversionRelay,imapValidation,provisionedOutbound,calendarValidation,workflowValidation,workflowInput,workflowInbox,oauthValidation}=await readDemoProfiles({invitationRelayPort,outboundRelayPort,originPolicy,conversionRelayPort,conversionRelayCertificate,imapValidationFile,mailboxSmtpValidationFile,calendarValidationFile,workflowValidationFile,workflowInputFile,workflowInboxFile,usesOAuthValidation,oauthValidationPort,oauthValidationCertificate});
const accountRelay=accountMailFile && createVpsAccountRelay({
  origin:originPolicy.origin,
  config:await readPrivateValidationSettings(accountMailFile).catch(() => {
    throw new Error('Não foi possível ler a configuração privada do SMTP de contas.');
  }),
});
const ownerTotp=ownerTotpFile && createOwnerTotp(await readPrivateValidationSettings(ownerTotpFile).catch(() => {
  throw new Error('Não foi possível ler a configuração privada do autenticador.');
}));
const demoWriter=await openDemoPostgresWriter({directory,setting:postgresSetting,bindAddress,whatsappEnabled,
  publicOrigin:originPolicy.origin,mfaOrigin:demoMfaOrigin,ownerEmail:process.env.CRM_OWNER_EMAIL,
  requireTls:postgresTlsRequired==='1',captureInvitations:syntheticInvites==='1',invitationRelay:authRelay?.invitation,accountRelay,ownerTotp,
  recoveryRelay:authRelay?.recovery,passwordChangeRelay:authRelay?.passwordChange,outboundRelay,provisionedOutbound,conversionCurrency,conversionRelay,imapValidation,oauthValidation,
  calendarValidationDestination:calendarValidation?.select,calendarValidationRelay:calendarValidation?.send,
  workflowValidationTarget:workflowValidation?.select,workflowValidationRelay:workflowValidation?.send,workflowInputScope:workflowInput?.scope,workflowInbox,vpsValidation:vpsValidation==='1'});
const authOptions={directory,ownerEmail:process.env.CRM_OWNER_EMAIL,port,requirePrivilegedMfa:mfaSetting==='1',publicOrigin:originPolicy.origin};
const demoArguments=parseDemoArguments();
if(demoArguments.demoOperations)await runDemoOperation(demoArguments,{demoWriter,directory,vpsValidation,releaseRuntimeWriter});
const auth=demoWriter ? await demoWriter.openAuth() : createAuth(authOptions);
if (demoWriter) {
  await demoWriter.purgeExpiredAuthState();
  for (const { id } of auth.allWorkspaces()) await demoWriter.prepareWorkspace(id);
  await demoWriter.activateWebAuthn();
}
const {loginOrigin,firstAccess,privateBootstrap,clearPrivateBootstrap}=await startFirstAccess({auth,originPolicy,port,directory});
const platformOAuthApps=demoWriter?null:createPlatformOAuthApps({directory:resolve(directory,'platform-oauth'),legacyDirectory:directory});
const {runtimes,getRuntime,trackWorkspaceRequest,closeStaleAccess,onOwnerRecovered}=createWorkspaceHub({auth,demoWriter,platformOAuthApps,port,whatsappEnabled,clearPrivateBootstrap});

const publicRoutes=createPublicRoutes({demoWriter,originPolicy,auth,getRuntime,closeStaleAccess,acceptCapture,tokenMatches});
const server=createServer(async(request,response)=>{
 applySecurityHeaders(response);
 try{
  const [path,query]=request.url.split('?');const method=request.method;
  if(path==='/health/postgres'){
    const hosts=request.headersDistinct.host??[];
    const forwarded=['forwarded','x-forwarded-for','x-forwarded-host','x-forwarded-port','x-forwarded-proto']
      .some(name=>request.headersDistinct[name]);
    const internal=request.socket.remoteAddress==='127.0.0.1'&&hosts.length===1&&hosts[0]===`127.0.0.1:${port}`&&!forwarded;
    if(!internal)throw new RequestError(404,'Recurso não encontrado.');
    if(method!=='GET')throw new RequestError(405,'Método indisponível.');
    originPolicy.validate(request);
    const ready=await demoWriter?.readiness();
    response.writeHead(ready?204:503);
    return response.end();
  }
  if(path!==workflowInput?.pathname || method!=='POST') demoWriter?.enforce(path,method,path==='/'||Object.hasOwn(assets,path));
  const capture=/^\/capture\/(default|[a-f0-9-]{36})\/([A-Za-z0-9_-]+)$/.exec(path);
  request.crmTrustedHttps=originPolicy.validate(request,{allowCrossOrigin:Boolean(capture)});
  if(vpsValidation==='1'&&!request.crmTrustedHttps)throw new RequestError(403,'Acesso restrito à origem autorizada.');
  if(request.crmTrustedHttps)applySecurityHeaders(response,{trustedHttps:true});
  if(path===workflowInput?.pathname && method==='POST'){
    if(!request.crmTrustedHttps || query!==undefined || request.headersDistinct.origin || request.headersDistinct.cookie) {
      throw unavailableWorkflowInput();
    }
    acceptCapture(request,'workflow-input:'+workflowInput.workspaceId);
    const event=workflowInput.verify(request.headersDistinct['x-crm-event-timestamp'],
      request.headersDistinct['x-crm-event-signature'],await readJsonBytes(request,128));
    response.setHeader('Cache-Control','no-store');
    await getRuntime(event.workspaceId).runWorkflowInput(event);
    return json(response,202,{accepted:true});
  }
  const params=new URLSearchParams(query);
  if(await publicRoutes({request,response,path,method,params,capture}))return;
  const audienceChange=(method==='POST'&&['/api/auth/login','/api/auth/logout','/api/auth/logout-all','/api/auth/switch-user','/api/accounts/switch','/api/auth/mfa/finish','/api/auth/password-change/confirm'].includes(path))||
    (method==='PATCH'&&/^\/api\/team\/[^/]+$/.test(path));
  const previousBinding=audienceChange?await auth.sessionBinding(request):null;
  if(await auth.handleRoute({path,method,request,response,readJson,json,onOwnerRecovered})){
   if(!demoWriter&&path==='/api/auth/setup'&&method==='POST'&&auth.status().initialized)clearPrivateBootstrap();
   if(audienceChange&&response.statusCode<400)closeStaleAccess(previousBinding,response,path==='/api/auth/mfa/finish'||path==='/api/auth/logout-all'||path==='/api/auth/password-change/confirm');
   return;
  }
  const publicAsset=path==='/login'||path==='/login.js'||path==='/auth-webauthn.js'||path==='/login.css'||path==='/invite.js'||path==='/invite.css'||path==='/brand-system.css'||path==='/oauth-complete'||path==='/oauth-complete.js'||path==='/oauth-complete.css'||path.startsWith('/brand/');
  if(publicAsset&&method==='GET'&&Object.hasOwn(assets,path)){const[file,type]=assets[path];return sendAsset(request,response,file,type,{shared:path.startsWith('/brand/')});}
  let user;try{user=await auth.requireWorkspace(request);}catch(error){if(error.status===401&&path==='/'&&method==='GET'){response.writeHead(302,{Location:'/login'});return response.end();}throw error;}
  const authority=await trackWorkspaceRequest(request,response);
  const actor={userId:user.id,userName:user.name||user.email,senderKind:'human'};
  const runtime=getRuntime(user.workspaceId);
  const {crm,aiPlatform,mailer,pool,whatsapp,workflows,subscribers,sending,publishUpdate,deliveryFor,readyForSend,sendToLead,messagePayload,savedContent,checkedGraph,checkedAi,settingsPath,webhookDetails}=runtime;
  enforceRoutePermissions({user,path,method,params});
  const analytics=scopedAnalytics(runtime,user);
  const objectLead=/^\/api\/leads\/(\d+)(?:\/|$)/.exec(path);
  let postgresLead;
  const {currentMember,requireCurrentLead,readWorkspaceJson,requireCapability,requirePipelineEditor,acceptDurableSend}=createRequestContext({request,path,method,params,user,authority,runtime,auth,objectLead});
  if(await handleContactRoutes({runtime,user,path,method,params,request,response,currentMember}))return;
  if(objectLead) {
    const id = Number(objectLead[1]);
    if (runtime.loadLead) {
      postgresLead = await runtime.loadLead(id, { commercial: false, canRead: async candidate => canAccessLead(await currentMember(), candidate) });
      requireLeadAccess(await currentMember(), postgresLead);
    } else requireLeadAccess(user, crm.get(id));
  }
  if(await handleWorkflowTestRoutes({runtime,user,path,method,request,response,readJson:readWorkspaceJson}))return;
  const readSyntheticOAuth=method==='GET'&&path==='/api/integration-oauth';
  const syntheticOAuthResources=method==='GET'&&syntheticOAuthCalendarsPath.exec(path);
  if(runtime.beginSyntheticOAuth&&(readSyntheticOAuth||syntheticOAuthResources||method==='POST'&&['/api/integration-oauth/authorize','/api/integration-oauth/finalize'].includes(path))){
    if(!request.crmTrustedHttps)throw new RequestError(403,'Abra a autorização pelo endereço HTTPS da instalação.');
    const requireAccess=async tx=>{
      const member=await currentMember(request,tx);
      requireIntegrationServices(member,['calendar']);
      return {id:member.id,workspaceId:member.workspaceId,permissionRevision:member.permissionRevision,sessionHash:await auth.sessionBinding(request)};
    };
    if(syntheticOAuthResources){
      if(params.get('service')!=='calendar'||params.size!==1)throw new RequestError(400,'Escolha a agenda de validação.');
      const result=await runtime.readSyntheticOAuthCalendars(syntheticOAuthResources[1],requireAccess);
      await requireAccess();
      return json(response,200,result);
    }
    if(readSyntheticOAuth){
      const result=await runtime.readSyntheticOAuthAccounts(requireAccess);
      await requireAccess();
      return json(response,200,result);
    }
    const input=await readWorkspaceJson(request,2048);
    if(!input||typeof input!=='object'||Array.isArray(input))throw new RequestError(400,'Dados de autorização inválidos.');
    const result=path.endsWith('/authorize')
      ? await runtime.beginSyntheticOAuth(input,requireAccess)
      : await runtime.finishSyntheticOAuth(input,requireAccess);
    await requireAccess();
    return json(response,200,result);
  }
  if(!demoWriter&&await handleIntegrationOAuthRoutes({runtime,user,path,method,params,request,response,sessionId:auth.sessionBinding(request),readJson:readWorkspaceJson}))return;
  if(await handleAdsConversionRoutes({runtime,user,path,method,params,request,response,currentMember,readJson:readWorkspaceJson}))return;
  if(await handleCampaignDraftRoutes({runtime,path,method,request,response,currentMember,readJson:readWorkspaceJson}))return;
  if(await handleWorkspaceServices({runtime,user,path,method,params,request,response,port,readJson:readWorkspaceJson,
    currentMember,requirePipelineEditor}))return;
  if(await handleMailRoutes({path,method,response,mailer,readWorkspaceJson,request,user,auth}))return;
  if(await handleDashboardRoutes({method,path,params,analytics,runtime,currentMember,response,user,pool,auth}))return;
    if(path==='/api/tracking'&&method==='GET'){const details=runtime.trackingDetails();if(!hasPermission(user,'tracking.manage')){delete details.url;delete details.token;}return json(response,200,details);}
    if(path==='/api/tracking/rotate'&&method==='POST')return json(response,200,runtime.rotateCapture());
  if(await handleAiRoutes({path,method,response,runtime,readWorkspaceJson,request,user,aiPlatform}))return;
  if(await handleWorkflowRoutes({path,method,response,runtime,readWorkspaceJson,request,crm,params,currentMember,requireCurrentLead,publishUpdate,workflows,user,webhookDetails,deliveryFor}))return;
    if (method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path];
      return sendAsset(request, response, file, type);
    }
  if(await handleEventsRoutes({method,path,auth,request,user,currentMember,response,authority,subscribers,runtime}))return;
    const {nativeCatalog,nativeForLead,leadChannels}=createChannelViews({crm,pool});
  if(await handleBoardRoutes({method,path,runtime,currentMember,params,response,crm,user,leadChannels,nativeForLead,nativeCatalog,pool}))return;
    if (method === 'GET' && path === '/api/ai-providers') return json(response, 200, await aiPlatform.providers());
  if(await handleCampaignRoutes({path,whatsapp,method,response,crm,readWorkspaceJson,request,checkedGraph,checkedAi,runtime,whatsappEnabled,user,savedContent,publishUpdate,auth,deliveryFor,requirePipelineEditor}))return;
  if(await handleInboxRoutes({path,runtime,method,params,currentMember,request,response,readWorkspaceJson,crm,messagePayload,demoWriter,user}))return;
  if(await handleChannelRoutes({path,runtime,method,params,currentMember,request,user,response,readWorkspaceJson,pool,publishUpdate,crm,actor}))return;
  if(await handleLeadRoutes({path,runtime,requireCurrentLead,method,publishUpdate,response,readWorkspaceJson,request,acceptDurableSend,crm,messagePayload,auth,deliveryFor,params,requireCapability,currentMember,analytics,postgresLead,user,pool,leadChannels,nativeForLead,actor,workflows,sending,sendToLead}))return;
    throw new RequestError(404,'Recurso não encontrado.');
 }catch(error){if(response.destroyed)return;if(!error.status)console.error('Erro interno ao processar a requisição.',error.code||'');return json(response,error.status||500,{error:error.status?error.message:'Não foi possível concluir a operação.',...(error.code&&{code:error.code})});}
});
server.once('close',releaseRuntimeWriter);
server.listen(port,bindAddress,()=>{
 startWorkers({demoWriter,auth,getRuntime,runtimes,outboundRelay,provisionedOutbound,conversionRelay});
 console.log(`Follow Leadz CRM em ${loginOrigin}`);
 void warmAssets().then(({files,total,ms})=>console.log(`Arquivos da interface preparados: ${files}/${total} em ${ms} ms.`),()=>{});
 if(firstAccess&&privateBootstrap)console.log('Primeiro acesso: leia o link no arquivo privado setup-private/first-access.txt na pasta de dados.');
 else if(firstAccess)console.log('Primeiro acesso: abra este link para definir sua senha (válido por 30 minutos):\n'+firstAccess);
 if(process.platform==='win32'&&!originPolicy.origin){const browser=spawn('explorer.exe',[firstAccess||`${loginOrigin}/login`],{windowsHide:true,stdio:'ignore'});browser.on('error',()=>{});browser.unref();}
});
