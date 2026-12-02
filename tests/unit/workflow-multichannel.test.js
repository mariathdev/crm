import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkflowEngine } from '../../src/workflow/index.js';

async function fixture(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'crm-workflow-channels-'));
  const lead = { id: 1, channel: 'whatsapp', address: '5511999999999@s.whatsapp.net', name: 'Contato', stage: 'novo', labels: [], handoff: false };
  const online = new Set(['number-a', 'number-b']);
  const sent = [], aiCalls = [], received = [];
  let current = 'number-a', clock = Date.parse('2026-11-12T12:00:00Z');
  const options = { directory, now: () => clock, getLead: id => id === lead.id ? { ...lead, labels: [...lead.labels] } : null,
    account: () => current, canUseAccount: selected => online.has(selected), canSend: (contact, selected) => online.has(selected),
    send: async (contact, message) => { sent.push({ leadId: contact.id, ...message }); return 'message-' + sent.length; },
    setHandoff: (id, value) => { lead.handoff = value; },
    aiReply: async input => { aiCalls.push(input); return { reply: 'Resposta de teste' }; },
    resolveIncoming: async input => { received.push(input); return { ...lead, account: input.channelId === 'channel-b' ? 'number-b' : 'number-a' }; }, ...overrides };
  let engine = createWorkflowEngine(options);
  t.after(async () => { engine.close(); await rm(directory, { recursive: true, force: true }); });
  return { get engine() { return engine; }, lead, online, sent, aiCalls, received, options,
    setDefault(value) { current = value; }, advance(seconds) { clock += seconds * 1000; },
    restart() { engine.close(); engine = createWorkflowEngine(options); } };
}
const flow = (nodes, extra = {}) => ({ name: 'Fluxo multinúmero', enabled: true, trigger: { type: 'manual' }, graph: { start: nodes[0].id, nodes }, ...extra });

test('same contact has independent durable timers per WhatsApp account and sends remain pinned', async t => {
  const f = await fixture(t);
  const saved = f.engine.create(flow([{ id: 'wait', type: 'delay', seconds: 10, next: 'reply' }, { id: 'reply', type: 'message', body: 'Retorno' }]));
  const first = await f.engine.run(saved.id, 1, { account: 'number-a', eventId: 'same-event' });
  const second = await f.engine.run(saved.id, 1, { account: 'number-b', eventId: 'same-event' });
  assert.equal(first.account, 'number-a'); assert.equal(second.account, 'number-b');
  assert.equal(f.engine.hasActiveLead(1, 'number-a'), true); assert.equal(f.engine.hasActiveLead(1, 'number-b'), true);
  f.restart(); f.setDefault('number-b'); f.online.delete('number-a'); f.advance(10); await f.engine.tick();
  assert.deepEqual(f.sent.map(item => item.account), ['number-b']);
  assert.equal(f.engine.activeRun(1, 'number-a').status, 'pending');
  f.online.add('number-a'); await f.engine.tick(); await f.engine.tick();
  assert.deepEqual(f.sent.map(item => item.account), ['number-b', 'number-a']);
  assert.equal(f.engine.hasActiveLead(1), false);
});

