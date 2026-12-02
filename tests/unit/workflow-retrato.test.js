// Retrato do motor de fluxos (createWorkflowEngine): um roteiro longo percorre definição, execução, entrada
// de mensagens, IA, transferência humana, webhook, migração e recuperação após queda. Cada passo guarda o
// resultado (ou o erro), as chamadas aos ganchos e o conteúdo das tabelas do motor.
// Relógio, UUIDs e tokens aleatórios são simulados para a saída ser reproduzível.
// Para regravar de propósito: CRM_RETRATO_GRAVAR=1 node --test tests/unit/workflow-retrato.test.js
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createWorkflowEngine } from '../../src/workflow/index.js';

const FIXTURE = new URL('../fixtures/workflow-retrato.json', import.meta.url);

function dump(directory) {
  const db = new DatabaseSync(join(directory, 'workflows.sqlite'), { readOnly: true });
  const result = {};
  for (const name of ['workflows', 'workflow_runs', 'workflow_logs', 'workflow_events', 'workflow_meta']) {
    result[name] = db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all();
  }
  db.close();
  return result;
}

async function script(directory) {
  const log = [];
  const calls = [];
  const advance = ms => mock.timers.tick(ms);
  const leads = new Map();
  const addLead = (id, extra = {}) => leads.set(id, { id, channel: 'demo', name: 'Contato ' + id, address: 'end' + id, pipeline_id: 'default', stage: 'novo', labels: [], handoff: false, ...extra });
  const control = { sendFail: null, sendHold: null, canSend: true, optedOut: new Set(), canUse: null, ai: null, agent: null, resolveIncoming: null, stageFail: false, httpOk: true };
  const quick = { 1: { body: 'Texto salvo para {{name}}', audio_id: null }, 2: { body: '', audio_id: 7 } };
  const options = {
    directory,
    getLead: id => (leads.has(id) ? structuredClone(leads.get(id)) : null),
    send: async (lead, message) => {
      calls.push(['send', lead.id, message]);
      if (control.sendHold) await control.sendHold;
      if (control.sendFail && control.sendFail(message)) throw new Error('falha de envio');
    },
    resolveQuick: id => quick[id] ?? null,
    addTag: (id, label) => { calls.push(['addTag', id, label]); const lead = leads.get(id); lead.labels = [...lead.labels, label]; },
    removeTag: (id, label) => { calls.push(['removeTag', id, label]); const lead = leads.get(id); lead.labels = lead.labels.filter(item => item !== label); },
    moveStage: (id, stageId, pipelineId) => { calls.push(['moveStage', id, stageId, pipelineId]); if (control.stageFail) throw new Error('falha de etapa'); leads.get(id).stage = stageId; },
    setHandoff: (id, value) => { calls.push(['setHandoff', id, value]); leads.get(id).handoff = value; },
    aiReply: async input => { calls.push(['aiReply', { ...input, executionContext: { ...input.executionContext, isCurrent: undefined } }]); return control.ai(input); },
    getAgentConfig: id => { if (control.agent) return control.agent(id); return { enabled: true, responseDelaySeconds: 0, handoffMessage: 'Vou passar para a equipe.', training: { success: 'Reunião marcada.', loss: 'Recusou.' } }; },
    onAiWarning: (...args) => calls.push(['aiWarning', ...args]),
    account: () => 'acc1',
    canUseAccount: (selected, lead) => (control.canUse ? control.canUse(selected, lead) : Boolean(selected && selected === 'acc1')),
    canSend: () => control.canSend,
    isOptedOut: id => control.optedOut.has(id),
    resolveIncoming: async input => { calls.push(['resolveIncoming', input]); if (control.resolveIncoming) return control.resolveIncoming(input); return 1; },
    onUpdate: () => calls.push(['onUpdate']),
    fetcher: async (url, init) => { calls.push(['fetch', url, { method: init.method, headers: init.headers, body: init.body }]); return { ok: control.httpOk, status: control.httpOk ? 200 : 500 }; },
    resolver: async host => { calls.push(['resolve', host]); return host.startsWith('priv') ? [{ address: '10.0.0.5', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]; }
  };
  let engine = createWorkflowEngine(options);
  const snap = () => dump(directory);
  async function step(label, fn, { withDump = false } = {}) {
    calls.length = 0;
    let outcome;
    try { outcome = { valor: await fn() }; } catch (error) { outcome = { erro: { name: error.name, message: error.message, status: error.status, code: error.code } }; }
    log.push([label, { ...outcome, chamadas: structuredClone(calls), ...(withDump ? { tabelas: snap() } : {}) }]);
    return outcome.valor;
  }
  const flow = (input) => engine.create({ enabled: true, trigger: { type: 'manual' }, ...input });
  const msg = (id, next = null, body = 'Olá {{name}}') => ({ id, type: 'message', body, next });

  // ---- definição ----
  await step('criar sem nome', () => engine.create({ trigger: { type: 'manual' } }));
  await step('criar gatilho inválido', () => engine.create({ name: 'X', trigger: { type: 'zzz' } }));
  await step('criar palavra-chave sem palavra', () => engine.create({ name: 'X', trigger: { type: 'keyword' } }));
  await step('ativar sem grafo', () => engine.create({ name: 'X', enabled: true, trigger: { type: 'manual' } }));
  await step('grafo vazio estrito', () => engine.create({ name: 'X', enabled: true, trigger: { type: 'manual' }, graph: { nodes: [] } }));
  await step('grafo com ciclo', () => engine.create({ name: 'X', trigger: { type: 'manual' }, graph: { start: 'a', nodes: [msg('a', 'b'), msg('b', 'a')] } }));
  await step('grafo com bloco solto', () => engine.create({ name: 'X', enabled: true, trigger: { type: 'manual' }, graph: { start: 'a', nodes: [msg('a'), msg('b')] } }));
  await step('http com destino privado', () => engine.create({ name: 'X', trigger: { type: 'manual' }, graph: { nodes: [{ id: 'h', type: 'http', url: 'https://localhost/x' }] } }));
  const draft = await step('rascunho', () => engine.create({ name: 'Rascunho', trigger: { type: 'manual' }, graph: { start: 'a', nodes: [msg('a')] } }));
  await step('atualizar inexistente', () => engine.update('nao-existe', { name: 'Z' }));
  await step('ativar rascunho', () => engine.update(draft.id, { enabled: true }));
  await step('ler inexistente', () => engine.get('nao-existe'));
  await step('logs de inexistente', () => engine.logs('nao-existe'));
  await step('validar grafo', () => engine.validateGraph({ nodes: [msg('a')] }));

  // ---- execução linear com todos os tipos simples ----
  addLead(1); addLead(2); addLead(3, { channel: 'whatsapp', address: '5511999990000@s.whatsapp.net' });
  const full = await step('fluxo completo', () => flow({ name: 'Completo', graph: { start: 'm1', nodes: [
    msg('m1', 't1'),
    { id: 't1', type: 'tag', action: 'add', label: 'vip', next: 't2' },
    { id: 't2', type: 'tag', action: 'remove', label: 'vip', next: 's1' },
    { id: 's1', type: 'stage', stageId: 'proposta', pipelineId: 'p2', next: 'c1' },
    { id: 'c1', type: 'condition', field: 'stage', operator: 'equals', value: 'proposta', yes: 'q1', no: 'x1' },
    { id: 'q1', type: 'media', quickId: 2, next: 'q2' },
    { id: 'q2', type: 'message', quickId: 1, next: 'd1' },
    { id: 'd1', type: 'delay', seconds: 30, next: 'h1' },
    { id: 'h1', type: 'http', url: 'https://exemplo.com.br/hook', method: 'POST', headers: { 'X-A': '{{name}}' }, body: '{"nome":"{{name}}"}', next: 'm2', error: 'x1' },
    msg('m2', 'st', 'Fim {{stage}}'),
    { id: 'st', type: 'stop' },
    msg('x1', null, 'Caminho alternativo')
  ] } }));
  await step('rodar fluxo completo', () => engine.run(full.id, 1, { incoming: 'oi', fields: { origem: 'site' } }), { withDump: true });
  await step('tick antes do prazo', () => engine.tick());
  await step('ativo?', () => [engine.hasActiveLead(1), engine.hasActiveLead(1, 'demo'), engine.hasActiveLead(1, 'outra'), engine.activeRun(1), engine.activeRun(1, 'demo')]);
  await step('segundo run sem substituir', () => engine.run(full.id, 1));
  advance(31000);
  await step('tick após o prazo', () => engine.tick(), { withDump: true });
  await step('runs e logs do fluxo completo', () => [engine.runs(full.id), engine.logs(full.id)]);
  await step('substituir e duplicar por evento', async () => {
    const first = await engine.run(full.id, 2, { eventId: 'ev1' });
    const dup = await engine.run(full.id, 2, { eventId: 'ev1' });
    const replaced = await engine.run(full.id, 2, { replace: true });
    return [first, dup, replaced];
  });
  await step('rodar fluxo inexistente', () => engine.run('nao-existe', 1));
  await step('rodar fluxo desativado', async () => { const d = await engine.update(draft.id, { enabled: false }); return engine.run(d.id, 1); });
  await step('rodar lead inexistente', () => engine.run(full.id, 99));
  await step('listar', () => engine.list());

  // ---- falhas de execução ----
  const failing = await step('fluxo para falhas', () => flow({ name: 'Falhas', graph: { start: 'a', nodes: [msg('a', 'b'), { id: 'b', type: 'stage', stageId: 'x', next: null }] } }));
  addLead(4);
  control.stageFail = true;
  await step('falha em etapa', () => engine.run(failing.id, 4));
  control.stageFail = false;
  addLead(5);
  control.sendFail = () => true;
  await step('envio sem confirmação', () => engine.run(failing.id, 5));
  control.sendFail = null;
  const quickMissing = await step('fluxo com salva ausente', () => flow({ name: 'Salva ausente', graph: { start: 'a', nodes: [{ id: 'a', type: 'message', quickId: 99, next: null }] } }));
  addLead(6);
  await step('salva ausente', () => engine.run(quickMissing.id, 6));
  const httpFlow = await step('fluxo http com erro', () => flow({ name: 'HTTP', graph: { start: 'h', nodes: [{ id: 'h', type: 'http', url: 'https://exemplo.com.br/h', method: 'GET', next: 'ok', error: 'bad' }, msg('ok', null, 'ok'), msg('bad', null, 'bad')] } }));
  addLead(7); addLead(8);
  control.httpOk = false;
  await step('http com ramo de erro', () => engine.run(httpFlow.id, 7));
  control.httpOk = true;
  await step('http com sucesso', () => engine.run(httpFlow.id, 8));
  const httpNoBranch = await step('http sem ramo', () => flow({ name: 'HTTP2', graph: { start: 'h', nodes: [{ id: 'h', type: 'http', url: 'https://priv.exemplo.com.br/h', method: 'POST', next: null }] } }));
  addLead(9);
  await step('http para endereço privado', () => engine.run(httpNoBranch.id, 9));

  // ---- menu ----
  const menu = await step('fluxo com menu', () => flow({ name: 'Menu', trigger: { type: 'keyword', keyword: 'Menu' }, graph: { start: 'c', nodes: [
    { id: 'c', type: 'choice', body: 'Escolha', options: [{ label: 'Vendas', value: 'vendas', next: 'v' }, { label: 'Suporte', next: 's' }, { label: 'Sair do menu', next: null }, { label: 'Outro', value: '*', next: 'o' }] },
    msg('v', null, 'Vendas aqui'), msg('s', null, 'Suporte aqui'), msg('o', null, 'Outro assunto')
  ] } }));
  addLead(10);
  await step('menu inicia por palavra', () => engine.inbound({ leadId: 10, body: 'menu', eventId: 'e1' }), { withDump: true });
  await step('menu evento repetido', () => engine.inbound({ leadId: 10, body: 'menu', eventId: 'e1' }));
  await step('menu resposta por número', () => engine.inbound({ leadId: 10, body: '2', eventId: 'e2' }));
  addLead(11);
  await step('menu 2 inicia', () => engine.inbound({ leadId: 11, body: 'MENU', eventId: 'e3' }));
  await step('menu coringa', () => engine.inbound({ leadId: 11, body: 'qualquer coisa', eventId: 'e4' }));
  addLead(12);
  await step('menu 3 inicia', () => engine.inbound({ leadId: 12, body: 'menu' }));
  await step('menu sem ramo', () => engine.inbound({ leadId: 12, body: '3' }));
  addLead(13);
  await step('menu 4 inicia', () => engine.inbound({ leadId: 13, body: 'menu' }));
  await step('menu cancelar', () => engine.inbound({ leadId: 13, body: 'Sair' }));
  await step('menu cancelar sem evento duplicado', () => engine.inbound({ leadId: 13, body: 'stop', eventId: 'e5' }));
  await step('cancelar por lead', () => engine.cancelLead(10));
  await step('menu sem coringa', () => flow({ name: 'Menu fechado', trigger: { type: 'keyword', keyword: 'fechado' }, graph: { start: 'c', nodes: [{ id: 'c', type: 'choice', body: 'Escolha', options: [{ label: 'A', next: 'v' }, { label: 'B', next: null }] }, msg('v', null, 'A escolhida')] } }));
  addLead(40);
  await step('menu sem coringa inicia', () => engine.inbound({ leadId: 40, body: 'fechado' }));
  await step('menu sem coringa resposta fora das opções', () => engine.inbound({ leadId: 40, body: 'zzz' }));
  await step('menu sem coringa resposta válida', () => engine.inbound({ leadId: 40, body: 'a' }));

  // ---- gatilhos de entrada ----
  const first = await step('fluxo primeira mensagem', () => flow({ name: 'Boas-vindas', trigger: { type: 'first' }, graph: { start: 'a', nodes: [msg('a')] } }));
  const bound = await step('fluxo de outra conta', () => flow({ name: 'Outra conta', account: 'acc2', trigger: { type: 'first' }, graph: { start: 'a', nodes: [msg('a', null, 'outra')] } }));
  addLead(14); addLead(15, { channel: 'whatsapp', address: 'w15' });
  await step('entrada sem gatilho', () => engine.inbound({ leadId: 14, body: 'nada', eventId: 'e6' }));
  await step('entrada primeira', () => engine.inbound({ leadId: 14, body: 'oi', first: true, eventId: 'e7' }));
  await step('entrada primeira whatsapp', () => engine.inbound({ leadId: 15, body: 'oi', first: true, account: 'acc1' }));
  await step('entrada conta sem permissão', () => engine.inbound({ leadId: 15, body: 'oi', first: true, account: 'acc9' }));
  await step('entrada lead inexistente', () => engine.inbound({ leadId: 404, body: 'oi' }));
  control.optedOut.add(14);
  await step('entrada com opt-out', () => engine.inbound({ leadId: 14, body: 'oi', first: true }));
  await step('rodar com opt-out', () => engine.run(first.id, 14));
  control.optedOut.delete(14);
  leads.get(14).handoff = true;
  await step('entrada em atendimento humano', () => engine.inbound({ leadId: 14, body: 'oi', first: true }));
  await step('rodar em atendimento humano', () => engine.run(first.id, 14));
  leads.get(14).handoff = false;
  addLead(16, { channel: 'whatsapp', address: 'w16' });
  await step('fluxo de outra conta rejeita', () => engine.run(bound.id, 16, { account: 'acc1' }));
  await step('whatsapp sem conta', () => engine.run(first.id, 16, { account: ' ' }));
  control.canSend = false;
  await step('whatsapp sem permissão de envio', () => engine.run(first.id, 16), { withDump: true });
  control.canSend = true;
  await step('retomar após liberar envio', () => engine.tick());
  await step('apagar fluxo com execução', () => engine.delete(bound.id));
  await step('apagar inexistente', () => engine.delete('nao-existe'));

  // ---- atualização cancela execuções ----
  const slow = await step('fluxo com espera', () => flow({ name: 'Espera', graph: { start: 'd', nodes: [{ id: 'd', type: 'delay', seconds: 60, next: 'a' }, msg('a')] } }));
  addLead(17);
  await step('inicia espera', () => engine.run(slow.id, 17));
  await step('desativa fluxo em espera', () => engine.update(slow.id, { enabled: false, name: 'Espera pausada' }), { withDump: true });

  // ---- transferência humana ----
  const hand = await step('fluxo com transferência', () => flow({ name: 'Transferir', graph: { start: 'a', nodes: [msg('a', 'h'), { id: 'h', type: 'handoff', message: 'Vou chamar alguém.' }] } }));
  addLead(18);
  await step('transferir', () => engine.run(hand.id, 18));
  addLead(19);
  control.sendFail = message => message.body === 'Vou chamar alguém.';
  await step('transferir com aviso falho', () => engine.run(hand.id, 19));
  control.sendFail = null;
  await step('entrada de quem está em atendimento', () => engine.inbound({ leadId: 18, body: 'oi' }));

  // ---- IA ----
  const aiFlow = await step('fluxo com IA', () => flow({ name: 'IA', graph: { start: 'ia', nodes: [{ id: 'ia', type: 'ai', agentId: 'ag1', next: 'ramo' }, { id: 'ramo', type: 'condition', field: 'field:ai_outcome', operator: 'equals', value: 'success', yes: 'ganho', no: 'perdido' }, msg('ganho', null, 'Ganho'), msg('perdido', null, 'Perdido')] } }));
  const aiLoop = turn => control.ai = async input => turn(input);
  addLead(20);
  aiLoop(() => ({ reply: 'Resposta 1' }));
  await step('IA responde e aguarda', () => engine.run(aiFlow.id, 20, { incoming: 'Quero saber o preço' }), { withDump: true });
  await step('IA recebe segunda mensagem', () => engine.inbound({ leadId: 20, body: 'Mais detalhes', eventId: 'ai1' }));
  await step('IA evento repetido', () => engine.inbound({ leadId: 20, body: 'Mais detalhes', eventId: 'ai1' }));
  await step('IA processa turno', () => engine.tick(), { withDump: true });
  aiLoop(() => ({ reply: 'Fechamos', conversationStatus: 'success', completionReason: 'Reunião confirmada.' }));
  await step('IA conclui com sucesso', async () => { await engine.inbound({ leadId: 20, body: 'Confirmo', eventId: 'ai2' }); await engine.tick(); return engine.runs(aiFlow.id); }, { withDump: true });
  addLead(21);
  aiLoop(() => ({ reply: 'Encerro', conversationStatus: 'lost', completionReason: 'Recusou.' }));
  await step('IA conclui com perda', () => engine.run(aiFlow.id, 21, { incoming: 'Não quero' }));
  addLead(22);
  aiLoop(() => ({ reply: 'Vou transferir', handoff: true, handoffMessage: 'Transferindo.', operatorWarning: 'Cliente pediu algo fora do escopo.' }));
  await step('IA pede transferência', () => engine.run(aiFlow.id, 22, { incoming: 'Ajuda' }));
  addLead(23);
  await step('pedido humano direto', () => engine.run(aiFlow.id, 23, { incoming: 'Quero falar com um atendente' }));
  addLead(24);
  aiLoop(() => { throw new Error('modelo fora do ar'); });
  await step('IA indisponível', () => engine.run(aiFlow.id, 24, { incoming: 'Oi' }));
  addLead(25);
  aiLoop(() => { const error = new Error('obsoleto'); error.code = 'AI_TURN_STALE'; throw error; });
  await step('IA turno obsoleto', () => engine.run(aiFlow.id, 25, { incoming: 'Oi' }));
  addLead(26);
  aiLoop(() => ({}));
  await step('IA sem resposta', () => engine.run(aiFlow.id, 26, { incoming: 'Oi' }));
  addLead(27);
  await step('IA arquivo ilegível', () => engine.run(aiFlow.id, 27, { incoming: 'veja', mediaId: 'm1', mediaUnavailable: true }));
  addLead(28);
  control.agent = () => ({ enabled: false });
  await step('agente pausado', () => engine.run(aiFlow.id, 28, { incoming: 'Oi' }));
  addLead(29);
  control.agent = () => ({ enabled: true, responseDelaySeconds: 5, handoffMessage: 'Equipe.' });
  aiLoop(() => ({ reply: 'Depois do silêncio' }));
  await step('IA com janela de silêncio', () => engine.run(aiFlow.id, 29, { incoming: 'Primeira', mediaId: 'a1' }), { withDump: true });
  await step('IA agrupa mensagens', async () => { await engine.inbound({ leadId: 29, body: 'Segunda', eventId: 'g1', mediaId: 'a2' }); await engine.inbound({ leadId: 29, body: 'Terceira', eventId: 'g2' }); return engine.activeRun(29, 'demo'); });
  await step('IA tick antes do prazo', () => engine.tick());
  advance(6000);
  await step('IA tick após o prazo', () => engine.tick(), { withDump: true });
  await step('IA pedido humano em buffer', () => engine.inbound({ leadId: 29, body: 'Quero um humano agora', eventId: 'g3' }), { withDump: true });
  addLead(30);
  aiLoop(() => ({ reply: 'Olá' }));
  await step('IA agente removido durante o fluxo', async () => { await engine.run(aiFlow.id, 30, { incoming: 'oi' }); control.agent = () => { throw new Error('removido'); }; const result = await engine.inbound({ leadId: 30, body: 'ainda aí?', eventId: 'r1' }); control.agent = null; return result; });
  addLead(31);
  control.agent = null;
  await step('IA sair do atendimento', async () => { await engine.run(aiFlow.id, 31, { incoming: 'oi' }); return [await engine.inbound({ leadId: 31, body: 'cancelar', eventId: 's1' }), engine.activeRun(31, 'demo')]; });
  await step('IA em atendimento humano', async () => { leads.get(31).handoff = true; const r = engine.observeInbound({ leadId: 31, body: 'x' }); leads.get(31).handoff = false; return r; });
  await step('observar sem execução', () => [engine.observeInbound({ leadId: 1, body: 'x' }), engine.observeInbound({ leadId: 404, body: 'x' })]);
  await step('continuação de transferência?', () => [engine.hasHandoffContinuation(22, 'demo'), engine.hasHandoffContinuation(1, 'demo', 'x', 'y')]);

  // ---- webhook ----
  const hook = await step('fluxo webhook', () => flow({ name: 'Entrada externa', trigger: { type: 'webhook' }, graph: { start: 'a', nodes: [msg('a', null, 'Recebido {{name}}')] } }));
  const info = await step('informações do webhook', () => engine.webhookInfo(hook.id));
  await step('webhook de inexistente', () => engine.webhookInfo('nao-existe'));
  const token = info.token;
  await step('webhook token errado', () => engine.receiveWebhook(hook.id, 'errado'));
  await step('webhook id errado', () => engine.receiveWebhook('nao-existe', token));
  await step('webhook de fluxo manual', async () => engine.receiveWebhook(full.id, (await engine.webhookInfo(full.id)).token));
  addLead(1);
  leads.get(1).handoff = false;
  await step('webhook endereço ausente', () => engine.receiveWebhook(hook.id, token, {}));
  addLead(32);
  control.resolveIncoming = () => 32;
  await step('webhook completo', () => engine.receiveWebhook(hook.id, token, { channel: 'demo', address: 'abc', name: 'Fulano', body: 'Quero', fields: { origem: 'site' }, eventId: 'w1', utm_source: 'g', gclid: 'x', outro: 'y', account: 'acc1', channelId: 'ch1' }), { withDump: true });
  await step('webhook repetido', () => engine.receiveWebhook(hook.id, token, { address: 'abc', eventId: 'w1' }));
  addLead(33);
  control.resolveIncoming = () => ({ id: 33, account: 'demo' });
  await step('webhook sem evento', () => engine.receiveWebhook(hook.id, token, { address: 'def', traffic: { utm_source: 'z' } }));
  control.resolveIncoming = () => { throw new Error('adaptador falhou'); };
  await step('webhook com adaptador falho', () => engine.receiveWebhook(hook.id, token, { address: 'ghi', eventId: 'w2' }), { withDump: true });
  control.resolveIncoming = null;
  await step('webhook campos inválidos', () => engine.receiveWebhook(hook.id, token, { address: 'jkl', fields: { 'a b': 1 } }));
  const rotated = await step('girar webhook', () => engine.rotateWebhook(hook.id));
  await step('webhook token antigo', () => engine.receiveWebhook(hook.id, token, { address: 'abc' }));
  await step('girar inexistente', () => engine.rotateWebhook('nao-existe'));
  await step('webhook após girar', () => engine.receiveWebhook(hook.id, rotated.token, { address: 'abc', eventId: 'w3' }));
  await step('desativar webhook', () => engine.update(hook.id, { enabled: false }));
  await step('webhook desativado', () => engine.receiveWebhook(hook.id, rotated.token, { address: 'abc' }));

  // ---- simulação ----
  await step('simular', () => engine.simulate(full.id, { body: 'oi', lead: { name: 'Sim' } }));
  await step('simular inexistente', () => engine.simulate('nao-existe'));

  // ---- migração do formato antigo ----
  await step('migrar vazio', () => engine.migrateLegacy({}));
  await step('migrar boas-vindas', () => engine.migrateLegacy({ welcomeEnabled: true, welcome: 'Bem-vindo!' }));
  await step('migrar boas-vindas de novo', () => engine.migrateLegacy({ welcomeEnabled: true, welcome: 'Bem-vindo!' }));
  const legacyGraph = { start: 'n1', trigger: 'first', nodes: [{ id: 'n1', body: 'Escolha', options: [{ word: 'sim', label: 'Sim', next: 'n2' }, { word: 'nao', next: null }] }, { id: 'n2', quickId: 1, title: 'Resposta' }, { id: 'n3', audio_id: 3, x: 5, y: 6 }] };
  await step('migrar grafo com boas-vindas', () => engine.migrateLegacy({ welcomeEnabled: true, welcome: 'Oi!', graphEnabled: true, graph: legacyGraph }, 'acc1'));
  await step('migrar grafo por palavra', () => engine.migrateLegacy({ graphEnabled: false, graph: { start: 'a', trigger: 'keyword', keyword: 'promo', nodes: [{ id: 'a', body: 'Promoção' }] } }, 'default'));
  await step('migrar grafo inválido', () => engine.migrateLegacy({ graphEnabled: true, graph: { start: 'a', trigger: 'first', nodes: [{ id: 'a', body: '' }] } }, 'invalido'));

  // ---- limite de execuções retomadas por ciclo ----
  const burst = await step('fluxo para fila', () => flow({ name: 'Fila', graph: { start: 'a', nodes: [msg('a')] } }));
  control.canSend = false;
  for (let id = 100; id < 132; id++) { addLead(id, { channel: 'whatsapp', address: 'w' + id }); await engine.run(burst.id, id, { account: 'acc1' }); }
  control.canSend = true;
  await step('fila com 32 pendentes: um ciclo processa 30', async () => { await engine.tick(); return engine.runs(burst.id).map(item => item.status); });
  await step('fila: segundo ciclo termina', async () => { await engine.tick(); return engine.runs(burst.id).map(item => item.status); });

  // ---- recuperação após queda ----
  addLead(34); addLead(35);
  control.ai = async () => ({ reply: 'depois' });
  const recA = await step('fluxo da recuperação', () => flow({ name: 'Recupera', graph: { start: 'a', nodes: [msg('a', 'b'), { id: 'b', type: 'ai', agentId: 'ag1', next: null }] } }));
  await step('execuções para recuperação', async () => {
    const hold = new Promise(() => {});
    control.sendHold = hold;
    void engine.run(recA.id, 34);
    void engine.run(recA.id, 35);
    await Promise.resolve(); await Promise.resolve();
    return engine.runs(recA.id);
  });
  engine.close();
  const raw = new DatabaseSync(join(directory, 'workflows.sqlite'));
  raw.exec("UPDATE workflow_runs SET status='processing' WHERE flow_id='" + recA.id + "'");
  const aiRun = raw.prepare("SELECT id FROM workflow_runs WHERE flow_id=? AND lead_id=34").get(recA.id);
  raw.prepare("UPDATE workflow_runs SET node_id='b' WHERE id=?").run(aiRun.id);
  raw.close();
  control.sendHold = null;
  engine = createWorkflowEngine(options);
  await step('após reinício', async () => { await engine.tick(); return engine.runs(recA.id); }, { withDump: true });
  engine.close();
  await step('após fechar', async () => [engine.observeInbound({ leadId: 1, body: 'x' }), await engine.tick()]);
  const bare = createWorkflowEngine({ directory: join(directory, 'sem-adaptadores'), getLead: () => null, send: async () => {} });
  const bareFlow = bare.create({ name: 'Nu', enabled: true, trigger: { type: 'webhook' }, graph: { start: 'a', nodes: [msg('a')] } });
  await step('webhook sem adaptador', () => bare.receiveWebhook(bareFlow.id, bare.webhookInfo(bareFlow.id).token, { address: 'a' }));
  await step('entrada sem adaptador', () => bare.inbound({ leadId: 1 }));
  bare.close();
  log.push(['fim', { tabelas: dump(directory) }]);
  return log;
}

test('retrato do motor de fluxos: resultados, chamadas e tabelas permanecem idênticos', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'wf-retrato-'));
  mock.timers.enable({ apis: ['Date'], now: Date.UTC(2030, 0, 1) });
  let uuids = 0; let randoms = 0;
  const originalUuid = crypto.randomUUID; const originalBytes = crypto.randomBytes;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++uuids).padStart(12, '0')}`;
  crypto.randomBytes = size => Buffer.alloc(size, ++randoms % 250);
  syncBuiltinESMExports();
  let log;
  try { log = await script(folder); } finally {
    crypto.randomUUID = originalUuid; crypto.randomBytes = originalBytes;
    syncBuiltinESMExports();
    mock.timers.reset();
    rmSync(folder, { recursive: true, force: true });
  }
  const text = JSON.stringify(log, null, 1);
  if (process.env.CRM_RETRATO_GRAVAR === '1') { writeFileSync(FIXTURE, text + '\n'); return; }
  const gravado = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const atual = JSON.parse(text);
  assert.equal(atual.length, gravado.length);
  for (const [index, [label, value]] of atual.entries()) {
    assert.equal(label, gravado[index][0]);
    assert.deepEqual(value, gravado[index][1], `passo ${label}`);
  }
});
