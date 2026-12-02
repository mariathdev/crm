import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const ownerEmail = 'proprietaria-funil@example.test';
const contactEmail = 'contato-funil@example.test';
const marker = 'CONTEUDO_PRIVADO_FUNIL';
const loginPeer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const invalid = { code: 'LEGACY_PIPELINES_INVALID' };

function useSqlite(file, fn) {
  const db = new DatabaseSync(file);
  try { return fn(db); } finally { db.close(); }
}

function seedCurrent(file) {
  const crm = openCrm(file);
  try {
    const sales = crm.createPipeline({
      name: `${marker} vendas`, description: `${marker} descrição`, isDefault: true,
      stages: [
        { id: 'venda-entrada', name: `${marker} etapa` },
        { id: 'venda-ganha', name: 'Concluída', outcome: 'won' },
        { id: 'venda-perdida', name: 'Perdida', outcome: 'lost' }
      ]
    });
    const history = crm.createPipeline({ name: `${marker} antigo`, stages: [{ id: 'historico', name: 'Antiga' }] });
    const condition = { field: 'utm_campaign', operator: 'equals', value: `${marker} condição` };
    crm.saveRoutingRules([
      { id: 'anterior', name: `${marker} anterior`, pipelineId: sales.id, stageId: 'venda-entrada', conditions: [condition] }
    ]);
    const lead = crm.captureLead({ channel: 'email', address: contactEmail, traffic: { utm_campaign: condition.value } });
    const rules = crm.saveRoutingRules([
      { id: 'corrente', name: `${marker} regra`, pipelineId: sales.id, stageId: 'venda-entrada', conditions: [condition] },
      { id: 'arquivo', name: 'Regra antiga', pipelineId: history.id, stageId: 'historico', conditions: [condition] }
    ]);
    assert.equal(lead.pipeline_id, sales.id);
    assert.equal(lead.id, 1);
    assert.equal(rules[1].enabled, true);
    crm.archivePipeline(history.id);
    return { salesId: sales.id, historyId: history.id, orderedPipelineIds: crm.listPipelines({ includeArchived: true }).map(pipeline => pipeline.id) };
  } finally { crm.close(); }
}

