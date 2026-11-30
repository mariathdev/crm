import {canReadMailbox} from './workspace-service-access.js';
import {normalizeContact,adRanking,normalizeLeadTraffic,trafficKeys} from './lead-tools.js';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createPlatformOAuthApps } from './platform-oauth-apps.js';
import { createAuth } from './auth.js';
import { configureMfaOrigin } from './auth-mfa.js';
import { createWorkspaceRuntime } from './workspace-runtime.js';
import { openDemoPostgresWriter } from './storage/demo-postgres-writer.js';
import { writePrivateRestoredSuppression } from './storage/inbox-restore-suppressions.js';
import { readPrivateValidationSettings } from './storage/private-validation-settings.js';
import { readWorkflowInboxValidationProfile, readWorkflowInputValidationProfile, unavailableWorkflowInput } from './storage/workflow-input-validation-profile.js';
import { selectRuntimeDatabase } from './storage/postgres-deployment-profile.js';
import { readVpsValidationSeed } from './storage/postgres-validation-provision.js';
import { importDemoLegacySchedules } from './storage/demo-legacy-schedules.js';
import { acquireRuntimeWriterLock } from './storage/runtime-writer-lock.js';
import { handleWorkspaceServices } from './workspace-services.js';
import { handleAdsConversionRoutes } from './ads-conversion-routes.js';
import { handleIntegrationOAuthRoutes, requireIntegrationServices } from './integration-oauth-routes.js';
import { readWorkflowHttpValidationProfile } from './storage/workflow-http-validation-profile.js';
import { readCalendarValidationProfile } from './storage/calendar-validation-profile.js';
import { createSyntheticOAuthProvider, syntheticOAuthCalendarsPath } from './storage/oauth-validation-provider.js';
import { handleWorkflowTestRoutes } from './workflow-test-routes.js';
import { handleCampaignDraftRoutes } from './campaign-draft-routes.js';
import { renderDashboardPdf } from './dashboard-pdf.js';
import { createPostgresDashboardAnalysis, dashboardQuery } from './storage/postgres-commercial-dashboard.js';
import { applySecurityHeaders } from './security-headers.js';
import { createPublicOriginPolicy } from './public-origin.js';
import { createPrivateBootstrapDelivery } from './bootstrap-delivery.js';
import { createSyntheticAuthRelay } from './mailer.js';
import { createSyntheticAdConversionRelay } from './storage/ad-conversion-relay.js';
import { readEmailSmtpValidationProfile } from './storage/email-smtp-validation-profile.js';
import { readEmailImapValidationProfile } from './storage/email-imap-validation-profile.js';
import { ensureCalendarActions,requireNativeCalendarActionBinding } from './calendar-ai-actions.js';
import { hasPermission,canAccessLead } from './permissions.js';
import { visibleAction,requireActionBindingAccess } from './agent-action-access.js';
import { visibleWorkflow,prepareWorkflowInput } from './workflow-access.js';
import { enforceRoutePermissions } from './route-permissions.js';
import { requireLeadAccess, visibleLead, scopedAnalytics, canReadAttachment } from './access-scope.js';
import { convertVoiceNote } from './audio.js';
import { RequestError,json,readJson,readJsonBytes,requiredText,uploadedAttachment,attachmentMessageBody,messageLimit,sendAttachment,historyPageResponseLimit,contactExportResponseLimit,writeAuthorizedInboxEvent } from './server-utils.js';
import { exportInboxContacts } from './storage/inbox-contact-export.js';

const directory=resolve(process.env.DATA_DIR||'data');
const port=Number(process.env.PORT??3000);if(!Number.isInteger(port)||port<1||port>65535)throw new Error('PORT inválida');
const bindAddress=process.env.CRM_BIND_ADDRESS??'127.0.0.1';
if(!['127.0.0.1','0.0.0.0'].includes(bindAddress))throw new Error('CRM_BIND_ADDRESS deve ser 127.0.0.1 ou 0.0.0.0.');
const originPolicy=createPublicOriginPolicy({configuredOrigin:process.env.CRM_PUBLIC_ORIGIN,port,bindAddress});
const mfaSetting=process.env.CRM_REQUIRE_PRIVILEGED_MFA??'0';
if(!['0','1'].includes(mfaSetting))throw new Error('CRM_REQUIRE_PRIVILEGED_MFA deve ser 0 ou 1.');
const postgresRequired = process.env.CRM_REQUIRE_POSTGRES ?? '0';
const postgresTlsRequired = process.env.CRM_REQUIRE_POSTGRES_TLS ?? '0';
const syntheticInvites = process.env.CRM_DEMO_INVITATION_CAPTURE ?? '0';
const vpsValidation = process.env.CRM_VPS_SYNTHETIC_STAGING ?? '0';
const invitationRelayPort = process.env.CRM_DEMO_INVITATION_SMTP_PORT;
const outboundRelayPort = process.env.CRM_DEMO_OUTBOUND_SMTP_PORT;
const conversionCurrency = process.env.CRM_DEMO_AD_CONVERSION_CURRENCY;
const conversionRelayPort = process.env.CRM_DEMO_AD_CONVERSION_RELAY_PORT;
const conversionRelayCertificate = process.env.CRM_DEMO_AD_CONVERSION_RELAY_CERT;
const imapValidationFile = process.env.CRM_DEMO_IMAP_VALIDATION_FILE;
const mailboxSmtpValidationFile = process.env.CRM_DEMO_MAILBOX_SMTP_VALIDATION_FILE;
const calendarValidationFile = process.env.CRM_DEMO_CALENDAR_VALIDATION_FILE;
const workflowValidationFile = process.env.CRM_DEMO_WORKFLOW_VALIDATION_FILE;
const workflowInputFile = process.env.CRM_DEMO_WORKFLOW_INPUT_FILE;
const workflowInboxFile = process.env.CRM_DEMO_WORKFLOW_INBOX_FILE;
const oauthValidationPort = process.env.CRM_DEMO_OAUTH_VALIDATION_PORT;
const oauthValidationCertificate = process.env.CRM_DEMO_OAUTH_VALIDATION_CERT;
const usesOAuthValidation = oauthValidationPort !== undefined || oauthValidationCertificate !== undefined;
if (!['0','1'].includes(postgresRequired)) throw new Error('CRM_REQUIRE_POSTGRES deve ser 0 ou 1.');
if (!['0','1'].includes(postgresTlsRequired)) throw new Error('CRM_REQUIRE_POSTGRES_TLS deve ser 0 ou 1.');
const postgresSetting = selectRuntimeDatabase({ setting: process.env.CRM_DEMO_POSTGRES,
  legacy: process.env.CRM_LEGACY_SQLITE_CHARACTERIZATION ?? '0', requirePostgres: postgresRequired,
  requireTls: postgresTlsRequired, vpsValidation });
