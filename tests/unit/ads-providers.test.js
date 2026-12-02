import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {normalizeAdsConnection,safeAdsConnection,buildAdsPayload,deliverAdsConversion,testAdsConnection,requestAds} from '../../src/ads/providers.js';

const now=()=>Date.parse('2026-11-16T12:00:00Z');
const hash=value=>createHash('sha256').update(value).digest('hex');
const meta=()=>normalizeAdsConnection({provider:'meta',name:'Meta comercial',datasetId:'1234567890',accessToken:'fixture-meta-key'});
const google=(change={})=>normalizeAdsConnection({provider:'google',customerId:'123-456-7890',conversionActionId:'987654321',clientId:'fixture.apps.googleusercontent.com',clientSecret:'fixture-client-key',refreshToken:'fixture-refresh-key',consentAdUserData:'GRANTED',consentAdPersonalization:'DENIED',...change});
const sale=(change={})=>({eventId:'flcrm.workspace.lead-42.pipeline-1',leadId:42,pipelineId:'pipeline-1',value:1250.45,currency:'BRL',occurredAt:'2026-11-16T11:58:00Z',customer:{name:'Nome confidencial',email:'  Ana.Silva+vendas@GMAIL.COM  ',phone:'+55 (11) 99999-9999'},touch:{fbclid:'fixture-fb-click',gclid:'fixture-google-click',occurred_at:'2026-11-15T10:30:00Z',utm_source:'meta',utm_campaign:'b2b'},...change});

test('ads vault configuration masks protected values, preserves blank edits and restricts destination changes',()=>{
 const config=meta(),safe=safeAdsConnection(config);
 assert.equal(safe.accessToken,'••••••••');assert.equal(safe.accessTokenConfigured,true);assert.ok(!JSON.stringify(safe).includes('fixture-meta-key'));
 assert.equal(normalizeAdsConnection({accessToken:'',name:'Renomeado'},config).accessToken,'fixture-meta-key');
 assert.equal(normalizeAdsConnection({accessToken:safe.accessToken},config).accessToken,'fixture-meta-key');
 assert.throws(()=>normalizeAdsConnection({datasetId:'9999999999'},config),{code:'ads_credential_required'});
 assert.equal(normalizeAdsConnection({datasetId:'9999999999',accessToken:'new-explicit'},config).datasetId,'9999999999');
 assert.throws(()=>normalizeAdsConnection({provider:'google'},config),{status:400});
 for(const datasetId of ['../other','123/456','https://example.com'])assert.throws(()=>normalizeAdsConnection({provider:'meta',datasetId,accessToken:'fixture'}),{status:400});
 assert.throws(()=>normalizeAdsConnection({apiVersion:'v25.0/../other'},config),{status:400});
});

test('Google Data Manager is the default for new accounts and does not require a legacy developer token',()=>{
 const config=google();assert.equal(config.mode,'datamanager');assert.equal(config.customerId,'1234567890');assert.equal(config.developerToken,'');
 assert.throws(()=>google({customerId:'123456'}),{status:400});
 assert.throws(()=>google({mode:'legacy'}),{code:'ads_credentials'});
 const legacy=google({mode:'legacy',developerToken:'fixture-developer-key'});assert.equal(legacy.mode,'legacy');
 assert.throws(()=>normalizeAdsConnection({customerId:'9999999999'},config),{code:'ads_credential_required'});
 assert.equal(normalizeAdsConnection({customerId:'9999999999',refreshToken:'new-refresh'},config).customerId,'9999999999');
 assert.throws(()=>google({consentAdUserData:'TRUE'}),{status:400});
});

