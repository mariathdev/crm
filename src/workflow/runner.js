import { DEFAULT_HANDOFF_MESSAGE, responseDelay } from '../ai/response-queue.js';
import { iso, WorkflowError, optionalText, checkedFields } from './core.js';
import { validateGraph } from './graph.js';
import { template, conditionMatches } from './simulation.js';
import { requestsHumanAttendance, aiCompletion } from './ai.js';
import { safeWebhookRequest } from './webhook.js';
import { randomUUID } from 'node:crypto';

// Execução das etapas: iniciar, avançar blocos, transferir para uma pessoa e retomar esperas vencidas.
export function createWorkflowRunner({ store, state, getLead, send, resolveQuick, addTag, removeTag, moveStage, setHandoff, aiReply, getAgentConfig, onAiWarning, account, canUseAccount, canSend, isOptedOut, onUpdate, fetcher, resolver, now }) {
  const { db, transaction, get, needFlow, log, setRun, runSummary } = store;
  let ticking = false;
  const inFlight = new Set();
  const handoffContinuations = new Set();
  function mayContinue(run, lead) {
    if (!lead || lead.handoff && !JSON.parse(run.context)._handoffContinuation || isOptedOut(run.lead_id)) { setRun(run, { status: 'cancelled' }); return false; }
    const flow = get(run.flow_id);
    if (!flow?.enabled) { setRun(run, { status: 'cancelled' }); return false; }
    if (lead.channel !== 'demo' && (!run.account || !canUseAccount(run.account, lead) || !canSend(lead, run.account))) return false;
    return true;
  }
  async function run(flowId, leadId, { incoming = '', fields = {}, eventId, replace = false, account: requestedAccount, mediaId, mediaUnavailable = false, channelId } = {}) {
    const flow = needFlow(flowId); if (!flow.enabled) throw new WorkflowError(409, 'Ative o fluxo antes de iniciar uma execução real. Use o simulador para testar rascunhos.');
    const graph = validateGraph(flow.graph); const lead = getLead(Number(leadId));
    if (!lead) throw new WorkflowError(404, 'Conversa não encontrada.');
    if (lead.handoff || isOptedOut(lead.id)) throw new WorkflowError(409, 'Esta conversa está em atendimento humano ou pediu para sair.');
    const runAccount = lead.channel === 'demo' ? 'demo' : optionalText(requestedAccount, 120) || flow.account || account();
    if (lead.channel !== 'demo' && !runAccount) throw new WorkflowError(409, 'Conecte ou selecione o WhatsApp antes de iniciar este fluxo.');
    if (flow.account && lead.channel !== 'demo' && flow.account !== runAccount) throw new WorkflowError(409, 'Este fluxo pertence a outro número do WhatsApp.');
    const eventKey = eventId ? `run:${flowId}:${lead.id}:${runAccount}:${eventId}` : null;
    if (eventKey && db.prepare('SELECT 1 FROM workflow_events WHERE event_key=?').get(eventKey)) return { duplicate: true };
    const active = db.prepare("SELECT * FROM workflow_runs WHERE lead_id=? AND status IN ('pending','processing','waiting_input','waiting_delay') AND account=? LIMIT 1").get(lead.id, runAccount);
    if (active && !replace) throw new WorkflowError(409, 'Esta conversa já tem um fluxo em andamento.');
    const runId = randomUUID(); const time = iso(now());
    const context = { incoming:optionalText(incoming,4000),_aiBodies:[optionalText(incoming,4000)],confirmationText:optionalText(incoming,4000),fields:checkedFields(fields),mediaIds:mediaId?[mediaId]:[],mediaUnavailable:Boolean(mediaUnavailable),channelId:optionalText(channelId,100)||null };
    const duplicate = transaction(() => {
      if (eventKey) { const inserted = db.prepare('INSERT OR IGNORE INTO workflow_events VALUES(?,?)').run(eventKey, time); if (!inserted.changes) return true; }
      if (active) setRun(active, { status: 'cancelled' });
      db.prepare('INSERT INTO workflow_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(runId, flowId, lead.id, runAccount, JSON.stringify(graph), graph.start, 'pending', null, JSON.stringify(context), 0, time, time);
      return false;
    });
    if (duplicate) return { duplicate: true };
    const created = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
    log(created, null, 'started', 'Fluxo iniciado.'); onUpdate();
    await execute(created.id); return runSummary(runId);
  }
  async function sendNode(run, node, lead, context) {
    const saved = node.quickId ? resolveQuick(node.quickId) : null;
    if (node.quickId && !saved) throw new Error('A mídia ou mensagem salva não está mais disponível.');
    let body = template(node.body || saved?.body || '', lead, context);
    if (node.type === 'choice') body += '\n\n' + node.options.map((option, index) => `${index + 1}. ${option.label}`).join('\n');
    if (!body && !saved?.audio_id && !node.audioId) throw new Error('Mensagem vazia.');
    await send(lead, { body, audio_id: saved?.audio_id || node.audioId || null, workflowRunId: run.id, workflowNodeId: node.id, account: run.account });
  }
  function runCurrent(run,node){
    if(state.closed)return false;
    const latest=db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(run.id),lead=getLead(run.lead_id);
    return latest?.status==='processing'&&latest.node_id===node.id&&lead&&(!lead.handoff||JSON.parse(latest.context)._handoffContinuation)&&!isOptedOut(run.lead_id)&&get(run.flow_id)?.enabled;
  }
  function aiTurnCurrent(run,node,revision){
    if(!runCurrent(run,node))return false;
    let config;try{config=getAgentConfig(node.agentId);}catch{return false;}
    const current=db.prepare('SELECT context FROM workflow_runs WHERE id=?').get(run.id);
    return config?.enabled!==false&&JSON.parse(current.context)._aiRevision===revision;
  }
  async function finishHandoff(run,node,lead,message,isCurrent,reason){
    if(!isCurrent())return;
    if(reason){log(run,node,'warning',reason);onAiWarning(lead.id,run.account,reason);}
    let confirmed=false;
    try{await send(getLead(lead.id),{body:message||DEFAULT_HANDOFF_MESSAGE,account:run.account,workflowRunId:run.id,workflowNodeId:node.id,senderKind:node.type==='ai'?'ai':'automation'});confirmed=true;}
    catch{if(state.closed)return;const warning='Atendimento transferido, mas o WhatsApp não confirmou o aviso ao cliente. Confira a conversa antes de reenviar.';log(run,node,'warning',warning);onAiWarning(lead.id,run.account,warning);}
    if(state.closed||!isCurrent())return;
    const current=getLead(lead.id);if(current&&!current.handoff)await setHandoff(lead.id,true);
    const continuation=node.type==='ai';
    if(continuation){
      const context=JSON.parse(db.prepare('SELECT context FROM workflow_runs WHERE id=?').get(run.id).context);
      context._handoffContinuation=true;context.fields={...context.fields,ai_outcome:'handoff',ai_completion_reason:reason||'Atendimento encaminhado para a equipe humana.'};
      for(const key of ['_aiNode','_aiRevision','_aiResult','_aiAwaitingReply','_humanRequested','_aiInterrupted'])delete context[key];
      context.mediaIds=[];context.mediaUnavailable=false;
      setRun(run,{status:node.next?'pending':'completed',node_id:node.next||null,due_at:null,context});
    }else setRun(run,{status:'handed_off',node_id:null});log(run,node,'success',confirmed?'Cliente avisado e atendimento transferido para uma pessoa.':'Atendimento transferido; aviso ao cliente precisa de revisão.');
    if(continuation){log(run,node,'completed',node.next?'A IA liberou a saída; seguindo os próximos blocos com atendimento humano ativo.':'Fluxo concluído após a transferência da IA.');if(node.next){if(inFlight.has(run.id))handoffContinuations.add(run.id);else await execute(run.id);}}
    onUpdate();
  }
  async function execute(runId) {
    if (state.closed || inFlight.has(runId)) return;
    inFlight.add(runId);
    try {
      let run = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
      if (!run || run.status !== 'pending') return;
      const graph = JSON.parse(run.snapshot); const nodes = new Map(graph.nodes.map(node => [node.id, node]));
      for (let batch = 0; batch < 100; batch++) {
        run = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
        if (!run || run.status !== 'pending') return;
        const lead = getLead(run.lead_id);
        if (!mayContinue(run, lead)) return;
        const node = nodes.get(run.node_id), context = JSON.parse(run.context);
        if (!node) { setRun(run, { status: 'completed', node_id: null }); log(run, null, 'completed', 'Fluxo concluído.'); break; }
        if(node.type==='ai'&&context._handoffContinuation){
          setRun(run,{node_id:node.next,status:node.next?'pending':'completed'});log(run,node,'skipped','IA ignorada: o atendimento humano permanece ativo.');continue;
        }
        if(node.type==='ai'){
          let config;try{config=getAgentConfig(node.agentId);}catch{config={enabled:false};}
          if(config?.enabled===false){setRun(run,{status:'cancelled'});log(run,node,'cancelled','O agente foi pausado ou removido; a execução foi interrompida.');return;}
          if(context._aiNode!==node.id){
            context._aiNode=node.id;context._aiRevision=0;delete context._aiResult;
            const seconds=responseDelay(config);
            if(seconds>0&&!requestsHumanAttendance(context.confirmationText||context.incoming)){setRun(run,{status:'waiting_delay',due_at:iso(now()+seconds*1000),context});log(run,node,'waiting','Aguardando '+seconds+' segundos de silêncio para reunir as mensagens.');return;}
            setRun(run,{context});
          }
        }
        if (run.steps >= 200) { setRun(run, { status: 'failed' }); log(run, node, 'failed', 'A execução atingiu o limite de segurança de etapas.'); break; }
        if (!db.prepare("UPDATE workflow_runs SET status='processing',steps=steps+1,updated_at=? WHERE id=? AND status='pending'").run(iso(now()), run.id).changes) return;
        try {
          let next = node.next;
          if (node.type === 'delay') {
            setRun(run, { node_id: next, status: 'waiting_delay', due_at: iso(now() + node.seconds * 1000) });
            log(run, node, 'waiting', `Temporizador: ${node.seconds} segundos.`); break;
          } else if (node.type === 'message' || node.type === 'media' || node.type === 'choice') {
            await sendNode(run, node, lead, context);
            log(run, node, 'sent', node.type === 'media' ? 'Mídia enviada.' : 'Mensagem enviada.');
            if (node.type === 'choice') { setRun(run, { node_id: node.id, status: 'waiting_input' }); break; }
          } else if (node.type === 'tag') {
            if (node.action === 'remove') await removeTag(lead.id, node.label); else await addTag(lead.id, node.label);
            log(run, node, 'success', node.action === 'remove' ? 'Etiqueta removida.' : 'Etiqueta adicionada.');
          } else if (node.type === 'stage') {
            await moveStage(lead.id, node.stageId,node.pipelineId); log(run, node, 'success', 'Contato movido para a etapa configurada.');
          } else if (node.type === 'condition') {
            const result = conditionMatches(node, lead, context); next = result ? node.yes : node.no;
            log(run, node, 'success', `Condição: ${result ? 'sim' : 'não'}.`);
          } else if (node.type === 'http') {
            try {
              const headers = Object.fromEntries(Object.entries(node.headers).map(([key, value]) => [key, template(value, lead, context)]));
              const body = node.method === 'POST' ? template(node.body || '{}', lead, context, true) : undefined;
              if (body) JSON.parse(body);
              const result = await safeWebhookRequest(node.url, { method: node.method, headers: { 'Content-Type': 'application/json', ...headers }, body }, { resolver, fetcher });
              if (!result.ok) throw new Error('Resposta HTTP sem sucesso.');
              log(run, node, 'success', `Webhook concluído (HTTP ${result.status}).`);
            } catch { if (!node.error) throw new Error('O webhook falhou. Confira o destino e as configurações.'); next = node.error; log(run, node, 'error_branch', 'Webhook falhou; seguindo a saída de erro.'); }
          } else if (node.type === 'ai') {
            if (!aiReply) throw new Error('Integração de IA indisponível.');
            const isCurrent=()=>aiTurnCurrent(run,node,context._aiRevision);
            if(context._aiInterrupted){await finishHandoff(run,node,lead,getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent,'A execução do agente foi interrompida. O atendimento foi transferido para evitar repetir mensagens ou ações externas.');return;}
            if(context.mediaUnavailable){await finishHandoff(run,node,lead,getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent,'A IA não pôde analisar um arquivo recebido.');return;}
            if(requestsHumanAttendance(context.confirmationText||context.incoming)){await finishHandoff(run,node,lead,getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent);return;}
            let result=context._aiResult;
            if(!result)result=await aiReply({agentId:node.agentId,lead,incoming:context.incoming,fields:context.fields,account:run.account,bodies:context._aiBodies||[context.incoming],mediaIds:context.mediaIds||[],executionContext:{leadId:lead.id,account:run.account,channelId:context.channelId,turnId:run.id+':'+node.id+':'+context._aiRevision,confirmationText:context.confirmationText||context.incoming,isCurrent}});
            if(!isCurrent())return;
            context._aiResult=result;setRun(run,{context});
            if(result?.handoff){await finishHandoff(run,node,lead,result.handoffMessage||getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent,result.operatorWarning);return;}
            const selected = result?.attachmentId && resolveQuick(result.attachmentId);
            if (!result?.reply && !result?.audio_id && !selected?.audio_id) throw new Error('O agente de IA não retornou uma resposta.');
            const latestLead=getLead(run.lead_id),latestRun=db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
            if(!mayContinue(latestRun,latestLead)){if(latestRun.status==='processing'&&!latestLead?.handoff)setRun(run,{status:'pending',due_at:null,context});return;}
            await send(latestLead,{body:result.reply||'',audio_id:result.audio_id||selected?.audio_id||null,workflowRunId:run.id,workflowNodeId:node.id,account:run.account,senderKind:'ai'});
            // An inbound message may arrive while the transport is confirming the previous reply.
            // Preserve that new revision rather than overwriting it with an old completion.
            if(!isCurrent())return;
            const completion=aiCompletion(result,getAgentConfig(node.agentId));
            if(!completion){
              delete context._aiResult;context._aiAwaitingReply=true;context.mediaIds=[];context.mediaUnavailable=false;
              setRun(run,{status:'waiting_input',due_at:null,context});log(run,node,'waiting','O agente continua no atendimento e aguarda a próxima mensagem do cliente.');onUpdate();return;
            }
            context.fields={...context.fields,ai_outcome:completion,ai_completion_reason:result.completionReason.slice(0,500)};
            delete context._aiNode;delete context._aiRevision;delete context._aiResult;context.mediaIds=[];context.mediaUnavailable=false;
            setRun(run,{context});log(run,node,'completed',completion==='success'?'O agente concluiu a condição de sucesso do atendimento.':'O agente concluiu a condição de perda do atendimento.');
          } else if (node.type === 'handoff') {
            await finishHandoff(run,node,lead,node.message||DEFAULT_HANDOFF_MESSAGE,()=>runCurrent(run,node));return;
          } else if (node.type === 'stop') {
            setRun(run, { status: 'completed', node_id: null }); log(run, node, 'completed', 'Fluxo encerrado.'); break;
          }
          const latest = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
          if (latest.status === 'cancelled') break;
          setRun(run, { node_id: next, status: next ? 'pending' : 'completed' });
          if (!next) { log(run, node, 'completed', 'Fluxo concluído.'); break; }
        } catch (error) {
          if(node.type==='ai'){
            if(error.code==='AI_TURN_STALE'){const latest=db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(run.id);if(latest?.status==='processing')setRun(run,{status:'cancelled'});return;}
            const isCurrent=()=>aiTurnCurrent(run,node,context._aiRevision);
            if(isCurrent()){let message;try{message=getAgentConfig(node.agentId)?.handoffMessage;}catch{}await finishHandoff(run,node,lead,message||DEFAULT_HANDOFF_MESSAGE,isCurrent,'O agente ficou indisponível; o atendimento foi encaminhado à equipe.');}
            return;
          }
          const uncertain = ['message', 'choice', 'media', 'ai', 'http'].includes(node.type);
          setRun(run, { status: uncertain ? 'uncertain' : 'failed' });
          log(run, node, uncertain ? 'uncertain' : 'failed', uncertain ? 'Operação sem confirmação. Revise a conversa ou o destino externo antes de reiniciar.' : 'Não foi possível executar a ação configurada.');
          break;
        }
      }
    } finally {
      inFlight.delete(runId);onUpdate();
      if(handoffContinuations.delete(runId)&&!state.closed){const latest=db.prepare('SELECT status FROM workflow_runs WHERE id=?').get(runId);if(latest?.status==='pending')await execute(runId);}
    }
  }
  async function tick() {
    if (ticking || state.closed) return;
    ticking = true;
    try {
      db.prepare("UPDATE workflow_runs SET status='pending',due_at=NULL,updated_at=? WHERE status='waiting_delay' AND due_at<=?").run(iso(now()), iso(now()));
      const jobs = db.prepare("SELECT id FROM workflow_runs WHERE status='pending' ORDER BY created_at LIMIT 30").all();
      for (const job of jobs) await execute(job.id);
    } finally { ticking = false; }
  }
  return { run, runCurrent, finishHandoff, execute, tick };
}
