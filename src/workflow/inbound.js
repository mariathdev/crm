import { DEFAULT_HANDOFF_MESSAGE, responseDelay } from '../ai/response-queue.js';
import { iso, optionalText, normalize } from './core.js';
import { requestsHumanAttendance } from './ai.js';

// Entrada de mensagens: continua um bloco de IA ou menu em andamento e dispara fluxos por gatilho.
export function createWorkflowInbound({ store, runner, state, getLead, getAgentConfig, account, canUseAccount, isOptedOut, onUpdate, now }) {
  const { db, setRun, log, cancelLead, hasHandoffContinuation, runSummary, list, activeRun } = store;
  const { run, runCurrent, finishHandoff, execute } = runner;
  const handoffJobs = new Map();
  function observeInbound({leadId,body='',eventId,account:eventAccount,mediaId,mediaUnavailable,channelId}={}){
    if(state.closed)return false;
    const lead=getLead(leadId);if(!lead||isOptedOut(leadId)){cancelLead(leadId);return false;}
    if(lead.handoff)return false;
    const incomingAccount=lead.channel==='demo'?'demo':optionalText(eventAccount,120)||account();
    const active=db.prepare("SELECT * FROM workflow_runs WHERE lead_id=? AND account=? AND status IN ('pending','processing','waiting_delay','waiting_input') ORDER BY created_at LIMIT 1").get(leadId,incomingAccount);
    if(!active)return false;
    const node=JSON.parse(active.snapshot).nodes.find(node=>node.id===active.node_id);if(node?.type!=='ai')return false;
    if(eventId){const inserted=db.prepare('INSERT OR IGNORE INTO workflow_events VALUES(?,?)').run(`inbound:${leadId}:${incomingAccount}:${eventId}`,iso(now()));if(!inserted.changes)return true;}
    if(/^(sair|stop|cancelar)$/i.test(body.trim())){cancelLead(leadId);return true;}
    let config;try{config=getAgentConfig(node.agentId);}catch{config={enabled:false};}
    const context=JSON.parse(active.context);if(context._humanRequested)return true;
    if(requestsHumanAttendance(body)){
      context._humanRequested=true;context._aiRevision=(context._aiRevision||0)+1;delete context._aiResult;
      setRun(active,{status:'processing',due_at:null,context});
      const job=finishHandoff(active,node,lead,config?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,()=>runCurrent(active,node));
      handoffJobs.set(active.id,{leadId,account:incomingAccount,promise:job});
      void job.catch(()=>{}).finally(()=>handoffJobs.delete(active.id));onUpdate();return true;
    }
    if(config?.enabled===false){setRun(active,{status:'cancelled'});onUpdate();return true;}
    const newTurn=Boolean(context._aiAwaitingReply),previousIncoming=context.incoming;context.incoming=[...(newTurn?[]:[context.incoming]),optionalText(body,4000)].filter(Boolean).join('\n');context.confirmationText=optionalText(body,4000);
    context._aiBodies=[...(newTurn?[]:context._aiBodies||[previousIncoming]),optionalText(body,4000)].filter(Boolean);
    context._aiNode=node.id;context._aiRevision=(context._aiRevision||0)+1;delete context._aiResult;delete context._aiAwaitingReply;
    context.mediaIds=[...new Set([...(newTurn?[]:context.mediaIds||[]),...(mediaId?[mediaId]:[])])].slice(-10);context.mediaUnavailable=Boolean((!newTurn&&context.mediaUnavailable)||mediaUnavailable);context.channelId=channelId||context.channelId;
    setRun(active,{status:'waiting_delay',due_at:iso(now()+responseDelay(config)*1000),context});onUpdate();return true;
  }
  async function inbound({ leadId, body = '', first = false, eventId, account: eventAccount, mediaId,mediaUnavailable,channelId } = {}) {
    const lead = getLead(leadId);if(!lead||isOptedOut(leadId)){cancelLead(leadId);return {handled:false};}
    const incomingAccount = lead.channel === 'demo' ? 'demo' : optionalText(eventAccount, 120) || account();
    if(lead.handoff&&!hasHandoffContinuation(leadId,incomingAccount)){cancelLead(leadId);return {handled:false};}
    if (lead.channel !== 'demo' && (!incomingAccount || !canUseAccount(incomingAccount, lead))) return { handled: false };
    if(observeInbound({leadId,body,eventId,account:incomingAccount,mediaId,mediaUnavailable,channelId})){const handoff=[...handoffJobs.values()].find(job=>job.leadId===leadId&&job.account===incomingAccount);if(handoff)await handoff.promise;return {handled:true,buffered:true,run:activeRun(leadId,incomingAccount)};}
    if (eventId) { const result = db.prepare('INSERT OR IGNORE INTO workflow_events VALUES(?,?)').run(`inbound:${leadId}:${incomingAccount}:${eventId}`, iso(now())); if (!result.changes) return { handled: true, duplicate: true }; }
    if (/^(sair|stop|cancelar)$/i.test(body.trim())) { cancelLead(leadId); return { handled: true, cancelled: true }; }
    const active = db.prepare("SELECT * FROM workflow_runs WHERE lead_id=? AND status IN ('pending','processing','waiting_input','waiting_delay') AND account=? ORDER BY created_at LIMIT 1").get(leadId, incomingAccount);
    if (active) {
      if (active.status !== 'waiting_input') return { handled: true, run: runSummary(active.id) };
      const context=JSON.parse(active.context);context.incoming=optionalText(body,4000);context._aiBodies=[optionalText(body,4000)];context.confirmationText=optionalText(body,4000);context.mediaIds=mediaId?[mediaId]:[];context.mediaUnavailable=Boolean(mediaUnavailable);context.channelId=channelId||context.channelId;
      const node = JSON.parse(active.snapshot).nodes.find(node => node.id === active.node_id);
      const branch = node?.options.find((item, index) => normalize(item.value || item.label) === normalize(body) || normalize(item.label) === normalize(body) || String(index + 1) === body.trim()) ?? node?.options.find(item => (item.value || item.label) === '*');
      if (!branch) return { handled: true, waiting: true, run: runSummary(active.id) };
      setRun(active, { node_id: branch.next, status: branch.next ? 'pending' : 'completed', context });
      log(active, node, 'input', 'Resposta recebida; caminho selecionado.');
      if (branch.next) await execute(active.id); else onUpdate();
      return { handled: true, run: runSummary(active.id) };
    }
    const candidates = list().filter(flow => flow.enabled && (!flow.account || lead.channel === 'demo' || flow.account === incomingAccount) && (flow.trigger.type === 'keyword' && normalize(flow.trigger.keyword) === normalize(body) || flow.trigger.type === 'first' && first));
    candidates.sort((a, b) => (a.trigger.type === 'keyword' ? -1 : 1) - (b.trigger.type === 'keyword' ? -1 : 1));
    if (!candidates.length) return { handled: false };
    return { handled: true, run: await run(candidates[0].id, leadId, { incoming: body, account: incomingAccount,mediaId,mediaUnavailable,channelId }) };
  }
  return { observeInbound, inbound };
}
