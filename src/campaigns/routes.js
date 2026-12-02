import { RequestError, json, requiredText } from '../http/utils.js';
import { requireLeadAccess } from '../auth/scope.js';

// Automação, campanhas, funis e edição do pipeline. Devolve true quando a rota respondeu.
export async function handleCampaignRoutes({ path, whatsapp, method, response, crm, readWorkspaceJson, request, checkedGraph, checkedAi, runtime, whatsappEnabled, user, savedContent, publishUpdate, auth, deliveryFor, requirePipelineEditor }) {
    if (path === '/api/automation') {
      const account = whatsapp.account();
      if (!account) throw new RequestError(409, 'Conecte o WhatsApp para configurar automações.');
      if (method === 'GET') { json(response, 200, crm.autoConfig(account)); return true; }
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
        json(response, 200, config); return true;
      }
    }
    if (path === '/api/campaigns') {
      const account = whatsapp.account();
      if (account) runtime.lastCampaignAccount = account;
      if (method === 'GET') { json(response, 200, crm.campaigns(account ?? runtime.lastCampaignAccount)); return true; }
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
        json(response, 201, { id }); return true;
      }
    }
    const campaignMatch = path.match(/^\/api\/campaigns\/(\d+)$/);
    if (method === 'DELETE' && campaignMatch) {
      crm.cancelCampaign(whatsapp.account() ?? runtime.lastCampaignAccount, Number(campaignMatch[1]));
      publishUpdate();
      json(response, 200, { cancelled: true }); return true;
    }
    if (path === '/api/flows') {
      if (method === 'GET') { json(response, 200, crm.flows()); return true; }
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
        json(response, 201, crm.addFlow(title, steps)); return true;
      }
    }
    const flowMatch = path.match(/^\/api\/flows\/(\d+)$/);
    if (method === 'DELETE' && flowMatch) {
      crm.deleteFlow(Number(flowMatch[1]));
      json(response, 200, { deleted: true }); return true;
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
      json(response, 201, { runId }); return true;
    }
    if (method === 'PUT' && path === '/api/pipeline') {
      const { stages, pipelineId } = await readWorkspaceJson(request);
      if (runtime.savePipelineStages) {
        const saved = await runtime.savePipelineStages(pipelineId, stages, requirePipelineEditor, { existingIdsOnly: true });
        publishUpdate();
        json(response, 200, saved.stages); return true;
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
      json(response, 200, result); return true;
    }
  return false;
}
