import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { choosePipeline } from '../../src/pipelines/routing.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines, readLegacyPipelineRouting } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { createPipelineRulesRepository, importLegacyPipelineRules, readArchivedPipelineRules } from '../../src/db/pipelines/rules.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG13_PRIVADO';
const rulesMismatch = { code: 'IMPORT_PIPELINE_RULES_MISMATCH' };
const catalogMismatch = { code: 'IMPORT_PIPELINE_CATALOG_MISMATCH' };
const sharedId = `${marker}_ID`;
const specific = part => ({ channel: 'email', utm_campaign: `${marker}_${part}_ALVO` });
const routes = [specific('PRINCIPAL'), specific('SECUNDARIA'), { channel: 'email' }, { channel: 'whatsapp' }];

function buildRoutes(file, part, archive) {
  const crm = openCrm(file);
  try {
    const sales = crm.createPipeline({ name: `${marker}_${part}_FUNIL`, stages: [{ id: 'vendas', name: 'Vendas' }] });
    const rules = [
      { id: sharedId, name: `${marker}_${part}_NOME`, pipelineId: sales.id, stageId: 'vendas', conditions: [
        { field: 'utm_campaign', operator: 'equals', caseSensitive: true, value: specific(part).utm_campaign },
        { field: 'channel', operator: 'equals', value: 'email' }
      ] },
      { id: 'email', name: 'E-mail geral', pipelineId: 'default', stageId: 'proposta', conditions: [
        { field: 'channel', operator: 'equals', value: 'email' }
      ] }
    ];
    if (archive) {
      const history = crm.createPipeline({ name: 'Histórico', stages: [{ id: 'antiga', name: 'Etapa antiga' }] });
      rules.push({ id: 'archived', name: 'Destino antigo', pipelineId: history.id, stageId: 'antiga',
        conditions: [{ field: 'channel', operator: 'equals', value: 'whatsapp' }] });
      crm.saveRoutingRules(rules);
      crm.archivePipeline(history.id);
    } else crm.saveRoutingRules(rules);
    return routes.map(input => crm.previewRouting(input));
  } finally { crm.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-pipeline-rules-');
  const email = 'mig13-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  const positions = [];
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email, password: 'Senha sintética MIG-13 roteamento', token }, peer);
    const request = { ...peer, headers: { cookie: owner.cookies.map(value => value.split(';')[0]).join('; ') } };
    positions.push({ workspaceId: 'default', expected: buildRoutes(join(directory, 'inbox.sqlite'), 'PRINCIPAL', true) });
    const { id: secondary } = auth.createWorkspace({ name: 'Segunda empresa de ensaio' }, request).workspace;
    const { id: empty } = auth.createWorkspace({ name: 'Empresa sem regras' }, request).workspace;
    for (const workspaceId of [secondary, empty]) mkdirSync(auth.workspaceDirectory(workspaceId), { recursive: true });
    const secondaryFile = join(auth.workspaceDirectory(secondary), 'inbox.sqlite');
    buildRoutes(secondaryFile, 'SECUNDARIA', false);
    const legacy = new DatabaseSync(secondaryFile);
    try { legacy.exec('UPDATE pipeline_routing_rules SET priority = 5'); } finally { legacy.close(); }
    const current = openCrm(secondaryFile);
    try { positions.push({ workspaceId: secondary, expected: routes.map(input => current.previewRouting(input)) }); }
    finally { current.close(); }
    const old = new DatabaseSync(join(auth.workspaceDirectory(empty), 'inbox.sqlite'));
    try { old.exec('CREATE TABLE leads (id INTEGER PRIMARY KEY, stage TEXT NOT NULL); CREATE TABLE messages (id INTEGER PRIMARY KEY)'); }
    finally { old.close(); }
    positions.push({ workspaceId: empty });
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const { planSha256 } = await planLegacyPipelines(directory, inventory);
  return { directory, inventory, planSha256, positions: positions.map(item => ({ ...item, planSha256 })) };
}

