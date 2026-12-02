import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAiActions } from '../../src/ai/actions.js';
import { createAiPlatform } from '../../src/ai/platform.js';
import { createAiResponseQueue } from '../../src/ai/response-queue.js';
import { inventoryLegacyAi } from '../../src/db/legacy/ai.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createWorkflowEngine } from '../../src/workflow/index.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { inboxFile, legacyWorkflowFixture, workflowsFile } from '../fixtures/legacy-workflow-fixture.js';

const marker = 'MIG66_IA_PRIVADA';
const sharedAgent = '11111111-1111-4111-8111-111111111111';
const removedAgent = '22222222-2222-4222-8222-222222222222';
const incompleteAgent = '55555555-5555-4555-8555-555555555555';
const sharedAction = '33333333-3333-4333-8333-333333333333';
const foreignAction = '44444444-4444-4444-8444-444444444444';
const files = { ai: 'ai.sqlite', actions: 'ai-actions.sqlite', queue: 'ai-response-queue.sqlite' };
const noRemote = () => assert.fail('O ensaio iniciou um provedor, conector ou executor de fila.');
const presentEnvelope = () => JSON.stringify({ iv: Buffer.alloc(12).toString('base64'), tag: Buffer.alloc(16).toString('base64'), data: 'YQ==' });

async function createLocalDefinitions(directory, workspaceId, peer) {
  const actions = createAiActions({ directory, workspaceId, transport: noRemote, nativeExecutor: noRemote, now: () => Date.parse(at(2)) });
  try {
    const create = name => actions.create({ name, url: 'https://example.com/actions-mig66', title: marker, headers: { Authorization: marker } });
    const primary = create('shared_action');
    const foreign = peer && create('foreign_action');
    edit(directory, files.actions, database => {
      const replace = database.prepare('UPDATE ai_actions SET id=? WHERE id=?');
      replace.run(sharedAction, primary.id);
      if (foreign) replace.run(foreignAction, foreign.id);
    });
  } finally { await actions.close(); }
  const ai = createAiPlatform({ directory, fetcher: noRemote, generate: noRemote, allowEnvironmentCredentials: false });
  try {
    const agent = ai.createAgent({ name: marker, enabled: !peer, isDefault: true, provider: 'openai', model: 'fixture_private_model',
      instructions: marker, training: { knowledge: marker }, actionIds: peer ? [sharedAction] : [sharedAction, foreignAction] });
    edit(directory, files.ai, database => {
      database.prepare('UPDATE agents SET id=?,created_at=?,updated_at=? WHERE id=?').run(sharedAgent, at(2), at(2), agent.id);
      if (peer) return;
      database.prepare('INSERT INTO agents VALUES (?,?,?,?,?)').run(incompleteAgent, marker, '{"enabled":true}', at(2), at(2));
      const credentials = database.prepare('INSERT INTO credentials(provider,encrypted) VALUES (?,?)');
      credentials.run('openai', presentEnvelope());
      credentials.run('claude', marker);
      credentials.run('gemini', presentEnvelope());
      database.prepare("INSERT INTO disabled_providers VALUES ('gemini')").run();
      const migration = database.prepare('INSERT INTO migrations VALUES (?,?)');
      migration.run('migrated-demo', sharedAgent);
      migration.run('removed-demo', removedAgent);
      database.prepare("INSERT INTO knowledge VALUES (?,?,?,'text/plain',1,'text',NULL,?,'[]',?)")
        .run(randomUUID(), sharedAgent, marker, marker, at(2));
    });
  } finally { ai.close(); }
  const workflow = createWorkflowEngine({ directory, getLead: noRemote, send: noRemote, now: () => Date.parse(at(3)) });
  const flows = [];
  try {
    for (const agentId of [sharedAgent, removedAgent]) {
      flows.push(workflow.create({ name: marker, enabled: true, trigger: { type: 'manual' },
        graph: { start: 'agent', nodes: [{ id: 'agent', type: 'ai', agentId }] } }));
    }
  } finally { workflow.close(); }
  return flows.map(({ id }) => id);
}

