import { createHash } from 'node:crypto';
import { requestCalendarConnector } from '../calendar/connectors.js';
import { checkedWebhookUrl } from '../workflow/index.js';

const MASK='••••••••';
const SECRET_FIELDS=['accessToken','developerToken','clientSecret','refreshToken'];
const CONSENTS=['GRANTED','DENIED','UNSPECIFIED'];
const META_SOURCES=['email','phone_call','chat','physical_store','system_generated','other'];
const nativeVersions={meta:'v25.0',google:'v26'};
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
const own=(value,key)=>Object.hasOwn(value,key);
const sha=value=>createHash('sha256').update(value).digest('hex');
export class AdsProviderError extends Error {
  constructor(status,message,code='ads_provider',outcome='rejected'){super(message);Object.assign(this,{status,code,outcome});}
}
const fail=(status,message,code,outcome)=>{throw new AdsProviderError(status,message,code,outcome);};
const text=(value,max=2048)=>typeof value==='string'?value.trim().slice(0,max):'';
function digits(value,label,{optional=false}={}) {
  const result=text(value,100).replace(/-/g,'');
  if(optional&&!result)return '';
  if(!/^\d{3,30}$/.test(result))fail(400,'Informe '+label+' válido, somente com números.');
  return result;
}
function copySecret(input,previous,key){
  if(!own(input,key)||input[key]===''||input[key]===MASK)return previous[key]||'';
  if(input[key]===null)return '';
  if(typeof input[key]!=='string'||input[key].length>8192||/[\r\n\x00]/.test(input[key]))fail(400,'Informe uma credencial válida para a plataforma.');
  return input[key].trim();
}
function protectedOriginChanged(input,previous,next){
  if(!previous.webhookUrl)return Boolean(Object.keys(previous.headers||{}).length);
  return new URL(previous.webhookUrl).origin!==new URL(next.webhookUrl).origin;
}
function normalizeHeaders(input,previous,next){
  let headers={...(previous.headers||{})};
  if(input.clearHeaders===true)headers={};
  if(input.removeHeaders!==undefined){
    if(!Array.isArray(input.removeHeaders))fail(400,'Selecione cabeçalhos válidos para remover.');
    for(const name of input.removeHeaders)for(const key of Object.keys(headers))if(key.toLowerCase()===String(name).toLowerCase())delete headers[key];
  }
  if(input.headers!==undefined){
    if(!plain(input.headers)||Object.keys(input.headers).length>20)fail(400,'Use até vinte cabeçalhos na integração.');
    for(const[name,value]of Object.entries(input.headers)){
      if(!/^[a-zA-Z0-9!#$%&'*+.^_`|~-]{1,80}$/.test(name)||/^(host|cookie|set-cookie|connection|content-length|transfer-encoding|proxy-authorization|idempotency-key)$/i.test(name)||['__proto__','prototype','constructor'].includes(name.toLowerCase()))fail(400,'Cabeçalho de integração não permitido.');
      if(typeof value!=='string'||value.length>8192||/[\r\n\x00]/.test(value))fail(400,'Informe um valor válido para o cabeçalho.');
      if(!value||value===MASK)continue;
      for(const key of Object.keys(headers))if(key.toLowerCase()===name.toLowerCase())delete headers[key];
      headers[name]=value;
    }
  }
  if(protectedOriginChanged(input,previous,next))for(const[name,value]of Object.entries(previous.headers||{})){
    if(name.toLowerCase()==='content-type'&&value.toLowerCase()==='application/json')continue;
    if(!Object.keys(headers).some(key=>key.toLowerCase()===name.toLowerCase()))continue;
    const fresh=Object.entries(input.headers||{}).some(([key,current])=>key.toLowerCase()===name.toLowerCase()&&typeof current==='string'&&current.trim()&&current!==MASK);
    if(!fresh)fail(400,'Ao trocar o domínio do conector, informe novamente seus cabeçalhos protegidos ou remova os anteriores.','ads_credential_required');
  }
  return headers;
}

/** Returns provider configuration with credentials intact for the encrypted vault only. */
export function normalizeAdsConnection(input={},previous={}) {
  if(!plain(input))fail(400,'Configure uma conexão de tráfego válida.');
  const provider=input.provider??previous.provider;
  if(!['meta','google','webhook'].includes(provider))fail(400,'Escolha Meta Ads, Google Ads ou conector de conversões.');
  if(previous.provider&&provider!==previous.provider)fail(400,'Crie outra conexão para mudar a plataforma.');
  const config={provider,name:text(input.name??previous.name,100)||({meta:'Meta Ads',google:'Google Ads',webhook:'Conector de conversões'}[provider]),currency:text(input.currency??previous.currency??'BRL',3).toUpperCase()};
  if(!/^[A-Z]{3}$/.test(config.currency))fail(400,'Informe uma moeda de três letras, como BRL.');
  for(const key of SECRET_FIELDS)config[key]=copySecret(input,previous,key);
  for(const key of ['consentAdUserData','consentAdPersonalization']){
    config[key]=input[key]??previous[key]??'UNSPECIFIED';
    if(!CONSENTS.includes(config[key]))fail(400,'Selecione uma condição de consentimento válida.');
  }
  if(provider==='meta'){
    config.datasetId=digits(input.datasetId??previous.datasetId,'ID do conjunto de dados/pixel');
    config.pageId=digits(input.pageId??previous.pageId,'ID da página da Meta',{optional:true});
    config.adAccountId=digits(input.adAccountId??previous.adAccountId,'ID da conta de anúncios',{optional:true});
    config.apiVersion=text(input.apiVersion??previous.apiVersion??nativeVersions.meta,12);
    config.actionSource=input.actionSource??previous.actionSource??'other';
    if(!META_SOURCES.includes(config.actionSource))fail(400,'Esta conexão recebe vendas fora do site. Use uma origem suportada; eventos de site, aplicativo ou anúncios de mensagem exigem os campos específicos da Meta por um conector.','ads_source_unsupported');
    if(!/^v\d{1,3}\.\d{1,2}$/.test(config.apiVersion))fail(400,'Informe a versão da API Meta, como '+nativeVersions.meta+'.');
    if(previous.datasetId&&config.datasetId!==previous.datasetId&&!(typeof input.accessToken==='string'&&input.accessToken.trim()&&input.accessToken!==MASK))fail(400,'Ao trocar o conjunto de dados, informe o token novamente.','ads_credential_required');
    if(!config.accessToken)fail(400,'Informe o token da API de Conversões da Meta.','ads_credentials');
  }else if(provider==='google'){
    config.mode=input.mode??previous.mode??'datamanager';
    if(!['datamanager','legacy'].includes(config.mode))fail(400,'Escolha Data Manager ou a integração Google Ads legada.');
    config.customerId=digits(input.customerId??previous.customerId,'ID do cliente Google Ads');
    if(config.customerId.length!==10)fail(400,'O ID do cliente Google Ads precisa ter dez números.');
    config.conversionActionId=digits(input.conversionActionId??previous.conversionActionId,'ID da ação de conversão');
    config.loginCustomerId=digits(input.loginCustomerId??previous.loginCustomerId,'ID da conta administradora',{optional:true});
    config.clientId=text(input.clientId??previous.clientId,300);
    config.eventSource=input.eventSource??previous.eventSource??'OTHER';
    if(!['WEB','APP','IN_STORE','PHONE','MESSAGE','OTHER'].includes(config.eventSource))fail(400,'Escolha a origem real da venda para o Google.');
    config.apiVersion=text(input.apiVersion??previous.apiVersion??nativeVersions.google,12);
    if(!/^v\d{1,3}$/.test(config.apiVersion))fail(400,'Informe a versão da API Google Ads, como '+nativeVersions.google+'.');
    if(!config.clientId||!config.clientSecret||!config.refreshToken||config.mode==='legacy'&&!config.developerToken)fail(400,config.mode==='legacy'?'Informe client ID, client secret, refresh token e developer token do Google Ads.':'Informe client ID, client secret e refresh token autorizado para a API Data Manager.','ads_credentials');
    if(previous.customerId&&config.customerId!==previous.customerId)for(const key of config.mode==='legacy'?['developerToken','refreshToken']:['refreshToken'])if(!(typeof input[key]==='string'&&input[key].trim()&&input[key]!==MASK))fail(400,'Ao trocar a conta Google Ads, informe novamente as credenciais protegidas da conta.','ads_credential_required');
  }else{
    const value=input.webhookUrl??previous.webhookUrl;
    if(typeof value!=='string'||value.length>2048)fail(400,'Informe o endereço HTTPS do conector.');
    try{config.webhookUrl=checkedWebhookUrl(value.trim()).href;}catch{fail(400,'O conector precisa usar HTTPS público, sem credenciais no endereço.','ads_invalid_destination');}
    config.headers=normalizeHeaders(input,previous,config);
  }
  // Never retain irrelevant provider credentials when a new connection is created.
  if(provider!=='meta')delete config.accessToken;
  if(provider!=='google')for(const key of ['developerToken','clientSecret','refreshToken'])delete config[key];
  return config;
}

export function safeAdsConnection(config={}){
  const safe={...config};
  for(const key of SECRET_FIELDS){safe[key+'Configured']=Boolean(config[key]);if(own(safe,key))safe[key]=config[key]?MASK:'';}
  if(config.headers){safe.headers=Object.fromEntries(Object.keys(config.headers).map(key=>[key,MASK]));safe.headersConfigured=Boolean(Object.keys(config.headers).length);}
  return safe;
}
export const requestAds=requestCalendarConnector;

function customerHashes(sale){
  const customer=sale.customer||{},email=text(customer.email,254).replace(/\s/g,'').toLowerCase();
  const phone=text(customer.phone,100).replace(/@s\.whatsapp\.net$/,'').replace(/[^0-9]/g,'');
  const validEmail=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email),validPhone=/^[1-9]\d{7,14}$/.test(phone);
  let googleEmail=email;
  if(validEmail){const[local,domain]=email.split('@');if(['gmail.com','googlemail.com'].includes(domain))googleEmail=local.split('+')[0].replaceAll('.','')+'@'+domain;}
  return {metaEmail:validEmail?sha(email):null,googleEmail:validEmail?sha(googleEmail):null,metaPhone:validPhone?sha(phone):null,googlePhone:validPhone?sha('+'+phone):null};
}
function checkedSale(sale,connection){
  if(!plain(sale)||typeof sale.eventId!=='string'||!/^[A-Za-z0-9_.:-]{1,180}$/.test(sale.eventId))fail(400,'Identificador estável da conversão inválido.','ads_blocked_event','blocked');
  if(sale.value===undefined||sale.value===null||sale.value===''||!Number.isFinite(Number(sale.value))||Number(sale.value)<0||Number(sale.value)>1e12)fail(400,'Informe o valor da venda no lead antes de enviar a conversão.','ads_blocked_value','blocked');
  const timestamp=Date.parse(sale.occurredAt),currency=text(sale.currency||connection.currency||'BRL',3).toUpperCase();
  if(!Number.isFinite(timestamp))fail(400,'Data da venda inválida.','ads_blocked_date','blocked');
  if(!/^[A-Z]{3}$/.test(currency))fail(400,'Moeda da venda inválida.','ads_blocked_currency','blocked');
  return {timestamp,currency,value:Number(sale.value),touch:sale.touch||{},hashes:customerHashes(sale)};
}

/** Pure, secret-free payload preview: names/raw email/raw phone never leave this builder. */
export function buildAdsPayload(connection,sale){
  const {timestamp,currency,value,touch,hashes}=checkedSale(sale,connection);
  if(connection.provider==='meta'){
    if(!META_SOURCES.includes(connection.actionSource||'other'))fail(400,'Esta origem Meta exige campos específicos não coletados nesta conexão. Escolha outra origem suportada ou use um conector.','ads_blocked_source','blocked');
    const user_data={};if(hashes.metaEmail)user_data.em=[hashes.metaEmail];if(hashes.metaPhone)user_data.ph=[hashes.metaPhone];
    const touchAt=Date.parse(touch.occurred_at||touch.occurredAt||sale.occurredAt);
    if(typeof touch.fbc==='string'&&/^fb\.\d\.\d{10,16}\.[^\s]{1,500}$/.test(touch.fbc))user_data.fbc=touch.fbc;
    else if(typeof touch.fbclid==='string'&&/^[^\s]{1,500}$/.test(touch.fbclid))user_data.fbc='fb.1.'+(Number.isFinite(touchAt)?touchAt:timestamp)+'.'+touch.fbclid;
    if(typeof touch.fbp==='string'&&/^fb\.\d\.\d{10,16}\.[^\s]{1,500}$/.test(touch.fbp))user_data.fbp=touch.fbp;
    if(touch.ctwa_clid){user_data.ctwa_clid=touch.ctwa_clid;if(connection.pageId)user_data.page_id=connection.pageId;}
    if(!Object.keys(user_data).length)fail(400,'A conversão Meta precisa de telefone, e-mail ou identificador de clique/cookie válido.','ads_blocked_identifier','blocked');
    const event={event_name:'Purchase',event_time:Math.floor(timestamp/1000),event_id:sale.eventId,action_source:touch.ctwa_clid?'business_messaging':connection.actionSource||'other',...(touch.ctwa_clid&&{messaging_channel:'whatsapp'}),user_data,custom_data:{currency,value,order_id:sale.eventId}};
    // A captured advertisement landing page is not the URL where an offline sale occurred.
    // Omit it completely, including potentially identifying form queries and fragments.
    return{data:[event]};
  }
  if(connection.provider==='google'){
    const conversion={conversionAction:'customers/'+connection.customerId+'/conversionActions/'+connection.conversionActionId,conversionDateTime:new Date(timestamp).toISOString().slice(0,19).replace('T',' ')+'+00:00',conversionValue:value,currencyCode:currency,orderId:sale.eventId,consent:{adUserData:connection.consentAdUserData||'UNSPECIFIED'}};
    const clicks=['gclid','gbraid','wbraid'].filter(key=>typeof touch[key]==='string'&&touch[key].trim()&&touch[key].length<=500);
    if(clicks.length>1)fail(400,'Há mais de um identificador de clique no mesmo toque. Confira a origem do lead e mantenha apenas o gclid, gbraid ou wbraid correspondente à venda.','ads_blocked_identifier','blocked');
    for(const click of clicks)conversion[click]=touch[click].trim();
    if(connection.consentAdUserData==='GRANTED'){
      const identifiers=[];if(hashes.googleEmail)identifiers.push({hashedEmail:hashes.googleEmail,userIdentifierSource:'FIRST_PARTY'});if(hashes.googlePhone)identifiers.push({hashedPhoneNumber:hashes.googlePhone,userIdentifierSource:'FIRST_PARTY'});if(identifiers.length)conversion.userIdentifiers=identifiers;
    }
    if(!clicks.length&&!conversion.userIdentifiers?.length)fail(400,'Google Ads precisa de gclid/gbraid/wbraid ou dados próprios com consentimento concedido e conversões otimizadas habilitadas.','ads_blocked_identifier','blocked');
    if(connection.mode==='legacy')return{conversions:[conversion],partialFailure:true,validateOnly:false};
    const consentValue=value=>({GRANTED:'CONSENT_GRANTED',DENIED:'CONSENT_DENIED',UNSPECIFIED:'CONSENT_STATUS_UNSPECIFIED'}[value||'UNSPECIFIED']);
    const event={transactionId:sale.eventId,eventTimestamp:new Date(timestamp).toISOString(),conversionValue:value,currency,eventSource:connection.eventSource||'OTHER',consent:{adUserData:consentValue(connection.consentAdUserData),adPersonalization:consentValue(connection.consentAdPersonalization)}};
    if(clicks.length)event.adIdentifiers=Object.fromEntries(clicks.map(key=>[key,conversion[key]]));
    if(conversion.userIdentifiers)event.userData={userIdentifiers:conversion.userIdentifiers.map(identifier=>identifier.hashedEmail?{emailAddress:identifier.hashedEmail}:{phoneNumber:identifier.hashedPhoneNumber})};
    return{destinations:[{operatingAccount:{accountType:'GOOGLE_ADS',accountId:connection.customerId},loginAccount:{accountType:'GOOGLE_ADS',accountId:connection.loginCustomerId||connection.customerId},productDestinationId:connection.conversionActionId}],events:[event],encoding:'HEX',validateOnly:false};
  }
  if(connection.provider==='webhook'){
    const customer={};if(hashes.metaEmail)customer.email_sha256=hashes.metaEmail;if(hashes.metaPhone)customer.phone_sha256=hashes.metaPhone;
    if(!Object.keys(customer).length&&!['gclid','gbraid','wbraid','fbclid','fbc','fbp','ttclid'].some(key=>touch[key]))fail(400,'O conector precisa de um identificador do cliente ou do clique.','ads_blocked_identifier','blocked');
    const attribution={};for(const key of ['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','gbraid','wbraid','fbclid','fbc','fbp','ttclid'])if(typeof touch[key]==='string')attribution[key]=touch[key].slice(0,500);
    return{event:'Purchase',event_id:sale.eventId,event_time:Math.floor(timestamp/1000),value,currency,customer,lead:{id:sale.leadId,pipelineId:sale.pipelineId},attribution};
  }
  fail(400,'Plataforma de conversão não reconhecida.');
}

function responseError(response,{readOnly=false}={}){
  if(response?.status===429)fail(429,'A plataforma atingiu o limite de requisições. Aguarde e tente novamente.','ads_rate_limited','rate_limited');
  if(response?.status===401||response?.status===403)fail(409,'A plataforma recusou a credencial ou o acesso à conta. Revise a conexão.','ads_credentials','rejected');
  const uncertain=!readOnly&&(response?.status>=500||response?.status===408||response?.status===202||!response);
  fail(uncertain?502:400,uncertain?'A plataforma não confirmou a conversão. Confira seu histórico antes de repetir.':'A plataforma recusou a conversão. Revise a configuração e os dados.','ads_'+(uncertain?'uncertain':'rejected'),uncertain?'uncertain':'rejected');
}
async function request(transport,url,options,{readOnly=false}={}){
  let response;try{response=await transport(url,options);}catch{fail(502,readOnly?'Não foi possível consultar a plataforma. Confira a conexão.':'O envio ficou sem confirmação. Confira a plataforma antes de repetir.','ads_'+(readOnly?'unavailable':'uncertain'),readOnly?'rejected':'uncertain');}
  if(!response?.ok||response.status>=300||response.status===202)responseError(response,{readOnly});
  return response;
}
async function googleAccess(config,transport){
  const body=new URLSearchParams({grant_type:'refresh_token',client_id:config.clientId,client_secret:config.clientSecret,refresh_token:config.refreshToken}).toString();
  const response=await request(transport,'https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body},{readOnly:true});
  if(!text(response.data?.access_token,8192))fail(409,'O Google não forneceu um token de acesso. Revise a autorização OAuth.','ads_credentials');
  return response.data.access_token;
}
function googleHeaders(config,token){return{'Content-Type':'application/json',Authorization:'Bearer '+token,'developer-token':config.developerToken,...(config.loginCustomerId?{'login-customer-id':config.loginCustomerId}:{})};}

export async function deliverAdsConversion(connection,sale,{transport=requestAds,now=Date.now}={}){
  const body=buildAdsPayload(connection,sale);let response;
  if(Date.parse(sale.occurredAt)>now()+120000)fail(400,'A data da venda está no futuro. Confira o relógio e o registro do negócio.','ads_blocked_date','blocked');
  if(connection.provider==='meta'){
    if(now()-Date.parse(sale.occurredAt)>7*86400000)fail(400,'A venda excede a janela de sete dias aceita pela API de Conversões da Meta.','ads_blocked_age','blocked');
    response=await request(transport,'https://graph.facebook.com/'+connection.apiVersion+'/'+connection.datasetId+'/events',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+connection.accessToken},body:JSON.stringify(body)});
    if(response.data?.error)responseError({...response,ok:false,status:response.data.error.is_transient?503:400});
    if(response.data?.events_received!==1)fail(502,'A Meta não confirmou o recebimento da conversão. Confira o conjunto de dados.','ads_uncertain','uncertain');
    return{confirmed:true,providerId:text(response.data.fbtrace_id,200)||sale.eventId,message:'Evento Purchase aceito pela Meta; a atribuição da venda depende da plataforma.'};
  }
  if(connection.provider==='google'){
    const token=await googleAccess(connection,transport);
    if(connection.mode!=='legacy'){
      response=await request(transport,'https://datamanager.googleapis.com/v1/events:ingest',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)});
      if(response.data?.error)responseError({...response,status:400});
      const requestId=text(response.data?.requestId,200);
      if(!requestId)fail(502,'O Data Manager não forneceu um identificador de recebimento. Confira o Google antes de repetir.','ads_uncertain','uncertain');
      const warningCount=Array.isArray(response.data.fieldWarnings)?response.data.fieldWarnings.length:0;
      return{confirmed:true,accepted:true,pendingProcessing:true,providerId:requestId,warningCount,message:'Evento recebido pelo Google Data Manager para processamento. Atribuição e elegibilidade ainda dependem do Google.'+(warningCount?' O Google informou '+warningCount+' aviso(s) sobre campos opcionais; consulte os diagnósticos do provedor.':'')};
    }
    response=await request(transport,'https://googleads.googleapis.com/'+connection.apiVersion+'/customers/'+connection.customerId+':uploadClickConversions',{method:'POST',headers:googleHeaders(connection,token),body:JSON.stringify(body)});
    if(response.data?.partialFailureError||response.data?.error)fail(400,'O Google Ads recusou a conversão ou retornou uma falha parcial. Confira a ação, o clique e as condições de consentimento.','ads_partial_failure','rejected');
    if(!Array.isArray(response.data?.results)||response.data.results.length!==1||!plain(response.data.results[0])||!Object.keys(response.data.results[0]).length)fail(502,'O Google Ads não confirmou o resultado desta conversão. Confira a conta antes de repetir.','ads_uncertain','uncertain');
    const result=response.data.results[0];if(result.conversionAction&&result.conversionAction!==body.conversions[0].conversionAction)fail(502,'A resposta do Google Ads não corresponde à ação enviada.','ads_uncertain','uncertain');
    return{confirmed:true,providerId:result.orderId||sale.eventId,message:'Conversão aceita pelo Google Ads; atribuição e elegibilidade dependem da plataforma.'};
  }
  response=await request(transport,connection.webhookUrl,{method:'POST',headers:{'Content-Type':'application/json',...(connection.headers||{}),'Idempotency-Key':sale.eventId},body:JSON.stringify(body)});
  const data=response.data;
  if(data?.success===false||data?.ok===false||data?.error)responseError({...response,status:400});
  const id=data?.conversionId||data?.eventId||data?.id;
  if(!(data?.success===true||data?.ok===true||data?.status==='accepted'||data?.status==='confirmed')||!id)fail(502,'O conector recebeu a solicitação, mas não confirmou uma conversão com identificador.','ads_uncertain','uncertain');
  return{confirmed:true,providerId:text(String(id),200),message:'Conversão confirmada pelo conector.'};
}

