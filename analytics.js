/** Read-only business metrics built from observed CRM events, never inferred call or ad-spend data. */
export function createAnalytics({ crm, team = () => [], channels = () => [], now = Date.now, observeHandling = false } = {}) {
  if (!crm?.analyticsSnapshot) throw new Error('CRM com histórico de métricas obrigatório.');
  const pct = (n, d) => d ? Math.round(n / d * 10000) / 100 : null;
  const average = values => values.length ? Math.round(values.reduce((a,b)=>a+b,0) / values.length * 100) / 100 : null;
  const quantile = (values, q) => values.length ? [...values].sort((a,b)=>a-b)[Math.min(values.length-1, Math.max(0,Math.ceil(values.length*q)-1))] : null;
  const parseTime = value => { const n = Date.parse(value); return Number.isFinite(n) ? n : null; };
  function rangeFor(query = {}) {
    const timezone = query.timezone || 'America/Sao_Paulo';
    let formatter;try { formatter = new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}); } catch { throw Object.assign(new Error('Fuso horário inválido.'),{status:400}); }
    const dateKey = value => { const parts=Object.fromEntries(formatter.formatToParts(new Date(value)).map(item=>[item.type,item.value]));return `${parts.year}-${parts.month}-${parts.day}`; };
    const today=dateKey(now());
    const dateInput = (value,fallback) => {
      if(value===undefined||value===null||value==='')return fallback;
      if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)||parseTime(value)===null)throw Object.assign(new Error('Informe um período válido.'),{status:400});
      if(!value.includes('T')&&new Date(value+'T12:00:00Z').toISOString().slice(0,10)!==value)throw Object.assign(new Error('Data do período inválida.'),{status:400});
      return value;
    };
    const defaultStart=new Date(today+'T12:00:00Z');defaultStart.setUTCDate(defaultStart.getUTCDate()-29);
    const from=dateInput(query.from,defaultStart.toISOString().slice(0,10)),to=dateInput(query.to,today);
    const fromDay=from.includes('T')?dateKey(parseTime(from)):from,toDay=to.includes('T')?dateKey(parseTime(to)):to;
    if(fromDay>toDay || (from.includes('T')&&to.includes('T')&&parseTime(from)>=parseTime(to)))throw Object.assign(new Error('O início do período deve vir antes do fim.'),{status:400});
    const span=(Date.parse(toDay)-Date.parse(fromDay))/86400000;
    if(span>731)throw Object.assign(new Error('Escolha um período de até dois anos.'),{status:400});
    const includes=value=>{const time=parseTime(value);if(time===null)return false;return (from.includes('T')?time>=parseTime(from):dateKey(time)>=fromDay)&&(to.includes('T')?time<parseTime(to):dateKey(time)<=toDay);};
    const beforeEnd=value=>{const time=parseTime(value);return time!==null&&(to.includes('T')?time<parseTime(to):dateKey(time)<=toDay);};
    // Find local day boundaries with Intl, so elapsed sessions are clipped correctly across DST.
    const localBoundary = (day, after=false) => {
      const date=new Date(day+'T12:00:00Z');if(after)date.setUTCDate(date.getUTCDate()+1);const target=date.toISOString().slice(0,10);
      let low=Date.parse(target+'T00:00:00Z')-36*3600000,high=low+72*3600000;
      while(high-low>1){const mid=Math.floor((high+low)/2);if(dateKey(mid)<target)low=mid;else high=mid;}return high;
    };
    const lower=from.includes('T')?parseTime(from):localBoundary(fromDay),upper=to.includes('T')?parseTime(to):localBoundary(toDay,true);
    return {from,to,timezone,fromDay,toDay,dateKey,includes,beforeEnd,lower,upper};
  }
  function responsesFor(messages, range, userId = '') {
    let pending=null, firstInbound=null, firstHuman=null;const turns=[];
    for(const message of messages){
      if(message.received_kind!=='live')continue;
      const timestamp=parseTime(message.created_at);if(timestamp===null)continue;
      if(message.direction==='in'){firstInbound??=timestamp;pending??=timestamp;continue;}
      if(message.direction!=='out'||message.sender_kind!=='human')continue;
      if(!firstHuman&&firstInbound!==null)firstHuman={message,seconds:Math.max(0,(timestamp-firstInbound)/1000)};
      if(pending!==null){const sample={message,seconds:Math.max(0,(timestamp-pending)/1000)};if(range.includes(message.created_at)&&(!userId||message.sender_user_id===userId))turns.push(sample);pending=null;}
    }
    const first=firstHuman&&range.includes(firstHuman.message.created_at)&&(!userId||firstHuman.message.sender_user_id===userId)?firstHuman:null;
    return {first,turns};
  }
  function responseMeasures({ first, turns }) {
    return {
      firstResponseSeconds:first?.seconds ?? null,
      averageResponseSeconds:average(turns.map(sample => sample.seconds)),
      responseSamples:turns.length,
      firstResponseSamples:first ? 1 : 0
    };
  }
  function prepareResponseTiming(query = {}) {
    const range = rangeFor(query);
    return {
      after:new Date(range.lower).toISOString(),
      before:new Date(range.upper).toISOString(),
      measure:(messages,sessions) => ({ ...responseMeasures(responsesFor(messages, range, query.userId || '')),
        ...(sessions && measuredHandling(sessions.filter(row => !query.userId||row.user_id===query.userId),range)) })
    };
  }
  function elapsedSession(session, range) {
    const start=parseTime(session.started_at),end=session.ended_at?parseTime(session.ended_at):now();
    return start===null||end===null?0:Math.max(0,(Math.min(end,range.upper,now())-Math.max(start,range.lower))/1000);
  }
  function measuredHandling(sessions, range) {
    let samples=0, seconds=0;
    for(const session of sessions){
      const span=elapsedSession(session,range);
      if(span>0||(session.started_at===session.ended_at&&range.includes(session.started_at))){samples++;seconds+=span;}
    }
    return { handlingSeconds:samples?Math.round(seconds):null, handlingSamples:samples };
  }
  function pipelineScope(original,query,range) {
    const catalog=(original.pipelines||[{id:'default',name:'Funil principal',active:true,isDefault:true,stages:original.stages}]).map(pipeline=>({...pipeline,leadCount:original.leads.filter(lead=>(lead.pipeline_id||'default')===pipeline.id).length})),pipelineId=query.pipelineId||original.defaultPipelineId||'default';
    if(pipelineId==='all')return {...original,stages:[],pipelineId,pipelines:catalog};
    const target=catalog.find(item=>item.id===pipelineId);if(!target)throw Object.assign(new Error('Funil não encontrado.'),{status:400});
    const events=original.events.filter(event=>(event.pipeline_id||'default')===pipelineId),byLead=new Map();
    for(const event of original.events){if(!byLead.has(event.lead_id))byLead.set(event.lead_id,[]);byLead.get(event.lead_id).push(event);}
    const leads=[];
    for(const lead of original.leads){
      const history=byLead.get(lead.id)||[],scoped=history.filter(event=>(event.pipeline_id||'default')===pipelineId),transfers=history.filter(event=>event.type==='pipeline');
      let initial=history.find(event=>event.type==='created')?.pipeline_id;
      if(!initial&&transfers.length){try{initial=JSON.parse(transfers[0].details).fromPipelineId;}catch{}}
      initial ||= lead.pipeline_id||'default';
      const atEnd=transfers.filter(event=>range.beforeEnd(event.created_at)).at(-1)?.pipeline_id||initial;
      const current=(lead.pipeline_id||'default')===pipelineId;
      if(!current&&atEnd!==pipelineId&&!scoped.some(event=>range.includes(event.created_at)))continue;
      const entries=scoped.filter(event=>event.type==='created'||event.type==='pipeline').map(event=>event.created_at);
      if(initial===pipelineId&&lead.created_at)entries.push(lead.created_at);
      entries.sort();
      const stage=current?lead.stage:scoped.filter(event=>(event.type==='stage'||event.type==='created')&&range.beforeEnd(event.created_at)).at(-1)?.to_stage||target.stages[0]?.[0];
      leads.push({...lead,stage,_inPipelineNow:current,_scopeLeft:atEnd!==pipelineId,_pipelineReceivedAt:entries[0]||null,_scopeOutcomeFallback:current?lead.outcome:'open',_scopeValueFallback:current?lead.value:null});
    }
    const ids=new Set(leads.map(lead=>lead.id));
    return {...original,pipelineId,pipelines:catalog,leads,stages:target.stages,events:events.filter(event=>ids.has(event.lead_id)),messages:original.messages.filter(message=>ids.has(message.lead_id)&&(message.pipeline_id||'default')===pipelineId),sessions:original.sessions.filter(session=>ids.has(session.lead_id)&&(session.pipeline_id||'default')===pipelineId)};
  }
  function prepare(query={},original=crm.analyticsSnapshot()) {
    const range=rangeFor(query),snapshot=pipelineScope(original,query,range),channelId=query.channelId||'',userId=query.userId||'',attribution=query.attribution==='last'?'last':'first';
    const includeDemo=query.includeDemo===true||query.includeDemo==='true'||query.channel==='all'||query.channel==='demo'||channelId==='demo';
    const allMessages=snapshot.messages;
    const msgChannel=message=>message.channel_id||(message.account==='demo'?'demo':'primary');
    const scopedMessages=allMessages.filter(message=>!channelId||msgChannel(message)===channelId);
    const activityIds=new Set(scopedMessages.map(message=>message.lead_id));
    if(channelId){for(const event of snapshot.events)if(event.channel_id===channelId)activityIds.add(event.lead_id);for(const touch of snapshot.touches)if(touch.channel_id===channelId)activityIds.add(touch.lead_id);}
    const userIds=new Set(snapshot.messages.filter(message=>message.sender_user_id===userId).map(message=>message.lead_id));
    if(userId)for(const event of snapshot.events)if(event.user_id===userId)userIds.add(event.lead_id);
    if(userId&&observeHandling)for(const session of snapshot.sessions)if(session.user_id===userId)userIds.add(session.lead_id);
    const leads=snapshot.leads.filter(lead=>(includeDemo||lead.channel!=='demo')&&(!query.channel||query.channel==='all'||lead.channel===query.channel)&&(!channelId||activityIds.has(lead.id))&&(!userId||lead.assigned_user_id===userId||userIds.has(lead.id)));
    const ids=new Set(leads.map(lead=>lead.id));
    const messages=scopedMessages.filter(message=>ids.has(message.lead_id));
    const events=snapshot.events.filter(event=>ids.has(event.lead_id)&&(!channelId||!event.channel_id||event.channel_id===channelId));
    const touches=snapshot.touches.filter(touch=>ids.has(touch.lead_id)&&range.beforeEnd(touch.occurred_at));
    const sessions=snapshot.sessions.filter(session=>ids.has(session.lead_id)&&(!channelId||session.channel_id===channelId)&&(!userId||session.user_id===userId));
    const byLead=new Map(leads.map(lead=>[lead.id,[]]));for(const message of messages)byLead.get(message.lead_id).push(message);
    const responseMap=new Map(leads.map(lead=>[lead.id,responsesFor(byLead.get(lead.id),range,userId)]));
    const names=new Map((typeof team==='function'?team():team||[]).map(user=>[String(user.id),user.name||user.email||'Atendente']));
    const channelValues=typeof channels==='function'?channels():channels||[];
    const channelNames=new Map((Array.isArray(channelValues)?channelValues:channelValues.channels||[]).map(channel=>[channel.id,channel.name||channel.number||channel.id]));
    return {snapshot,range,channelId,userId,attribution,leads,messages,events,touches,sessions,byLead,responseMap,names,channelNames};
  }
  function outcomeAtEnd(lead,data){
    const history=data.snapshot.events.filter(event=>event.lead_id===lead.id&&event.type==='outcome');
    const prior=history.filter(event=>data.range.beforeEnd(event.created_at)).at(-1);
    return prior?.outcome??(history.length?'open':lead._scopeOutcomeFallback??lead.outcome);
  }
  function valueAtEnd(lead,data){
    const history=data.snapshot.events.filter(event=>event.lead_id===lead.id&&['outcome','value'].includes(event.type)&&data.range.beforeEnd(event.created_at));
    if(history.length){try{return JSON.parse(history.at(-1).details).value??null;}catch{return null;}}
    return data.snapshot.events.some(event=>event.lead_id===lead.id&&['outcome','value'].includes(event.type))?null:lead._scopeValueFallback===undefined?lead.value:lead._scopeValueFallback;
  }
  function leadMetricRow(lead, data) {
    const response=data.responseMap.get(lead.id)??{first:null,turns:[]};
    const messages=data.byLead.get(lead.id)||[];
    const stagePairs=data.snapshot.pipelineId==='all' ? data.snapshot.pipelines.find(pipeline=>pipeline.id===(lead.pipeline_id||'default'))?.stages
      : data.snapshot.stageRows?.map(row=>[row.id,row.name]);
    const stages=new Map(stagePairs||data.snapshot.stages);
    const channelsForLead=crm.getLeadChannels(lead.id).map(channel=>({...channel,name:data.channelNames.get(channel.channelId)||channel.channelId}));
    const sessions=data.sessions.filter(session=>session.lead_id===lead.id);
    const handling=observeHandling?measuredHandling(sessions,data.range):{handlingSeconds:Math.round(sessions.reduce((sum,session)=>sum+elapsedSession(session,data.range),0))};
    return {id:lead.id,leadId:lead.id,pipelineId:data.snapshot.pipelineId==='all'?(lead.pipeline_id||'default'):data.snapshot.pipelineId,currentPipelineId:lead.pipeline_id||'default',pipelineName:data.snapshot.pipelines.find(pipeline=>pipeline.id===(data.snapshot.pipelineId==='all'?(lead.pipeline_id||'default'):data.snapshot.pipelineId))?.name||'',name:lead.name,createdAt:(lead._pipelineReceivedAt===undefined?lead.created_at:lead._pipelineReceivedAt),createdSource:lead.created_source,assignedUserId:lead.assigned_user_id,assignedUserName:lead.assigned_user_name||null,stageId:lead.stage,stageName:stages.get(lead.stage)||lead.stage,outcome:lead.outcome,won:lead.outcome==='won',lost:lead.outcome==='lost',lostReason:lead.lost_reason,value:lead.value,channelName:channelsForLead.map(channel=>channel.name).join(', ')||'Sem canal vinculado',channels:channelsForLead,...responseMeasures(response),...handling,humanMessages:messages.filter(message=>message.sender_kind==='human'&&data.range.includes(message.created_at)&&(!data.userId||message.sender_user_id===data.userId)).length,inboundMessages:messages.filter(message=>message.direction==='in'&&data.range.includes(message.created_at)).length,stageHistory:data.snapshot.events.filter(event=>event.lead_id===lead.id&&(event.type==='stage'||event.type==='created')),attribution:(()=>{const rows=data.touches.filter(touch=>touch.lead_id===lead.id);return {firstTouch:rows[0]??null,lastTouch:rows.at(-1)??null,touches:rows};})()};
  }
  function dashboard(query={}) {
    const data=prepare(query),{range,leads,messages,events,responseMap}=data;
    const cohort=leads.filter(lead=>range.includes((lead._pipelineReceivedAt===undefined?lead.created_at:lead._pipelineReceivedAt)));
    const wonEvents=events.filter(event=>event.type==='outcome'&&event.outcome==='won'&&range.includes(event.created_at));
    const lostEvents=events.filter(event=>event.type==='outcome'&&event.outcome==='lost'&&range.includes(event.created_at));
    const wonIds=new Set(wonEvents.map(event=>event.lead_id)),lostIds=new Set(lostEvents.map(event=>event.lead_id));
    const cohortWon=cohort.filter(lead=>outcomeAtEnd(lead,data)==='won'&&events.some(event=>event.lead_id===lead.id&&event.type==='outcome'&&event.outcome==='won'&&range.beforeEnd(event.created_at))).length;
    const firstSamples=[...responseMap.values()].flatMap(response=>response.first?[response.first.seconds]:[]),replySamples=[...responseMap.values()].flatMap(response=>response.turns.map(sample=>sample.seconds));
    const pendingIds=new Set(leads.filter(lead=>!lead._scopeLeft&&outcomeAtEnd(lead,data)==='open').map(lead=>lead.id));
    const byDay=new Map();
    function daily(date) {
      if (!byDay.has(date)) byDay.set(date,{date,leads:0,won:0,lost:0});
      return byDay.get(date);
    }
    for (const lead of cohort) daily(range.dateKey(lead._pipelineReceivedAt===undefined?lead.created_at:lead._pipelineReceivedAt)).leads++;
    for (const event of wonEvents) daily(range.dateKey(event.created_at)).won++;
    for (const event of lostEvents) daily(range.dateKey(event.created_at)).lost++;
    const series=[];
    for(let date=new Date(range.fromDay+'T12:00:00Z');date.toISOString().slice(0,10)<=range.toDay;date.setUTCDate(date.getUTCDate()+1)){
      series.push(daily(date.toISOString().slice(0,10)));
    }
    const stagePositions=new Map(data.snapshot.stages.map(([id],index)=>[id,index]));
    const stageOutcomes=new Map((data.snapshot.stageRows||[]).map(stage=>[stage.id,stage.outcome]));
    const funnel=data.snapshot.stages.map(([id,name],index)=>{
      const entries=events.filter(event=>(event.type==='stage'||event.type==='created')&&event.to_stage===id&&range.includes(event.created_at));
      const entryIds=[...new Set(entries.map(event=>event.lead_id))];const progressed=[],lost=[],won=[],pending=[];
      for(const leadId of entryIds){const entryTime=Math.min(...entries.filter(event=>event.lead_id===leadId).map(event=>parseTime(event.created_at)));const later=events.filter(event=>event.lead_id===leadId&&parseTime(event.created_at)>=entryTime&&range.beforeEnd(event.created_at));
        const advanced=later.some(event=>event.type==='stage'&&stageOutcomes.get(event.to_stage)!=='lost'&&(stagePositions.get(event.to_stage)??-1)>index);
        const lostHere=later.some(event=>event.type==='outcome'&&event.outcome==='lost'&&(event.from_stage===id||stageOutcomes.get(id)==='lost'));
        if(advanced)progressed.push(leadId);else if(lostHere)lost.push(leadId);else if(!leads.find(item=>item.id===leadId)?._scopeLeft&&outcomeAtEnd(leads.find(item=>item.id===leadId),data)==='open')pending.push(leadId);
        if(later.some(event=>event.type==='outcome'&&event.outcome==='won'))won.push(leadId);
      }
      return {id,name,current:leads.filter(lead=>lead._inPipelineNow!==false&&lead.stage===id).length,entered:entryIds.length,progressed:progressed.length,won:won.length,lost:lost.length,pending:pending.length,conversionRate:stageOutcomes.get(id)==='lost'?null:pct(stageOutcomes.get(id)==='won'||index===data.snapshot.stages.length-1?won.length:progressed.length,entryIds.length),dropoffRate:pct(lost.length,entryIds.length),notAdvanced:entryIds.length-progressed.length};
    });
    const attendantMap=new Map();
    function attendant(id,name){const key=id||'unattributed';if(!attendantMap.has(key))attendantMap.set(key,{id:id||null,name:data.names.get(String(id))||name||'Sem atendente identificado',leadIds:new Set(),humanMessages:0,first:[],replies:[],handleSeconds:0,handlingSamples:0,wonIds:new Set()});return attendantMap.get(key);}
    for(const message of messages){if(message.sender_kind!=='human'||!range.includes(message.created_at)||data.userId&&message.sender_user_id!==data.userId)continue;const row=attendant(message.sender_user_id,message.sender_user_name);row.humanMessages++;row.leadIds.add(message.lead_id);}
    for(const [leadId,response] of responseMap){if(response.first){const row=attendant(response.first.message.sender_user_id,response.first.message.sender_user_name);row.first.push(response.first.seconds);row.leadIds.add(leadId);}for(const sample of response.turns){const row=attendant(sample.message.sender_user_id,sample.message.sender_user_name);row.replies.push(sample.seconds);row.leadIds.add(leadId);}}
    for(const session of data.sessions){const seconds=elapsedSession(session,range);if(seconds||(observeHandling&&session.started_at===session.ended_at&&range.includes(session.started_at))){const row=attendant(session.user_id,session.user_name);row.handleSeconds+=seconds;row.handlingSamples++;row.leadIds.add(session.lead_id);}}
    for(const event of wonEvents){if(data.userId&&event.user_id!==data.userId)continue;const lead=leads.find(lead=>lead.id===event.lead_id);const row=attendant(event.user_id||lead?.assigned_user_id,event.user_name||lead?.assigned_user_name);row.wonIds.add(event.lead_id);row.leadIds.add(event.lead_id);}
    const attendants=[...attendantMap.values()].map(row=>({id:row.id,name:row.name,conversations:row.leadIds.size,humanMessages:row.humanMessages,firstResponseSeconds:average(row.first),averageResponseSeconds:average(row.replies),handleSeconds:observeHandling&&!row.handlingSamples?null:Math.round(row.handleSeconds),...(observeHandling&&{handlingSamples:row.handlingSamples}),won:row.wonIds.size,conversionRate:pct(row.wonIds.size,row.leadIds.size),samples:row.replies.length,firstResponseSamples:row.first.length})).sort((a,b)=>b.won-a.won||b.conversations-a.conversations||a.name.localeCompare(b.name,'pt-BR'));
    const sourceMap=new Map();for(const lead of cohort){const rows=data.touches.filter(touch=>touch.lead_id===lead.id),touch=data.attribution==='last'?rows.at(-1):rows[0];const source=touch?.utm_source||'Sem atribuição',medium=touch?.utm_medium||'',campaign=touch?.utm_campaign||'';const key=JSON.stringify([source,medium,campaign]);if(!sourceMap.has(key))sourceMap.set(key,{source,medium,campaign,leads:0,won:0,value:0});const row=sourceMap.get(key);row.leads++;if(outcomeAtEnd(lead,data)==='won'&&events.some(event=>event.lead_id===lead.id&&event.type==='outcome'&&event.outcome==='won'&&range.beforeEnd(event.created_at))){row.won++;row.value+=valueAtEnd(lead,data)||0;}}
    const sources=[...sourceMap.values()].map(row=>({...row,conversionRate:pct(row.won,row.leads)})).sort((a,b)=>b.leads-a.leads||a.source.localeCompare(b.source,'pt-BR'));
    const observed=observeHandling?measuredHandling(data.sessions,range):null;
    const legacyEstimated=leads.filter(lead=>lead.created_source==='legacy_estimate').length;
    return {pipelineId:data.snapshot.pipelineId,pipelines:data.snapshot.pipelines,range:{from:range.from,to:range.to,timezone:range.timezone,dateOnlyToInclusive:!range.to.includes('T')},summary:{leadsReceived:cohort.length,totalLeads:leads.filter(lead=>lead._inPipelineNow!==false).length,firstResponseSeconds:average(firstSamples),averageResponseSeconds:average(replySamples),firstResponseMedianSeconds:quantile(firstSamples,.5),firstResponseP90Seconds:quantile(firstSamples,.9),responseSamples:replySamples.length,firstResponseSamples:firstSamples.length,receivedResponseLeads:firstSamples.length,won:wonIds.size,lost:lostIds.size,open:pendingIds.size,cohortWon,conversionRate:pct(cohortWon,cohort.length),handleSeconds:observed?observed.handlingSeconds:Math.round(data.sessions.reduce((sum,session)=>sum+elapsedSession(session,range),0)),...(observed&&{handlingSamples:observed.handlingSamples}),humanMessages:messages.filter(message=>message.sender_kind==='human'&&range.includes(message.created_at)&&(!data.userId||message.sender_user_id===data.userId)).length,inboundMessages:messages.filter(message=>message.direction==='in'&&range.includes(message.created_at)).length},series,funnel,attendants,sources,leads:[...leads].sort((a,b)=>(b.created_at||'').localeCompare(a.created_at||'')).slice(0,200).map(lead=>leadMetricRow(lead,data)),traffic:{attribution:data.attribution,leadsAttributed:cohort.filter(lead=>data.touches.some(touch=>touch.lead_id===lead.id)).length,adSpend:null,impressions:null,clicks:null,roas:null},quality:{legacyEstimated,imported:leads.filter(lead=>lead.created_source==='import').length,trackingStartedAt:data.snapshot.trackingStartedAt,notes:['Os tempos de resposta e contagens de mensagens usam o histórico de WhatsApp e de simulação. O histórico de e-mails é separado e ainda não compõe esses tempos.','Tempos em segundos corridos, medidos entre entradas ao vivo e respostas humanas registradas pelo CRM. IA, automações e envios externos não contam como resposta humana.','O tempo em atendimento soma sessões registradas e pode incluir pausas; não mede duração de chamadas ou tempo de fala.','Entradas e avanços no funil usam eventos observados. Contatos ainda abertos não são contados como perdas.','A conversão principal usa os leads recebidos no período; ganhos e perdas também mostram eventos de negócios anteriores ocorridos no período.','UTMs representam origem dos leads, não visitas, cliques, investimento ou ROAS. Valores de mídia não foram integrados.',legacyEstimated?'Datas antigas usam o primeiro histórico disponível; não há atribuição retroativa de atendente ou de transições.':'O histórico de métricas começa quando os eventos passam a ser registrados.']}};
  }
  function leadMetrics(id,query={}){const snapshot=crm.analyticsSnapshot(),actual=snapshot.leads.find(lead=>lead.id===Number(id));if(!actual)throw Object.assign(new Error('Contato não encontrado.'),{status:404});const data=prepare({...query,pipelineId:query.pipelineId&&query.pipelineId!=='all'?query.pipelineId:actual.pipeline_id||'default',includeDemo:true,channel:'all'},snapshot),lead=data.leads.find(lead=>lead.id===Number(id));if(!lead)throw Object.assign(new Error('Contato não encontrado.'),{status:404});return leadMetricRow(lead,data);}
  function exportCsv(query={}){const data=prepare(query),result={leads:[...data.leads].sort((a,b)=>(b.created_at||'').localeCompare(a.created_at||'')).map(lead=>leadMetricRow(lead,data))};const escape=value=>{const text=String(value??'');const start=text.replace(/^[\s\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2060-\u206f]+/u,'');const unsafe=/^[\t\r\n]/.test(text)||/^[=+@\-＝＋＠－]/u.test(start);const safe=unsafe?"'"+text:text;return '"'+safe.replaceAll('"','""')+'"';};const rows=[['Lead','Nome','Funil','Criado em','Etapa','Resultado','Atendente','Primeira resposta (s)','Média de resposta (s)','Amostras','Canal','Origem','Mídia','Campanha'],...result.leads.map(lead=>{const touch=query.attribution==='last'?lead.attribution.lastTouch:lead.attribution.firstTouch;return [lead.id,lead.name,lead.pipelineName,lead.createdAt,lead.stageName,lead.outcome,lead.assignedUserName,lead.firstResponseSeconds,lead.averageResponseSeconds,lead.responseSamples,lead.channelName,touch?.utm_source,touch?.utm_medium,touch?.utm_campaign];})];return '\uFEFF'+rows.map(row=>row.map(escape).join(',')).join('\r\n');}
  return {dashboard,leadMetrics,exportCsv,prepareResponseTiming};
}
