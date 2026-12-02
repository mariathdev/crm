import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createWorkflowEngine, validateGraph, checkedWebhookUrl, safeWebhookRequest, isPublicAddress } from '../../src/workflow/index.js';

async function fixture(t, extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'follow-workflow-test-'));
  const lead = { id: 1, channel: 'demo', address: 'demo-person', name: 'Marina', stage: 'novo', labels: [], handoff: false };
  const sent = [];
  let clock = 1700000000000;
  const options = { directory, getLead: id => id === lead.id ? { ...lead, labels: [...lead.labels] } : null,
    send: async (contact, message) => { sent.push({ contact, ...message }); return `external-${sent.length}`; },
    addTag: (id, label) => { if (!lead.labels.includes(label)) lead.labels.push(label); },
    removeTag: (id, label) => { lead.labels = lead.labels.filter(item => item !== label); },
    moveStage: (id, stage) => { lead.stage = stage; }, setHandoff: (id, value) => { lead.handoff = value; },
    account: () => 'account-1', now: () => clock, ...extra };
  let engine = createWorkflowEngine(options);
  t.after(async () => { engine.close(); await rm(directory, { recursive: true, force: true }); });
  return { get engine() { return engine; }, lead, sent, directory, options, advance: seconds => { clock += seconds * 1000; }, restart() { engine.close(); engine = createWorkflowEngine(options); return engine; } };
}
const graph = nodes => ({ start: nodes[0].id, nodes });
const enabled = nodes => ({ name: 'Fluxo de teste', enabled: true, trigger: { type: 'manual' }, graph: graph(nodes) });

test('durable workflow actions, conditions and timers resume once after restart', async t => {
  const f = await fixture(t);
  const flow = f.engine.create(enabled([
    { id: 'tag', type: 'tag', label: 'Qualificado', next: 'condition' },
    { id: 'condition', type: 'condition', field: 'tag', operator: 'equals', value: 'qualificado', yes: 'stage', no: 'wrong' },
    { id: 'stage', type: 'stage', stageId: 'proposta', next: 'wait' },
    { id: 'wait', type: 'delay', seconds: 60, next: 'send' },
    { id: 'send', type: 'message', body: 'Olá {{name}} — {{fields.origem}}!', next: 'end' },
    { id: 'wrong', type: 'message', body: 'Caminho incorreto', next: 'end' },
    { id: 'end', type: 'stop' }
  ]));
  const run = await f.engine.run(flow.id, 1, { fields: { origem: 'site' } });
  assert.equal(run.status, 'waiting_delay'); assert.deepEqual(f.lead.labels, ['Qualificado']); assert.equal(f.lead.stage, 'proposta'); assert.equal(f.sent.length, 0);
  f.restart(); f.advance(59); await f.engine.tick(); assert.equal(f.sent.length, 0);
  f.advance(1); await f.engine.tick(); assert.equal(f.sent.length, 1); assert.equal(f.sent[0].body, 'Olá Marina — site!');
  await f.engine.tick(); assert.equal(f.sent.length, 1); assert.equal(f.engine.runs(flow.id)[0].status, 'completed');
});

test('choices consume replies, deduplicate incoming and preserve a single active run', async t => {
  const f = await fixture(t);
  const flow = f.engine.create({ ...enabled([
    { id: 'question', type: 'choice', body: 'Como ajudar?', options: [{ label: 'Serviços', next: 'services' }, { label: 'Equipe', value: 'falar', next: 'human' }] },
    { id: 'services', type: 'message', body: 'Nossos serviços.' },
    { id: 'human', type: 'handoff' }
  ]), trigger: { type: 'keyword', keyword: 'Olá' } });
  const start = await f.engine.inbound({ leadId: 1, body: 'OLÁ', eventId: 'in-1' });
  assert.equal(start.handled, true); assert.equal(start.run.status, 'waiting_input'); assert.equal(f.sent.length, 1); assert.match(f.sent[0].body, /1\. Serviços/);
  assert.equal(f.engine.hasActiveLead(1), true);
  await f.engine.inbound({ leadId: 1, body: 'OLÁ', eventId: 'in-1' }); assert.equal(f.sent.length, 1);
  assert.equal((await f.engine.inbound({ leadId: 1, body: 'não entendi', eventId: 'in-2' })).waiting, true);
  const answer = await f.engine.inbound({ leadId: 1, body: '1', eventId: 'in-3' });
  assert.equal(answer.run.status, 'completed'); assert.equal(f.sent.length, 2); assert.equal(f.sent[1].body, 'Nossos serviços.'); assert.equal(f.engine.hasActiveLead(1), false);
  await f.engine.inbound({ leadId: 1, body: '1', eventId: 'in-3' }); assert.equal(f.sent.length, 2);
  assert.ok(f.engine.logs(flow.id).some(log => log.status === 'input'));
});