if (!['0','1'].includes(vpsValidation) || (vpsValidation === '1' && (postgresSetting !== '1' || postgresRequired !== '1'))) {
  throw new Error('A homologação sintética na VPS exige um escritor PostgreSQL configurado.');
}
if (!['0','1'].includes(syntheticInvites) || (syntheticInvites === '1' && postgresSetting !== '1')) {
  throw new Error('A captura de convites exige o modo PostgreSQL de demonstração.');
}
if (invitationRelayPort !== undefined && (syntheticInvites !== '1' || mfaSetting !== '1')) {
  throw new Error('O relay SMTP sintético exige convite PostgreSQL e WebAuthn ativos.');
}
if (outboundRelayPort !== undefined && (postgresSetting !== '1' || vpsValidation === '1' || mfaSetting !== '1')) {
  throw new Error('O relay de saída exige a validação PostgreSQL local com WebAuthn.');
}
if (conversionCurrency !== undefined && (postgresSetting !== '1' || vpsValidation === '1' || !/^[A-Z]{3}$/.test(conversionCurrency))) {
  throw new Error('A moeda de conversão sintética exige a validação PostgreSQL local.');
}
if ((conversionRelayPort !== undefined || conversionRelayCertificate !== undefined)
  && (!conversionRelayPort || !conversionRelayCertificate || !conversionCurrency || mfaSetting !== '1' || !originPolicy.origin)) {
  throw new Error('O receptor de conversões exige porta, certificado dedicado, moeda sintética e WebAuthn.');
}
if (imapValidationFile !== undefined && (!imapValidationFile || postgresSetting !== '1' || vpsValidation === '1'
  || mfaSetting !== '1' || !originPolicy.origin)) {
  throw new Error('A caixa IMAP de validação exige PostgreSQL local e WebAuthn.');
}
if (mailboxSmtpValidationFile !== undefined && (!mailboxSmtpValidationFile || !imapValidationFile || postgresSetting !== '1'
  || vpsValidation === '1' || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
  throw new Error('O SMTP da caixa provisionada exige IMAP, PostgreSQL local, WebAuthn e domínio de teste.');
}
if (calendarValidationFile !== undefined && (postgresSetting !== '1' || vpsValidation === '1'
  || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
  throw new Error('A publicação de agenda de validação exige PostgreSQL local, WebAuthn e um domínio de teste.');
}
if (workflowValidationFile !== undefined && (!workflowValidationFile || postgresSetting !== '1' || vpsValidation === '1'
  || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
  throw new Error('A automação HTTPS de validação exige PostgreSQL local, WebAuthn e um domínio de teste.');
}
if (workflowInputFile !== undefined && (!workflowInputFile || postgresSetting !== '1' || vpsValidation === '1'
  || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
  throw new Error('O gatilho HTTPS exige PostgreSQL local, WebAuthn e um domínio de teste.');
}
if (workflowInboxFile !== undefined && (!workflowInboxFile || postgresSetting !== '1' || vpsValidation === '1'
  || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
  throw new Error('A automação da caixa exige PostgreSQL local, WebAuthn e um domínio de teste.');
}
if (usesOAuthValidation && (!oauthValidationPort || !oauthValidationCertificate || postgresSetting !== '1'
  || vpsValidation === '1' || mfaSetting !== '1' || !originPolicy.origin || !new URL(originPolicy.origin).hostname.endsWith('.test'))) {
  throw new Error('A validação OAuth exige PostgreSQL local, WebAuthn e um domínio de teste.');
}
if ((postgresRequired === '1' || postgresTlsRequired === '1') && postgresSetting !== '1') {
  throw new Error('O perfil exige um escritor PostgreSQL configurado.');
}
if (postgresSetting === '1' && process.platform !== 'linux') {
  throw new Error('O escritor PostgreSQL exige Linux. Use a prévia pelo Docker Compose.');
}
const whatsappEnabled=process.env.WHATSAPP_ENABLED!=='0';
const releaseRuntimeWriter=acquireRuntimeWriterLock(directory);
const demoMfaOrigin=postgresSetting==='1' ? configureMfaOrigin(mfaSetting==='1',originPolicy.origin) : null;
const authRelay=invitationRelayPort === undefined ? undefined
  : createSyntheticAuthRelay({port:Number(invitationRelayPort),origin:originPolicy.origin});
const outboundRelay=outboundRelayPort === undefined ? undefined
  : createSyntheticAuthRelay({port:Number(outboundRelayPort),origin:originPolicy.origin}).outbound;
const conversionRelay=conversionRelayPort === undefined ? undefined
  : createSyntheticAdConversionRelay(Number(conversionRelayPort), await readFile(conversionRelayCertificate));
const imapValidation = imapValidationFile === undefined ? undefined : await readEmailImapValidationProfile(imapValidationFile);
const provisionedOutbound = mailboxSmtpValidationFile === undefined ? undefined :
  await readEmailSmtpValidationProfile(mailboxSmtpValidationFile,imapValidation);
const calendarValidation = calendarValidationFile === undefined ? undefined : await readCalendarValidationProfile(calendarValidationFile);
const workflowValidation = workflowValidationFile === undefined ? undefined : await readWorkflowHttpValidationProfile(workflowValidationFile);
const workflowInput = workflowInputFile === undefined ? undefined : await readWorkflowInputValidationProfile(workflowInputFile);
const workflowInbox = workflowInboxFile === undefined ? undefined : await readWorkflowInboxValidationProfile(workflowInboxFile);
const oauthValidation = usesOAuthValidation ? createSyntheticOAuthProvider({
  port: Number(oauthValidationPort), certificate: await readFile(oauthValidationCertificate), origin: originPolicy.origin
}) : undefined;
const demoWriter=await openDemoPostgresWriter({directory,setting:postgresSetting,bindAddress,whatsappEnabled,
  publicOrigin:originPolicy.origin,mfaOrigin:demoMfaOrigin,ownerEmail:process.env.CRM_OWNER_EMAIL,
  requireTls:postgresTlsRequired==='1',captureInvitations:syntheticInvites==='1',invitationRelay:authRelay?.invitation,
  recoveryRelay:authRelay?.recovery,outboundRelay,provisionedOutbound,conversionCurrency,conversionRelay,imapValidation,oauthValidation,
  calendarValidationDestination:calendarValidation?.select,calendarValidationRelay:calendarValidation?.send,
  workflowValidationTarget:workflowValidation?.select,workflowValidationRelay:workflowValidation?.send,workflowInputScope:workflowInput?.scope,workflowInbox,vpsValidation:vpsValidation==='1'});
const authOptions={directory,ownerEmail:process.env.CRM_OWNER_EMAIL,port,requirePrivilegedMfa:mfaSetting==='1',publicOrigin:originPolicy.origin};
const revertDemo = process.argv.includes('--revert-demo-postgres');
const importDemoIdentity = process.argv.includes('--import-demo-auth-identity');
const importDemoSchedules = process.argv.includes('--import-demo-schedules');
const importDemoAuthority = process.argv.includes('--import-demo-inbox-authority');
const indexDemoMedia = process.argv.includes('--index-demo-inbox-media');
const prepareDemoRecovery = process.argv.includes('--prepare-demo-auth-recovery');
const prepareRestoredAuth = process.argv.includes('--prepare-restored-auth');
const suppressionRequestPrefix = '--capture-restore-suppression=';
const suppressionProofPrefix = '--restore-suppression-file=';
const suppressionRequests = process.argv.slice(2).filter(argument=>argument.startsWith(suppressionRequestPrefix));
const suppressionProofs = process.argv.slice(2).filter(argument=>argument.startsWith(suppressionProofPrefix));
const captureRestoredSuppression = suppressionRequests.length>0;
if (suppressionRequests.length>1 || suppressionProofs.length>1 || (suppressionProofs.length && !prepareRestoredAuth)
  || process.argv.includes('--capture-restore-suppression') || process.argv.includes('--restore-suppression-file')) {
  throw new Error('Confira os argumentos da supressão na cópia.');
}
const importDemoCampaigns = process.argv.includes('--import-demo-campaigns');
const verifyDemoCampaigns = process.argv.includes('--verify-demo-campaign-archive');
const prepareCampaignAudiences = process.argv.includes('--materialize-campaign-audiences');
if (prepareCampaignAudiences && !verifyDemoCampaigns) throw campaignArchiveManifestError();
const provisionVpsValidation = process.argv.includes('--provision-vps-validation');
const demoOperations = [revertDemo, importDemoIdentity, importDemoSchedules, importDemoAuthority, indexDemoMedia, prepareDemoRecovery,
  prepareRestoredAuth, captureRestoredSuppression, importDemoCampaigns, verifyDemoCampaigns, provisionVpsValidation].filter(Boolean).length;
if(demoOperations) {
  if (!demoWriter || demoOperations !== 1) throw new Error('Informe uma operação em modo de demonstração.');
  const opened = new Map();
  try {
    const archiveOperation = importDemoCampaigns || verifyDemoCampaigns;
    const identity = importDemoIdentity || prepareRestoredAuth || captureRestoredSuppression || archiveOperation || provisionVpsValidation ? null : await demoWriter.openAuth();
    const workspaces = identity?.allWorkspaces().map(({ id }) => ({ id, directory: identity.workspaceDirectory(id) }));
    const runtimeFor = workspaceId => {
      if (!opened.has(workspaceId)) opened.set(workspaceId, demoWriter.attach({ workspaceId, auth: identity }));
      return opened.get(workspaceId);
    };
    let report;
    if (provisionVpsValidation) {
      if (vpsValidation !== '1') throw Object.assign(new Error('O primeiro acesso exige o perfil sintético da VPS.'), { code: 'VPS_VALIDATION_REQUIRED' });
      const paths = process.argv.slice(2).filter(argument => argument.startsWith('--owner-seed='));
      const seed = await readVpsValidationSeed(paths.length === 1 ? paths[0].slice('--owner-seed='.length) : undefined);
      report = await demoWriter.provisionVpsValidation(seed);
    } else if (captureRestoredSuppression) {
      const input=await readPrivateValidationSettings(suppressionRequests[0].slice(suppressionRequestPrefix.length));
      if(!input || Object.keys(input).sort().join()!=='contactId,outputFile,workspaceId') throw new Error('Confira o pedido de supressão.');
      const proof=await demoWriter.captureRestoredSuppression(input.workspaceId,input.contactId);
      await writePrivateRestoredSuppression(input.outputFile,proof);
      report={ suppressionCaptured:true };
    } else if (prepareRestoredAuth) {
      const suppressionProof=suppressionProofs.length ? await readPrivateValidationSettings(suppressionProofs[0].slice(suppressionProofPrefix.length)) : undefined;
      report = await demoWriter.prepareRestoredAuth({suppressionProof});
      createPrivateBootstrapDelivery(directory).clear();
    } else if (prepareDemoRecovery) {
      if (!identity.prepareRecovery) throw new Error('A recuperação PostgreSQL exige WebAuthn ativo.');
      const delivery = createPrivateBootstrapDelivery(directory);
      delivery.write(await identity.prepareRecovery());
      report = { recoveryPrepared: true };
    }
    else if (importDemoIdentity) report = await demoWriter.importAuthIdentity();
    else if (revertDemo) {
      const identityReturn = await demoWriter.planReturnIdentity();
      report = await demoWriter.restoreHistory(workspaces);
      await demoWriter.resetSessions();
      const restoredMemberships = demoWriter.applyReturnIdentity(identityReturn);
      if (restoredMemberships) report.restoredMemberships = restoredMemberships;
    }
    else if (importDemoSchedules) {
      for (const { id, directory: workspaceDirectory } of workspaces) {
        await demoWriter.importInboxScheduleHistory(id, workspaceDirectory);
      }
      report = await importDemoLegacySchedules(workspaces, runtimeFor);
    }
    else if (importDemoCampaigns) {
      const actual = new Set((await demoWriter.campaignArchiveWorkspaces()).map(item => item.id));
      const manifest = await readCampaignArchiveFile('--campaign-source-manifest=');
      if (manifest.formatVersion !== 1 || !Array.isArray(manifest.workspaces) || !manifest.workspaces.length
        || manifest.workspaces.some(item => !actual.has(item?.id) || !Array.isArray(item.databases))
        || new Set(manifest.workspaces.map(item => item.id)).size !== manifest.workspaces.length) throw campaignArchiveManifestError();
      report = { workspaces: manifest.workspaces.length, campaigns: 0, steps: 0, replayedWorkspaces: 0, proof: [] };
      for (const { id, databases, provisioned } of manifest.workspaces) {
        const file = id === 'default' ? 'inbox.sqlite' : 'workspaces/' + id + '/inbox.sqlite';
        const accepted = databases.find(source => source.file === file);
        const counts = await demoWriter.importCampaignArchive(id, accepted, provisioned === false);
        report.campaigns += counts.campaigns;
        report.steps += counts.steps;
        report.replayedWorkspaces += Number(counts.replayed);
        if (counts.manifest) report.proof.push({ id, records: counts.records, manifest: counts.manifest });
      }
    }
    else if (verifyDemoCampaigns) {
      const archiveWorkspaces = await demoWriter.campaignArchiveWorkspaces();
      const proofFile = await readCampaignArchiveFile('--campaign-archive-proof=');
      report = { workspaces: archiveWorkspaces.length, verified: 0, proof: [] };
      for (const { id } of archiveWorkspaces) {
        const proof = await demoWriter.verifyCampaignArchive(id);
        report.verified += proof.records;
        if (proof.manifest) report.proof.push({ id, ...proof });
      }
      const ordered = proof => [...proof].sort((left, right) => left.id.localeCompare(right.id));
      if (!Array.isArray(proofFile.proof) || proofFile.proof.some(item => typeof item?.id !== 'string')
        || !isDeepStrictEqual(ordered(proofFile.proof), ordered(report.proof))) {
        throw campaignArchiveManifestError();
      }
      if (prepareCampaignAudiences) {
        for (const witness of report.proof) await demoWriter.verifyCampaignArchive(witness.id, witness);
      }
    }
    else if (indexDemoMedia) {
      report = { workspaces: workspaces.length, indexed: 0, replayed: 0, unindexed: 0 };
      for (const { id, directory: workspaceDirectory } of workspaces) {
        const counts = await demoWriter.indexInboxMedia(id, workspaceDirectory);
        report.indexed += counts.indexed;
        report.replayed += counts.replayed;
        report.unindexed += counts.unindexed;
      }
    } else {
      report = { workspaces: workspaces.length, imported: 0, replayed: 0 };
      for (const { id, directory: workspaceDirectory } of workspaces) {
        const counts = await demoWriter.importLeadAuthority(id, workspaceDirectory);
        report.imported += counts.imported;
        report.replayed += counts.replayed;
      }
    }
    console.log(JSON.stringify(report));
  } catch(error) {
    console.error(error.code || (prepareRestoredAuth ? 'RESTORE_AUTH_PREPARATION_FAILED'
      : prepareDemoRecovery ? 'DEMO_AUTH_RECOVERY_FAILED' : revertDemo ? 'DEMO_ROLLBACK_FAILED' : 'DEMO_IMPORT_FAILED'));
    process.exitCode=1;
  } finally {
    await demoWriter.close();
    releaseRuntimeWriter();
  }
  process.exit(process.exitCode ?? 0);
}

function campaignArchiveManifestError() {
  return Object.assign(new Error('A evidência do arquivo de campanha não confere.'), { code: 'CAMPAIGN_ARCHIVE_EVIDENCE_MISMATCH' });
}

async function readCampaignArchiveFile(prefix) {
  const options = process.argv.slice(2).filter(argument => argument.startsWith(prefix));
  if (options.length !== 1 || !options[0].slice(prefix.length)) throw campaignArchiveManifestError();
  let value;
  try { value = JSON.parse(await readFile(resolve(options[0].slice(prefix.length)), 'utf8')); }
  catch { throw campaignArchiveManifestError(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw campaignArchiveManifestError();
  return value;
}
const auth=demoWriter ? await demoWriter.openAuth() : createAuth(authOptions);
if (demoWriter) {
  await demoWriter.purgeExpiredAuthState();
  for (const { id } of auth.allWorkspaces()) await demoWriter.prepareWorkspace(id);
  await demoWriter.activateWebAuthn();
}
const loginOrigin=originPolicy.origin||`http://127.0.0.1:${port}`;
const bootstrap=auth.bootstrapUrl;
const firstAccess=bootstrap&&new URL('/login'+new URL(bootstrap).hash,loginOrigin).href;
const privateBootstrap=originPolicy.origin?createPrivateBootstrapDelivery(directory):null;
function clearPrivateBootstrap(){
  try{privateBootstrap?.clear();}catch{console.error('Não foi possível limpar o arquivo de primeiro acesso.');}
}
if(privateBootstrap&&firstAccess){
  privateBootstrap.write(firstAccess);
  setTimeout(clearPrivateBootstrap,30*60*1000).unref();
}else{
  const recoveryExpiry = await auth.recoveryExpiry?.();
  if (recoveryExpiry) setTimeout(clearPrivateBootstrap, Math.max(0, recoveryExpiry - Date.now())).unref();
  else clearPrivateBootstrap();
}
const platformOAuthApps=demoWriter?null:createPlatformOAuthApps({directory:resolve(directory,'platform-oauth'),legacyDirectory:directory});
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
const captureLimits=new Map();
function acceptCapture(request,workspaceId){const key=workspaceId+':'+request.socket.remoteAddress,now=Date.now();const row=captureLimits.get(key);if(row&&now-row.start<60000&&row.count>=120)throw new RequestError(429,'Muitos eventos recebidos. Aguarde um minuto.');if(!row||now-row.start>=60000)captureLimits.set(key,{start:now,count:1});else row.count++;if(captureLimits.size>1000)for(const [entry,value]of captureLimits)if(now-value.start>60000)captureLimits.delete(entry);}
function tokenMatches(actual,expected){const a=Buffer.from(String(actual||'')),b=Buffer.from(String(expected||''));return a.length===b.length&&timingSafeEqual(a,b);}
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/login': ['login.html', 'text/html; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/auth-webauthn.js': ['auth-webauthn.js', 'text/javascript; charset=utf-8'],
  '/login.css': ['login.css', 'text/css; charset=utf-8'],
  '/accounts.js': ['accounts.js', 'text/javascript; charset=utf-8'],
  '/accounts.css': ['accounts.css', 'text/css; charset=utf-8'],
  '/dashboard.js': ['dashboard.js', 'text/javascript; charset=utf-8'],
  '/dashboard-distributions.js':['dashboard-distributions.js','text/javascript; charset=utf-8'],
  '/dashboard.css': ['dashboard.css', 'text/css; charset=utf-8'],
  '/pipelines.js':['pipelines.js','text/javascript; charset=utf-8'],
  '/pipelines.css':['pipelines.css','text/css; charset=utf-8'],
  '/email.js':['email.js','text/javascript; charset=utf-8'],
  '/email.css':['email.css','text/css; charset=utf-8'],
  '/operations.js':['operations.js','text/javascript; charset=utf-8'],
  '/operations.css':['operations.css','text/css; charset=utf-8'],
  '/ads-conversions.js':['ads-conversions.js','text/javascript; charset=utf-8'],
  '/ads-conversions.css':['ads-conversions.css','text/css; charset=utf-8'],
  '/integration-connect.js':['integration-connect.js','text/javascript; charset=utf-8'],
  '/integration-connect.css':['integration-connect.css','text/css; charset=utf-8'],
  '/calendar-ai-actions.js':['calendar-ai-actions.js','text/javascript; charset=utf-8'],
  '/calendar-ai-actions.css':['calendar-ai-actions.css','text/css; charset=utf-8'],
  '/oauth-complete':['oauth-complete.html','text/html; charset=utf-8'],
  '/oauth-complete.js':['oauth-complete.js','text/javascript; charset=utf-8'],
  '/oauth-complete.css':['oauth-complete.css','text/css; charset=utf-8'],
  '/brand-system.css':['brand-system.css','text/css; charset=utf-8'],
  '/meeting-capture.js':['meeting-capture.js','text/javascript; charset=utf-8'],
  '/meeting-capture.css':['meeting-capture.css','text/css; charset=utf-8'],
  '/session.js': ['session.js', 'text/javascript; charset=utf-8'],
  '/access.js': ['access.js', 'text/javascript; charset=utf-8'],
  '/access.css': ['access.css', 'text/css; charset=utf-8'],
  '/team.js': ['team.js', 'text/javascript; charset=utf-8'],
  '/team.css': ['team.css', 'text/css; charset=utf-8'],
  '/invite.js': ['invite.js', 'text/javascript; charset=utf-8'],
  '/invite.css': ['invite.css', 'text/css; charset=utf-8'],
  '/contact-tools.js':['contact-tools.js','text/javascript; charset=utf-8'],
  '/csv.js':['csv.js','text/javascript; charset=utf-8'],
  '/agents.js': ['agents.js', 'text/javascript; charset=utf-8'],
  '/agents.css': ['agents.css', 'text/css; charset=utf-8'],
  '/workflows.js': ['workflows.js', 'text/javascript; charset=utf-8'],
  '/workflow-local-plan.js': ['workflow-local-plan.js', 'text/javascript; charset=utf-8'],
  '/workflows.css': ['workflows.css', 'text/css; charset=utf-8'],
  '/brand/crm-logo.svg': ['brand/crm-logo.svg', 'image/svg+xml'],
  '/brand/crm-logo-dark.svg': ['brand/crm-logo-dark.svg', 'image/svg+xml'],
  '/brand/crm-mark.svg': ['brand/crm-mark.svg', 'image/svg+xml'],
  '/brand/crm-favicon.ico':['brand/crm-favicon.ico','image/x-icon'],
  '/brand/crm-icon-180.png':['brand/crm-icon-180.png','image/png'],
  '/brand/crm-icon-192.png':['brand/crm-icon-192.png','image/png'],
  '/brand/noto-sans-regular.woff':['brand/noto-sans-regular.woff','font/woff'],
  '/brand/noto-sans-bold.woff':['brand/noto-sans-bold.woff','font/woff'],
  '/automations.js': ['automations.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/design.js': ['design.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/brand/poppins-regular.woff2': ['brand/poppins-regular.woff2', 'font/woff2'],
  '/brand/poppins-semibold.woff2': ['brand/poppins-semibold.woff2', 'font/woff2'],
  '/automations.css': ['automations.css', 'text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
};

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
  const hook=/^\/webhooks\/(?:(default|[a-f0-9-]{36})\/)?([a-f0-9-]{36})\/([A-Za-z0-9_-]+)$/.exec(path);
  const meetingHook=/^\/meeting-events\/(default|[a-f0-9-]{36})\/([A-Za-z0-9_-]+)$/.exec(path);
  const oauthCallback=/^\/oauth\/callback\/(default|[a-f0-9-]{36})\/(google|microsoft|meta)$/.exec(path);
  const centralOAuthCallback=/^\/oauth\/callback\/(google|microsoft|meta)$/.exec(path);
  if (demoWriter?.stageSyntheticOAuth && centralOAuthCallback && method==='GET') {
    const rawQuery=request.url.slice(path.length+1);
    const returned=new URLSearchParams(rawQuery);
    const fields=['state','code','iss'];
    if(!request.crmTrustedHttps||rawQuery.includes('?')||[...returned.keys()].some(key=>!fields.includes(key))||
      fields.some(key=>returned.getAll(key).length!==1)){
      throw new RequestError(400,'Retorno de autorização inválido.');
    }
    const staged=await demoWriter.stageSyntheticOAuth(returned.get('state'),{
      provider:centralOAuthCallback[1],issuer:returned.get('iss'),code:returned.get('code'),redirectUri:new URL(path,originPolicy.origin).href
    });
    response.writeHead(303,{Location:'/oauth-complete#ticket='+encodeURIComponent(staged.ticket),'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
    return response.end();
  }
  const stateWorkspace=centralOAuthCallback?/^(default|[a-f0-9-]{36})\./.exec(params.get('state')||'')?.[1]:null;
  if(centralOAuthCallback&&!stateWorkspace)throw new RequestError(400,'Retorno de autorização inválido.');
  const publicWorkspace=(hook&&(hook[1]||'default'))||(capture&&capture[1])||(meetingHook&&meetingHook[1])||(oauthCallback&&oauthCallback[1])||stateWorkspace;
  let publicRuntime;if(publicWorkspace){try{publicRuntime=getRuntime(publicWorkspace);}catch{throw new RequestError(404,'Integração não encontrada.');}}
  if((oauthCallback||centralOAuthCallback)&&method==='GET'){
    const staged=publicRuntime.integrationOAuth.stageCallback({provider:centralOAuthCallback?.[1]||oauthCallback[2],state:params.get('state'),code:params.get('code'),error:params.get('error')});
    response.writeHead(303,{Location:'/oauth-complete#ticket='+encodeURIComponent(staged.ticket)});return response.end();
  }
  const invitationPage=/^\/invite\/(default|[a-f0-9-]{36})$/.test(path);
  if(invitationPage&&method==='GET'){response.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return response.end(await readFile(new URL('./public/invite.html',import.meta.url)));}
  if((path==='/api/invitations/inspect'||path==='/api/invitations/accept')&&method==='POST'){
   response.setHeader('Cache-Control','no-store');
   const data=await readJson(request,16*1024);
   const previousBinding=path.endsWith('/accept')?auth.sessionBinding(request):null;
   const result=await (path.endsWith('/inspect')?auth.inspectInvitation(data,request):auth.acceptInvitation(data,request));
   if(result.cookies)response.setHeader('Set-Cookie',result.cookies);
   if(path.endsWith('/accept'))closeStaleAccess(previousBinding,response);
   return json(response,result.mfa?202:200,path.endsWith('/inspect')?result:result.mfa?{mfa:result.mfa}:{user:result.user});
  }
  if(meetingHook&&method==='POST'){if(!tokenMatches(meetingHook[2],publicRuntime.operations.webhookToken()))throw new RequestError(404,'Integração não encontrada.');acceptCapture(request,publicWorkspace);const result=publicRuntime.operations.receiveMeetingEvent(await readJson(request,2*1024*1024));return json(response,202,{accepted:true,replayed:Boolean(result.replayed),eventId:result.transcript?.eventId,transcriptId:result.transcript?.id});}
  if(capture){
   if(!tokenMatches(capture[2],publicRuntime.captureToken))throw new RequestError(404,'Integração não encontrada.');
   response.setHeader('Access-Control-Allow-Origin','*');response.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');response.setHeader('Access-Control-Allow-Headers','Content-Type');
   if(method==='OPTIONS'){response.writeHead(204);return response.end();}
   if(method==='POST'){acceptCapture(request,publicWorkspace);const payload=await readJson(request,64*1024);const lead=publicRuntime.incomingContact(payload,true);return json(response,202,{accepted:true,leadId:lead.id});}
  }
  if(hook&&method==='POST'){const payload=await readJson(request,256*1024);return json(response,202,await publicRuntime.workflows.receiveWebhook(hook[2],hook[3],payload));}
  const audienceChange=(method==='POST'&&['/api/auth/login','/api/auth/logout','/api/auth/logout-all','/api/auth/switch-user','/api/accounts/switch','/api/auth/mfa/finish'].includes(path))||
    (method==='PATCH'&&/^\/api\/team\/[^/]+$/.test(path));
  const previousBinding=audienceChange?await auth.sessionBinding(request):null;
  if(await auth.handleRoute({path,method,request,response,readJson,json,onOwnerRecovered})){
   if(!demoWriter&&path==='/api/auth/setup'&&method==='POST'&&auth.status().initialized)clearPrivateBootstrap();
   if(audienceChange&&response.statusCode<400)closeStaleAccess(previousBinding,response,path==='/api/auth/mfa/finish'||path==='/api/auth/logout-all');
   return;
  }
  const publicAsset=path==='/login'||path==='/login.js'||path==='/auth-webauthn.js'||path==='/login.css'||path==='/invite.js'||path==='/invite.css'||path==='/brand-system.css'||path==='/oauth-complete'||path==='/oauth-complete.js'||path==='/oauth-complete.css'||path.startsWith('/brand/');
  if(publicAsset&&method==='GET'&&Object.hasOwn(assets,path)){const[file,type]=assets[path];response.writeHead(200,{'Content-Type':type});return response.end(await readFile(new URL('./public/'+file,import.meta.url)));}
  let user;try{user=await auth.requireWorkspace(request);}catch(error){if(error.status===401&&path==='/'&&method==='GET'){response.writeHead(302,{Location:'/login'});return response.end();}throw error;}
  const authority=await trackWorkspaceRequest(request,response);
  const actor={userId:user.id,userName:user.name||user.email,senderKind:'human'};
  const runtime=getRuntime(user.workspaceId);
  const {crm,aiPlatform,mailer,pool,whatsapp,workflows,subscribers,sending,publishUpdate,deliveryFor,readyForSend,sendToLead,messagePayload,savedContent,checkedGraph,checkedAi,settingsPath,webhookDetails}=runtime;
  enforceRoutePermissions({user,path,method,params});
  const analytics=scopedAnalytics(runtime,user);
  const objectLead=/^\/api\/leads\/(\d+)(?:\/|$)/.exec(path);
  let postgresLead;
  const currentMember=async(input=request,tx)=>{
    if(!authority.active)throw new RequestError(401,'A sessão ou conta ativa foi alterada.');
    const member=await auth.requireWorkspace(input,user.workspaceId,tx);
    if(!authority.active)throw new RequestError(401,'A sessão ou conta ativa foi alterada.');
    if(member.id!==user.id||member.permissionRevision!==user.permissionRevision){
      const error=new RequestError(403,'Seu acesso foi alterado. Atualize o painel e confira a operação.');
      error.code='permission_denied';
      throw error;
    }
    return member;
  };
  const requireCurrentLead = async (id, tx) => {
    if (tx && runtime.readLeadAuthority) {
      return requireLeadAccess(await currentMember(request, tx), await runtime.readLeadAuthority(id, tx));
    }
    const version = runtime.leadAccessVersion?.();
    const lead = runtime.readLeadAuthority ? await runtime.readLeadAuthority(id) : crm.get(id);
    const member = await currentMember();
    runtime.assertLeadAccessVersion?.(version);
    return requireLeadAccess(member, lead);
  };
  const readWorkspaceJson=async(input,limit)=>{
    const payload=await readJson(input,limit);
    if(objectLead)await requireCurrentLead(Number(objectLead[1]));
    else await currentMember(input);
    return payload;
  };
  const requireCapability=capability=>{if(!hasPermission(user,capability))throw new RequestError(403,'Esta ação não está liberada para o seu usuário.');};
  const requirePipelineEditor=async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
  };
  const acceptDurableSend = async (data, lead, dueAt) => {
    if (data.channelId !== undefined && typeof data.channelId !== 'string') throw new RequestError(400, 'Informe um canal válido para o envio.');
    if ((data.upload && !runtime.durableMedia) || data.quickId !== undefined || (data.usedDraft === true && (dueAt || data.upload))) {
      throw new RequestError(409, 'O tipo de envio está indisponível neste ensaio.');
    }
    const commandId = request.headers['idempotency-key'];
    if (typeof commandId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(commandId)) {
      throw new RequestError(400, 'Informe uma chave de idempotência válida para o envio.');
    }
    if (data.upload && (typeof data.upload !== 'object' || Array.isArray(data.upload))) throw new RequestError(400, 'Informe um anexo válido.');
    const member = await currentMember();
    const assertCurrent = tx => requireCurrentLead(lead.id, tx);
    await assertCurrent();
    let upload;
    try {
      if (data.upload) upload = await uploadedAttachment(data.upload, { deferAudio: true });
      const body = upload ? attachmentMessageBody(data.body ?? '', upload) : requiredText(data.body, 4000);
      if (!body.isWellFormed()) throw new RequestError(400, 'Informe um texto válido para o envio.');
      await assertCurrent();
      const result = await runtime.durableManualSend({ commandId, actorId: member.id, leadId: String(crm.canonicalId(lead)),
        channelId: data.channelId, body, upload, dueAt, assertCurrent, usedDraft: data.usedDraft === true,
        async resolveDelivery() {
          const current = await assertCurrent();
          if (runtime.resolveDurableDelivery) return runtime.resolveDurableDelivery(current, { channelId: data.channelId, attachment: Boolean(upload) },
            async (tx, candidate) => canAccessLead(await currentMember(request, tx), candidate));
          return deliveryFor(current, { channelId: data.channelId });
        } });
      await assertCurrent();
      return result;
    } catch (error) {
      await assertCurrent();
      if (error.code === 'SEND_COMMAND_CONFLICT') throw new RequestError(409, 'A chave já pertence a outro envio.');
      if (error.code === 'SEND_NOT_AUTHORIZED') throw new RequestError(403, 'O envio perdeu a autorização.');
      if (error.code === 'SEND_SCHEDULE_TIME') throw new RequestError(400, 'Escolha uma data e hora futuras.');
      if (error.code === 'SEND_SCHEDULE_LIMIT') throw new RequestError(409, 'Esta conversa já tem 50 agendamentos pendentes.');
      throw error;
    } finally { upload?.bytes.fill(0); }
  };
  if(path==='/api/contact-tools'&&method==='POST'){
    const {rows}=await readJson(request,2*1024*1024);
    const member=await currentMember();
    enforceRoutePermissions({user:member,path,method,params});
    if(!Array.isArray(rows)||!rows.length||rows.length>2000)throw new RequestError(400,'Selecione entre 1 e 2.000 contatos.');
    if (runtime.captureContact) {
      const results = [];
      const leadAccessVersion = runtime.leadAccessVersion();
      const source = rows.length === 1 ? 'postgres:manual' : 'postgres:import';
      const authorize = async tx => {
        const active = await currentMember(request, tx);
        enforceRoutePermissions({ user: active, path, method, params });
        return active;
      };
      for (const [index, row] of rows.entries()) {
        try {
          const input = normalizeContact(row, { strict: true });
          const origin = Object.fromEntries(trafficKeys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
          origin.landingUrl = row.landingUrl ?? row.landingurl;
          const traffic = normalizeLeadTraffic(origin, { canonical: true });
          const result = await runtime.captureContact(input, source, authorize, traffic);
          results.push(result);
          if (result.status === 'criado') publishUpdate();
        } catch (error) {
          if (![400, 404, 409, 413].includes(error.status) && error.code !== 'CONTACT_ORIGIN_DENIED') throw error;
          results.push({ linha: index + 1, erro: error.status === 404 ? 'Contato indisponível.' : error.message });
        }
      }
      await currentMember();
      runtime.assertLeadAccessVersion(leadAccessVersion);
      return json(response, 200, { results });
    }
    const assignee={id:member.id,name:member.name||member.email};
    const results=rows.map((row,index)=>{
      try{
        const input=normalizeContact(row),existing=crm.findContact(input.channel,input.address);
        if(existing){requireLeadAccess(member,existing);return {id:existing.id,status:'existente'};}
        const lead=crm.captureLead({...input,source:rows.length===1?'manual':'import'});
        crm.assignLead(lead.id,assignee,{userId:assignee.id,userName:assignee.name,senderKind:'human'});
        return {id:lead.id,status:'criado'};
      }catch(error){if(!error.status)throw error;return {linha:index+1,erro:error.status===404?'Contato indisponível.':error.message};}
    });
    publishUpdate();return json(response,200,{results});
  }
  if(path==='/api/contact-tools'&&method==='GET'){
    const selection = params.getAll('leadId');
    const leadId = selection.length === 1 && /^[1-9][0-9]{0,15}$/.test(selection[0]) ? Number(selection[0]) : undefined;
    if (selection.length && !Number.isSafeInteger(leadId)) throw new RequestError(400, 'Informe um contato válido para exportar.');
    if (leadId && !runtime.readContactHistoryPage) throw new RequestError(404, 'Contato indisponível para esta exportação.');
    if (runtime.readContactHistoryPage) {
      const member = await currentMember();
      const leadAccessVersion = runtime.leadAccessVersion();
      const includeEmail = Boolean(runtime.readContactEmailHistory && hasPermission(member, 'email.view'));
      const archiveMailVersion = includeEmail ? runtime.archiveMailVersion() : null;
      const includeTasks = leadId && runtime.readOperationalTasks
        && ['tasks.view','tasks.view_team','tasks.manage'].some(capability => hasPermission(member,capability));
      const calendarRead = leadId && ['calendar.view','calendar.view_team'].some(capability => hasPermission(member,capability));
      const includeAppointments = calendarRead && runtime.readCalendarArchive;
      const includeTranscripts = calendarRead && runtime.readMeetingArchive;
      const calendarVersion = includeAppointments || includeTranscripts ? runtime.calendarAccessVersion() : null;
      const checkAccess = async tx => {
        const viewer = await currentMember(request, tx);
        runtime.assertLeadAccessVersion(leadAccessVersion);
        if (includeEmail) runtime.assertArchiveMailVersion(archiveMailVersion);
        if (calendarVersion !== null) runtime.assertCalendarAccessVersion(calendarVersion);
        return viewer;
      };
      const exported = await exportInboxContacts({
        readLeads: remainingBytes => runtime.exportableContacts({ leadId, checkAccess, remainingBytes }),
        includeWhatsAppHistory: hasPermission(member, 'inbox.view'),
        readPage: (id, before, maximumBytes) => runtime.readContactHistoryPage(id, before, maximumBytes, checkAccess),
        readEmail: includeEmail ? (ids, bytes) => runtime.readContactEmailHistory(ids, bytes, checkAccess, leadId) : undefined,
        readTasks: includeTasks ? id => runtime.readOperationalTasks({ leadId:id }, checkAccess, { complete:true }) : undefined,
        readAppointments: includeAppointments ? id => runtime.readCalendarArchive({ leadId:id }, checkAccess, { complete:true }) : undefined,
        readTranscripts: includeTranscripts ? (id, bytes) => runtime.readMeetingArchive({ leadId:String(id) }, checkAccess,
          { complete:true, exportMaximumBytes:bytes, checkAccess }) : undefined,
        checkAccess
      });
      response.setHeader('Cache-Control','no-store');
      return json(response, 200, exported, contactExportResponseLimit);
    }
    const chat=hasPermission(user,'inbox.view'),mail=hasPermission(user,'email.view');
    const leads=crm.leads().filter(lead=>canAccessLead(user,lead)&&['whatsapp','email'].includes(lead.channel));
    const histories=new Map();
    let chatBytes=0;
    if(chat) for(const lead of leads){
      const history=await crm.chatHistory(lead.id);
      requireLeadAccess(await currentMember(),crm.get(lead.id));
      for(const message of history)chatBytes+=Buffer.byteLength(JSON.stringify(message));
      if(chatBytes>contactExportResponseLimit)throw new RequestError(422,'O histórico excede o limite de tamanho desta operação.');
      histories.set(lead.id,history);
    }
    const member=await currentMember();
    const accountIds=mail?runtime.emailService.listAccounts({includeArchived:true}).filter(account=>canReadMailbox(member,account)).map(account=>account.id):[];
    const rows=leads.map(({id})=>{
      const lead=requireLeadAccess(member,crm.get(id));
      const row={lead_id:lead.id,nome:lead.name,telefone:lead.address.endsWith('@s.whatsapp.net')?lead.address.split('@')[0]:'',
        email:lead.email||(lead.channel==='email'?lead.address:'')};
      if(chat||mail){
        const messages=(histories.get(lead.id)??[]).map(message=>({...message,canal:lead.channel}));
        const emails=mail?runtime.emailService.exportMessages(lead.id,accountIds):[];
        row.historico=messages.concat(emails).sort((a,b)=>Date.parse(a.data)-Date.parse(b.data));
      }
      return row;
    });
    return json(response,200,{rows,includesHistory:chat||mail},contactExportResponseLimit);
  }
  if(path==='/api/whatsapp-ad-ranking'&&method==='GET'){
    const snapshot=crm.analyticsSnapshot(),visible=new Set(snapshot.leads.filter(lead=>canAccessLead(user,lead)).map(lead=>lead.id));
    return json(response,200,{rows:adRanking(snapshot,visible)});
  }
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
  if(path==='/api/mail/settings'){
   if(method==='GET')return json(response,200,mailer.status());
   if(method==='PUT')return json(response,200,await mailer.configure(await readWorkspaceJson(request,16*1024)));
   if(method==='DELETE')return json(response,200,await mailer.clear());
  }
  if(path==='/api/mail/test'&&method==='POST')return json(response,200,await mailer.test());
  if(path==='/api/mail/send-test'&&method==='POST')return json(response,200,await mailer.sendTest(user.email));
  if(path==='/api/team/invitations'&&method==='GET'){const status=mailer.status();return json(response,200,{...auth.invitations(request),mail:{configured:status.configured,verified:status.verified,localOnly:status.localOnly||!status.publicBaseUrl}});}
  const invitationAction=/^\/api\/team\/invitations\/([a-f0-9-]{36})(?:\/(resend))?$/.exec(path);
  if(invitationAction&&method==='DELETE'&&!invitationAction[2])return json(response,200,auth.revokeInvitation(invitationAction[1],request));
  if((path==='/api/team/invitations'&&method==='POST')||(invitationAction?.[2]==='resend'&&method==='POST')){
   const settings=mailer.status();
   if(!settings.configured)throw new RequestError(409,'Configure e teste o e-mail de envio na seção Equipe antes de convidar pessoas.');
   if(settings.localOnly||!settings.publicBaseUrl)throw new RequestError(409,'Configure um domínio público HTTPS do CRM para que a pessoa consiga abrir o convite.');
   const created=invitationAction?auth.resendInvitation(invitationAction[1],request,{publicBaseUrl:settings.publicBaseUrl}):auth.createInvitation(await readWorkspaceJson(request,32*1024),request,{publicBaseUrl:settings.publicBaseUrl});
   const invite=created.invitation;
   let delivery,deliveryError;
   try{
    delivery=await mailer.sendInvitation({to:invite.email,name:invite.name,workspaceName:invite.workspaceName,inviterName:user.name||user.email,roleLabel:invite.roleLabel,permissionsSummary:invite.permissionLabels,url:created.url,expiresAt:invite.expiresAt});
   }catch(error){deliveryError=error.status?error.message:'O servidor de e-mail não confirmou o envio. Revise a conexão e tente reenviar.';}
   const delivered=auth.markInvitationDelivery(invite.id,{deliveryVersion:created.deliveryVersion,...(deliveryError?{status:'failed',error:deliveryError}:{status:'sent',sentAt:Date.parse(delivery.sentAt),messageId:delivery.messageId})});
   return json(response,invitationAction?200:201,delivered);
  }
    if(method==='GET'&&['/api/dashboard','/api/dashboard/export','/api/dashboard/export.pdf'].includes(path)){
      const filters=Object.fromEntries(params);
      let analysis=analytics,query=filters,validateAccess,dashboardTeam;
      if(runtime.readCommercialDashboard){
        const member=await currentMember();
        enforceRoutePermissions({user:member,path,method,params});
        query=dashboardQuery(member,filters);
        const {after,before}=analytics.prepareResponseTiming(query);
        const accessVersion=runtime.leadAccessVersion();
        runtime.assertLeadAccessVersion(accessVersion);
        const snapshot=await runtime.readCommercialDashboard({pipelineId:query.pipelineId,after,before},member);
        validateAccess=async()=>{
          await currentMember();
          runtime.assertLeadAccessVersion(accessVersion);
        };
        dashboardTeam=hasPermission(member,'dashboard.view_team')?await runtime.team():[member];
        analysis=createPostgresDashboardAnalysis({member,snapshot,team:dashboardTeam,userId:query.userId});
      }
      if(path==='/api/dashboard/export'){
        const csv=analysis.exportCsv(query);
        await validateAccess?.();
        response.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="follow-leadz-dashboard.csv"','Cache-Control':'no-store'});
        return response.end(csv);
      }
      const snapshot=analysis.dashboard(query);
      if(path==='/api/dashboard'){
        await validateAccess?.();
        return json(response,200,snapshot);
      }
      const readableChannel=['channels.view','channels.manage','inbox.view','inbox.reply'].some(cap=>hasPermission(user,cap));
      const channel=readableChannel?pool.listChannels({includeArchived:true}).find(item=>item.id===filters.channelId):null;
      const member=hasPermission(user,'dashboard.view_team')?(dashboardTeam??await runtime.team()).find(item=>item.id===filters.userId):{name:user.name||user.email};
      const bytes=await renderDashboardPdf(snapshot,{workspaceName:auth.getWorkspace(user.workspaceId)?.name||user.workspace?.name||'Follow Leadz CRM',filters:{...filters,channelName:channel?.name,userName:member?.name}});
      await validateAccess?.();
      response.writeHead(200,{'Content-Type':'application/pdf','Content-Length':bytes.length,'Content-Disposition':'attachment; filename="follow-leadz-dashboard.pdf"','Cache-Control':'no-store'});return response.end(bytes);
    }
    if(path==='/api/tracking'&&method==='GET'){const details=runtime.trackingDetails();if(!hasPermission(user,'tracking.manage')){delete details.url;delete details.token;}return json(response,200,details);}
    if(path==='/api/tracking/rotate'&&method==='POST')return json(response,200,runtime.rotateCapture());
    if(path==='/api/ai/actions/templates'&&method==='GET')return json(response,200,{templates:runtime.aiActions.templates()});
    if(path==='/api/ai/calendar-actions'&&method==='POST'){
      const input=await readWorkspaceJson(request,16*1024),kinds=input.kind==='both'?['calendar_availability','calendar_book']:[input.kind||'calendar_availability'];
      const calendar=runtime.operations.calendar(input.calendarId);
      for(const kind of kinds)requireNativeCalendarActionBinding(user,{nativeKind:kind,calendarId:calendar.id},{},runtime.operations);
      return json(response,201,{actions:ensureCalendarActions({registry:runtime.aiActions,calendar,kinds,actor:user,name:input.name,title:input.title})});
    }
    if(path==='/api/ai/actions'){
      if(method==='GET')return json(response,200,{actions:runtime.aiActions.list().map(action=>visibleAction(user,action)),canManage:hasPermission(user,'ai.manage')&&hasPermission(user,'integrations.manage')});
      if(method==='POST'){const input=requireNativeCalendarActionBinding(user,await readWorkspaceJson(request,128*1024),{},runtime.operations);return json(response,201,{action:visibleAction(user,runtime.aiActions.create(input))});}
    }
    const aiActionMatch=/^\/api\/ai\/actions\/([a-f0-9-]{36})(?:\/(preview))?$/.exec(path);
    if(aiActionMatch){const id=aiActionMatch[1];
      if(!aiActionMatch[2]&&method==='GET')return json(response,200,{action:visibleAction(user,runtime.aiActions.get(id))});
      if(!aiActionMatch[2]&&['PUT','PATCH'].includes(method)){const previous=runtime.aiActions.get(id),input=requireNativeCalendarActionBinding(user,await readWorkspaceJson(request,128*1024),previous,runtime.operations);return json(response,200,{action:visibleAction(user,runtime.aiActions.update(id,input))});}
      if(!aiActionMatch[2]&&method==='DELETE'){
        runtime.aiActions.get(id);
        const retained=new Set(runtime.aiActions.list().map(action=>action.id).filter(value=>value!==id));
        for(const agent of aiPlatform.listAgents())if(agent.actionIds?.includes(id))aiPlatform.updateAgent(agent.id,{actionIds:agent.actionIds.filter(value=>retained.has(value))});
        return json(response,200,runtime.aiActions.remove(id));
      }
      if(aiActionMatch[2]==='preview'&&method==='POST'){const input=await readWorkspaceJson(request,64*1024);return json(response,200,await runtime.aiActions.preview(id,input.arguments??input,{leadId:0,account:'preview',channelId:'preview',turnId:'preview',lead:{id:0,name:'Contato de teste',address:'simulacao'},isCurrent:()=>true}));}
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
      if(await aiPlatform.handleRoute({path,method,request,response,readJson:aiReadJson,json,ownerId:user.id}))return;
    }
    if (path === '/api/workflow-settings') {
      if (method === 'GET') return json(response, 200, runtime.settings());
      if (method === 'PUT') {
        const input = await readWorkspaceJson(request);
        const value = typeof input.webhookBaseUrl === 'string' ? input.webhookBaseUrl.trim().replace(/\/+$/, '') : '';
        if (value) {
          let url;try { url = new URL(value); } catch { throw new RequestError(400, 'Informe uma URL HTTPS válida.'); }
          if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new RequestError(400, 'Use apenas o domínio HTTPS público desta instalação.');
        }
        return json(response, 200, runtime.updateSettings({ webhookBaseUrl: value }));
      }
    }
    if (path === '/api/workflow-assets' && method === 'POST') {
      const input = await readWorkspaceJson(request, messageLimit);
      const media = await uploadedAttachment(input);
      const saved = crm.addQuickReply(input.name.slice(0,64), '', media);
      return json(response, 201, { quickId: saved.id, attachment: saved.attachment });
    }
    const workflowArchiveRoute = /^\/api\/workflows(?:\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?:\/(logs|test|run))?)?$/.exec(path);
    if(runtime.readWorkflowArchive&&workflowArchiveRoute){
      const id=workflowArchiveRoute[1]??null;
      const action=workflowArchiveRoute[2];
      const isHistory=action==='logs';
      const draftMode=params.get('drafts')==='1';
      const requireViewer=async tx=>{
        const member=await currentMember(request,tx);
        enforceRoutePermissions({user:member,path,method,params});
        return member;
      };
      if(action==='test'){
        if(method!=='POST'||!runtime.simulateWorkflowDraft)throw new RequestError(405,'Método indisponível para esta prévia.');
        const input=await readWorkspaceJson(request,256*1024);
        const replyVersion=runtime.savedReplyVersion();
        const preview=await runtime.simulateWorkflowDraft(id,input,requireViewer);
        await currentMember();
        if(replyVersion!==runtime.savedReplyVersion())throw new RequestError(409,'A biblioteca mudou. Execute a prévia novamente.');
        return json(response,200,preview);
      }
      if(action==='run'){
        if(!['GET','POST','PATCH'].includes(method)||!runtime.runLocalWorkflow)throw new RequestError(405,'Método indisponível para automações.');
        const input=method==='GET' ? Object.fromEntries(params) : await readWorkspaceJson(request,4096);
        const commandId=request.headers['idempotency-key'];
        const leadId=method==='GET' && /^[1-9][0-9]{0,15}$/.test(input.leadId??'') ? Number(input.leadId) : input.leadId;
        const revision=typeof input.version==='string'||Number.isSafeInteger(input.version)?String(input.version):'';
        const publication=method==='GET' && input.publication==='1';
        const scopeFlag=method==='GET' ? '1' : true;
        const sourceField=method!=='POST' && ['inboxWait','webhookWait'].find(field=>input[field]===scopeFlag);
        const waitSource=sourceField==='inboxWait' ? 'inbox' : sourceField==='webhookWait' ? 'webhook' : undefined;
        const allowedFields=method==='PATCH'?['leadId','version','commandId','restoreGeneration',...(sourceField?[sourceField]:[])]:
          publication?['leadId','version','publication']:['leadId','version',...(sourceField?[sourceField]:[])];
        if(Object.keys(input).some(key=>!allowedFields.includes(key))||!Number.isSafeInteger(leadId)||leadId<1
          ||!(/^[1-9][0-9]{0,18}$/).test(revision)||BigInt(revision)>9223372036854775807n){
          throw new RequestError(400,'Informe o contato e a versão da automação.');
        }
        if(method==='GET'){
          const receipt=await runtime.readLocalWorkflowRun({id,leadId,version:revision,publication,waitSource},requireViewer);
          await requireCurrentLead(leadId);
          return json(response,200,{receipt});
        }
        if(method==='PATCH'){
          const {commandId:waitId,restoreGeneration}=input;
          if(typeof waitId!=='string'||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).test(waitId)
            ||typeof restoreGeneration!=='string'||!(/^[1-9][0-9]{0,18}$/).test(restoreGeneration)
            ||BigInt(restoreGeneration)>9223372036854775807n){
            throw new RequestError(400,'Informe o comando e a geração da pausa para confirmar a retomada.');
          }
          const receipt=await runtime.resumeRestoredWorkflowWait({id,leadId,version:revision,commandId:waitId,restoreGeneration,waitSource},requireViewer);
          await requireCurrentLead(leadId);
          return json(response,200,receipt);
        }
        if(typeof commandId!=='string'||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).test(commandId)){
          throw new RequestError(400,'Informe a chave da execução.');
        }
        const receipt=await runtime.runLocalWorkflow({id,leadId,version:revision,commandId},requireViewer);
        await requireCurrentLead(leadId);
        const pending=receipt.waiting||receipt.publicationPending;
        if(!pending&&!receipt.blocked)publishUpdate();
        return json(response,pending?202:200,receipt);
      }
      if(!action&&runtime.mutateWorkflowDraft&&(['PUT','DELETE'].includes(method)&&id||method==='POST'&&!id)){
        const input=await readWorkspaceJson(request,512*1024);
        const flow=await runtime.mutateWorkflowDraft({id,input,commandId:request.headers['idempotency-key'],retire:method==='DELETE'},requireViewer);
        await currentMember();
        return json(response,method==='POST'?201:200,method==='DELETE'?{deleted:true}:{flow});
      }
      if(method!=='GET')throw new RequestError(405,'Método indisponível para automações.');
      if(draftMode&&runtime.readWorkflowDrafts&&!isHistory){
        const after=params.get('after');
        if(after!==null&&(id||!(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/).test(after))){
          throw new RequestError(400,'Informe uma página válida de rascunhos.');
        }
        const result=await runtime.readWorkflowDrafts({id,after},requireViewer);
        await currentMember();
        if(id&&!result)throw new RequestError(404,'Rascunho de automação indisponível para este acesso.');
        return json(response,200,id?{flow:result}:{...result,draftOnly:true});
      }
      const integer=(value,minimum)=>{
        if(value===null)return null;
        if(!/^(?:0|[1-9]\d{0,9})$/.test(value)||Number(value)<minimum||Number(value)>2147483647){
          throw new RequestError(400,'Informe uma página válida do catálogo.');
        }
        return Number(value);
      };
      const ordinal=id?integer(params.get('ordinal'),1):null;
      const after=!id||isHistory?integer(params.get('after'),0)??0:0;
      if(isHistory){
        if(ordinal===null)throw new RequestError(400,'Informe o ordinal da automação arquivada.');
        const result=await runtime.readWorkflowHistory({id,ordinal,after},requireViewer);
        await currentMember();
        return json(response,200,{...result,archiveOnly:true});
      }
      const catalog=await runtime.readWorkflowArchive({id,ordinal,after},requireViewer);
      await currentMember();
      if(!id)return json(response,200,{...catalog,archiveOnly:true});
      if(!catalog.flows.length)throw new RequestError(404,'Automação indisponível para este acesso.');
      return json(response,200,{flow:catalog.flows[0],archiveOnly:true});
    }
    if (path === '/api/workflows') {
      if (method === 'GET') return json(response, 200, workflows.list().map(flow=>visibleWorkflow(user,flow)));
      if (method === 'POST') return json(response, 201, visibleWorkflow(user,workflows.create(prepareWorkflowInput(user,await readWorkspaceJson(request, 512 * 1024)))));
    }
    const workflowMatch = /^\/api\/workflows\/([a-zA-Z0-9-]+)(?:\/(test|run|logs|webhook)(?:\/(rotate))?)?$/.exec(path);
    if (workflowMatch) {
      const [, id, action, rotate] = workflowMatch;
      if (!action) {
        if (method === 'GET') { const flow = workflows.get(id); if (!flow) throw new RequestError(404, 'Fluxo não encontrado.'); return json(response, 200, visibleWorkflow(user,flow)); }
        if (method === 'PUT') return json(response, 200, visibleWorkflow(user,workflows.update(id,prepareWorkflowInput(user,await readWorkspaceJson(request,512*1024),workflows.get(id)))));
        if (method === 'DELETE') { workflows.delete(id); return json(response, 200, { deleted: true }); }
      }
      if (action === 'logs' && method === 'GET') return json(response, 200, workflows.logs(id));
      if (action === 'webhook' && method === 'GET') return json(response, 200, webhookDetails(id));
      if (action === 'webhook' && rotate && method === 'POST') { workflows.rotateWebhook(id); return json(response, 200, webhookDetails(id)); }
      if (action === 'test' && method === 'POST') {const input=prepareWorkflowInput(user,await readWorkspaceJson(request,256*1024),workflows.get(id));return json(response,200,await workflows.simulate(id,input));}
      if (action === 'run' && method === 'POST') {
        const { leadId, message, fields, channelId } = await readWorkspaceJson(request);
        const lead = Number.isSafeInteger(leadId) && crm.get(leadId);
        requireLeadAccess(user,lead);
        const delivery=deliveryFor(lead,{channelId});
        const result = await workflows.run(id, leadId, { incoming: message || '', fields, account:delivery.account });
        publishUpdate(); return json(response, 201, result);
      }
    }
    if (method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path];
      const contents = await readFile(new URL(`./public/${file}`, import.meta.url));
      response.writeHead(200, { 'Content-Type': type });
      return response.end(contents);
    }
    if (method === 'GET' && path === '/api/events') {
      const checkAccess = auth.readSession ? () => {
        const active=auth.readSession(request);
        return active?.id===user.id&&active.workspaceId===user.workspaceId;
      } : () => currentMember().then(() => true, () => false);
      if (!await checkAccess()) throw new RequestError(401, 'A sessão ou conta ativa foi alterada.');
      if (response.destroyed || response.writableEnded) return;
      const binding = authority.binding;
      if ([...subscribers].filter(stream => stream.crmSessionBinding === binding && !stream.writableEnded).length >= 8) {
        throw new RequestError(429, 'Limite de abas com atualização em tempo real para esta sessão.');
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      response.write('event: inbox\ndata: ready\n\n');
      response.crmArchiveMailEvents=Boolean(runtime.archiveMailEvent&&hasPermission(user,'email.view'));
      if(response.crmArchiveMailEvents)response.write(runtime.archiveMailEvent());
      response.crmSessionBinding=binding;
      response.crmSessionCurrent=checkAccess;
      subscribers.add(response);
      const heartbeat = setInterval(() => {
        void writeAuthorizedInboxEvent(response, ': heartbeat\n\n');
      }, 20000);
      response.on('close', () => {
        subscribers.delete(response);
        clearInterval(heartbeat);
      });
      return;
    }
    const labelAccount = whatsapp.account() ?? runtime.lastLabelAccount;
    const nativeCatalog = pool.listChannels().flatMap(channel => channel.account ? crm.nativeLabels(channel.account).map(label => ({...label,channelId:channel.id,account:channel.account})) : []);
    const nativeForLead = id => pool.listChannels({includeArchived:true}).flatMap(channel => channel.account ? crm.nativeForLead(channel.account,id).map(label=>({...label,channelId:channel.id,account:channel.account})) : []);
    const leadChannels = id => (crm.getLeadChannels(id)||[]).map(item => {
      const metadata=pool.listChannels({includeArchived:true}).find(channel=>channel.id===item.channelId);return {...item,name:metadata?.name||'Número anterior',number:metadata?.number||item.account?.split('@')[0]||null,state:metadata?.state||'archived'};
    });
    if (method === 'GET' && path === '/api/board') {
      if (runtime.readBoard) {
        const member = await currentMember();
        const leadAccessVersion = runtime.leadAccessVersion();
        const board = await runtime.readBoard({ pipelineId: params.get('pipelineId'), canRead: lead => canAccessLead(member, lead),
          includeHistory: hasPermission(member, 'inbox.view'), checkAccess: currentMember });
        const active = await currentMember();
        runtime.assertLeadAccessVersion(leadAccessVersion);
        return json(response, 200, { ...board, leads: board.leads.map(lead => visibleLead(active, lead)) }, historyPageResponseLimit);
      }
      const leads=crm.leads().filter(lead=>{try{requireLeadAccess(user,lead);return true;}catch{return false;}}).map(lead=>({...visibleLead(user,lead),optedOut:crm.optedOut(lead.id),channels:leadChannels(lead.id),nativeLabels:lead.channel==='whatsapp'?nativeForLead(lead.id):[]}));
      const selectedPipelineId=params.get('pipelineId')||crm.defaultPipelineId();crm.getPipeline(selectedPipelineId);const pipelines=crm.listPipelines().map(item=>({...item,leadCount:leads.filter(lead=>lead.pipeline_id===item.id).length}));
      return json(response,200,{stages:crm.pipeline(selectedPipelineId),selectedPipelineId,defaultPipelineId:crm.defaultPipelineId(),pipelines,leads,nativeLabels:nativeCatalog,channels:pool.listChannels({includeArchived:params.get('includeArchived')==='1'}),defaultChannelId:pool.defaultId()});
    }
    if (method === 'GET' && path === '/api/ai-providers') return json(response, 200, await aiPlatform.providers());
    if (path === '/api/automation') {
      const account = whatsapp.account();
      if (!account) throw new RequestError(409, 'Conecte o WhatsApp para configurar automações.');
      if (method === 'GET') return json(response, 200, crm.autoConfig(account));
      if (method === 'PUT') {
        const data = await readWorkspaceJson(request, 256 * 1024);
        const welcome = data.welcomeEnabled ? requiredText(data.welcome, 4000)
          : typeof data.welcome === 'string' ? data.welcome.trim().slice(0, 4000) : '';
        const graph = data.graph ? checkedGraph(data.graph, crm.autoConfig(account).graph) : null;
        if (data.graphEnabled && !graph) throw new RequestError(400, 'Configure o fluxo antes de ativar.');
        const config = { welcome, welcomeEnabled: data.welcomeEnabled === true, graph, graphEnabled: data.graphEnabled === true };
        const ai = data.ai === undefined ? crm.autoConfig(account).ai : checkedAi(data.ai);
        if (ai) config.ai = ai;
        if (whatsapp.account() !== account) throw new RequestError(409, 'A conta do WhatsApp mudou. Reabra as configurações.');
        crm.saveAutoConfig(account, config);
        return json(response, 200, config);
      }
    }
    if (path === '/api/campaigns') {
      const account = whatsapp.account();
      if (account) runtime.lastCampaignAccount = account;
      if (method === 'GET') return json(response, 200, crm.campaigns(account ?? runtime.lastCampaignAccount));
      if (method === 'POST') {
        if (!account || !whatsappEnabled) throw new RequestError(409, 'Conecte o WhatsApp para iniciar.');
        const data = await readWorkspaceJson(request);
        if (data.consent !== true || data.acceptRisk !== true) {
          throw new RequestError(400, 'Confirme o consentimento dos contatos e o aviso de risco.');
        }
        if (!Array.isArray(data.leads) || !data.leads.length || data.leads.length > 100
            || new Set(data.leads).size !== data.leads.length || data.leads.some(id => !Number.isSafeInteger(id)
              || crm.get(id)?.channel !== 'whatsapp' || (()=>{try{requireLeadAccess(user,crm.get(id));return false;}catch{return true;}})() || crm.optedOut(id))) {
          throw new RequestError(400, 'Selecione de 1 a 100 contatos do WhatsApp que não pediram saída.');
        }
        const interval = data.interval;
        const duration = data.duration;
        if (!Number.isSafeInteger(interval) || interval < 10 || interval > 86400
            || !Number.isSafeInteger(duration) || duration < 10 || duration > 7 * 86400) {
          throw new RequestError(400, 'Use intervalo de 10 segundos a 24 horas e duração de até 7 dias.');
        }
        const flow = Number.isSafeInteger(data.flowId) && crm.flow(data.flowId);
        if (data.flowId !== undefined && !flow) throw new RequestError(400, 'Selecione um roteiro válido.');
        const steps = flow ? flow.steps : [{ ...savedContent(data), delay: 0 }];
        const estimate = (data.leads.length * steps.length - 1) * interval
          + data.leads.length * steps.reduce((sum, step) => sum + step.delay, 0);
        if (duration <= estimate) throw new RequestError(400, `A duração precisa superar ${estimate} segundos para comportar os intervalos.`);
        if (crm.campaigns(account).some(item => item.remaining > 0)) {
          throw new RequestError(409, 'Já existe um disparo ativo nesta conta.');
        }
        const id = crm.startCampaign(account, requiredText(data.title, 64), data.leads, steps, interval, duration, Date.now());
        publishUpdate();
        return json(response, 201, { id });
      }
    }
    const campaignMatch = path.match(/^\/api\/campaigns\/(\d+)$/);
    if (method === 'DELETE' && campaignMatch) {
      crm.cancelCampaign(whatsapp.account() ?? runtime.lastCampaignAccount, Number(campaignMatch[1]));
      publishUpdate();
      return json(response, 200, { cancelled: true });
    }
    if (path === '/api/flows') {
      if (method === 'GET') return json(response, 200, crm.flows());
      if (method === 'POST') {
        const data = await readWorkspaceJson(request, 256 * 1024);
        const title = requiredText(data.title, 64);
        if (!Array.isArray(data.steps) || data.steps.length < 2 || data.steps.length > 20) {
          throw new RequestError(400, 'Inclua de 2 a 20 passos no roteiro.');
        }
        const steps = data.steps.map((step, index) => {
          const delay = index ? step?.delay : 0;
          if (!Number.isSafeInteger(delay) || delay < 0 || delay > 7 * 86400) {
            throw new RequestError(400, 'O intervalo deve ser de 0 a 604800 segundos.');
          }
          if (step?.quickId !== undefined) {
            const saved = Number.isSafeInteger(step.quickId) && crm.quickReply(step.quickId);
            if (!saved) throw new RequestError(400, 'Uma das mensagens salvas não está mais disponível.');
            return { body: saved.body, audio_id: saved.audio_id, delay };
          }
          return { body: requiredText(step?.body, 4000), audio_id: null, delay };
        });
        return json(response, 201, crm.addFlow(title, steps));
      }
    }
    const flowMatch = path.match(/^\/api\/flows\/(\d+)$/);
    if (method === 'DELETE' && flowMatch) {
      crm.deleteFlow(Number(flowMatch[1]));
      return json(response, 200, { deleted: true });
    }
    const startFlowMatch = path.match(/^\/api\/leads\/(\d+)\/flows$/);
    if (method === 'POST' && startFlowMatch) {
      const { flowId, channelId } = await readWorkspaceJson(request);
      const scheduler = auth.requirePermission(request, 'inbox.reply', runtime.workspaceId);
      const lead = requireLeadAccess(scheduler, crm.get(Number(startFlowMatch[1])));
      const flow = Number.isSafeInteger(flowId) && crm.flow(flowId);
      if (!flow) throw new RequestError(404, 'Roteiro ou conversa indisponível.');
      const delivery = deliveryFor(lead, { channelId });
      if (crm.schedules(lead.id).some(job => job.run_id && ['pending', 'waiting', 'sending'].includes(job.status))) {
        throw new RequestError(409, 'Já existe um roteiro ativo nesta conversa.');
      }
      const runId = crm.startFlow(lead.id, delivery.account, flow.steps, new Date().toISOString(), { channelId: delivery.channelId, userId: scheduler.id });
      publishUpdate();
      return json(response, 201, { runId });
    }
    if (method === 'PUT' && path === '/api/pipeline') {
      const { stages, pipelineId } = await readWorkspaceJson(request);
      if (runtime.savePipelineStages) {
        const saved = await runtime.savePipelineStages(pipelineId, stages, requirePipelineEditor, { existingIdsOnly: true });
        publishUpdate();
        return json(response, 200, saved.stages);
      }
      const selected = pipelineId === undefined ? crm.defaultPipelineId() : pipelineId;
      const existing = new Set(crm.pipeline(selected).map(([id]) => id));
      if (!Array.isArray(stages) || stages.length < existing.size || stages.length > 40) {
        throw new RequestError(400, 'Mantenha as etapas existentes e use até 40 etapas.');
      }
      const seen = new Set();
      const names = new Set();
      const rows = stages.map(stage => {
        const id = stage?.id ?? null;
        const name = requiredText(stage?.name, 48);
        const key = name.normalize('NFC').toLocaleLowerCase('pt-BR');
        if (names.has(key)) throw new RequestError(400, 'Use um nome diferente para cada etapa.');
        names.add(key);
        if (id !== null) {
          if (!existing.has(id) || seen.has(id)) throw new RequestError(409, 'O funil mudou. Reabra o editor.');
          seen.add(id);
        }
        return { id, name };
      });
      if (seen.size !== existing.size) throw new RequestError(409, 'O funil mudou. Reabra o editor.');
      const result = crm.savePipeline(rows,selected);
      publishUpdate();
      return json(response, 200, result);
    }
    const archivedReplyPath = /^\/api\/quick-replies(?:\/([1-9]\d{0,18})\/attachment)?$/.exec(path);
    if (runtime.readSavedReplyArchive && method === 'GET' && archivedReplyPath) {
      const version = runtime.savedReplyVersion();
      const id = archivedReplyPath[1] ?? null, after = params.get('after') ?? '0';
      const maximum = 9223372036854775807n;
      if (!/^(?:0|[1-9]\d{0,18})$/.test(after) || BigInt(after) > maximum || (id && BigInt(id) > maximum)) {
        throw new RequestError(400, 'Informe uma posição válida da biblioteca.');
      }
      const result = await runtime.readSavedReplyArchive({ after, id }, async tx => {
        const member = await currentMember(request, tx);
        enforceRoutePermissions({ user:member,path,method,params });
      });
      if (!id) {
        const member = await currentMember();
        if (version !== runtime.savedReplyVersion()) throw new RequestError(409, 'A biblioteca mudou. Atualize a lista.');
        return json(response, 200, { ...result, archiveOnly:true, writable:hasPermission(member,'quickReplies.manage') });
      }
      if (!result) throw new RequestError(404, 'Anexo indisponível para este acesso.');
      const clear = () => result.bytes.fill(0);
      try {
        await currentMember();
        if (version !== runtime.savedReplyVersion()) throw new RequestError(409, 'A biblioteca mudou. Atualize a lista.');
        if (response.destroyed || response.writableEnded) { clear(); return; }
        response.once('finish', clear);
        response.once('close', clear);
        return sendAttachment(response, { ...result, kind:'document' });
      } catch (error) { clear(); throw error; }
    }
    const nativeRetirement = /^\/api\/quick-replies\/([1-9]\d{0,18})$/.exec(path);
    if (runtime.mutateSavedReply && (path==='/api/quick-replies' && method==='POST' || nativeRetirement && method==='DELETE')) {
      const id = nativeRetirement?.[1], commandId=request.headers['idempotency-key'];
      if (id && BigInt(id)>9223372036854775807n) throw new RequestError(400,'Informe uma mensagem salva válida.');
      if (typeof commandId!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(commandId)) {
        throw new RequestError(400,'Informe uma chave de idempotência válida para a biblioteca.');
      }
      const authorize = async tx => {
        const member=await currentMember(request,tx);
        enforceRoutePermissions({user:member,path,method,params});
        return member;
      };
      if (id) {
        const result=await runtime.mutateSavedReply({id,commandId},authorize);
        await currentMember();
        return json(response,200,result);
      }
      const data=await readWorkspaceJson(request,messageLimit);
      if (Object.keys(data).some(field=>!['title','body','upload','audio'].includes(field)) || (data.upload && data.audio!==undefined)) {
        throw new RequestError(400,'Confira o formato da mensagem salva.');
      }
      const title=requiredText(data.title,64);
      if (data.body!==undefined && (typeof data.body!=='string'||data.body.length>16_000)) throw new RequestError(400,'Confira o texto da mensagem.');
      if (data.upload!==undefined && (!data.upload || typeof data.upload!=='object' || Array.isArray(data.upload)
        || Object.keys(data.upload).some(field=>!['name','mime','mode','data'].includes(field))
        || typeof data.upload.name!=='string'||data.upload.name.length>240
        || (data.upload.mime!==undefined&&(typeof data.upload.mime!=='string'||data.upload.mime.length>120))
        || !['audio','media','document'].includes(data.upload.mode)||typeof data.upload.data!=='string')) {
        throw new RequestError(400,'Confira o anexo.');
      }
      if (data.audio!==undefined && typeof data.audio!=='string') throw new RequestError(400,'Confira o áudio.');
      const upload=data.upload;
      const descriptor=upload?[upload.name,upload.mime,upload.mode]:null;
      const requestFingerprint=createHash('sha256').update(JSON.stringify([title,data.body??null,descriptor,data.audio!==undefined]))
        .update('\0').update(upload?.data??data.audio??'').digest('hex');
      const version=runtime.savedReplyVersion();
      const replay=await runtime.savedReplyReceipt(commandId,requestFingerprint,authorize);
      if (replay) {
        await currentMember();
        if (version!==runtime.savedReplyVersion()) throw new RequestError(409,'A biblioteca mudou. Repita a operação.');
        return json(response,201,replay);
      }
      let media;
      try {
        if (data.upload) {
          media=await uploadedAttachment(upload);
        } else if (data.audio!==undefined) {
          media=await uploadedAttachment({name:'Gravação.ogg',mode:'audio',data:data.audio});
        }
        const body=media?attachmentMessageBody(data.body??'',media):requiredText(data.body,4000);
        const result=await runtime.mutateSavedReply({commandId,input:{title,body},requestFingerprint,media},authorize);
        await currentMember();
        return json(response,201,result);
      } finally { media?.bytes.fill(0); }
    }
    if (path === '/api/quick-replies') {
      if (method === 'GET') return json(response, 200, crm.quickReplies());
      if (method === 'POST') {
        const data = await readWorkspaceJson(request, messageLimit);
        const title = requiredText(data.title, 64);
        if (data.upload || data.quickId !== undefined) {
          const payload = await messagePayload(data);
          return json(response, 201, crm.addQuickReply(title, payload.body, payload.audio_id));
        }
        if (data.audio === undefined) return json(response, 201, crm.addQuickReply(title, requiredText(data.body, 4000)));
        if (typeof data.audio !== 'string' || data.audio.length > 11184812 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.audio)) {
          throw new RequestError(400, 'Selecione um áudio de até 8 MB.');
        }
        const input = Buffer.from(data.audio, 'base64');
        if (input.length > 8 * 1024 * 1024) throw new RequestError(400, 'Selecione um áudio de até 8 MB.');
        const audio = await convertVoiceNote(input).catch(error => { throw new RequestError(422, error.message); });
        return json(response, 201, crm.addQuickReply(title, '[Áudio] ' + title, audio));
      }
    }
    const quickMatch = path.match(/^\/api\/quick-replies\/(\d+)$/);
    if (method === 'DELETE' && quickMatch) {
      crm.deleteQuickReply(Number(quickMatch[1]));
      return json(response, 200, { deleted: true });
    }
    const mediaMatch = path.match(/^\/api\/(audio|media)\/(\d+)$/);
    if (method === 'GET' && mediaMatch) {
      const mediaId=Number(mediaMatch[2]);
      const canReadMedia = member => demoWriter ? hasPermission(member,'inbox.view') : canReadAttachment(member,crm,mediaId);
      if(!canReadMedia(user))throw new RequestError(404,'Anexo indisponível.');
      const media = await crm.attachment(mediaId, {canReadLead:async(id, authorityLead)=>{
        const member=await currentMember();
        return canReadMedia(member)&&(!runtime.loadLead || authorityLead?.channel!=='email')
          &&canAccessLead(member,runtime.loadLead ? authorityLead : crm.get(id));
      }});
      let allowed=false;
      try {
        if (media && (mediaMatch[1] !== 'audio' || media.kind === 'audio')) {
          const leadAccessVersion = runtime.leadAccessVersion?.();
          const lead = media.authorizedLeadId === undefined ? null : runtime.loadLead
            ? await runtime.loadLead(media.authorizedLeadId, { commercial: false }) : crm.get(media.authorizedLeadId);
          const member=await currentMember();
          runtime.assertLeadAccessVersion?.(leadAccessVersion);
          allowed=canReadMedia(member) && (!runtime.loadLead || lead?.channel!=='email') &&
            (media.authorizedLeadId===undefined||canAccessLead(member,lead));
        }
        if(!allowed)throw new RequestError(404,'Anexo indisponível.');
      } finally { if(!allowed&&media?.authorizedLeadId!==undefined)media.bytes.fill(0); }
      return sendAttachment(response, media, request.headers.range);
    }
    const channelMatch=/^\/api\/channels\/([a-zA-Z0-9-]+)(?:\/(connect|disconnect))?$/.exec(path);
    if(runtime.readOfflineWhatsAppCatalog&&method==='GET'&&(path==='/api/channels'||path==='/api/channel'||channelMatch&&!channelMatch[2])){
      const listing=path==='/api/channels';
      let selectedId=channelMatch?.[1]??params.get('channelId');
      const result=await runtime.readOfflineWhatsAppCatalog({includeArchived:listing?params.get('includeArchived')==='1':Boolean(selectedId)},async tx=>{
        const member=await currentMember(request,tx);
        enforceRoutePermissions({user:member,path,method,params});
      });
      await currentMember();
      if(listing) {
        const canConfigure = hasPermission(user, 'channels.manage');
        return json(response, 200, canConfigure ? { ...result, canConfigure } : result);
      }
      selectedId ??= result.defaultChannelId;
      const channel=selectedId&&result.channels.find(item=>item.id===selectedId);
      if(selectedId&&!channel)throw new RequestError(404,'Número de WhatsApp não encontrado.');
      if(channelMatch)return json(response,200,{...channel,archiveOnly:true});
      return json(response,200,{state:'offline',...channel,channelId:selectedId,onlineCount:0,
        totalChannels:result.channels.filter(item=>!item.archived).length,archiveOnly:true});
    }
    if (runtime.mutateWhatsAppConfiguration && (path === '/api/channels' && method === 'POST'
      || channelMatch && !channelMatch[2] && ['PATCH', 'DELETE'].includes(method))) {
      const action = method === 'POST' ? 'create' : method === 'DELETE' ? 'archive' : 'update';
      const id = action === 'create' ? request.headers['idempotency-key'] : channelMatch[1];
      const input = action === 'archive' ? {} : await readWorkspaceJson(request, 2048);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RequestError(400, 'Informe os dados do canal.');
      const channel = await runtime.mutateWhatsAppConfiguration({ action, id, input }, async tx => {
        const member = await currentMember(request, tx);
        enforceRoutePermissions({ user: member, path, method, params });
      });
      await currentMember();
      return json(response, action === 'create' ? 201 : 200, channel);
    }
    if (path === '/api/channels') {
      if(method==='GET')return json(response,200,{channels:pool.listChannels({includeArchived:params.get('includeArchived')==='1'}),defaultChannelId:pool.defaultId()});
      if(method==='POST'){const input=await readWorkspaceJson(request);return json(response,201,pool.create({name:input.name}));}
    }
    if(channelMatch){const [,channelId,action]=channelMatch;
      if(!action&&method==='GET')return json(response,200,pool.status(channelId,{includeQr:params.get('pairing')==='1'&&hasPermission(user,'channels.manage')}));
      if(!action&&method==='PATCH'){const input=await readWorkspaceJson(request);if(input.isDefault===true)pool.setDefaultId(channelId);if(input.name!==undefined)pool.update(channelId,{name:input.name});publishUpdate();return json(response,200,pool.get(channelId));}
      if(!action&&method==='DELETE')return json(response,200,await pool.remove(channelId));
      if(action==='connect'&&method==='POST'){const input=await readWorkspaceJson(request);if(input.fresh!==undefined&&typeof input.fresh!=='boolean')throw new RequestError(400,'Parâmetro de pareamento inválido.');return json(response,200,await pool.connect(channelId,{fresh:input.fresh===true}));}
      if(action==='disconnect'&&method==='POST')return json(response,200,await pool.disconnect(channelId));
    }
    if(method==='GET'&&path==='/api/channel'){
      const selected=params.get('channelId')||pool.defaultId();
      const status=selected?pool.status(selected,{includeQr:params.get('pairing')==='1'&&hasPermission(user,'channels.manage')}):{state:'offline'};
      const online=pool.listChannels().filter(item=>item.state==='online').length;
      return json(response,200,{...status,channelId:selected,onlineCount:online,totalChannels:pool.listChannels().length});
    }
    if(method==='POST'&&path==='/api/channel/connect'){
      const input=await readWorkspaceJson(request);if(input.fresh!==undefined&&typeof input.fresh!=='boolean')throw new RequestError(400,'Parâmetro de pareamento inválido.');
      return json(response,200,await pool.connect(input.channelId||pool.defaultId(),{fresh:input.fresh===true}));
    }
    if (method === 'POST' && path === '/api/demo/inbound') {
      const data = await readWorkspaceJson(request);
      const address = requiredText(data.address, 40).toLowerCase();
      if (runtime.receiveDemoContact) {
        const name = requiredText(data.name, 100);
        const body = requiredText(data.body, 4000);
        if (address.length > 40 || ![address, name, body].every(value => value.isWellFormed())
          || Object.keys(data).some(field => !['address', 'name', 'body', 'channelId'].includes(field))
          || (data.channelId !== undefined && data.channelId !== 'demo')) {
          throw new RequestError(400, 'Informe endereço, nome e mensagem para o canal de demonstração.');
        }
        const keys=request.headersDistinct['idempotency-key'];
        if(keys && (keys.length!==1 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(keys[0]))) {
          throw new RequestError(400,'Informe uma chave válida para a entrada da conversa.');
        }
        const result = await runtime.receiveDemoContact({ address, name, body, commandId:keys?.[0] }, async tx => {
          const member = await currentMember(request, tx);
          enforceRoutePermissions({ user: member, path, method, params });
          return member;
        });
        if(!result.replayed)publishUpdate();
        return json(response, result.replayed ? 200 : 201, result.lead ? visibleLead(result.actor, result.lead) : { id: result.contactId });
      }
      const lead = crm.receive({
        channel: 'demo', address, name: requiredText(data.name, 100),
        body: requiredText(data.body, 4000), externalId: randomUUID(), account: 'demo', channelId:data.channelId||'demo', traffic:runtime.trafficOf(data)
      });
      crm.assignLead(lead.id,{id:user.id,name:user.name||user.email},actor);
      publishUpdate();
      return json(response, 201, visibleLead(user,crm.get(lead.id)));
    }

    const scheduleMatch = path.match(/^\/api\/leads\/(\d+)\/scheduled(?:\/(\d+|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}))?$/);
    if (scheduleMatch) {
      const leadId = Number(scheduleMatch[1]);
      if (runtime.cancelDurableSchedule) {
        const assertCurrent = tx => requireCurrentLead(leadId, tx);
        if (method === 'DELETE' && scheduleMatch[2]) {
          await assertCurrent();
          const cancelled = await runtime.cancelDurableSchedule(leadId, scheduleMatch[2], assertCurrent);
          await assertCurrent();
          if (!cancelled) throw new RequestError(409, 'O envio já começou ou foi cancelado.');
          publishUpdate();
          return json(response, 200, { cancelled: true });
        }
        if (method === 'POST' && !scheduleMatch[2]) {
          const data = await readWorkspaceJson(request, messageLimit);
          const date = new Date(data.dueAt);
          if (typeof data.dueAt !== 'string' || !Number.isFinite(date.getTime())) {
            throw new RequestError(400, 'Escolha uma data e hora futuras.');
          }
          const job = await acceptDurableSend(data, await assertCurrent(), date.toISOString());
          publishUpdate();
          return json(response, 201, job);
        }
      }
      const jobId = scheduleMatch[2] && (/^\d+$/.test(scheduleMatch[2]) ? Number(scheduleMatch[2]) : scheduleMatch[2]);
      if (method === 'DELETE' && jobId) {
        if (!crm.cancelSchedule(leadId, jobId).changes) throw new RequestError(409, 'O envio já começou ou foi cancelado.');
        publishUpdate();
        return json(response, 200, { cancelled: true });
      }
      if (method === 'POST' && !scheduleMatch[2]) {
        const data = await readWorkspaceJson(request, messageLimit);
        const { body, audio_id } = await messagePayload(data);
        const scheduler = auth.requirePermission(request, 'inbox.reply', runtime.workspaceId);
        const lead = requireLeadAccess(scheduler, crm.get(leadId));
        const date = new Date(data.dueAt);
        if (typeof data.dueAt !== 'string' || !Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) {
          throw new RequestError(400, 'Escolha uma data e hora futuras.');
        }
        const delivery = deliveryFor(lead, { channelId: data.channelId });
        if (crm.schedules(lead.id).filter(job => job.status === 'pending').length >= 50) {
          throw new RequestError(409, 'Esta conversa já tem 50 agendamentos pendentes.');
        }
        const job = crm.addSchedule(lead.id, date.toISOString(), body, audio_id, delivery.account, { channelId: delivery.channelId, userId: scheduler.id });
        publishUpdate();
        return json(response, 201, job);
      }
    }

    const metricsMatch=/^\/api\/leads\/(\d+)\/metrics$/.exec(path);
    if (metricsMatch && method === 'GET' && runtime.readLeadResponseHistory) {
      const id = Number(metricsMatch[1]);
      const query = Object.fromEntries(params);
      requireCapability('inbox.view');
      const authorize = async tx => {
        const member = await currentMember(request,tx);
        enforceRoutePermissions({user:member,path,method,params});
        if (!hasPermission(member,'inbox.view')) throw new RequestError(403, 'Seu acesso não permite medir esta conversa.');
        return member;
      };
      const version = runtime.leadAccessVersion();
      const timing = analytics.prepareResponseTiming(query);
      const {messages, sessions} = await runtime.readLeadResponseHistory(id, { ...query, after:timing.after, before:timing.before }, authorize);
      await authorize();
      runtime.assertLeadAccessVersion(version);
      return json(response,200,{ leadId:id, ...timing.measure(messages,sessions), coverage:'native_demo_chat' });
    }
    if(metricsMatch&&method==='GET'){const result=analytics.leadMetrics(Number(metricsMatch[1]),Object.fromEntries(params));if(!result)throw new RequestError(404,'Lead não encontrado.');return json(response,200,result);}
    const match = path.match(/^\/api\/leads\/(\d+)$/);
    const lead = match && (postgresLead ?? crm.get(Number(match[1])));
    if (lead) {
      if (method === 'GET') {
        const before = Number(params.get('before'));
        if (params.has('before') && (!Number.isSafeInteger(before) || before < 1)) {
          throw new RequestError(400, 'Referência do histórico inválida.');
        }
        const viewInbox=hasPermission(user,'inbox.view')&&(!runtime.loadLead||lead.channel!=='email');
        const page=viewInbox ? await crm.page(lead.id,before) : {messages:[],hasMore:false};
        const schedules=before||!viewInbox ? undefined : await crm.schedules(lead.id);
        const leadAccessVersion = runtime.leadAccessVersion?.();
        const refreshed = runtime.loadLead
          ? await runtime.loadLead(lead.id, { includeTracking:hasPermission(user,'tracking.view'),
            canRead: async candidate => canAccessLead(await currentMember(), candidate) }) : crm.get(lead.id);
        const member=await currentMember();
        runtime.assertLeadAccessVersion?.(leadAccessVersion);
        const currentLead=requireLeadAccess(member,refreshed);
        const contactExport=runtime.readContactHistoryPage && hasPermission(member,'dashboard.export')
          && ['email','whatsapp'].includes(currentLead.channel);
        const contactOpposition=runtime.editContact && hasPermission(member,'leads.edit');
        const catalog=pool.listChannels({includeArchived:true});
        const messages=page.messages.map(message=>({...message,channel_name:catalog.find(channel=>channel.id===(message.channel_id||'primary'))?.name||null}));
        return json(response, 200, {
          lead: { ...visibleLead(member,currentLead), ...(contactExport && { contactExport: true }), ...(contactOpposition && { contactOpposition: true }), pipelineStages:crm.pipeline(runtime.loadLead ? currentLead.pipeline_id : currentLead.pipeline_id||'default'), channels:leadChannels(currentLead.id), nativeLabels:currentLead.channel==='whatsapp'?nativeForLead(currentLead.id):[] },
          ...page, messages,
          schedules,
          ai: before||!viewInbox ? undefined : runtime.aiStateForLead?.(currentLead.id)
        },historyPageResponseLimit);
      }
      if (method === 'PATCH') {
        const data = await readWorkspaceJson(request);
        if (Object.keys(data).filter(key=>key!=='channelId').length !== 1) throw new RequestError(400, 'Altere um campo por vez.');
        if (runtime.editContact) {
          let change, capability;
          if (data.profile !== undefined) {
            change = { profile: data.profile };
            capability = 'leads.edit';
          } else if (data.stage !== undefined) {
            change = { stage: data.stage };
            capability = 'leads.edit';
          } else if (data.pipeline !== undefined) {
            const pipeline = data.pipeline;
            if (!pipeline || typeof pipeline !== 'object' || Array.isArray(pipeline)
              || Object.keys(pipeline).some(key => !['id','pipelineId','stageId'].includes(key))) {
              throw new RequestError(400, 'Confira o funil e a etapa de destino.');
            }
            const id = requiredText(pipeline.id ?? pipeline.pipelineId, 100);
            const stageId = pipeline.stageId == null || pipeline.stageId === '' ? undefined : requiredText(pipeline.stageId, 100);
            if (!id.isWellFormed() || (stageId && !stageId.isWellFormed())) throw new RequestError(400, 'Confira o funil e a etapa de destino.');
            change = { pipeline:{ pipelineId:id, stageId } };
            capability = 'leads.edit';
          } else if (data.outcome !== undefined) {
            const outcome = data.outcome;
            if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)
              || Object.keys(outcome).some(key => !['status','outcome','reason','value'].includes(key))
              || !['open','won','lost'].includes(outcome.status ?? outcome.outcome)
              || (outcome.reason !== undefined && (typeof outcome.reason !== 'string' || !outcome.reason.isWellFormed()))) {
              throw new RequestError(400, 'Confira o resultado e o motivo do negócio.');
            }
            if (outcome.value != null && !['number','string'].includes(typeof outcome.value)) {
              throw new RequestError(400, 'Informe um valor de negócio válido.');
            }
            const value = outcome.value === undefined ? undefined : outcome.value === null || outcome.value === ''
              ? null : Number(outcome.value);
            if (value != null && (!Number.isFinite(value) || value < 0 || value > 1e12)) {
              throw new RequestError(400, 'Informe um valor de negócio válido.');
            }
            change = { outcome:{ status:outcome.status ?? outcome.outcome, reason:outcome.reason?.trim().slice(0,500).toWellFormed() || null, value } };
            capability = 'leads.edit';
          } else if (data.opposition !== undefined) {
            if (data.opposition !== true || Object.hasOwn(data,'channelId')) {
              throw new RequestError(400, 'Confirme a oposição do contato.');
            }
            change = { opposition:true };
            capability = 'leads.edit';
          } else if (typeof data.handoff === 'boolean') {
            change = { handoff:data.handoff };
            capability = 'leads.edit';
          } else if (data.traffic !== undefined) {
            const commandId = request.headers['idempotency-key'];
            if (typeof commandId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(commandId)) {
              throw new RequestError(400, 'Informe uma chave de idempotência válida para a origem.');
            }
            const fields = normalizeLeadTraffic(data.traffic,{canonical:true});
            if (!fields || Object.keys(data.traffic).some(key => key !== 'landingUrl' && !trafficKeys.includes(key))) {
              throw new RequestError(400, 'Informe os campos de origem do contato.');
            }
            change = { traffic:{ commandId, fields } };
            capability = 'tracking.manage';
          } else if (['add', 'remove'].includes(data.label?.action)) {
            const value = requiredText(data.label.value, 32);
            if (!value.isWellFormed()) throw new RequestError(400, 'Informe uma etiqueta válida.');
            change = { label: { action: data.label.action, value } };
            capability = 'tags.manage';
          } else if (data.assignment !== undefined) {
            const assignment = data.assignment;
            if (!assignment || typeof assignment !== 'object' || Array.isArray(assignment)
              || Object.keys(assignment).some(key => key !== 'userId')
              || (assignment.userId != null && typeof assignment.userId !== 'string')) {
              throw new RequestError(400, 'Escolha um atendente ativo desta empresa.');
            }
            change = { assignment: { userId: assignment.userId || null } };
          } else throw new RequestError(409, 'Operação fora do ensaio de escrita no PostgreSQL.');
          const result = await runtime.editContact(lead.id, change, async tx => {
            const editor = await currentMember(request, tx);
            if (capability && !hasPermission(editor, capability)) throw new RequestError(403, 'Esta ação não está liberada para o seu usuário.');
            return editor;
          }, canAccessLead);
          publishUpdate();
          const accessVersion = runtime.leadAccessVersion();
          const access = await runtime.readLeadAuthority(lead.id);
          const member = await currentMember();
          runtime.assertLeadAccessVersion(accessVersion);
          if (!canAccessLead(member, access)) return json(response, 200, { id: lead.id });
          return json(response, 200, visibleLead(member, result));
        }
        if(data.profile){requireCapability('leads.edit');crm.updateLead(lead.id,data.profile,actor);runtime.emailService.linkKnownMessagesForLead(lead.id);
        }else if(data.pipeline){requireCapability('leads.edit');crm.moveLeadPipeline(lead.id,data.pipeline.id||data.pipeline.pipelineId,data.pipeline.stageId,actor);
        }else if (crm.pipeline(lead.pipeline_id||'default').some(([id]) => id === data.stage)) {
          requireCapability('leads.edit');
          crm.move(lead.id,data.stage,actor);
        } else if (typeof data.handoff === 'boolean') {
          requireCapability('leads.edit');
          crm.handoff(lead.id,data.handoff,actor);
          if (data.handoff) workflows.cancelLead(lead.id);
        } else if(data.assignment){
          const target=data.assignment.userId||null;
          if(!hasPermission(user,'inbox.assign')&&(target!==user.id||!hasPermission(user,'inbox.reply')))throw new RequestError(403,'Seu acesso permite apenas assumir a própria conversa.');
          const member=target?runtime.team().find(item=>item.id===target&&item.active!==false):null;
          if(target&&!member)throw new RequestError(400,'Escolha um atendente ativo desta empresa.');
          crm.assignLead(lead.id,member?{id:member.id,name:member.name||member.email}:null,actor);
        } else if(data.outcome){
          requireCapability('leads.edit');
          crm.setOutcome(lead.id,{outcome:data.outcome.status||data.outcome.outcome,lostReason:data.outcome.reason||'',value:data.outcome.value},actor);
        } else if(data.traffic){
          requireCapability('tracking.manage');
          crm.recordTouch(lead.id,{...data.traffic,eventId:data.traffic.eventId||randomUUID(),source:'manual'});
        } else if(data.nativeLabel){
          requireCapability('tags.manage');
          const {id,active}=data.nativeLabel;
          if(lead.channel!=='whatsapp')throw new RequestError(409,'Escolha uma conversa de WhatsApp.');
          const delivery=deliveryFor(lead,{channelId:data.channelId||data.nativeLabel.channelId});
          if(typeof active!=='boolean'||!crm.nativeLabels(delivery.account).some(label=>label.id===id))throw new RequestError(400,'Selecione uma etiqueta nativa deste número.');
          const contactAddress=crm.getLeadAddress(lead.id,delivery.channelId);
          if(!contactAddress)throw new RequestError(409,'O telefone deste contato ainda não está disponível neste número. Use o canal de origem.');
          const address=await delivery.adapter.changeNativeLabel(contactAddress,id,active).catch(()=>{throw new RequestError(502,'O WhatsApp não confirmou a alteração da etiqueta.');});
          crm.associateNativeLabel(delivery.account,{id,active,address,alternate:address===lead.address?undefined:lead.address,channelId:delivery.channelId});runtime.lastLabelAccount=delivery.account;
        } else if (['add', 'remove'].includes(data.label?.action)) {
          requireCapability('tags.manage');
          crm.label(lead.id, data.label.action, requiredText(data.label.value, 32));
        } else {
          throw new RequestError(400, 'Informe uma etapa, um modo de atendimento ou uma etiqueta válida.');
        }
        publishUpdate();
        return json(response, 200, visibleLead(user,crm.get(crm.canonicalId(lead))));
      }
      if (method === 'POST') {
        const data = await readWorkspaceJson(request, messageLimit);
        if (sending.has(lead.id)) throw new RequestError(409, 'Já há uma resposta em processamento.');
        sending.add(lead.id);
        try {
          if (runtime.durableManualSend) {
            const result=await acceptDurableSend(data, lead);
            if (result.state==='confirmed') {
              publishUpdate();
              return json(response,201,{ externalId:result.externalId });
            }
            if (result.state==='blocked') throw new RequestError(403,'O envio perdeu a autorização.');
            if (result.state==='uncertain') throw new RequestError(502,'Envio sem confirmação. Confira a conversa antes de tentar novamente.');
            if (result.state==='paused') throw new RequestError(409,'Envio pausado no restauro. Confira a conversa antes de criar outro envio.');
            throw new RequestError(409,'Já há uma resposta em processamento para esta chave.');
          }
          const delivery=deliveryFor(lead,{channelId:data.channelId});
          const payload = await messagePayload(data);
          const account=delivery.account;
          const externalId = await sendToLead(lead,{...payload,channelId:delivery.channelId,account}).catch(() => {
            throw new RequestError(502, 'Envio sem confirmação. Confira o WhatsApp antes de tentar novamente.');
          });
          crm.recordOutbound(crm.canonicalId(lead), externalId, payload.body, data.usedDraft === true && !payload.audio_id, payload.audio_id,account,{channelId:delivery.channelId,...actor,senderKind:'human'});
          publishUpdate();
          return json(response, 201, { externalId });
        } finally {
          sending.delete(lead.id);
        }
      }
    }
    throw new RequestError(404,'Recurso não encontrado.');
 }catch(error){if(response.destroyed)return;if(!error.status)console.error('Erro interno ao processar a requisição.',error.code||'');return json(response,error.status||500,{error:error.status?error.message:'Não foi possível concluir a operação.',...(error.code&&{code:error.code})});}
});
server.once('close',releaseRuntimeWriter);
function startValidationWorkerLoop(processWorkspace, failureMessage) {
  const running = new Set();
  const lastFailure = new WeakMap();
  let offset = 0;
  setInterval(() => {
    const workspaces = [...runtimes.values()];
    for (let considered = 0; considered < workspaces.length && running.size < 4; considered += 1) {
      const runtime = workspaces[offset % workspaces.length];
      offset = (offset + 1) % workspaces.length;
      if (running.has(runtime)) continue;
      running.add(runtime);
      void processWorkspace(runtime).catch(() => {
        if (Date.now() - (lastFailure.get(runtime) ?? 0) >= 60_000) {
          lastFailure.set(runtime, Date.now());
          console.error(failureMessage);
        }
      }).finally(() => running.delete(runtime));
    }
  },1000).unref();
}
server.listen(port,bindAddress,()=>{
 if(demoWriter) {
   for (const { id } of auth.allWorkspaces()) getRuntime(id);
   setInterval(()=>{for(const runtime of runtimes.values())void runtime.tickScheduled().catch(()=>console.error('Falha ao processar um agendamento de demonstração.'));},1000).unref();
   setInterval(()=>{for(const runtime of runtimes.values())void runtime.tickTaskAlerts().catch(()=>console.error('Falha ao conciliar alertas de tarefas.'));},1500).unref();
   setInterval(()=>{for(const runtime of runtimes.values())void runtime.tickWorkflowWaits();},1000).unref();
   if (outboundRelay || provisionedOutbound) startValidationWorkerLoop(runtime=>runtime.tickOutbound(),'Falha ao conciliar uma tentativa de e-mail.');
   if (conversionRelay) startValidationWorkerLoop(runtime=>runtime.tickAdConversion(),'Falha ao conciliar uma tentativa de conversão.');
   if(auth.tickRecovery)setInterval(()=>{void auth.tickRecovery().catch(()=>console.error('Falha ao processar o aviso de recuperação.'));},1000).unref();
   setInterval(()=>{void demoWriter.purgeExpiredAuthState(auth.allWorkspaces()).catch(()=>console.error('Falha ao limpar o estado de autenticação expirado.'));},60000).unref();
 } else {
 const workspaces=auth.allWorkspaces?.()||[{id:'default'}];
 for(const item of workspaces){const runtime=getRuntime(item.id);void runtime.restore().catch(()=>console.error('Falha ao restaurar um canal de WhatsApp.'));}
 setInterval(()=>{for(const runtime of runtimes.values())void runtime.serviceTick().catch(()=>console.error('Falha ao atualizar uma integração.'));},30000).unref();
 setInterval(()=>{for(const runtime of runtimes.values())void runtime.tick().catch(()=>console.error('Falha ao processar uma fila de automação.'));},1000).unref();
 }
 console.log(`Follow Leadz CRM em ${loginOrigin}`);
 if(firstAccess&&privateBootstrap)console.log('Primeiro acesso: leia o link no arquivo privado setup-private/first-access.txt na pasta de dados.');
 else if(firstAccess)console.log('Primeiro acesso: abra este link para definir sua senha (válido por 30 minutos):\n'+firstAccess);
 if(process.platform==='win32'&&!originPolicy.origin){const browser=spawn('explorer.exe',[firstAccess||`${loginOrigin}/login`],{windowsHide:true,stdio:'ignore'});browser.on('error',()=>{});browser.unref();}
});