test('connector security rejects private endpoints and requires credentials re-entry across origins',async()=>{
 for(const webhookUrl of ['http://example.com/events','https://localhost/events','https://127.0.0.1/events','https://user:password@example.com/events','https://example.com:8443/events'])assert.throws(()=>normalizeAdsConnection({provider:'webhook',webhookUrl}),{status:400});
 const config=normalizeAdsConnection({provider:'webhook',webhookUrl:'https://events.example.com/ingest',headers:{Authorization:'Bearer fixture-webhook-key','X-Tenant':'fixture-tenant'}});
 const safe=safeAdsConnection(config);assert.equal(safe.headers.Authorization,'••••••••');assert.equal(safe.headersConfigured,true);
 assert.equal(normalizeAdsConnection({webhookUrl:'https://events.example.com/v2/ingest',headers:safe.headers},config).headers.Authorization,'Bearer fixture-webhook-key');
 for(const headers of [undefined,{Authorization:'••••••••','X-Tenant':''},{Authorization:'new-key'}])assert.throws(()=>normalizeAdsConnection({webhookUrl:'https://other.example.com/ingest',...(headers&&{headers})},config),{code:'ads_credential_required'});
 assert.deepEqual(normalizeAdsConnection({webhookUrl:'https://other.example.com/ingest',clearHeaders:true},config).headers,{});
 assert.deepEqual(normalizeAdsConnection({webhookUrl:'https://other.example.com/ingest',headers:{Authorization:'Bearer replaced','X-Tenant':'replaced-tenant'}},config).headers,{Authorization:'Bearer replaced','X-Tenant':'replaced-tenant'});
 for(const name of ['Host','Cookie','Idempotency-Key','constructor'])assert.throws(()=>normalizeAdsConnection({headers:{[name]:'x'}},config),{status:400});
 for(const records of [[{address:'127.0.0.1',family:4}],[{address:'93.184.216.34',family:4},{address:'169.254.169.254',family:4}],[]])await assert.rejects(()=>requestAds('https://events.example.com/ingest',{}, {resolver:async()=>records}),{status:400});
});

test('Meta Purchase sends normalized SHA256 customer identifiers with an actual sale origin and click timestamp',()=>{
 const source=sale(),payload=buildAdsPayload(meta(),source),event=payload.data[0];
 assert.equal(event.event_name,'Purchase');assert.equal(event.event_id,source.eventId);assert.equal(event.action_source,'other');
 assert.equal(event.event_time,Math.floor(Date.parse(source.occurredAt)/1000));assert.equal(event.custom_data.value,1250.45);assert.equal(event.custom_data.currency,'BRL');assert.equal(event.custom_data.order_id,source.eventId);
 assert.deepEqual(event.user_data.em,[hash('ana.silva+vendas@gmail.com')]);assert.deepEqual(event.user_data.ph,[hash('5511999999999')]);
 assert.equal(event.user_data.fbc,'fb.1.'+Date.parse(source.touch.occurred_at)+'.fixture-fb-click');
 assert.ok(!JSON.stringify(payload).includes('Nome confidencial'));assert.ok(!JSON.stringify(payload).toLowerCase().includes('gmail.com'));
 assert.equal(buildAdsPayload({...meta(),actionSource:'chat'},source).data[0].action_source,'chat');
 const cookie=buildAdsPayload(meta(),sale({customer:{},touch:{fbc:'fb.1.1794748800000.real-click',fbp:'fb.1.1794748800000.real-browser'}})).data[0];
 assert.equal(cookie.user_data.fbc,'fb.1.1794748800000.real-click');assert.equal(cookie.user_data.fbp,'fb.1.1794748800000.real-browser');
});