test('drafts save incomplete but activation validates graph, cycles, media and node settings', async t => {
  const f = await fixture(t);
  const draft = f.engine.create({ name: 'Rascunho', graph: graph([{ id: 'a', type: 'ai', agentId: '' }, { id: 'b', type: 'media' }]) });
  assert.equal(draft.enabled, false);
  assert.throws(() => f.engine.update(draft.id, { enabled: true }), /Selecione o agente/);
  assert.throws(() => validateGraph(graph([{ id: 'a', type: 'message', body: 'A', next: 'a' }])), /círculo/);
  assert.throws(() => validateGraph(graph([{ id: 'a', type: 'message', body: 'A', next: 'missing' }])), /inexistente/);
  assert.throws(() => validateGraph(graph([{ id: 'a', type: 'message', body: 'A' }, { id: 'b', type: 'message', body: 'B' }])), /Conecte todos/);
  assert.throws(() => f.engine.create(enabled([{ id: 'a', type: 'delay', seconds: 0 }])), /temporizador/);
  assert.throws(() => f.engine.create(enabled([{ id: 'a', type: 'http', url: 'http://example.com' }])), /HTTPS/);
});

test('send failures are uncertain and never retried automatically', async t => {
  let attempts = 0;
  const f = await fixture(t, { send: async () => { attempts++; throw new Error('transport broke after send'); } });
  const flow = f.engine.create(enabled([{ id: 'send', type: 'message', body: 'Só uma tentativa' }]));
  const result = await f.engine.run(flow.id, 1);
  assert.equal(result.status, 'uncertain'); assert.equal(attempts, 1);
  f.restart(); await f.engine.tick(); assert.equal(attempts, 1);
  assert.equal(f.engine.runs(flow.id)[0].status, 'uncertain');
});

test('interrupted processing is recovered as uncertain without replaying side effects', async t => {
  const f = await fixture(t);
  const flow = f.engine.create(enabled([{ id: 'wait', type: 'delay', seconds: 10, next: 'send' }, { id: 'send', type: 'message', body: 'Mensagem' }]));
  await f.engine.run(flow.id, 1);
  const external = new DatabaseSync(join(f.directory, 'workflows.sqlite'));
  external.exec("UPDATE workflow_runs SET status='processing'"); external.close();
  f.restart(); f.advance(100); await f.engine.tick(); assert.equal(f.sent.length, 0); assert.equal(f.engine.runs(flow.id)[0].status, 'uncertain');
});

test('account changes, opt-out and human takeover prevent queued actions', async t => {
  let account = 'account-1', optedOut = false;
  const f = await fixture(t, { account: () => account, isOptedOut: () => optedOut });
  f.lead.channel = 'whatsapp';
  const flow = f.engine.create({ ...enabled([{ id: 'wait', type: 'delay', seconds: 5, next: 'send' }, { id: 'send', type: 'message', body: 'Mensagem' }]), account: 'account-1' });
  await f.engine.run(flow.id, 1); account = 'account-2'; f.advance(5); await f.engine.tick(); assert.equal(f.sent.length, 0);
  account = 'account-1'; optedOut = true; await f.engine.tick(); assert.equal(f.sent.length, 0); assert.equal(f.engine.runs(flow.id)[0].status, 'cancelled');
  optedOut = false; await f.engine.run(flow.id, 1); f.lead.handoff = true; f.advance(5); await f.engine.tick(); assert.equal(f.sent.length, 0); assert.equal(f.engine.runs(flow.id)[0].status, 'cancelled');
});