/** Read-only/native checks, or explicit connector validate_only. Never creates a test sale. */
export async function testAdsConnection(connection,{transport=requestAds,now=Date.now}={}){
  if(connection.provider==='meta'){
    const response=await request(transport,'https://graph.facebook.com/'+connection.apiVersion+'/'+connection.datasetId+'?fields=id,name',{method:'GET',headers:{Authorization:'Bearer '+connection.accessToken}},{readOnly:true});
    if(response.data?.error||String(response.data?.id)!==connection.datasetId)fail(409,'Não foi possível confirmar acesso a este conjunto de dados da Meta.','ads_connection_unverified');
    return{verified:true,readOnly:true,message:'Acesso ao conjunto de dados confirmado. Permissão de publicar e atribuição serão verificadas no primeiro envio real.'};
  }
  if(connection.provider==='google'){
    const token=await googleAccess(connection,transport);
    if(connection.mode!=='legacy'){
      const body=buildAdsPayload(connection,{eventId:'follow-leadz-connection-validation',value:0,currency:connection.currency,occurredAt:new Date(now()).toISOString(),touch:{gclid:'GCLID_VALIDATION_ONLY'},customer:{}});body.validateOnly=true;
      const response=await request(transport,'https://datamanager.googleapis.com/v1/events:ingest',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body)},{readOnly:true});
      if(response.data?.error)fail(409,'O Data Manager recusou a validação. Confira a conta, a ação, o escopo OAuth e a habilitação da API.','ads_connection_unverified');
      return{verified:true,readOnly:true,warningCount:Array.isArray(response.data?.fieldWarnings)?response.data.fieldWarnings.length:0,message:'Autorização e estrutura validadas pelo Google Data Manager em validateOnly; nenhum evento foi registrado. Atribuição depende do processamento de dados reais.'};
    }
    const query='SELECT conversion_action.id, conversion_action.name, conversion_action.status, conversion_action.type FROM conversion_action WHERE conversion_action.id = '+connection.conversionActionId;
    const response=await request(transport,'https://googleads.googleapis.com/'+connection.apiVersion+'/customers/'+connection.customerId+'/googleAds:searchStream',{method:'POST',headers:googleHeaders(connection,token),body:JSON.stringify({query})},{readOnly:true});
    const batches=Array.isArray(response.data)?response.data:[response.data],action=batches.flatMap(value=>value?.results||[]).map(value=>value.conversionAction).find(value=>String(value?.id)===connection.conversionActionId);
    if(!action||action.status!=='ENABLED'||action.type!=='UPLOAD_CLICKS')fail(409,'A ação precisa estar ativa e aceitar importações de cliques (UPLOAD_CLICKS).','ads_connection_unverified');
    return{verified:true,readOnly:true,message:'Conta e ação de importação de cliques confirmadas no Google Ads.'};
  }
  const response=await request(transport,connection.webhookUrl,{method:'POST',headers:{'Content-Type':'application/json',...(connection.headers||{})},body:JSON.stringify({operation:'validate',validate_only:true,source:'follow_leadz_crm'})},{readOnly:true});
  if(response.data?.validated!==true||response.data?.success===false||response.data?.ok===false||response.data?.error)fail(409,'O conector deve responder validated: true à operação validate, sem registrar uma venda.','ads_connection_unverified');
  return{verified:true,readOnly:true,message:'O conector confirmou o teste sem registrar uma venda.'};
}