test('Google Data Manager uses its current schema, a captured click, enum consent and encoded hashes',()=>{
 const payload=buildAdsPayload(google(),sale()),event=payload.events[0];
 assert.equal(payload.encoding,'HEX');assert.equal(payload.validateOnly,false);assert.equal(payload.destinations[0].operatingAccount.accountType,'GOOGLE_ADS');assert.equal(payload.destinations[0].operatingAccount.accountId,'1234567890');assert.equal(payload.destinations[0].productDestinationId,'987654321');assert.equal(payload.destinations[0].loginAccount.accountId,'1234567890');
 assert.equal(event.transactionId,sale().eventId);assert.equal(event.eventTimestamp,'2026-11-16T11:58:00.000Z');assert.equal(event.eventSource,'OTHER');assert.equal(event.conversionValue,1250.45);assert.equal(event.currency,'BRL');
 assert.deepEqual(event.consent,{adUserData:'CONSENT_GRANTED',adPersonalization:'CONSENT_DENIED'});
 assert.deepEqual(event.adIdentifiers,{gclid:'fixture-google-click'});
 assert.deepEqual(event.userData.userIdentifiers,[{emailAddress:hash('anasilva@gmail.com')},{phoneNumber:hash('+5511999999999')}]);
 assert.ok(!JSON.stringify(payload).includes('fixture-client-key'));assert.ok(!JSON.stringify(payload).includes('gmail.com'));
 const scoped=buildAdsPayload(google({loginCustomerId:'5555555555',eventSource:'MESSAGE'}),sale());assert.equal(scoped.destinations[0].loginAccount.accountId,'5555555555');assert.equal(scoped.events[0].eventSource,'MESSAGE');
});

test('Google consent denial omits customer hashes and requires another real attribution identifier',()=>{
 for(const consentAdUserData of ['DENIED','UNSPECIFIED']){
  const config=google({consentAdUserData}),payload=buildAdsPayload(config,sale());assert.equal(payload.events[0].userData,undefined);
  assert.throws(()=>buildAdsPayload(config,sale({touch:{utm_source:'google'}})),{code:'ads_blocked_identifier',outcome:'blocked'});
 }
 const enhanced=buildAdsPayload(google(),sale({touch:{}}));assert.equal(enhanced.events[0].adIdentifiers,undefined);assert.equal(enhanced.events[0].userData.userIdentifiers.length,2);
});

test('legacy Google Ads is explicit and keeps ISO offset, consent, stable order and provider-specific hashes',()=>{
 const config=google({mode:'legacy',developerToken:'fixture-developer-key'}),payload=buildAdsPayload(config,sale()),conversion=payload.conversions[0];
 assert.equal(payload.partialFailure,true);assert.equal(payload.validateOnly,false);assert.equal(conversion.conversionDateTime,'2026-11-16 11:58:00+00:00');assert.equal(conversion.orderId,sale().eventId);
 assert.equal(conversion.conversionAction,'customers/1234567890/conversionActions/987654321');assert.deepEqual(conversion.consent,{adUserData:'GRANTED'});
 assert.equal(conversion.userIdentifiers[0].hashedEmail,hash('anasilva@gmail.com'));assert.equal(conversion.userIdentifiers[1].hashedPhoneNumber,hash('+5511999999999'));
 assert.equal(conversion.gclid,'fixture-google-click');assert.equal(conversion.gbraid,undefined);assert.equal(conversion.wbraid,undefined);
});

test('blocked sale data never reaches a platform or a token endpoint; an explicit zero value is preserved',async()=>{
 const noNetwork=async()=>{throw new Error('network must not run');};
 for(const value of [null,undefined,'',NaN,-1,1e13])await assert.rejects(()=>deliverAdsConversion(meta(),sale({value}),{transport:noNetwork,now}),{code:'ads_blocked_value'});
 for(const config of [meta(),google(),normalizeAdsConnection({provider:'webhook',webhookUrl:'https://events.example.com/ingest'})])assert.throws(()=>buildAdsPayload(config,sale({customer:{email:'invalid',phone:'123'},touch:{}})),{code:'ads_blocked_identifier'});
 assert.throws(()=>buildAdsPayload(meta(),sale({occurredAt:'bad-date'})),{code:'ads_blocked_date'});
 assert.throws(()=>buildAdsPayload(meta(),sale({eventId:'unsafe/id'})),{code:'ads_blocked_event'});
 assert.equal(buildAdsPayload(meta(),sale({value:0})).data[0].custom_data.value,0);
 await assert.rejects(()=>deliverAdsConversion(meta(),sale({occurredAt:'2026-11-01T00:00:00Z'}),{transport:noNetwork,now}),{code:'ads_blocked_age'});
});