test('inbound on B cannot resume A and identical event IDs are scoped to each number', async t => {
  const f = await fixture(t);
  const saved = f.engine.create(flow([
    { id: 'choice', type: 'choice', body: 'Escolha', options: [{ id: 'one', label: 'Continuar', value: 'continuar', next: 'done' }] },
    { id: 'done', type: 'message', body: 'Concluído' }
  ], { trigger: { type: 'keyword', keyword: 'iniciar' } }));
  assert.equal((await f.engine.inbound({ leadId: 1, account: 'number-a', body: 'iniciar', eventId: 'id-reused' })).handled, true);
  assert.equal((await f.engine.inbound({ leadId: 1, account: 'number-b', body: '1', eventId: 'not-a-reply' })).handled, false);
  assert.equal(f.engine.activeRun(1, 'number-a').status, 'waiting_input');
  assert.equal((await f.engine.inbound({ leadId: 1, account: 'number-b', body: 'iniciar', eventId: 'id-reused' })).duplicate, undefined);
  assert.equal(f.engine.activeRun(1, 'number-b').status, 'waiting_input');
  await f.engine.inbound({ leadId: 1, account: 'number-b', body: 'Continuar', eventId: 'answer' });
  assert.equal(f.engine.hasActiveLead(1, 'number-b'), false); assert.equal(f.engine.hasActiveLead(1, 'number-a'), true);
  assert.deepEqual(f.sent.map(item => item.account), ['number-a', 'number-b', 'number-b']);
  await f.engine.inbound({ leadId: 1, account: 'number-a', body: '1', eventId: 'answer' });
  assert.equal(f.sent.at(-1).account, 'number-a'); assert.equal(f.engine.runs(saved.id).length, 2);
});

test('bound flows only trigger their owning number and replacement does not cancel the other number', async t => {
  const f = await fixture(t);
  const bound = f.engine.create(flow([{ id: 'wait', type: 'delay', seconds: 10 }], { account: 'number-a', trigger: { type: 'keyword', keyword: 'oi' } }));
  assert.equal((await f.engine.inbound({ leadId: 1, account: 'number-b', body: 'oi', eventId: 'b' })).handled, false);
  await assert.rejects(f.engine.run(bound.id, 1, { account: 'number-b' }), error => error.status === 409);
  const a = await f.engine.inbound({ leadId: 1, account: 'number-a', body: 'oi', eventId: 'a' });
  assert.equal(a.run.account, 'number-a');
  const unbound = f.engine.create(flow([{ id: 'wait', type: 'delay', seconds: 20 }]));
  const b = await f.engine.run(unbound.id, 1, { account: 'number-b' });
  await f.engine.run(unbound.id, 1, { account: 'number-b', replace: true });
  assert.equal(f.engine.runs(unbound.id).find(item => item.id === b.id).status, 'cancelled');
  assert.equal(f.engine.activeRun(1, 'number-a').id, a.run.id);
  f.engine.cancelLead(1); assert.equal(f.engine.hasActiveLead(1), false);
});

test('AI receives the exact run account and its outgoing reply stays on that account', async t => {
  const f = await fixture(t);
  const saved = f.engine.create(flow([{ id: 'ai', type: 'ai', agentId: 'agent-test' }]));
  const run = await f.engine.run(saved.id, 1, { account: 'number-b', incoming: 'Minha pergunta' });
  assert.equal(run.status, 'waiting_input'); assert.equal(run.nodeId,'ai'); assert.equal(f.aiCalls[0].account, 'number-b');
  assert.equal(f.aiCalls[0].incoming, 'Minha pergunta'); assert.equal(f.sent[0].account, 'number-b');
});

test('incoming webhook forwards channel and traffic to the adapter and uses its validated account', async t => {
  const f = await fixture(t);
  const saved = f.engine.create(flow([{ id: 'hello', type: 'message', body: 'Recebido' }], { trigger: { type: 'webhook' } }));
  const { token } = f.engine.webhookInfo(saved.id);
  const result = await f.engine.receiveWebhook(saved.id, token, { channelId: 'channel-b', address: '5511999999999', name: 'Contato', body: 'Oi', fields: { origem: 'site' }, traffic: { utm_source: 'google', utm_campaign: 'teste' }, eventId: 'lead-1' });
  assert.equal(result.run.account, 'number-b'); assert.equal(f.sent[0].account, 'number-b');
  assert.equal(f.received[0].channelId, 'channel-b'); assert.equal(f.received[0].fields.origem, 'site');
  assert.equal(f.received[0].traffic.utm_source, 'google');
  assert.equal(f.received[0].eventId, `${saved.id}:lead-1`);
});
