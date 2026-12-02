import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkflowEngine, validateGraph } from '../../src/workflow/index.js';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'crm-workflow-pipelines-'));
  const lead = { id: 1, channel: 'demo', address: 'contato-teste', name: 'Marina', pipeline_id: 'default', stage: 'novo', labels: [], handoff: false };
  const sent = [], moves = [];
  let clock = Date.parse('2026-11-13T12:00:00Z');
  const options = {
    directory, now: () => clock,
    getLead: id => id === lead.id ? { ...lead, labels: [...lead.labels] } : null,
    send: async (contact, message) => { sent.push({ leadId: contact.id, ...message }); return `message-${sent.length}`; },
    moveStage: (...args) => {
      moves.push(args);
      const [id, stageId, pipelineId] = args;
      assert.equal(id, lead.id);
      lead.stage = stageId;
      if (pipelineId !== undefined) lead.pipeline_id = pipelineId;
    }
  };
  let engine = createWorkflowEngine(options);
  t.after(async () => { engine.close(); await rm(directory, { recursive: true, force: true }); });
  return {
    get engine() { return engine; }, lead, sent, moves,
    advance(seconds) { clock += seconds * 1000; },
    restart() { engine.close(); engine = createWorkflowEngine(options); }
  };
}

const graph = nodes => ({ start: nodes[0].id, nodes });
const enabled = nodes => ({ name: 'Fluxo entre funis', enabled: true, trigger: { type: 'manual' }, graph: graph(nodes) });
const branches = (operator, value) => [
  { id: 'condition', type: 'condition', field: 'pipeline_id', operator, ...(value === undefined ? {} : { value }), yes: 'yes', no: 'no' },
  { id: 'yes', type: 'message', body: 'Condição atendida' },
  { id: 'no', type: 'message', body: 'Condição não atendida' }
];

test('stage validation preserves explicit pipeline destinations and leaves legacy destinations omitted', () => {
  for (const pipelineId of ['default', 'pipeline-vendas', 'p'.repeat(100)]) {
    const validated = validateGraph(graph([{ id: 'move', type: 'stage', stageId: 'proposta', pipelineId }]));
    assert.equal(validated.nodes[0].pipelineId, pipelineId);
    assert.equal(validateGraph(validated).nodes[0].pipelineId, pipelineId);
  }
  const legacy = validateGraph(graph([{ id: 'move', type: 'stage', stageId: 'proposta' }]));
  assert.equal(legacy.nodes[0].pipelineId, undefined);
});

test('invalid optional pipeline identifiers are rejected in active flows and drafts', () => {
  for (const pipelineId of [0, 1, false, [], {}, 'p'.repeat(101)]) {
    for (const strict of [true, false]) {
      assert.throws(
        () => validateGraph(graph([{ id: 'move', type: 'stage', stageId: 'proposta', pipelineId }]), { strict }),
        error => error.status === 400,
        `pipelineId ${JSON.stringify(pipelineId)} must be rejected with strict=${strict}`
      );
    }
  }
});