test('Meta confirms exactly one accepted event, uses Bearer only and keeps deduplication ID stable',async()=>{
 const calls=[],transport=async(url,options)=>{calls.push({url,options});return{ok:true,status:200,data:{events_received:1,fbtrace_id:'meta-trace'}};};
 const result=await deliverAdsConversion(meta(),sale(),{transport,now});assert.equal(result.confirmed,true);assert.equal(result.providerId,'meta-trace');assert.match(result.message,/atribuiç/);
 assert.equal(calls[0].url,'https://graph.facebook.com/v25.0/1234567890/events');assert.equal(calls[0].options.headers.Authorization,'Bearer fixture-meta-key');assert.ok(!calls[0].url.includes('fixture-meta-key'));assert.equal(JSON.parse(calls[0].options.body).data[0].event_id,sale().eventId);
 for(const response of [{ok:true,status:200,data:{}},{ok:true,status:200,data:{events_received:2}},{ok:true,status:202,data:{events_received:1}},{ok:false,status:500,data:{error:'sensitive provider response'}}])await assert.rejects(()=>deliverAdsConversion(meta(),sale(),{now,transport:async()=>response}),{outcome:'uncertain'});
});

test('Data Manager refreshes OAuth then records asynchronous request acknowledgement without claiming attribution',async()=>{
 const calls=[],transport=async(url,options)=>{calls.push({url,options});return url.endsWith('/token')?{ok:true,status:200,data:{access_token:'fixture-ephemeral-token'}}:{ok:true,status:200,data:{requestId:'dm-request-42',fieldWarnings:[{description:'fixture optional warning'}]}};};
 const result=await deliverAdsConversion(google(),sale(),{transport,now});assert.equal(calls.length,2);assert.equal(calls[0].url,'https://oauth2.googleapis.com/token');assert.equal(new URLSearchParams(calls[0].options.body).get('grant_type'),'refresh_token');assert.equal(new URLSearchParams(calls[0].options.body).get('client_secret'),'fixture-client-key');
 assert.equal(calls[1].url,'https://datamanager.googleapis.com/v1/events:ingest');assert.equal(calls[1].options.headers.Authorization,'Bearer fixture-ephemeral-token');assert.equal(calls[1].options.headers['developer-token'],undefined);
 assert.equal(result.accepted,true);assert.equal(result.pendingProcessing,true);assert.equal(result.providerId,'dm-request-42');assert.equal(result.warningCount,1);assert.match(result.message,/processamento/);assert.match(result.message,/dependem/);
 assert.ok(!JSON.stringify(result).includes('fixture-client-key'));
 await assert.rejects(()=>deliverAdsConversion(google(),sale(),{now,transport:async url=>url.endsWith('/token')?{ok:true,status:200,data:{access_token:'fixture'}}:{ok:true,status:200,data:{}}}),{outcome:'uncertain'});
});