test('AI nodes use selected agent and stop after human handoff; media uses saved bytes reference', async t => {
  const called = [];
  const f = await fixture(t, { getAgentConfig:()=>({enabled:true,responseDelaySeconds:0,training:{success:'Responder à pergunta inicial antes do catálogo.'}}), resolveQuick: id => id === 3 ? { id: 3, body: 'Catálogo', audio_id: 44 } : null, aiReply: async args => { called.push(args); return { reply: 'Resposta da IA',conversationStatus:'success',completionReason:'A pergunta inicial foi respondida conforme o objetivo configurado.' }; } });
  const flow = f.engine.create(enabled([{ id: 'ai', type: 'ai', agentId: 'selected-agent', next: 'media' }, { id: 'media', type: 'media', quickId: 3, next: 'human' }, { id: 'human', type: 'handoff' }]));
  const result = await f.engine.run(flow.id, 1, { incoming: 'quero saber', fields: { categoria: 'vendas' } });
  assert.equal(called[0].agentId, 'selected-agent'); assert.equal(called[0].incoming, 'quero saber'); assert.equal(f.sent[0].body, 'Resposta da IA'); assert.equal(f.sent[1].audio_id, 44); assert.equal(result.status, 'handed_off'); assert.equal(f.lead.handoff, true);
});

test('incoming webhooks authenticate, rotate, map fields and deduplicate event IDs', async t => {
  let resolves = 0;
  const f = await fixture(t, { resolveIncoming: async data => { resolves++; assert.equal(data.address, '5511999999999'); return { id: 1 }; } });
  const flow = f.engine.create({ ...enabled([{ id: 'a', type: 'message', body: '{{fields.origem}}' }]), trigger: { type: 'webhook' } });
  const info = f.engine.webhookInfo(flow.id); assert.match(info.urlPath, /^\/webhooks\//); assert.equal(f.engine.list()[0].token, undefined);
  await assert.rejects(f.engine.receiveWebhook(flow.id, 'wrong', {}), /não encontrado/);
  const payload = { address: '5511999999999', body: 'Contato', eventId: 'evt-1', fields: { origem: 'landing-page' } };
  assert.equal((await f.engine.receiveWebhook(flow.id, info.token, payload)).accepted, true); assert.equal(f.sent[0].body, 'landing-page');
  assert.equal((await f.engine.receiveWebhook(flow.id, info.token, payload)).duplicate, true); assert.equal(resolves, 1); assert.equal(f.sent.length, 1);
  f.engine.rotateWebhook(flow.id); await assert.rejects(f.engine.receiveWebhook(flow.id, info.token, payload), /não encontrado/);
});

test('outbound webhook uses templated JSON, successful and error paths, without logging credentials', async t => {
  const calls = [];
  const f = await fixture(t, { resolver: async () => [{ address: '93.184.216.34', family: 4 }], fetcher: async (url, args) => { calls.push({ url, args }); return { status: 200, ok: true }; } });
  f.lead.name = 'Marina "Teste"';
  const flow = f.engine.create(enabled([{ id: 'http', type: 'http', url: 'https://example.com/hook', headers: { Authorization: 'Bearer secret-placeholder' }, body: '{"nome":"{{name}}","mensagem":"{{message}}"}', next: 'end' }, { id: 'end', type: 'stop' }]));
  await f.engine.run(flow.id, 1, { incoming: 'oi' });
  assert.deepEqual(JSON.parse(calls[0].args.body), { nome: 'Marina "Teste"', mensagem: 'oi' }); assert.equal(calls[0].args.redirect, 'error'); assert.ok(!JSON.stringify(f.engine.logs(flow.id)).includes('secret-placeholder'));
});

test('SSRF validation blocks private IPs, private DNS, mapped IPv6 and redirects', async () => {
  for (const url of ['http://example.com', 'https://localhost', 'https://127.0.0.1', 'https://10.1.2.3', 'https://169.254.169.254', 'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://user:pass@example.com']) assert.throws(() => checkedWebhookUrl(url));
  assert.equal(isPublicAddress('192.168.0.1'), false); assert.equal(isPublicAddress('100.64.0.1'), false); assert.equal(isPublicAddress('8.8.8.8'), true);
  for (const address of ['192.0.2.20', '192.88.99.2', '2001::1', '2001:0002::1', '2001:0db8::1', '2002::1', '3fff:0fff::1', '0000:0:0:0:0:ffff:192.168.0.1']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddress(address), true, address);
  }
  await assert.rejects(safeWebhookRequest('https://example.com', {}, { resolver: async () => [{ address: '127.0.0.1', family: 4 }], fetcher: async () => { throw new Error('must not run'); } }), /público/);
  await assert.rejects(safeWebhookRequest('https://example.com', {}, { resolver: async () => [{ address: '93.184.216.34', family: 4 }], fetcher: async () => ({ status: 302, ok: false }) }), /Redirecionamento/);
});

