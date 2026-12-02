import { lookup } from 'node:dns/promises';
import { validateGraph } from './graph.js';
import { normalize } from './core.js';
import { simulateWorkflowGraph } from './simulation.js';
import { createWorkflowStore } from './store.js';
import { createWorkflowRunner } from './runner.js';
import { createWorkflowInbound } from './inbound.js';
import { createWorkflowWebhooks } from './webhooks.js';
import { createLegacyMigration } from './legacy.js';
export { WorkflowError } from './core.js';
export { requestsHumanAttendance } from './ai.js';
export { validateGraph, validateWorkflowTrigger } from './graph.js';
export { checkedWebhookUrl, isPublicAddress, safeWebhookRequest } from './webhook.js';
export { renderLocalWorkflowMessage, conditionMatches, simulateWorkflowGraph } from './simulation.js';

export { normalize as normalizeWorkflowTriggerText };
// Composição do motor: o banco, a execução, a entrada de mensagens, o webhook e a migração ficam em módulos próprios.
export function createWorkflowEngine({ directory, getLead, send, resolveQuick = () => null, addTag = () => {}, removeTag = () => {}, moveStage = () => {}, setHandoff = () => {}, aiReply, getAgentConfig = () => ({enabled:true,responseDelaySeconds:0}), onAiWarning = () => {}, account = () => '', canUseAccount = selected => Boolean(selected && selected === account()), canSend = () => true, isOptedOut = () => false, resolveIncoming, onUpdate = () => {}, fetcher, resolver = lookup, now = Date.now } = {}) {
  const store = createWorkflowStore({ directory, now, onUpdate });
  const state = { closed: false };
  const runner = createWorkflowRunner({ store, state, getLead, send, resolveQuick, addTag, removeTag, moveStage, setHandoff, aiReply, getAgentConfig, onAiWarning, account, canUseAccount, canSend, isOptedOut, onUpdate, fetcher, resolver, now });
  const { observeInbound, inbound } = createWorkflowInbound({ store, runner, state, getLead, getAgentConfig, account, canUseAccount, isOptedOut, onUpdate, now });
  const { webhookInfo, rotateWebhook, receiveWebhook } = createWorkflowWebhooks({ store, run: runner.run, resolveIncoming, now });
  const { migrateLegacy } = createLegacyMigration({ store });
  function simulate(id, input = {}) {
    return simulateWorkflowGraph(store.needFlow(id).graph, input, resolveQuick);
  }
  return { hasHandoffContinuation: store.hasHandoffContinuation, observeInbound, list: store.list, get: store.get, create: store.create, update: store.update, delete: store.remove, validateGraph, run: runner.run, inbound, tick: runner.tick, hasActiveLead: store.hasActiveLead, activeRun: store.activeRun, logs: store.logs, runs: store.runs, webhookInfo, rotateWebhook, receiveWebhook, simulate, cancelLead: store.cancelLead, migrateLegacy, close: () => { state.closed = true; store.db.close(); } };
}
