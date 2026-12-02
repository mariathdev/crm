// Contatos e quadro: leitura, captura, funil, atribuição, resultado e dados para métricas.
export function createContactsApi({ get, scopedAlias, leadView, boardRows, db, older, newest, withAttachment, transaction, upsert, byAddress, getPipeline, pipelineError, newLead, storeAlias, addEvent, validTime, recordTouchValue, listPipelines, defaultPipelineId, createPipeline, updatePipeline, archivePipeline, savePipelineStages, routingRules, saveRoutingRules, previewRouting, moveLeadPipeline, updateLead, moveLead, handoffLead, closeHandling, openHandling, setOutcomeValue, conversionEventsAfter, latestLeadEventId, channelsForLead, pipeline, removeLabel, addLabel, savePipeline, getAudio, attachmentDetails }) {
  return {
    canonicalId: lead => get.get(lead.id)?.id ?? (lead.channel==='whatsapp'?scopedAlias(lead.address,lead)?.id:undefined) ?? lead.id,
    get: id => leadView(get.get(id)),
    leads: () => boardRows.all().map(lead=>leadView(lead)),
    chatHistory(id) {
      return db.prepare(`SELECT m.id, m.created_at AS data, m.direction AS direcao,
        m.sender_user_name AS autor, m.sender_kind AS tipo_autor, m.account AS conta,
        m.channel_id AS canal_id, m.body AS texto, m.audio_id, d.kind, d.name, d.mime
        FROM messages m LEFT JOIN attachment_details d ON d.id=m.audio_id
        WHERE m.lead_id=? ORDER BY m.created_at,m.id`).all(id).map(({audio_id,kind,name,mime,...message}) => ({
          ...message, anexos: audio_id ? [{nome:name ?? 'Áudio.ogg', tipo:kind ?? 'audio', mime:mime ?? 'audio/ogg'}] : []
        }));
    },
    messages: id => db.prepare('SELECT * FROM messages WHERE lead_id = ? ORDER BY created_at, id').all(id),
    page(id, before) {
      const rows = before ? older.all(before, id) : newest.all(id);
      return { messages: rows.slice(0, 80).reverse().map(withAttachment), hasMore: rows.length > 80 };
    },
    receive: event => transaction(() => upsert(event)),
    findContact(channel,address){return channel==='whatsapp'?scopedAlias(address):byAddress.get(channel,address);},
    captureLead: input => transaction(()=>{
      if(!input||!['whatsapp','demo','email'].includes(input.channel)||typeof input.address!=='string'||!input.address.trim())throw Object.assign(new Error('Informe um contato válido.'),{status:400});
      input={...input,address:input.channel==='email'?input.address.trim().toLowerCase():input.address};
      if(input.pipelineId&&!getPipeline(input.pipelineId).active)pipelineError('Selecione um funil ativo.');
      if(input.channel==='email'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.address))pipelineError('Informe um endereço de e-mail válido.');
      let lead=input.channel==='whatsapp'?scopedAlias(input.address,input):byAddress.get(input.channel,input.address);
      if(!lead){
        lead=newLead({...input,source:input.source||(input.channel==='email'?'email':'capture')},'capture');
        if(input.channel==='whatsapp')storeAlias(input.address,lead.id,input);
        addEvent(lead.id,'created',{createdAt:validTime(input.createdAt??input.traffic?.occurredAt),channelId:input.channelId},{toStage:lead.stage,details:{source:input.source||'capture',pipelineId:lead.pipeline_id}});
      }
      const email=input.email??(input.channel==='email'?input.address:undefined);
      if(email!==undefined){if(typeof email!=='string'||email.length>254||email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw Object.assign(new Error('Informe um e-mail válido.'),{status:400});db.prepare('UPDATE leads SET email=? WHERE id=?').run(email.trim().toLowerCase()||null,lead.id);}
      if(input.traffic)recordTouchValue(lead.id,{...input.traffic,channelId:input.channelId??input.traffic.channelId});
      return leadView(get.get(lead.id));
    }),
    listPipelines,getPipeline,defaultPipelineId,createPipeline,updatePipeline,archivePipeline,savePipelineStages,routingRules,saveRoutingRules,previewRouting,moveLeadPipeline,updateLead,
    leadsByEmail(email){if(typeof email!=='string'||!email.trim())return [];return db.prepare('SELECT * FROM leads WHERE lower(trim(email))=? OR (channel=\'email\' AND lower(trim(address))=?) ORDER BY id').all(email.trim().toLowerCase(),email.trim().toLowerCase()).map(leadView);},
    sync: events => transaction(() => { for (const event of events) upsert(event); }),
    move: (id,stage,metadata={}) => transaction(()=>moveLead(id,stage,metadata)),
    handoff: (id,active,metadata={}) => transaction(()=>handoffLead(id,active,metadata)),
    assignLead: (id,user,metadata={}) => transaction(()=>{
      const lead=get.get(id);if(!lead)throw Object.assign(new Error('Contato não encontrado.'),{status:404});
      const userId=user?.id??null,userName=user?.name??user?.email??null;
      db.prepare('UPDATE leads SET assigned_user_id=?,assigned_user_name=? WHERE id=?').run(userId,userName,id);
      if(userId!==lead.assigned_user_id){closeHandling(id,metadata);if(lead.handoff&&userId)openHandling(id,{...metadata,userId,userName});addEvent(id,'assignment',metadata,{details:{userId,userName}});}
      return leadView(get.get(id));
    }),
    setOutcome: (id,input,metadata={}) => transaction(()=>{setOutcomeValue(id,input,metadata);return leadView(get.get(id));}),
    recordTouch: (id,input) => transaction(()=>recordTouchValue(id,input)),
    conversionEventsAfter,latestLeadEventId,
    conversionEvents:conversionEventsAfter,latestConversionEventId:latestLeadEventId,
    getLeadChannels: channelsForLead,
    getLeadAddress(id,channelId){
      const lead=get.get(id);if(!lead)return null;
      if(lead.address.endsWith('@s.whatsapp.net')||lead.channel!=='whatsapp')return lead.address;
      const alias=db.prepare("SELECT address FROM whatsapp_scoped_addresses WHERE lead_id=? AND scope=? ORDER BY (address LIKE '%@s.whatsapp.net') DESC LIMIT 1").get(id,channelId);
      return alias?.address??null;
    },
    analyticsSnapshot: () => ({leads:db.prepare('SELECT * FROM leads').all(),messages:db.prepare('SELECT * FROM messages ORDER BY created_at,id').all(),events:db.prepare('SELECT * FROM lead_events ORDER BY created_at,id').all(),touches:db.prepare('SELECT * FROM lead_touches ORDER BY occurred_at,id').all(),sessions:db.prepare('SELECT * FROM handling_sessions').all(),stages:pipeline(),stageRows:db.prepare('SELECT id,name,position,pipeline_id,outcome FROM pipeline_stages ORDER BY pipeline_id,position,id').all(),pipelines:listPipelines({includeArchived:true}),defaultPipelineId:defaultPipelineId(),trackingStartedAt:db.prepare("SELECT value FROM crm_metrics_meta WHERE key='tracking_started_at'").get().value}),
    label(id, action, value) {
      const key = value.normalize('NFC').toLocaleLowerCase('pt-BR');
      if (action === 'remove') removeLabel.run(id, key);
      else addLabel.run(id, key, value);
    },
    pipeline,
    savePipeline,
    audio: id => getAudio.get(id)?.bytes,
    attachment(id) {
      const row = getAudio.get(id);
      return row && { ...attachmentDetails(id), bytes: row.bytes };
    },
    attachmentAccess(id) {
      return { leadIds: db.prepare('SELECT DISTINCT lead_id FROM messages WHERE audio_id=? UNION SELECT DISTINCT lead_id FROM scheduled_messages WHERE audio_id=?').all(id,id).map(row=>row.lead_id), shared: Boolean(db.prepare('SELECT id FROM quick_replies WHERE audio_id=? LIMIT 1').get(id)) };
    },
  };
}
