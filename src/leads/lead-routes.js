import { RequestError, json, messageLimit, historyPageResponseLimit, requiredText } from '../http/utils.js';
import { requireLeadAccess, visibleLead } from '../auth/scope.js';
import { enforceRoutePermissions } from '../auth/route-permissions.js';
import { hasPermission, canAccessLead } from '../auth/permissions.js';
import { normalizeLeadTraffic, trafficKeys } from './tools.js';
import { randomUUID } from 'node:crypto';

// Conversa do lead: agendamentos, métricas, mensagens, etapas e histórico. Devolve true quando a rota respondeu.
export async function handleLeadRoutes({ path, runtime, requireCurrentLead, method, publishUpdate, response, readWorkspaceJson, request, acceptDurableSend, crm, messagePayload, auth, deliveryFor, params, requireCapability, currentMember, analytics, postgresLead, user, pool, leadChannels, nativeForLead, actor, workflows, sending, sendToLead }) {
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
          json(response, 200, { cancelled: true }); return true;
        }
        if (method === 'POST' && !scheduleMatch[2]) {
          const data = await readWorkspaceJson(request, messageLimit);
          const date = new Date(data.dueAt);
          if (typeof data.dueAt !== 'string' || !Number.isFinite(date.getTime())) {
            throw new RequestError(400, 'Escolha uma data e hora futuras.');
          }
          const job = await acceptDurableSend(data, await assertCurrent(), date.toISOString());
          publishUpdate();
          json(response, 201, job); return true;
        }
      }
      const jobId = scheduleMatch[2] && (/^\d+$/.test(scheduleMatch[2]) ? Number(scheduleMatch[2]) : scheduleMatch[2]);
      if (method === 'DELETE' && jobId) {
        if (!crm.cancelSchedule(leadId, jobId).changes) throw new RequestError(409, 'O envio já começou ou foi cancelado.');
        publishUpdate();
        json(response, 200, { cancelled: true }); return true;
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
        json(response, 201, job); return true;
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
      json(response,200,{ leadId:id, ...timing.measure(messages,sessions), coverage:'native_demo_chat' }); return true;
    }
    if(metricsMatch&&method==='GET'){const result=analytics.leadMetrics(Number(metricsMatch[1]),Object.fromEntries(params));if(!result)throw new RequestError(404,'Lead não encontrado.');json(response,200,result); return true;}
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
        json(response, 200, {
          lead: { ...visibleLead(member,currentLead), ...(contactExport && { contactExport: true }), ...(contactOpposition && { contactOpposition: true }), pipelineStages:crm.pipeline(runtime.loadLead ? currentLead.pipeline_id : currentLead.pipeline_id||'default'), channels:leadChannels(currentLead.id), nativeLabels:currentLead.channel==='whatsapp'?nativeForLead(currentLead.id):[] },
          ...page, messages,
          schedules,
          ai: before||!viewInbox ? undefined : runtime.aiStateForLead?.(currentLead.id)
        },historyPageResponseLimit); return true;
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
          if (!canAccessLead(member, access)) { json(response, 200, { id: lead.id }); return true; }
          json(response, 200, visibleLead(member, result)); return true;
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
        json(response, 200, visibleLead(user,crm.get(crm.canonicalId(lead)))); return true;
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
              json(response,201,{ externalId:result.externalId }); return true;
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
          json(response, 201, { externalId }); return true;
        } finally {
          sending.delete(lead.id);
        }
      }
    }
  return false;
}