test('legacy Google detects partial failures and never treats an empty result as a confirmed sale',async()=>{
 const config=google({mode:'legacy',developerToken:'fixture-developer-key',loginCustomerId:'5555555555'}),calls=[];
 const invoke=data=>deliverAdsConversion(config,sale(),{now,transport:async(url,options)=>{calls.push({url,options});return{ok:true,status:200,data:url.endsWith('/token')?{access_token:'fixture-ephemeral-token'}:data};}});
 const result=await invoke({results:[{conversionAction:'customers/1234567890/conversionActions/987654321',orderId:sale().eventId}]});assert.equal(result.confirmed,true);
 assert.equal(calls[1].url,'https://googleads.googleapis.com/v26/customers/1234567890:uploadClickConversions');assert.equal(calls[1].options.headers['developer-token'],'fixture-developer-key');assert.equal(calls[1].options.headers['login-customer-id'],'5555555555');
 await assert.rejects(()=>invoke({partialFailureError:{code:3,message:'fixture private response'},results:[{}]}),{code:'ads_partial_failure',outcome:'rejected'});
 await assert.rejects(()=>invoke({results:[{}]}),{outcome:'uncertain'});
 await assert.rejects(()=>invoke({results:[{conversionAction:'customers/1234567890/conversionActions/111111111'}]}),{outcome:'uncertain'});
});

test('provider error messages never contain credentials or raw response content and never retry automatically',async()=>{
 for(const[status,outcome]of [[401,'rejected'],[403,'rejected'],[429,'rate_limited'],[500,'uncertain']]){
  let attempts=0;await assert.rejects(()=>deliverAdsConversion(meta(),sale(),{now,transport:async()=>{attempts++;return{ok:false,status,data:{error:{message:'fixture-private-api-body fixture-meta-key'}}};}}),error=>error.outcome===outcome&&!error.message.includes('fixture-'));assert.equal(attempts,1);
 }
 let attempts=0;await assert.rejects(()=>deliverAdsConversion(google(),sale(),{now,transport:async()=>{attempts++;return{ok:false,status:401,data:{error:'fixture-refresh-key'}};}}),{code:'ads_credentials'});assert.equal(attempts,1);
 await assert.rejects(()=>deliverAdsConversion(meta(),sale(),{now,transport:async()=>{throw new Error('fixture private socket diagnostics');}}),error=>error.outcome==='uncertain'&&!error.message.includes('fixture'));
});

test('connection tests are read-only or validateOnly and never upload a real conversion',async()=>{
 const calls=[];
 const metaResult=await testAdsConnection(meta(),{transport:async(url,options)=>{calls.push({url,options});return{ok:true,status:200,data:{id:'1234567890',name:'Fixture pixel'}};}});
 assert.equal(metaResult.verified,true);assert.equal(calls[0].options.method,'GET');assert.match(calls[0].url,/\?fields=id,name$/);assert.equal(calls[0].options.body,undefined);
 const dmCalls=[];const dmResult=await testAdsConnection(google(),{now,transport:async(url,options)=>{dmCalls.push({url,options});return{ok:true,status:200,data:url.endsWith('/token')?{access_token:'fixture-token'}:{}};}});
 assert.equal(dmResult.verified,true);assert.equal(dmResult.readOnly,true);assert.equal(JSON.parse(dmCalls[1].options.body).validateOnly,true);assert.equal(JSON.parse(dmCalls[1].options.body).events[0].transactionId,'follow-leadz-connection-validation');
 const legacy=google({mode:'legacy',developerToken:'fixture-developer-key'}),legacyCalls=[];
 const legacyResult=await testAdsConnection(legacy,{transport:async(url,options)=>{legacyCalls.push({url,options});return{ok:true,status:200,data:url.endsWith('/token')?{access_token:'fixture-token'}:[{results:[{conversionAction:{id:'987654321',status:'ENABLED',type:'UPLOAD_CLICKS'}}]}]};}});
 assert.equal(legacyResult.verified,true);assert.match(legacyCalls[1].url,/googleAds:searchStream$/);assert.match(JSON.parse(legacyCalls[1].options.body).query,/SELECT conversion_action/);
 await assert.rejects(()=>testAdsConnection(legacy,{transport:async url=>({ok:true,status:200,data:url.endsWith('/token')?{access_token:'fixture-token'}:[{results:[{conversionAction:{id:'987654321',status:'REMOVED',type:'UPLOAD_CLICKS'}}]}]})}),{code:'ads_connection_unverified'});
});