test('an explicit stage destination reaches the move adapter and downstream pipeline conditions', async t => {
  const f = await fixture(t);
  const saved = f.engine.create(enabled([
    { id: 'move', type: 'stage', stageId: 'proposta', pipelineId: 'pipeline-vendas', next: 'pipeline' },
    { id: 'pipeline', type: 'condition', field: 'pipeline_id', operator: 'equals', value: 'pipeline-vendas', yes: 'different', no: 'wrong' },
    { id: 'different', type: 'condition', field: 'pipeline_id', operator: 'not_equals', value: 'default', yes: 'present', no: 'wrong' },
    { id: 'present', type: 'condition', field: 'pipeline_id', operator: 'exists', yes: 'success', no: 'wrong' },
    { id: 'success', type: 'message', body: 'No funil de vendas' },
    { id: 'wrong', type: 'message', body: 'Funil incorreto' }
  ]));
  const result = await f.engine.run(saved.id, f.lead.id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(f.moves, [[1, 'proposta', 'pipeline-vendas']]);
  assert.equal(f.lead.pipeline_id, 'pipeline-vendas');
  assert.equal(f.lead.stage, 'proposta');
  assert.deepEqual(f.sent.map(message => message.body), ['No funil de vendas']);
});

test('legacy stage nodes pass an undefined pipeline and keep the current pipeline', async t => {
  const f = await fixture(t);
  f.lead.pipeline_id = 'pipeline-suporte';
  const saved = f.engine.create(enabled([{ id: 'move', type: 'stage', stageId: 'proposta' }]));
  const result = await f.engine.run(saved.id, f.lead.id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(f.moves, [[1, 'proposta', undefined]]);
  assert.equal(f.lead.pipeline_id, 'pipeline-suporte');
  assert.equal(f.lead.stage, 'proposta');
  const preview = f.engine.simulate(saved.id, { lead: f.lead });
  assert.equal(preview.lead.pipeline_id, 'pipeline-suporte');
  assert.equal(f.moves.length, 1);
});

test('pipeline conditions read the lead property without inferring a missing default pipeline', async t => {
  const f = await fixture(t);
  const cases = [
    { operator: 'equals', value: 'pipeline-vendas', pipeline: 'pipeline-vendas', expected: true },
    { operator: 'not_equals', value: 'default', pipeline: 'pipeline-vendas', expected: true },
    { operator: 'exists', pipeline: 'pipeline-vendas', expected: true },
    { operator: 'equals', value: 'default', pipeline: 'default', expected: true },
    { operator: 'equals', value: 'default', expected: false },
    { operator: 'exists', expected: false }
  ];
  for (const scenario of cases) {
    if (scenario.pipeline === undefined) delete f.lead.pipeline_id;
    else f.lead.pipeline_id = scenario.pipeline;
    const saved = f.engine.create(enabled(branches(scenario.operator, scenario.value)));
    const result = await f.engine.run(saved.id, f.lead.id, { fields: { pipeline_id: 'default' } });
    assert.equal(result.status, 'completed');
    assert.equal(f.sent.at(-1).body, scenario.expected ? 'Condição atendida' : 'Condição não atendida', JSON.stringify(scenario));
  }
  assert.deepEqual(f.moves, []);
  assert.equal(f.sent.length, cases.length);
});

test('simulating an explicit destination updates preview branches without moving the real lead', async t => {
  const f = await fixture(t);
  const saved = f.engine.create({ name: 'Rascunho entre funis' });
  const result = f.engine.simulate(saved.id, {
    lead: f.lead,
    graph: graph([
      { id: 'move', type: 'stage', stageId: 'proposta', pipelineId: 'pipeline-vendas', next: 'condition' },
      ...branches('equals', 'pipeline-vendas')
    ])
  });
  assert.equal(result.finished, true);
  assert.equal(result.lead.pipeline_id, 'pipeline-vendas');
  assert.equal(result.lead.stage, 'proposta');
  assert.deepEqual(result.steps.map(step => step.nodeId), ['move', 'condition', 'yes']);
  assert.equal(result.steps[1].result, true);
  assert.equal(f.lead.pipeline_id, 'default');
  assert.equal(f.lead.stage, 'novo');
  assert.deepEqual(f.moves, []);
  assert.deepEqual(f.sent, []);
  assert.equal(f.engine.get(saved.id).graph, null);
});

test('delayed runs retain their pipeline destination across restart and later graph edits', async t => {
  const f = await fixture(t);
  const nodes = pipelineId => [
    { id: 'wait', type: 'delay', seconds: 10, next: 'move' },
    { id: 'move', type: 'stage', stageId: 'proposta', pipelineId, next: 'condition' },
    { id: 'condition', type: 'condition', field: 'pipeline_id', operator: 'equals', value: pipelineId, yes: 'success', no: 'wrong' },
    { id: 'success', type: 'message', body: `Destino ${pipelineId}` },
    { id: 'wrong', type: 'message', body: 'Funil incorreto' }
  ];
  const saved = f.engine.create(enabled(nodes('pipeline-vendas')));
  assert.equal((await f.engine.run(saved.id, f.lead.id)).status, 'waiting_delay');
  assert.equal(f.engine.get(saved.id).graph.nodes.find(node => node.id === 'move').pipelineId, 'pipeline-vendas');
  f.engine.update(saved.id, { graph: graph(nodes('pipeline-suporte')) });
  f.restart();
  assert.equal(f.engine.get(saved.id).graph.nodes.find(node => node.id === 'move').pipelineId, 'pipeline-suporte');
  f.advance(9); await f.engine.tick();
  assert.deepEqual(f.moves, []);
  f.advance(1); await f.engine.tick(); await f.engine.tick();
  assert.deepEqual(f.moves, [[1, 'proposta', 'pipeline-vendas']]);
  assert.deepEqual(f.sent.map(message => message.body), ['Destino pipeline-vendas']);
  assert.equal(f.engine.runs(saved.id)[0].status, 'completed');
});