test('simulator previews current unsaved graph, branches and actions without external effects', async t => {
  const f = await fixture(t, { aiReply: async () => { throw new Error('must not call'); }, fetcher: async () => { throw new Error('must not call'); } });
  const flow = f.engine.create({ name: 'Rascunho' });
  const result = f.engine.simulate(flow.id, { graph: graph([{ id: 'tag', type: 'tag', label: 'Lead', next: 'condition' }, { id: 'condition', type: 'condition', field: 'tag', operator: 'equals', value: 'Lead', yes: 'http', no: 'stop' }, { id: 'http', type: 'http', url: 'https://example.com', next: 'ai' }, { id: 'ai', type: 'ai', agentId: 'agent-1', next: 'stop' }, { id: 'stop', type: 'stop' }]) });
  assert.equal(result.finished, true); assert.deepEqual(result.steps.filter(step => step.status === 'skipped').map(step => step.type), ['http', 'ai']); assert.equal(f.sent.length, 0); assert.deepEqual(f.lead.labels, []); assert.equal(f.engine.get(flow.id).graph, null);
});

test('legacy migration preserves welcome, graph, media snapshots and account binding once', async t => {
  const f = await fixture(t);
  const config = { welcomeEnabled: true, welcome: 'Boas-vindas', graphEnabled: true, graph: { trigger: 'first', start: 'legacy', nodes: [{ id: 'legacy', title: 'Mídia antiga', body: 'Vídeo', audio_id: 12, options: [] }] } };
  const migrated = f.engine.migrateLegacy(config, 'account-old');
  assert.equal(migrated.length, 1); assert.equal(migrated[0].account, 'account-old'); assert.equal(migrated[0].enabled, true); assert.equal(migrated[0].graph.nodes.length, 2); assert.equal(migrated[0].graph.nodes[1].audioId, 12);
  f.engine.migrateLegacy(config, 'account-old'); assert.equal(f.engine.list().length, 1);
  const [welcome] = f.engine.migrateLegacy({ welcomeEnabled: true, welcome: 'Olá' }, 'account-other'); assert.equal(welcome.enabled, true); assert.equal(welcome.trigger.type, 'first');
});

test('parallel webhook retries reserve a receipt before contact creation', async t => {
  let calls = 0, finish;
  const f = await fixture(t, { resolveIncoming: async () => { calls++; return new Promise(resolve => { finish = () => resolve({ id: 1 }); }); } });
  const flow = f.engine.create({ ...enabled([{ id: 'message', type: 'message', body: 'Uma vez' }]), trigger: { type: 'webhook' } });
  const { token } = f.engine.webhookInfo(flow.id);
  const payload = { address: '5511999999999', eventId: 'concurrent-1' };
  const first = f.engine.receiveWebhook(flow.id, token, payload);
  const second = await f.engine.receiveWebhook(flow.id, token, payload);
  assert.equal(second.duplicate, true); assert.equal(calls, 1);
  finish(); await first; assert.equal(f.sent.length, 1);
});

