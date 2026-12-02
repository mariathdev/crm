import { trafficKeys } from '../leads/tools.js';
import { isContactOptOutMessage } from '../leads/contacts.js';

const quotePattern = /\b(pre[cç]o|valor|or[cç]amento)\b/i;
const humanPattern = /\b(atendente|humano|consultor)\b/i;
const quoteDraft = 'Oi! Para preparar um orçamento, pode me contar o que você procura e qual o prazo ideal?';

// Entrada e saída de mensagens: unificação de contatos duplicados, gravação idempotente, regras de rascunho e encaminhamento a humano, e restauração de saídas confirmadas.
export function createInbox({ db, get, pipeline, mergeMessages, mergeLabels, moveAliases, moveSchedules, optedOut, setWorkflow, removeMessages, removeLead, updateIdentity, byAddress, priorIncoming, insert, insertConfirmed, attachAudio, clearDraft, cancelAutomation, handleAutomation, newLead, addEvent, validTime, scopedAlias, storeAlias, messageIdentity, annotateMessage, recordTouchValue, handoffLead, moveLead, openHandling, storeAttachment, queueInbound, externalAutomations, onInbound }) {
  function merge(first, second) {
    const [keep, drop] = first.id < second.id ? [first, second] : [second, first];
    mergeMessages.run(keep.id, drop.id);
    mergeLabels.run(keep.id, drop.id);
    db.prepare('INSERT OR IGNORE INTO native_label_leads SELECT account, label_id, ? FROM native_label_leads WHERE lead_id = ?').run(keep.id, drop.id);
    moveAliases.run(keep.id, drop.id);
    db.prepare('UPDATE whatsapp_scoped_addresses SET lead_id=? WHERE lead_id=?').run(keep.id,drop.id);
    db.prepare('UPDATE lead_events SET lead_id=? WHERE lead_id=?').run(keep.id,drop.id);
    db.prepare('UPDATE handling_sessions SET lead_id=? WHERE lead_id=?').run(keep.id,drop.id);
    db.prepare(`INSERT OR IGNORE INTO lead_touches(lead_id,${trafficKeys.join(',')},channel_id,event_id,occurred_at) SELECT ?,${trafficKeys.join(',')},channel_id,event_id,occurred_at FROM lead_touches WHERE lead_id=?`).run(keep.id,drop.id);
    const earliest=[keep,drop].filter(item=>item.created_at).sort((a,b)=>a.created_at.localeCompare(b.created_at))[0];
    if(earliest)db.prepare('UPDATE leads SET created_at=?,created_source=? WHERE id=?').run(earliest.created_at,earliest.created_source,keep.id);
    cancelAutomation(drop.id);
    moveSchedules.run(keep.id, drop.id);
    if (optedOut.get(drop.id)) {
      db.prepare('INSERT OR IGNORE INTO opt_out VALUES (?)').run(keep.id);
      cancelAutomation(keep.id);
      db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND campaign_id IS NOT NULL AND status IN ('pending','waiting')").run(keep.id);
    }
    const adoptDropPipeline=!keep.pipeline_pinned&&drop.pipeline_pinned;
    if(adoptDropPipeline)db.prepare('UPDATE leads SET pipeline_id=?,pipeline_pinned=1,pipeline_routing_state=?,pipeline_source=?,pipeline_channel_id=?,pipeline_email_account_id=?,routed_rule_id=? WHERE id=?').run(drop.pipeline_id,'manual',drop.pipeline_source,drop.pipeline_channel_id,drop.pipeline_email_account_id,drop.routed_rule_id,keep.id);
    const keptPipeline=adoptDropPipeline?drop.pipeline_id:keep.pipeline_id;
    const stages = pipeline(keptPipeline);
    const stage = (keep.pipeline_id===drop.pipeline_id?[keep.stage,drop.stage]:[adoptDropPipeline?drop.stage:keep.stage]).sort((a, b) =>
      stages.findIndex(([id]) => id === b) - stages.findIndex(([id]) => id === a))[0];
    const handoff = keep.handoff || drop.handoff;
    setWorkflow.run(stage, handoff, handoff ? null : keep.draft ?? drop.draft, keep.id);
    removeMessages.run(drop.id);
    removeLead.run(drop.id);
    if (keep.name === keep.address.split('@')[0] && drop.name !== drop.address.split('@')[0]) {
      updateIdentity.run(keep.address, drop.name, keep.id);
    }
    return get.get(keep.id);
  }

  function upsert(event) {
    const { channel, address, alternate, name, body, externalId, createdAt, direction = 'in', live = true } = event;
    let lead = channel === 'whatsapp' ? scopedAlias(address,event) : byAddress.get(channel,address);
    const other = channel === 'whatsapp' && alternate && scopedAlias(alternate,event);
    if (lead && other && lead.id !== other.id) lead = merge(lead, other);
    lead ??= other || undefined;
    if (!lead && event.existingOnly) return;
    const displayAddress = address.endsWith('@lid') || !alternate ? address : alternate;
    if(!lead){
      lead=newLead({...event,channel,address:displayAddress,name:name||displayAddress.split('@')[0]},live?'live':'import');
      if(live&&externalId)addEvent(lead.id,'created',{createdAt:validTime(createdAt),channelId:event.channelId},{toStage:lead.stage,details:{pipelineId:lead.pipeline_id}});
    }
    if (channel === 'whatsapp') {
      storeAlias(address,lead.id,event);
      if(alternate)storeAlias(alternate,lead.id,event);
      const target = lead.address.endsWith('@lid') ? lead.address : displayAddress;
      if (target !== lead.address || (name && name !== lead.name)) {
        updateIdentity.run(target, name || lead.name, lead.id);
      }
    }
    const first = direction === 'in' && live && !priorIncoming.get(lead.id);
    const storedId=externalId&&messageIdentity(lead.id,externalId,direction,event);
    const inserted=storedId&&insert.run(lead.id,storedId,direction,body,createdAt??null,event.account??null).changes;
    if(storedId)annotateMessage(lead.id,storedId,direction,{...event,rawExternalId:externalId,external:direction==='out'},live);
    if(inserted&&direction==='in'&&createdAt&&(!lead.created_at||validTime(createdAt)<lead.created_at))db.prepare('UPDATE leads SET created_at=?,created_source=? WHERE id=?').run(validTime(createdAt),live?lead.created_source:'import',lead.id);
    if(inserted&&event.traffic)recordTouchValue(lead.id,{...event.traffic,channelId:event.channelId,eventId:event.traffic.eventId??storedId,occurredAt:event.traffic.occurredAt??createdAt});
    lead=get.get(lead.id);
    if (inserted && live && direction === 'in') {
      if (!lead.handoff && !event.listRowId) {
        if (humanPattern.test(body)) { handoffLead(lead.id,true,{createdAt:validTime(createdAt),channelId:event.channelId}); }
        else if (quotePattern.test(body)&&lead.pipeline_id==='default') {
          if(lead.stage==='novo')moveLead(lead.id,'qualificacao',{createdAt:validTime(createdAt),channelId:event.channelId});
          setWorkflow.run(lead.stage === 'novo' ? 'qualificacao' : lead.stage, 0, quoteDraft, lead.id);
        }
      }
      const mediaId = storeAttachment(event.media);
      if (mediaId) db.prepare("UPDATE messages SET audio_id=? WHERE lead_id=? AND direction='in' AND external_id=?")
        .run(mediaId, lead.id, storedId);
      if (externalAutomations) {
        if (!event.listRowId && isContactOptOutMessage(body)) {
          db.prepare('INSERT OR IGNORE INTO opt_out VALUES (?)').run(lead.id);
          cancelAutomation(lead.id);
          db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND campaign_id IS NOT NULL AND status IN ('pending','waiting')").run(lead.id);
        }
      } else handleAutomation(get.get(lead.id), event.account, body, first, mediaId, event.mediaUnavailable, event.listRowId);
      if (onInbound && !event.suppressAutomation) {
        const notification = { leadId: lead.id, body, first: Boolean(first), eventId: storedId, channelId:event.channelId, account: event.account || (channel === 'demo' ? 'demo' : ''), mediaId, mediaUnavailable: event.mediaUnavailable, channel, listRowId: event.listRowId };
        queueInbound(notification);
      }
    }
    return get.get(lead.id);
  }

  function recordOutbound(id,externalId,body,usedDraft,audioId,account=null,metadata={},restoredId) {
    const storedId=messageIdentity(id,externalId,'out',{...metadata,account});
    const inserted=restoredId===undefined
      ? insert.run(id,storedId,'out',body,metadata.createdAt??null,account).changes
      : insertConfirmed.run(restoredId,id,storedId,body,metadata.createdAt,account).changes;
    annotateMessage(id,storedId,'out',{...metadata,rawExternalId:externalId},true);
    if(audioId)attachAudio.run(storeAttachment(audioId),body,id,storedId);
    if(usedDraft)clearDraft.run(id,body);
    if(inserted&&(metadata.senderKind==='human'||metadata.userId)&&get.get(id)?.outcome==='open')openHandling(id,metadata);
  }

  function restoreScheduleState({ id, intentId, leadId, status, reason, dueAt, body, actorId }, attachment) {
    const mismatch = () => Object.assign(new Error('O agendamento local diverge da reversão.'), { code: 'DEMO_ROLLBACK_MISMATCH' });
    if (!['sent', 'blocked', 'cancelled'].includes(status)) throw mismatch();
    if (intentId) {
      const { lastInsertRowid } = db.prepare(`INSERT INTO scheduled_messages(lead_id,due_at,body,audio_id,account,channel_id,sender_user_id,status,blocked_reason)
        VALUES(?,?,?,?,'demo','demo',?,?,?)`).run(leadId, dueAt, body, storeAttachment(attachment), actorId, status, reason);
      db.prepare('INSERT INTO recovered_manual_sends(intent_id,schedule_id) VALUES(?,?)').run(intentId, lastInsertRowid);
      return;
    }
    if (db.prepare(`UPDATE scheduled_messages SET status=?,blocked_reason=? WHERE id=? AND lead_id=? AND status='pending'
      AND campaign_id IS NULL AND run_id IS NULL AND automation_kind IS NULL AND account='demo'`).run(status, reason, id, leadId).changes !== 1) {
      throw mismatch();
    }
  }

  return { upsert, recordOutbound, restoreScheduleState };
}