function seedHistorical(file, emptyStages) {
  useSqlite(file, db => {
    db.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT NOT NULL,
        address TEXT NOT NULL, name TEXT NOT NULL, stage TEXT NOT NULL,
        handoff INTEGER NOT NULL DEFAULT 0, draft TEXT, UNIQUE(channel, address));
      CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, external_id TEXT NOT NULL,
        direction TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(lead_id, direction, external_id));
      CREATE TABLE pipeline_stages (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL);`);
    if (!emptyStages) {
      const stage = db.prepare('INSERT INTO pipeline_stages VALUES (?, ?, ?)');
      stage.run('ganho', `${marker} ganho`, 9);
      stage.run('novo', `${marker} aberto`, 3);
    }
    db.prepare('INSERT INTO leads(id, channel, address, name, stage) VALUES (?, ?, ?, ?, ?)')
      .run(1, 'email', contactEmail, marker, 'ganho');
  });
}

function fixture(t, { emptyStages = false } = {}) {
  const { directory } = temporaryDirectory(t, 'follow-crm-legacy-pipelines-');
  const auth = createAuth({ directory, ownerEmail });
  const original = join(directory, 'inbox.sqlite');
  const current = seedCurrent(original);
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email: ownerEmail, password: 'Senha sintética de funil!', token }, loginPeer);
    const request = { ...loginPeer, headers: { cookie: owner.cookies.map(value => value.split(';')[0]).join('; ') } };
    const second = auth.createWorkspace({ name: 'Empresa de esquema antigo' }, request).workspace.id;
    const pending = auth.createWorkspace({ name: 'Empresa sem caixa' }, request).workspace.id;
    const secondDirectory = auth.workspaceDirectory(second);
    mkdirSync(secondDirectory, { recursive: true });
    const historical = join(secondDirectory, 'inbox.sqlite');
    seedHistorical(historical, emptyStages);
    return { directory, original, historical, second, pending, ...current };
  } finally { auth.close(); }
}

function workspace(plan, id) {
  return plan.workspaces.find(item => item.workspaceId === id);
}

async function rejectProjection(directory, reason = invalid) {
  await assert.rejects(planLegacyPipelines(directory, await inventoryLegacyCopy(directory)), reason);
}

test('reconcilia funil padrão, ordem e estado por empresa, preservando o ID histórico de regra', async t => {
  const { directory, original, historical, second, pending, salesId, historyId, orderedPipelineIds } = fixture(t);
  const originalBefore = readFileSync(original);
  const historicalBefore = readFileSync(historical);
  const inventory = await inventoryLegacyCopy(directory);
  const plan = await planLegacyPipelines(directory, inventory);
  assert.deepEqual(await planLegacyPipelines(directory, inventory), plan);
  const inbox = await planLegacyInboxBatches(directory, inventory);
  assert.equal(inbox.manifestSha256, plan.manifestSha256);
  assert.notEqual(inbox.planSha256, plan.planSha256);

  const company = workspace(plan, 'default');
  assert.equal(company.defaultPipelineId, salesId);
  assert.equal(company.archivedLeadCount, '0');
  assert.deepEqual(company.pipelines.map(pipeline => pipeline.id), orderedPipelineIds);
  assert.deepEqual(company.sourceCounts, { pipelines: '3', pipeline_stages: '8', pipeline_routing_rules: '2', leads: '1' });
  assert.deepEqual(company.pipelines.find(pipeline => pipeline.id === historyId), { id: historyId, active: false, isDefault: false });
  assert.deepEqual(company.stages.filter(stage => stage.pipelineId === salesId), [
    { id: 'venda-entrada', pipelineId: salesId, position: 0, outcome: null },
    { id: 'venda-ganha', pipelineId: salesId, position: 1, outcome: 'won' },
    { id: 'venda-perdida', pipelineId: salesId, position: 2, outcome: 'lost' }
  ]);
  assert.deepEqual(company.rules, [
    { id: 'corrente', priority: 0, enabled: true, pipelineId: salesId, stageId: 'venda-entrada' },
    { id: 'arquivo', priority: 1, enabled: false, pipelineId: historyId, stageId: 'historico' }
  ]);
  assert.deepEqual(company.leadStages, [{
    leadId: '1', pipelineId: salesId, stageId: 'venda-entrada', outcome: 'open', pinned: false,
    routingState: 'attributed', routedRuleId: 'anterior'
  }]);

  const oldCompany = workspace(plan, second);
  assert.equal(oldCompany.defaultPipelineId, 'default');
  assert.deepEqual(oldCompany.sourceCounts, { pipelines: '0', pipeline_stages: '2', pipeline_routing_rules: '0', leads: '1' });
  assert.deepEqual(oldCompany.pipelines, [{ id: 'default', active: true, isDefault: true, synthesized: true }]);
  assert.deepEqual(oldCompany.stages, [
    { id: 'novo', pipelineId: 'default', position: 3, outcome: null },
    { id: 'ganho', pipelineId: 'default', position: 9, outcome: 'won' }
  ]);
  assert.deepEqual(oldCompany.leadStages, [{
    leadId: '1', pipelineId: 'default', stageId: 'ganho', outcome: 'won', pinned: false, routingState: 'legacy', routedRuleId: null
  }]);
  assert.deepEqual(workspace(plan, pending), { workspaceId: pending, status: 'unprovisioned' });
  for (const privateValue of [marker, ownerEmail, contactEmail]) assert.equal(JSON.stringify(plan).includes(privateValue), false);
  assert.deepEqual(readFileSync(historical), historicalBefore);
  assert.deepEqual(readFileSync(original), originalBefore);
});

test('reproduz as etapas iniciais do CRM quando a tabela histórica está vazia', async t => {
  const { directory, historical, second } = fixture(t, { emptyStages: true });
  const { directory: clone } = temporaryDirectory(t, 'follow-crm-pipeline-upgrade-');
  const upgraded = join(clone, 'inbox.sqlite');
  copyFileSync(historical, upgraded);
  const crm = openCrm(upgraded);
  try {
    const company = workspace(await planLegacyPipelines(directory, await inventoryLegacyCopy(directory)), second);
    assert.equal(company.sourceCounts.pipeline_stages, '0');
    assert.deepEqual(company.stages, crm.getPipeline('default').stageDetails.map(({ id, position, outcome }) => ({
      id, pipelineId: 'default', position, outcome, synthesized: true
    })));
  } finally { crm.close(); }
});

test('preserva resultado e proteção contra redistribuição mesmo em etapa aberta', async t => {
  const { directory, original } = fixture(t);
  const crm = openCrm(original);
  try {
    const stages = crm.getPipeline('default').stageDetails;
    crm.savePipeline(stages.map(stage => stage.id === 'ganho' ? { ...stage, outcome: null } : stage));
    const lead = crm.captureLead({ channel: 'email', address: 'explicitamente-fixado@example.test', pipelineId: 'default' });
    crm.setOutcome(lead.id, { outcome: 'lost', reason: marker });
  } finally { crm.close(); }
  const company = workspace(await planLegacyPipelines(directory, await inventoryLegacyCopy(directory)), 'default');
  assert.equal(company.stages.find(stage => stage.id === 'ganho').outcome, null);
  const lead = company.leadStages[1];
  assert.equal(lead.leadId, '2');
  assert.equal(lead.stageId, 'novo');
  assert.equal(lead.outcome, 'lost');
  assert.equal(lead.pinned, true);
  assert.equal(lead.routingState, 'pending');
  assert.equal(JSON.stringify(lead).includes(marker), false);
});

test('recusa a etapa de outra empresa e etapa de outro funil na mesma empresa', async t => {
  const { directory, original, historical } = fixture(t);
  useSqlite(historical, db => db.prepare('UPDATE leads SET stage = ?').run('venda-entrada'));
  await rejectProjection(directory);
  useSqlite(historical, db => db.prepare('UPDATE leads SET stage = ?').run('ganho'));
  useSqlite(original, db => db.prepare('UPDATE leads SET stage = ?').run('novo'));
  await rejectProjection(directory);
});

test('sinaliza e preserva um lead que ficou em um funil arquivado', async t => {
  const { directory, original, salesId } = fixture(t);
  useSqlite(original, db => {
    db.exec("UPDATE pipelines SET is_default = 0; UPDATE pipelines SET is_default = 1 WHERE id = 'default'");
    db.prepare('UPDATE pipeline_routing_rules SET enabled = 0 WHERE pipeline_id = ?').run(salesId);
    db.prepare('UPDATE pipelines SET active = 0 WHERE id = ?').run(salesId);
  });
  const company = workspace(await planLegacyPipelines(directory, await inventoryLegacyCopy(directory)), 'default');
  assert.equal(company.archivedLeadCount, '1');
  assert.equal(company.leadStages[0].pipelineId, salesId);
  assert.equal(company.leadStages[0].stageId, 'venda-entrada');
});

test('recusa destino inexistente, regra ativa em funil arquivado e condição inválida sem expor valores', async t => {
  const { directory, original } = fixture(t);
  useSqlite(original, db => db.exec("UPDATE pipeline_routing_rules SET stage_id = 'ausente' WHERE id = 'corrente'"));
  await rejectProjection(directory);
  useSqlite(original, db => db.exec(`UPDATE pipeline_routing_rules SET stage_id = 'venda-entrada' WHERE id = 'corrente';
    UPDATE pipeline_routing_rules SET enabled = 1 WHERE id = 'arquivo';`));
  await rejectProjection(directory);
  useSqlite(original, db => {
    db.exec("UPDATE pipeline_routing_rules SET enabled = 0 WHERE id = 'arquivo'");
    db.prepare("UPDATE pipeline_routing_rules SET conditions = ? WHERE id = 'corrente'").run(marker);
  });
  await rejectProjection(directory, error => error.code === invalid.code && !error.stack.includes(marker) && !error.cause);
});

test('recusa duplicação de ID, padrão inativo e objeto que toma o nome de tabela histórica', async t => {
  const { directory, original, historical } = fixture(t);
  useSqlite(original, db => db.exec('UPDATE pipelines SET active = 0 WHERE is_default = 1'));
  await rejectProjection(directory);
  useSqlite(original, db => db.exec('UPDATE pipelines SET active = 1 WHERE is_default = 1'));
  useSqlite(historical, db => db.exec("CREATE VIEW pipelines AS SELECT 'default' AS id"));
  await rejectProjection(directory);
  useSqlite(historical, db => db.exec(`DROP VIEW pipelines;
    ALTER TABLE pipeline_stages RENAME TO old_stages;
    CREATE TABLE pipeline_stages AS SELECT * FROM old_stages;
    INSERT INTO pipeline_stages SELECT * FROM old_stages WHERE id = 'novo';`));
  await rejectProjection(directory);
});

test('recusa duas etapas na mesma posição do funil', async t => {
  const { directory, original } = fixture(t);
  useSqlite(original, db => db.prepare('UPDATE pipeline_stages SET position = ? WHERE id = ?').run(0, 'venda-ganha'));
  await rejectProjection(directory, { ...invalid, message: 'A cópia tem duas etapas na mesma posição do funil.' });
});

test('recusa alteração de conteúdo com a mesma contagem ou manifesto adulterado', async t => {
  const { directory, original } = fixture(t);
  const inventory = await inventoryLegacyCopy(directory);
  const changed = structuredClone(inventory);
  changed.workspaces[0].databases[0].tables.find(table => table.name === 'pipelines').rows = '4';
  const mismatch = { code: 'LEGACY_INVENTORY_MISMATCH' };
  await assert.rejects(planLegacyPipelines(directory, changed), mismatch);
  useSqlite(original, db => db.prepare('UPDATE pipelines SET description = ?').run(`${marker} novo`));
  await assert.rejects(planLegacyPipelines(directory, inventory), mismatch);
});