test('keeps the original webhook failure and the reservation when the diagnostic write fails', async t => {
  const upstream = new Error('synthetic adapter detail'), diagnostic = 'synthetic SQLite detail';
  const errors = t.mock.method(console, 'error', () => {});
  let calls = 0;
  const f = await fixture(t, { resolveIncoming() { calls += 1; throw upstream; } });
  const flow = f.engine.create({ ...enabled([{ id: 'end', type: 'stop' }]), trigger: { type: 'webhook' } });
  const { token } = f.engine.webhookInfo(flow.id);
  const database = new DatabaseSync(join(f.directory, 'workflows.sqlite'));
  try {
    database.exec(`CREATE TRIGGER unavailable_log BEFORE INSERT ON workflow_logs
      BEGIN SELECT RAISE(ABORT, '${diagnostic}'); END`);
    const payload = { address: 'demo-private', eventId: 'diagnostic-failure' };
    await assert.rejects(f.engine.receiveWebhook(flow.id, token, payload), error => error === upstream);
    database.exec('DROP TRIGGER unavailable_log');
    assert.deepEqual(await f.engine.receiveWebhook(flow.id, token, payload), { accepted: true, duplicate: true });
  } finally { database.close(); }
  assert.equal(calls, 1);
  assert.deepEqual(f.engine.runs(flow.id), []);
  assert.deepEqual(f.sent, []);
  assert.equal(errors.mock.callCount(), 1);
  assert.deepEqual(errors.mock.calls[0].arguments, ['Falha ao registrar a incerteza da entrada do webhook.']);
});

test('a second process respects a webhook reservation during the adapter call and after reopening the database', async t => {
  const upstream = new Error('synthetic adapter interruption');
  const committedInbound = [];
  const { promise: adapterWaiting, resolve: waiting } = Promise.withResolvers();
  const { promise: rejectAfter, resolve: finish } = Promise.withResolvers();
  const f = await fixture(t, { async resolveIncoming(input) {
    committedInbound.push(input.eventId);
    if (input.address === 'initial') return { id: 1 };
    waiting();
    await rejectAfter;
    throw upstream;
  } });
  const flow = f.engine.create({ ...enabled([{ id: 'send', type: 'message', body: 'Envio sintético' }]), trigger: { type: 'webhook' } });
  const { token } = f.engine.webhookInfo(flow.id);
  const history = { address: 'initial', eventId: 'historical-receipt' };
  await f.engine.receiveWebhook(flow.id, token, history);
  const previousLogs = f.engine.logs(flow.id);
  assert.ok(previousLogs.some(row => row.runId && row.status === 'sent'));
  f.restart();

  const payload = { address: 'example-private', body: 'private webhook body', eventId: 'shared-receipt' };
  const first = assert.rejects(f.engine.receiveWebhook(flow.id, token, payload), error => error === upstream);
  try {
    await adapterWaiting;
    const program = `import { createWorkflowEngine } from '../../src/workflow/index.js';
      import { readFileSync } from 'node:fs';
      const { directory, flowId, token, payload } = JSON.parse(readFileSync(0, 'utf8'));
      const engine = createWorkflowEngine({ directory, resolveIncoming() { throw Error('Unexpected adapter call'); } });
      try { process.stdout.write(JSON.stringify(await engine.receiveWebhook(flowId, token, payload))); }
      finally { engine.close(); }`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
      cwd: new URL('.', import.meta.url), stdio: ['pipe', 'pipe', 'inherit'], signal: AbortSignal.timeout(10_000)
    });
    const closed = once(child, 'close');
    const output = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stdin.end(JSON.stringify({ directory: f.directory, flowId: flow.id, token, payload }));
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(JSON.parse(Buffer.concat(output)), { accepted: true, duplicate: true });
  } finally { finish(); await first; }

  f.restart();
  const [diagnostic, ...preserved] = f.engine.logs(flow.id);
  assert.deepEqual(preserved, previousLogs);
  assert.equal(diagnostic.runId, null);
  assert.equal(diagnostic.status, 'uncertain');
  for (const privateValue of [payload.address, payload.body, payload.eventId, token, upstream.message]) {
    assert.ok(!JSON.stringify(diagnostic).includes(privateValue));
  }
  assert.deepEqual(await f.engine.receiveWebhook(flow.id, token, history), { accepted: true, duplicate: true });
  assert.deepEqual(await f.engine.receiveWebhook(flow.id, token, payload), { accepted: true, duplicate: true });
  assert.deepEqual(committedInbound, [`${flow.id}:${history.eventId}`, `${flow.id}:${payload.eventId}`]);
  assert.equal(f.engine.runs(flow.id).length, 1);
  assert.equal(f.sent.length, 1);
});

