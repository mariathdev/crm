import { normalizeLeadTraffic, trafficKeys } from '../leads/tools.js';
import { checkedContactProfile, InvalidContactIdentifier } from '../leads/contacts.js';

// Contato como entidade: criação, funil, resultado, atribuição de origem, identidade WhatsApp e a visão devolvida à interface.
export function createLeads({ db, get, transaction, pipeline, pipelineError, getPipeline, previewRouting, terminalStage, addLead, validTime, addEvent, closeHandling, openHandling, setStage, setHandoff, cancelAutomation, labelsFor, byAddress, byAlias, addAlias }) {
  function newLead(input,createdSource) {
    let target;
    if(input.pipelineId){const chosen=getPipeline(input.pipelineId);if(!chosen.active)pipelineError('Selecione um funil ativo.');const stageId=input.stageId||chosen.stages[0]?.[0];if(!chosen.stages.some(([id])=>id===stageId))pipelineError('A etapa informada pertence a outro funil.');target={pipelineId:chosen.id,stageId,ruleId:null};}
    else target=previewRouting({...input,source:input.source||input.channel});
    const lead=addLead.get(input.channel,input.address,input.name||input.address.split('@')[0],validTime(input.createdAt??input.traffic?.occurredAt),createdSource,target.pipelineId,target.stageId,input.source||input.channel,input.channelId||null);
    db.prepare('UPDATE leads SET pipeline_pinned=?,routed_rule_id=?,pipeline_email_account_id=? WHERE id=?').run(Number(Boolean(input.pipelineId)),target.ruleId,input.emailAccountId||null,lead.id);
    return get.get(lead.id);
  }
  function changedPipeline(id,pipelineId,stageId,metadata={},manual=true,ruleId=null) {
    const lead=get.get(id);if(!lead)pipelineError('Contato não encontrado.',404);
    const target=getPipeline(pipelineId);if(!target.active)pipelineError('Escolha um funil ativo.');
    stageId ||= target.stages[0]?.[0];if(!target.stages.some(([key])=>key===stageId))pipelineError('A etapa de destino precisa pertencer ao funil escolhido.');
    const crossPipeline=lead.pipeline_id!==pipelineId;
    const nextOutcome=manual&&crossPipeline?target.stageDetails.find(stage=>stage.id===stageId)?.outcome||'open':lead.outcome;
    const handling=crossPipeline?db.prepare('SELECT * FROM handling_sessions WHERE lead_id=? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(id):null;
    if(handling)closeHandling(id,metadata);
    db.prepare('UPDATE leads SET pipeline_id=?,stage=?,pipeline_pinned=?,pipeline_routing_state=?,routed_rule_id=? WHERE id=?').run(pipelineId,stageId,Number(manual),manual?'manual':'attributed',ruleId,id);
    if(manual&&crossPipeline)db.prepare('UPDATE leads SET outcome=?,lost_reason=NULL WHERE id=?').run(nextOutcome,id);
    if(handling&&nextOutcome==='open')openHandling(id,{...metadata,userId:handling.user_id,userName:handling.user_name});
    if(lead.pipeline_id!==pipelineId||lead.stage!==stageId){
      const details={fromPipelineId:lead.pipeline_id,toPipelineId:pipelineId,manual,ruleId};
      if(manual){addEvent(id,'pipeline',metadata,{fromStage:lead.stage,toStage:stageId,details});addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:stageId,details});}
      else {
        // First attribution resolves an untouched lead's initial classification; it is not a second sales opportunity.
        db.prepare("UPDATE lead_events SET pipeline_id=?,to_stage=?,details=json_set(details,'$.pipelineId',?) WHERE lead_id=? AND type='created'").run(pipelineId,stageId,pipelineId,id);
        db.prepare("UPDATE messages SET pipeline_id=? WHERE lead_id=? AND direction='in'").run(pipelineId,id);
        db.prepare("UPDATE lead_events SET pipeline_id=? WHERE lead_id=? AND type='attribution'").run(pipelineId,id);
        addEvent(id,'routing',metadata,{fromStage:lead.stage,toStage:stageId,details});
      }
    }
    if(manual&&crossPipeline)addEvent(id,'outcome',metadata,{fromStage:stageId,toStage:stageId,outcome:nextOutcome,details:{reason:null,value:lead.value,fromPipelineId:lead.pipeline_id,pipelineTransfer:true}});
    return leadView(get.get(id));
  }
  function lateRouting(id,touch) {
    const lead=get.get(id);if(!lead||lead.pipeline_pinned||lead.pipeline_routing_state==='legacy')return;
    const first=db.prepare("SELECT to_stage FROM lead_events WHERE lead_id=? AND type='created' ORDER BY id LIMIT 1").get(id)?.to_stage||pipeline(lead.pipeline_id)[0]?.[0];
    const worked=lead.stage!==first||lead.assigned_user_id||lead.handoff||lead.outcome!=='open'||db.prepare("SELECT 1 FROM messages WHERE lead_id=? AND direction='out' LIMIT 1").get(id)||db.prepare("SELECT 1 FROM lead_events WHERE lead_id=? AND type IN ('assignment','handoff','outcome') LIMIT 1").get(id)||db.prepare("SELECT 1 FROM lead_events WHERE lead_id=? AND type='stage' AND json_extract(details,'$.manual') IS NOT 0 LIMIT 1").get(id);
    if(!worked){const target=previewRouting({...touch,channel:lead.channel,channelId:lead.pipeline_channel_id||touch.channelId,source:lead.pipeline_source||lead.channel,emailAccountId:lead.pipeline_email_account_id||''});changedPipeline(id,target.pipelineId,target.stageId,{},false,target.ruleId);}
    else db.prepare("UPDATE leads SET pipeline_routing_state='attributed' WHERE id=?").run(id);
  }
  function moveLeadPipeline(id,pipelineId,stageId,metadata={}){return transaction(()=>changedPipeline(id,pipelineId,stageId,metadata,true));}
  function updateLead(id,input={},metadata={}) {
    const lead=get.get(id);if(!lead)pipelineError('Contato não encontrado.',404);
    let profile;
    try { profile=checkedContactProfile(input,lead); }
    catch(error) { if(error instanceof InvalidContactIdentifier)pipelineError(error.message);throw error; }
    const {name,email}=profile;
    return transaction(()=>{db.prepare('UPDATE leads SET name=?,email=? WHERE id=?').run(name,email,id);if(name!==lead.name||email!==lead.email)addEvent(id,'contact',metadata,{details:{fields:Object.keys(input)}});return leadView(get.get(id));});
  }
  function moveLead(id,stage,metadata={}) {
    const lead=get.get(id); if(!lead)return {changes:0};
    const destination=db.prepare('SELECT pipeline_id,outcome FROM pipeline_stages WHERE id=?').get(stage);if(!destination||destination.pipeline_id!==lead.pipeline_id)pipelineError('A etapa precisa pertencer ao funil deste lead.');
    if(lead.stage===stage)return {changes:0};
    const result=setStage.run(stage,id);addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:stage});
    if(destination.outcome==='won')setOutcomeValue(id,{outcome:'won'},metadata);
    else if(destination.outcome==='lost')setOutcomeValue(id,{outcome:'lost'},metadata);
    else if(lead.outcome==='won')setOutcomeValue(id,{outcome:'open'},metadata);
    return result;
  }
  function handoffLead(id,active,metadata={}) {
    const lead=get.get(id);if(!lead)return;
    setHandoff.run(Number(active),id);
    if(active){cancelAutomation(id);openHandling(id,metadata);}else closeHandling(id,metadata);
    if(Boolean(lead.handoff)!==Boolean(active))addEvent(id,'handoff',metadata,{details:{active:Boolean(active)}});
  }
  function setOutcomeValue(id,input={},metadata={}) {
    const lead=get.get(id);if(!lead)return;
    const outcome=input.outcome??input.status;
    if(!['open','won','lost'].includes(outcome))throw Object.assign(new Error('Escolha aberto, ganho ou perdido.'),{status:400});
    const reason=String(input.lostReason??input.reason??'').trim().slice(0,500)||null;
    const value=input.value===undefined?lead.value:input.value===null||input.value===''?null:Number(input.value);
    if(value!==null&&(!Number.isFinite(value)||value<0||value>1e12))throw Object.assign(new Error('Informe um valor de negócio válido.'),{status:400});
    db.prepare('UPDATE leads SET outcome=?,lost_reason=?,value=? WHERE id=?').run(outcome,outcome==='lost'?reason:null,value,id);
    const currentStageOutcome=db.prepare('SELECT outcome FROM pipeline_stages WHERE id=?').get(lead.stage)?.outcome;
    const terminal=outcome!=='open'?terminalStage(lead.pipeline_id,outcome):null;
    if(terminal&&currentStageOutcome!==outcome){
      setStage.run(terminal,id);addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:terminal});
    }else if(outcome==='open'&&['won','lost'].includes(currentStageOutcome)){
      const target=db.prepare('SELECT id FROM pipeline_stages WHERE pipeline_id=? AND outcome IS NULL ORDER BY position,id LIMIT 1').get(lead.pipeline_id)?.id;
      if(target){setStage.run(target,id);addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:target});}
    }
    if(outcome!==lead.outcome)addEvent(id,'outcome',{...metadata,userId:metadata.userId??lead.assigned_user_id,userName:metadata.userName??lead.assigned_user_name},{fromStage:lead.stage,toStage:lead.stage,outcome,details:{reason:outcome==='lost'?reason:null,value}});
    if(outcome!=='open')closeHandling(id,metadata);
  }
  function recordTouchValue(id,input={}) {
    if(!get.get(id))throw Object.assign(new Error('Contato não encontrado.'),{status:404});
    const data=normalizeLeadTraffic(input);
    if(!data)return null;
    const occurred=validTime(input.occurredAt??input.occurred_at), eventId=typeof(input.eventId??input.event_id)==='string'?String(input.eventId??input.event_id).slice(0,180):null;
    const fields=trafficKeys.map(key=>data[key]);
    const first=!db.prepare('SELECT 1 FROM lead_touches WHERE lead_id=? LIMIT 1').get(id);
    const inserted=db.prepare(`INSERT OR IGNORE INTO lead_touches(lead_id,${trafficKeys.join(',')},channel_id,event_id,occurred_at) VALUES(${Array(trafficKeys.length+4).fill('?').join(',')})`).run(id,...fields,input.channelId??input.channel_id??null,eventId,occurred);
    if(inserted.changes){addEvent(id,'attribution',{createdAt:occurred,channelId:input.channelId??input.channel_id},{details:{eventId}});if(first)lateRouting(id,{...data,channelId:input.channelId??input.channel_id});}
    return attributionFor(id);
  }
  function attributionFor(id){const rows=db.prepare('SELECT * FROM lead_touches WHERE lead_id=? ORDER BY occurred_at,id').all(id);return {firstTouch:rows[0]??null,lastTouch:rows.at(-1)??null,touches:rows};}
  function conversionEventsAfter(afterEventId=0,{limit=500}={}){
    if(!Number.isSafeInteger(afterEventId)||afterEventId<0||!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Object.assign(new Error('Informe um cursor e um limite válidos para as conversões.'),{status:400});
    return db.prepare("SELECT * FROM lead_events WHERE type='outcome' AND outcome='won' AND id>? ORDER BY id LIMIT ?").all(afterEventId,limit);
  }
  const latestLeadEventId=()=>db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM lead_events').get().id;
  function channelsForLead(id){return db.prepare("SELECT COALESCE(channel_id,CASE WHEN (SELECT channel FROM leads WHERE id=?)='demo' THEN 'demo' ELSE 'primary' END) channelId,account,MAX(created_at) lastActivity FROM messages WHERE lead_id=? GROUP BY channelId,account ORDER BY lastActivity DESC").all(id,id);}
  function leadView(lead){return lead&&{...lead,labels:labelsFor.all(lead.id).map(row=>row.label),attribution:attributionFor(lead.id),channels:channelsForLead(lead.id)};}
  function scopedAlias(address,event={}){
    if(!address)return undefined;
    if(address.endsWith('@s.whatsapp.net'))return byAddress.get('whatsapp',address)??byAlias.get(address);
    const scope=event.channelId??event.account??'';
    const found=db.prepare('SELECT l.* FROM whatsapp_scoped_addresses a JOIN leads l ON l.id=a.lead_id WHERE a.scope=? AND a.address=?').get(scope,address);
    return found??(!scope||scope==='primary'?byAlias.get(address):undefined);
  }
  function storeAlias(address,id,event={}){
    const scope=event.channelId??event.account??'';
    db.prepare('INSERT INTO whatsapp_scoped_addresses VALUES(?,?,?) ON CONFLICT(scope,address) DO UPDATE SET lead_id=excluded.lead_id').run(scope,address,id);
    if(!scope||scope==='primary'||address.endsWith('@s.whatsapp.net'))addAlias.run(address,id);
  }
  function messageIdentity(id,externalId,direction,event={}){
    if(!event.channelId)return externalId;
    const legacy=db.prepare('SELECT id,account,channel_id FROM messages WHERE lead_id=? AND direction=? AND external_id=?').get(id,direction,externalId);
    if(legacy&&!legacy.channel_id&&(event.channelId==='primary'||legacy.account&&legacy.account===event.account))return externalId;
    return 'channel:'+event.channelId+':'+externalId;
  }
  function annotateMessage(id,storedId,direction,metadata={},live=true){
    const kind=direction==='in'?'customer':metadata.senderKind??(metadata.userId?'human':metadata.external?'external':'unknown');
    db.prepare("UPDATE messages SET channel_id=COALESCE(channel_id,?),raw_external_id=COALESCE(raw_external_id,?),sender_user_id=COALESCE(sender_user_id,?),sender_user_name=COALESCE(sender_user_name,?),sender_kind=CASE WHEN sender_kind='unknown' OR (sender_kind='external' AND ? IN ('human','ai','automation')) THEN ? ELSE sender_kind END,received_kind=CASE WHEN received_kind='legacy' THEN ? ELSE received_kind END,pipeline_id=COALESCE(pipeline_id,?) WHERE lead_id=? AND external_id=? AND direction=?")
      .run(metadata.channelId??null,metadata.rawExternalId??storedId,metadata.userId??null,metadata.userName??null,kind,kind,live?'live':'import',get.get(id)?.pipeline_id||'default',id,storedId,direction);
  }

  return { newLead, changedPipeline, moveLeadPipeline, updateLead, moveLead, handoffLead, setOutcomeValue, recordTouchValue, conversionEventsAfter, latestLeadEventId, channelsForLead, leadView, scopedAlias, storeAlias, messageIdentity, annotateMessage };
}