test('generic conversion connector receives hashed identifiers and a stable idempotency key, with explicit confirmation',async()=>{
 const connection=normalizeAdsConnection({provider:'webhook',webhookUrl:'https://events.example.com/ingest',headers:{Authorization:'Bearer fixture-webhook-key'}}),calls=[];
 const result=await deliverAdsConversion(connection,sale(),{transport:async(url,options)=>{calls.push({url,options});return{ok:true,status:201,data:{success:true,conversionId:'provider-conversion-42'}};}});
 assert.equal(result.confirmed,true);assert.equal(result.providerId,'provider-conversion-42');assert.equal(calls[0].options.headers['Idempotency-Key'],sale().eventId);assert.equal(calls[0].options.headers.Authorization,'Bearer fixture-webhook-key');
 const body=JSON.parse(calls[0].options.body);assert.equal(body.event,'Purchase');assert.equal(body.value,1250.45);assert.equal(body.customer.email_sha256,hash('ana.silva+vendas@gmail.com'));assert.equal(body.attribution.utm_campaign,'b2b');assert.ok(!calls[0].options.body.includes('Nome confidencial'));
 for(const response of [{ok:true,status:200,data:{received:true}},{ok:true,status:200,data:{success:true}},{ok:true,status:202,data:{success:true,id:'job'}}])await assert.rejects(()=>deliverAdsConversion(connection,sale(),{transport:async()=>response}),{outcome:'uncertain'});
 await assert.rejects(()=>deliverAdsConversion(connection,sale(),{transport:async()=>({ok:true,status:200,data:{success:false}})}),{outcome:'rejected'});
 let validation;await testAdsConnection(connection,{transport:async(url,options)=>{validation=JSON.parse(options.body);return{ok:true,status:200,data:{validated:true}};}});assert.deepEqual(validation,{operation:'validate',validate_only:true,source:'follow_leadz_crm'});
});


test('Meta offline exports omit complete landing URLs and reject sources requiring unsupported context',()=>{
 const payload=buildAdsPayload(meta(),sale({touch:{fbclid:'fixture-click',landing_url:'https://landing.example.com/lead/buyer@example.test?email=buyer@example.test&token=private-token#phone=5511999999999'}}));
 const wire=JSON.stringify(payload);assert.equal(payload.data[0].event_source_url,undefined);
 for(const value of ['buyer@example.test','private-token','landing.example.com'])assert.equal(wire.includes(value),false);
 for(const actionSource of ['website','app','business_messaging']){
  assert.throws(()=>normalizeAdsConnection({actionSource},meta()),{code:'ads_source_unsupported'});
  assert.throws(()=>buildAdsPayload({...meta(),actionSource},sale()),{code:'ads_blocked_source',outcome:'blocked'});
 }
 for(const actionSource of ['other','email','phone_call','chat','physical_store','system_generated'])assert.equal(buildAdsPayload(normalizeAdsConnection({actionSource},meta()),sale()).data[0].action_source,actionSource);
});

test('conflicting Google click identifiers are held for review instead of choosing or sending an ambiguous attribution',()=>{
 for(const mode of ['datamanager','legacy']){
  const config=google({mode,...(mode==='legacy'?{developerToken:'fixture-developer-key'}:{})});
  assert.throws(()=>buildAdsPayload(config,sale({touch:{gclid:'click-a',gbraid:'click-b'}})),{code:'ads_blocked_identifier',outcome:'blocked'});
  assert.throws(()=>buildAdsPayload(config,sale({touch:{gbraid:'click-b',wbraid:'click-c'}})),{code:'ads_blocked_identifier',outcome:'blocked'});
  for(const key of ['gclid','gbraid','wbraid']){
   const body=buildAdsPayload(config,sale({touch:{[key]:'one-actual-click'}}));
   assert.equal(mode==='legacy'?body.conversions[0][key]:body.events[0].adIdentifiers[key],'one-actual-click');
  }
 }
});