async function fixture(t) {
  const source = await legacyWorkflowFixture(t);
  const { directory, peerDirectory, peer, leads } = source;
  const flows = await createLocalDefinitions(directory, 'default', false);
  const peerFlows = await createLocalDefinitions(peerDirectory, peer, true);
  edit(directory, inboxFile, database => {
    const insert = database.prepare('INSERT OR REPLACE INTO auto_configs VALUES (?,?)');
    for (const key of ['migrated-demo', 'old-demo', 'removed-demo']) {
      insert.run(key, JSON.stringify({ ai: { provider: 'openai', instructions: marker } }));
    }
  });
  let clock = Date.parse(at(5));
  const queue = createAiResponseQueue({ directory, process: noRemote, onInterrupted: noRemote, now: () => clock++ });
  try {
    for (const [leadId, agentId] of [[leads.closed, sharedAgent], [leads.menu, sharedAgent], [leads.uncertain, removedAgent], [leads.ai, sharedAgent]]) {
      queue.enqueue({ leadId, agentId, account: 'demo', channelId: 'demo', delaySeconds: leadId === leads.closed ? 0 : 8, eventId: marker, body: marker });
    }
    queue.warning(leads.menu, 'demo', marker);
  } finally { queue.close(); }
  edit(directory, files.queue, database => {
    database.prepare("UPDATE ai_response_batches SET status='processing' WHERE lead_id=?").run(leads.menu);
    database.prepare("UPDATE ai_response_batches SET payload=json_set(payload,'$.result',?) WHERE lead_id=?").run(marker, leads.ai);
  });
  edit(directory, files.actions, database => {
    const insert = database.prepare('INSERT INTO ai_action_runs VALUES (?,?,?,?,?,?,?,?,?)');
    for (const state of ['processing', 'confirmation_required', 'cancelled', 'succeeded']) {
      insert.run(randomUUID(), sharedAction, marker, state, marker, state, marker, Date.parse(at(5)), Date.parse(at(5)));
    }
    database.prepare('INSERT INTO ai_action_confirmations VALUES (?,?,?,?)').run(marker, marker, Date.parse(at(6)), marker);
  });
  return { ...source, flows, peerFlows };
}

function flowOrdinal(directory, key) {
  return edit(directory, workflowsFile, database => database.prepare('SELECT id FROM workflows ORDER BY id COLLATE BINARY').all()
    .findIndex(row => row.id === key) + 1);
}

test('reconciles AI configuration, private actions, old mappings and paused jobs by workspace', async t => {
  const { directory, peerDirectory, peer, absent, unprovisioned, flows, peerFlows } = await fixture(t);
  const fetcher = t.mock.method(globalThis, 'fetch', noRemote);
  // Authenticated providers and actions have different recovery keys; this inventory needs neither.
  for (const path of [directory, peerDirectory]) for (const file of ['ai-vault.key', 'action-vault.key']) unlinkSync(join(path, file));
  const manifest = await inventoryLegacyCopy(directory);
  const report = await inventoryLegacyAi(directory, manifest);
  const [root] = report.workspaces, other = report.workspaces.find(row => row.workspaceId === peer);
  assert.ok(report.generationPaused && report.actionsPaused && report.workersPaused && report.effectsPaused);
  assert.deepEqual(root.providers.rows.map(row => row.state), ['protected_unverified', 'requires_review', 'disabled']);
  assert.deepEqual(other.providers.rows.map(row => row.state), ['unconfigured', 'unconfigured', 'unconfigured']);
  assert.deepEqual(root.agents.rows[0].actions.links, [
    { position: 1, actionOrdinal: 1, state: 'protected_unverified' }, { position: 2, state: 'missing' }
  ]);
  assert.equal(root.agents.rows[1].state, 'requires_review');
  assert.ok(root.agents.rows[1].codes.includes('agent_provider_invalid'));
  assert.equal(other.agents.rows[0].state, 'disabled');
  const status = (workspace, path, key) => workspace.workflow.rows.find(row => row.ordinal === flowOrdinal(path, key)).links[0];
  assert.deepEqual(status(root, directory, flows[0]), { nodeOrdinal: 1, state: 'recorded', agentOrdinal: 1 });
  assert.deepEqual(status(root, directory, flows[1]), { nodeOrdinal: 1, state: 'missing' });
  assert.deepEqual(status(other, peerDirectory, peerFlows[0]), { nodeOrdinal: 1, state: 'disabled', agentOrdinal: 1 });
  assert.deepEqual(root.legacy.rows.map(row => row.state), ['migration_recorded', 'legacy_only', 'requires_review']);
  assert.deepEqual(root.knowledge, { source: 'present', count: 1, unverified: 0 });
  assert.deepEqual(root.queue.rows.map(row => row.disposition), ['paused_pending', 'effect_uncertain', 'requires_review', 'effect_uncertain']);
  assert.deepEqual(root.queue.warnings, { source: 'present', count: 1 });
  assert.equal(other.queue.source, 'absent');
  const outcomes = Object.fromEntries(root.actionHistory.rows.map(row => [row.state, row.disposition]));
  assert.deepEqual(outcomes, { processing: 'effect_uncertain', confirmation_required: 'requires_review', cancelled: 'closed_unverified', succeeded: 'closed_unverified' });
  assert.equal(root.actionHistory.confirmations.count, 1);
  assert.equal(report.workspaces.find(row => row.workspaceId === absent).agents.source, 'absent');
  assert.equal(report.workspaces.find(row => row.workspaceId === unprovisioned).status, 'unprovisioned');
  for (const value of [marker, sharedAgent, removedAgent, incompleteAgent, sharedAction, foreignAction, directory,
    'fixture_private_model', 'example.com/actions-mig66', 'old-demo', ...flows, ...peerFlows]) assert.ok(!JSON.stringify(report).includes(value));
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  assert.deepEqual(await inventoryLegacyAi(directory, manifest), report);
  assert.equal(fetcher.mock.callCount(), 0);
});