test('human takeover while AI is generating prevents a late automatic response', async t => {
  let finish;
  const f = await fixture(t, { aiReply: async () => new Promise(resolve => { finish = () => resolve({ reply: 'Resposta tardia' }); }) });
  const flow = f.engine.create(enabled([{ id: 'ai', type: 'ai', agentId: 'agent-1' }]));
  const running = f.engine.run(flow.id, 1);
  f.lead.handoff = true; f.engine.cancelLead(1); finish();
  const result = await running; assert.equal(result.status, 'cancelled'); assert.equal(f.sent.length, 0);
});


test('explicit cancellation consumes input instead of falling back to a default AI agent', async t => {
  const f = await fixture(t);
  const flow = f.engine.create(enabled([{ id: 'wait', type: 'delay', seconds: 60, next: 'send' }, { id: 'send', type: 'message', body: 'Não enviar' }]));
  await f.engine.run(flow.id, 1);
  const result = await f.engine.inbound({ leadId: 1, body: ' cancelar ', eventId: 'cancel-1' });
  assert.equal(result.handled, true); assert.equal(result.cancelled, true); assert.equal(f.engine.hasActiveLead(1), false);
  f.advance(60); await f.engine.tick(); assert.equal(f.sent.length, 0);
});

test('choice branches accept either the displayed label or its configured value', async t => {
  const f = await fixture(t);
  const flow = f.engine.create(enabled([{ id: 'menu', type: 'choice', body: 'Escolha', options: [{ label: 'Conhecer serviços', value: 'servicos', next: 'answer' }] }, { id: 'answer', type: 'message', body: 'Aqui estão os serviços.' }]));
  for (const [index, answer] of ['Conhecer serviços', 'servicos'].entries()) {
    await f.engine.run(flow.id, 1);
    const result = await f.engine.inbound({ leadId: 1, body: answer, eventId: `choice-${index}` });
    assert.equal(result.run.status, 'completed');
    const preview = f.engine.simulate(flow.id, { answers: [answer] });
    assert.equal(preview.finished, true); assert.equal(preview.waiting, false);
  }
});

test('incoming webhook contact event identities are scoped to the workflow', async t => {
  const received = [];
  const f = await fixture(t, { resolveIncoming: async data => { received.push(data.eventId); return { id: 1 }; } });
  const input = { ...enabled([{ id: 'send', type: 'message', body: 'Mensagem' }]), trigger: { type: 'webhook' } };
  const first = f.engine.create(input), second = f.engine.create(input);
  for (const flow of [first, second]) await f.engine.receiveWebhook(flow.id, f.engine.webhookInfo(flow.id).token, { address: '5511999999999', eventId: 'same-external-id' });
  assert.equal(received.length, 2); assert.notEqual(received[0], received[1]);
  assert.equal(received[0], `${first.id}:same-external-id`); assert.equal(received[1], `${second.id}:same-external-id`);
});