function fixtureKeys() {
  const keys = new Map();
  const keyId = 'routing-fixture-key';
  return {
    rulesUnavailable: false,
    async getActiveKey(ref) { return { id: keyId, key: await this.getKey({ ...ref, keyId }) }; },
    async getKey({ workspaceId, purpose, keyId: requested }) {
      if (requested !== keyId || (purpose === 'pipeline-rule' && this.rulesUnavailable)) return null;
      const scope = `${workspaceId}/${purpose}`;
      if (!keys.has(scope)) keys.set(scope, randomBytes(32));
      return keys.get(scope);
    }
  };
}

function withQueries(pool, hook) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: error => client.release(error),
      async query(sql, params) { return hook(sql, await client.query(sql, params)); }
    };
  } };
}

function choose(catalog, rules) {
  const expected = catalog.pipelines.find(pipeline => pipeline.isDefault).id;
  const view = catalog.pipelines.map(pipeline => ({ ...pipeline,
    stages: catalog.stages.filter(stage => stage.pipelineId === pipeline.id).map(({ id, name }) => [id, name]) }));
  return routes.map(input => choosePipeline(rules, input, view, expected));
}

test('o plano seleciona condições de uma empresa e preserva prioridades e desempate do SQLite', async t => {
  const { directory, inventory, positions } = await fixture(t);
  for (const chosen of positions.slice(0, 2)) {
    const { rules, catalog } = await readLegacyPipelineRouting(directory, inventory, chosen);
    assert.equal(rules[0].id, sharedId);
    assert.deepEqual(choose(catalog, rules), chosen.expected);
    if (chosen.workspaceId !== 'default') assert.deepEqual(rules.map(rule => rule.priority), [5, 5]);
  }
  assert.deepEqual((await readLegacyPipelineRouting(directory, inventory, positions[2])).rules, []);
  const invalid = { ...positions[0], planSha256: 'a'.repeat(64) };
  await assert.rejects(importLegacyPipelineRules({ applyRulesImport() { assert.fail('Plano inválido.'); } }, directory, inventory, invalid),
    { code: 'LEGACY_PIPELINES_INVALID' });
});