test('holds malformed queues, incomplete schemas and changed manifests', async t => {
  const { directory, peerDirectory, peer, leads } = await fixture(t);
  const old = await inventoryLegacyCopy(directory);
  edit(directory, files.queue, database => {
    const update = database.prepare('UPDATE ai_response_batches SET payload=? WHERE lead_id=?');
    update.run('{"bodies":[],"eventIds":[],"bodies":null}', leads.closed);
    update.run('{', leads.uncertain);
    database.prepare("UPDATE ai_response_batches SET payload=json_set(payload,'$.account',?) WHERE lead_id=?").run(marker, leads.ai);
    database.prepare("UPDATE ai_response_batches SET status='pending', revision=2 WHERE lead_id=?").run(leads.menu);
  });
  edit(peerDirectory, files.ai, database => {
    database.exec('DROP TABLE disabled_providers');
    database.prepare("UPDATE agents SET config=json_set(config,'$.id',?) WHERE id=?").run(removedAgent, sharedAgent);
  });
  await assert.rejects(inventoryLegacyAi(directory, old), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const manifest = await inventoryLegacyCopy(directory);
  const report = await inventoryLegacyAi(directory, manifest);
  assert.ok(report.workspaces[0].queue.rows[0].codes.includes('queue_payload_unverified'));
  assert.ok(report.workspaces[0].queue.rows[1].codes.includes('queue_revision_history_unverified'));
  assert.ok(report.workspaces[0].queue.rows[2].codes.includes('queue_payload_unverified'));
  assert.ok(report.workspaces[0].queue.rows[3].codes.includes('queue_payload_unverified'));
  assert.equal(report.workspaces[0].queue.rows[0].disposition, 'requires_review');
  const other = report.workspaces.find(row => row.workspaceId === peer);
  assert.equal(other.providers.source, 'unrecorded');
  assert.ok(other.providers.rows.every(row => row.state === 'requires_review'));
  assert.ok(other.agents.rows[0].codes.includes('agent_row_coordinate_shadowed'));
});

test('holds raw NUL, unsafe media IDs and duplicate event IDs in queue payloads', async t => {
  const { directory, leads } = await fixture(t);
  edit(directory, files.queue, database => {
    const { payload } = database.prepare('SELECT payload FROM ai_response_batches WHERE lead_id=?').get(leads.closed);
    database.prepare('UPDATE ai_response_batches SET payload=? WHERE lead_id=?').run(`${payload}\0${marker}`, leads.closed);
    assert.equal(database.prepare('SELECT json_valid(payload) AS valid FROM ai_response_batches WHERE lead_id=?').get(leads.closed).valid, 1);
    database.prepare("UPDATE ai_response_batches SET payload=json_set(payload,'$.mediaIds',json('[9007199254740993]')) WHERE lead_id=?").run(leads.menu);
    database.prepare("UPDATE ai_response_batches SET payload=json_set(payload,'$.eventIds',json_array(?,?)) WHERE lead_id=?").run(marker, marker, leads.ai);
  });
  const report = await inventoryLegacyAi(directory, await inventoryLegacyCopy(directory));
  assert.equal(report.workspaces[0].queue.rows[0].disposition, 'requires_review');
  assert.ok(report.workspaces[0].queue.rows[0].codes.includes('queue_payload_unverified'));
  assert.ok(report.workspaces[0].queue.rows[1].codes.includes('queue_payload_unverified'));
  assert.ok(report.workspaces[0].queue.rows[3].codes.includes('queue_payload_unverified'));
  assert.ok(!JSON.stringify(report).includes(marker));
});