test('importa e restaura regras cifradas com destinos no mesmo catálogo e manifesto', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 3, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_pipeline_rules_fixture');
  const restorePool = connect('crm_pipeline_rules_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restorePool.end()]); });
  const { directory, inventory, planSha256, positions } = await fixture(t);
  const [first, second, empty] = positions;
  const keys = fixtureKeys();
  const catalog = (target = pool) => createPipelineCatalogRepository({ pool: target, keyProvider: keys });
  const rules = (target = pool) => createPipelineRulesRepository({ pool: target, keyProvider: keys });
  async function readArchive(workspaceId, target = pool, transactionPool = target) {
    const baseline = await catalog(target).readOperationalCatalog(workspaceId);
    return withWorkspaceTransaction(transactionPool, workspaceId,
      tx => readArchivedPipelineRules(tx, keys, workspaceId, baseline), { readOnlySnapshot: true });
  }
  const load = (position = first, target = pool) => importLegacyPipelineRules(rules(target), directory, inventory, position);
  const checkpoints = new Map();

  await t.test('exige catálogo e chave habilitados e reverte regras e checkpoint após interrupção', async () => {
    await assert.rejects(load(), catalogMismatch);
    for (const position of positions) await importLegacyPipelineCatalog(catalog(), directory, inventory, position);
    keys.rulesUnavailable = true;
    const noWrites = withQueries(pool, (sql, result) => {
      if (sql.includes('INSERT INTO')) assert.fail('Tentativa de escrita sem chave.');
      return result;
    });
    try { await assert.rejects(load(first, noWrites), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keys.rulesUnavailable = false; }
    const interrupted = withQueries(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.pipeline_routing_rules')) throw new Error('Interrupção sintética após regras.');
      return result;
    });
    await assert.rejects(load(first, interrupted), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, first.workspaceId, tx => tx.query(`
      SELECT (SELECT count(*)::int FROM crm.pipeline_routing_rules) AS rules,
             (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'regras-funil') AS batches`));
    assert.deepEqual(rows, [{ rules: 0, batches: 0 }]);
    await assert.rejects(rules().readRules(empty.workspaceId, planSha256), rulesMismatch);
    assert.equal(await readArchive(empty.workspaceId), null);
  });

  await t.test('preserva roteamento, escopo, regra desativada e checkpoint de empresa sem regras', async () => {
    const responses = await Promise.all([load(), load()]);
    assert.deepEqual(responses.map(checkpoint => checkpoint.replayed).sort(), [false, true]);
    checkpoints.set(first.workspaceId, responses[0]);
    checkpoints.set(second.workspaceId, await load(second));
    checkpoints.set(empty.workspaceId, await load(empty));
    assert.equal(checkpoints.get(empty.workspaceId).expectedCount, 0);
    assert.equal((await load(empty)).replayed, true);
    for (const position of positions.slice(0, 2)) {
      const { workspaceId } = position;
      const persisted = await rules().readRules(workspaceId, planSha256);
      assert.deepEqual(choose(await catalog().readCatalog(workspaceId), persisted), position.expected);
      const source = await readLegacyPipelineRouting(directory, inventory, position);
      assert.deepEqual(persisted, source.rules);
      assert.deepEqual(await readArchive(workspaceId), source.rules);
    }
    assert.equal((await rules().readRules(first.workspaceId, planSha256)).find(rule => rule.id === 'archived').enabled, false);
    assert.deepEqual(await rules().readRules(empty.workspaceId, planSha256), []);
    assert.deepEqual(await readArchive(empty.workspaceId), []);
  });

  await t.test('recusa referências a outra empresa, funil ou manifesto e identifica divergência no destino', async () => {
    const { workspaceId } = first;
    const batchId = checkpoints.get(workspaceId).batchId;
    const { rows: [anchor] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
      SELECT catalog_batch_id, pipeline_id, stage_id FROM crm.pipeline_routing_rules WHERE id = 1`));
    const insert = (tx, target, { batch = batchId, digest = planSha256, pipeline = anchor.pipeline_id } = {}) => tx.query(`
      INSERT INTO crm.pipeline_routing_rules (workspace_id, id, batch_id, catalog_batch_id, manifest_sha256,
        pipeline_id, stage_id, priority, enabled, envelope_version, key_id, nonce, tag, ciphertext)
      VALUES ($1, 99, $2, $3, $4, $5, $6, 99, true, 1, 'envelope-sintetico',
        decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'), decode('00', 'hex'))
    `, [target, batch, anchor.catalog_batch_id, Buffer.from(digest, 'hex'), pipeline, anchor.stage_id]);
    await assert.rejects(withWorkspaceTransaction(pool, second.workspaceId, tx => insert(tx, workspaceId)), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, workspaceId, tx => insert(tx, workspaceId, { pipeline: 1 })), { code: '23503' });
    const alternate = { batchId: randomUUID(), batchNumber: 1, domain: 'regras-funil', transformVersion: 1,
      manifestSha256: 'f'.repeat(64), expectedCount: 1 };
    await assert.rejects(applyImportBatch(pool, workspaceId, alternate, tx =>
      insert(tx, workspaceId, { batch: alternate.batchId, digest: alternate.manifestSha256 })),
    { code: '23503', constraint: 'pipeline_rules_catalog_manifest_fk' });
    const modified = await readLegacyPipelineRouting(directory, inventory, first);
    modified.rules[0].conditions[0].value += '_mudou';
    await assert.rejects(rules().applyRulesImport(workspaceId, planSha256, modified), rulesMismatch);
    assert.equal((await load()).replayed, true);
    const torn = withQueries(pool, (sql, result) => sql.includes('FROM crm.pipeline_routing_rules')
      ? { ...result, rows: result.rows.slice(1) } : result);
    await assert.rejects(readArchive(workspaceId, pool, torn), rulesMismatch);
  });

  await t.test('restaura o catálogo e as regras e reexecuta a comparação com a custódia autorizada', async () => {
    const listener = await restorePool.connect();
    try {
      await listener.query('LISTEN crm_test_pipeline_rules_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: regras de funil prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const position of positions) {
      const { workspaceId } = position;
      const persisted = await rules(restorePool).readRules(workspaceId, planSha256);
      assert.deepEqual(persisted, await rules().readRules(workspaceId, planSha256));
      assert.deepEqual(await readArchive(workspaceId, restorePool), persisted);
      if (position.expected) assert.deepEqual(choose(await catalog(restorePool).readCatalog(workspaceId), persisted), position.expected);
      assert.deepEqual(await load(position, restorePool), { ...checkpoints.get(workspaceId), replayed: true });
    }
  });
});
