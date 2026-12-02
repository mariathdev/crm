import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines, readLegacyPipelineCatalog } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption, withBatchRecordEncryption } from '../../src/db/core/record-encryption.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const caller = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const marker = 'MIG12_PRIVADO';
const mismatch = { code: 'IMPORT_PIPELINE_CATALOG_MISMATCH' };

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-pipeline-catalog-');
  const ownerEmail = 'mig12-owner@example.test';
  const auth = createAuth({ directory, ownerEmail });
  let secondaryId;
  let pendingId;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email: ownerEmail, password: 'Senha sintética MIG-12 catálogo', token }, caller);
    const request = { ...caller, headers: { cookie: owner.cookies.map(value => value.split(';')[0]).join('; ') } };
    secondaryId = auth.createWorkspace({ name: 'Empresa histórica de ensaio' }, request).workspace.id;
    pendingId = auth.createWorkspace({ name: 'Empresa sem runtime' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(secondaryId), { recursive: true });
    const old = new DatabaseSync(join(auth.workspaceDirectory(secondaryId), 'inbox.sqlite'));
    try {
      old.exec('CREATE TABLE leads (id INTEGER PRIMARY KEY, stage TEXT NOT NULL); CREATE TABLE messages (id INTEGER PRIMARY KEY)');
    } finally { old.close(); }
  } finally { auth.close(); }
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let pipelineId;
  const privateStageId = `${marker}_ID_ETAPA`;
  try {
    crm.updatePipeline('default', { name: `${marker}_FUNIL`, description: `${marker}_DESCRICAO` });
    crm.savePipeline(crm.getPipeline('default').stageDetails.map(stage => stage.id === 'novo' ? { ...stage, name: `${marker}_ETAPA` } : stage));
    pipelineId = crm.createPipeline({
      name: `${marker}_ARQUIVADO`, color: '#123456', stages: [{ id: privateStageId, name: 'Encerrada', outcome: 'lost' }]
    }).id;
    crm.archivePipeline(pipelineId);
  } finally { crm.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const { planSha256 } = await planLegacyPipelines(directory, inventory);
  const primary = { workspaceId: 'default', planSha256 };
  const secondary = { workspaceId: secondaryId, planSha256 };
  return { directory, inventory, primary, secondary, pendingId, pipelineId, privateStageId };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'pipeline-fixture-version';
  const versions = [];
  const active = [];
  function find({ workspaceId, purpose }) {
    const scope = `${workspaceId}/${purpose}`;
    if (!keys.has(scope)) keys.set(scope, randomBytes(32));
    return keys.get(scope);
  }
  return {
    active, versions, unreadable: false,
    async getActiveKey(scope) { active.push(scope.purpose); return { id, key: find(scope) }; },
    async getKey(scope) {
      versions.push(scope.purpose);
      return !this.unreadable && scope.keyId === id ? find(scope) : null;
    }
  };
}

function intercept(pool, observe) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: error => client.release(error),
      async query(sql, parameters) { return observe(sql, await client.query(sql, parameters)); }
    };
  } };
}

test('seleciona o catálogo de uma só empresa no manifesto aceito e preserva valores históricos', async t => {
  const { directory, inventory, primary, secondary, pendingId, pipelineId, privateStageId } = await fixture(t);
  const current = await readLegacyPipelineCatalog(directory, inventory, primary);
  const historic = await readLegacyPipelineCatalog(directory, inventory, secondary);
  assert.equal(current.pipelines[0].name, `${marker}_FUNIL`);
  assert.equal(current.pipelines[1].id, pipelineId);
  assert.equal(current.pipelines[1].active, false);
  assert.equal(current.stages.find(stage => stage.id === privateStageId).outcome, 'lost');
  assert.deepEqual(historic.pipelines, [{
    id: 'default', active: true, isDefault: true, synthesized: true,
    name: 'Funil principal', description: '', color: '#2463F4', createdAt: null, updatedAt: null
  }]);
  assert.equal(historic.stages.find(stage => stage.id === 'ganho').outcome, 'won');
  assert.equal(JSON.stringify(historic).includes(marker), false);
  assert.deepEqual(await readLegacyPipelineCatalog(directory, inventory, secondary), historic);
  const forbidden = { applyCatalogImport() { assert.fail('Seleção divergente não pode alcançar o destino.'); } };
  for (const chosen of [{ ...primary, planSha256: '1'.repeat(64) }, { ...primary, workspaceId: pendingId }]) {
    await assert.rejects(importLegacyPipelineCatalog(forbidden, directory, inventory, chosen), { code: 'LEGACY_PIPELINES_INVALID' });
  }
});

test('a cifra do lote falha fechada após o término e não recupera chaves de uma busca pendente', async () => {
  const scope = { workspaceId: 'default', purpose: 'pipeline-catalog', recordId: '1' };
  const keys = fixtureKeys();
  const data = { name: `${marker}_ESCOPO` };
  let envelope;
  const retained = await withBatchRecordEncryption(keys, async encryption => {
    envelope = await encryption.seal(scope, data);
    assert.deepEqual(await encryption.open(scope, envelope), data);
    return encryption;
  });
  await assert.rejects(retained.seal(scope, data), { code: 'RECORD_KEY_UNAVAILABLE' });
  await assert.rejects(retained.open(scope, envelope), { code: 'RECORD_KEY_UNAVAILABLE' });
  assert.deepEqual(await createRecordEncryption(keys).open(scope, envelope), data);

  const started = Promise.withResolvers();
  const pendingKey = Promise.withResolvers();
  const blockedKeys = { ...keys, getActiveKey() { started.resolve(); return pendingKey.promise; } };
  let pending;
  let failedScope;
  await assert.rejects(withBatchRecordEncryption(blockedKeys, async encryption => {
    failedScope = encryption;
    pending = assert.rejects(encryption.seal(scope, data), { code: 'RECORD_KEY_UNAVAILABLE' });
    await started.promise;
    throw new Error('Lote sintético interrompido.');
  }), /Lote sintético interrompido/);
  pendingKey.resolve(await keys.getActiveKey(scope));
  await pending;
  await assert.rejects(failedScope.open(scope, envelope), { code: 'RECORD_KEY_UNAVAILABLE' });
});

test('carrega, reaplica e restaura o catálogo cifrado em duas empresas', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connection = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 3, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connection('crm_pipeline_import_fixture');
  const restorePool = connection('crm_pipeline_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restorePool.end()]); });
  const { directory, inventory, primary, secondary, privateStageId } = await fixture(t);
  const keys = fixtureKeys();
  const repository = (target = pool, keyProvider = keys) => createPipelineCatalogRepository({ pool: target, keyProvider });
  const load = (chosen = primary, port = repository()) => importLegacyPipelineCatalog(port, directory, inventory, chosen);
  const count = workspace => withWorkspaceTransaction(pool, workspace, async tx => (await tx.query(`
    SELECT (SELECT count(*)::integer FROM crm.pipeline_catalog) AS pipelines,
      (SELECT count(*)::integer FROM crm.pipeline_catalog_stages) AS stages,
      (SELECT count(*)::integer FROM crm.import_batches WHERE domain = 'catalogo-funis') AS checkpoints
  `)).rows[0]);

  await t.test('exige a chave de leitura antes de conectar e reverte a escrita das etapas com o checkpoint', async () => {
    const noConnection = { connect() { assert.fail('Falha da custódia precisa impedir a conexão.'); } };
    keys.unreadable = true;
    try { await assert.rejects(load(primary, repository(noConnection)), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keys.unreadable = false; }
    const rollback = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.pipeline_catalog_stages')) throw new Error('Falha sintética após gravar etapas.');
      return result;
    });
    await assert.rejects(load(primary, repository(rollback)), /Falha sintética/);
    assert.deepEqual(await count('default'), { pipelines: 0, stages: 0, checkpoints: 0 });
  });

  let imported;
  let historic;
  await t.test('retoma de forma concorrente, conserva catálogo de origem e mantém chaves por finalidade', async () => {
    const oldActiveCount = keys.active.length;
    const responses = await Promise.all([load(), load()]);
    assert.equal(keys.active.length - oldActiveCount, 4);
    assert.deepEqual(new Set(keys.active), new Set(['pipeline-catalog', 'pipeline-stage']));
    assert.deepEqual(responses.map(result => result.replayed).sort(), [false, true]);
    [imported] = responses;
    assert.equal(imported.expectedCount, 7);
    assert.equal(imported.manifestSha256, primary.planSha256);
    historic = await load(secondary);
    assert.equal(historic.expectedCount, 5);
    assert.notEqual(historic.batchId, imported.batchId);
    assert.deepEqual(await count('default'), { pipelines: 2, stages: 5, checkpoints: 1 });
    assert.deepEqual(await count(secondary.workspaceId), { pipelines: 1, stages: 4, checkpoints: 1 });
    const current = await repository().readCatalog('default', imported.batchId);
    const old = await repository().readCatalog(secondary.workspaceId, historic.batchId);
    assert.equal(current.stages.some(stage => stage.id === privateStageId), true);
    assert.equal(current.pipelines[1].active, false);
    assert.equal(old.pipelines[0].createdAt, null);
    assert.equal(old.stages.find(stage => stage.id === 'ganho').synthesized, true);
    assert.equal(JSON.stringify(old).includes(marker), false);
  });

  await t.test('políticas e chaves compostas recusam escopo cruzado, e metadados e conteúdo divergentes são detectados', async () => {
    const { workspaceId } = secondary;
    const insert = (scope, target, parent, batch) => withWorkspaceTransaction(pool, scope, tx => tx.query(`
      INSERT INTO crm.pipeline_catalog_stages (workspace_id, id, pipeline_id, batch_id, position,
        envelope_version, key_id, nonce, tag, ciphertext)
      VALUES ($1, 99, $2, $3, 99, 1, 'referencia-sintetica', decode(repeat('00', 12), 'hex'),
        decode(repeat('00', 16), 'hex'), decode('00', 'hex'))
    `, [target, parent, batch]));
    await assert.rejects(insert(workspaceId, 'default', 2, imported.batchId), { code: '42501' });
    await assert.rejects(insert(workspaceId, workspaceId, 2, historic.batchId), { code: '23503' });
    await assert.rejects(insert(workspaceId, workspaceId, 1, imported.batchId), { code: '23503' });
    const wrongFlag = intercept(pool, (sql, result) => {
      if (sql.includes('UNION ALL') && result.rows.length) result.rows[1].active = true;
      return result;
    });
    await assert.rejects(repository(wrongFlag).readCatalog('default', imported.batchId), { code: 'RECORD_ENVELOPE_INVALID' });
    const savedCatalog = await repository().readCatalog('default', imported.batchId);
    const changedOrdinal = intercept(pool, async (sql, result) => {
      if (sql.includes('UNION ALL') && result.rows.length) {
        const row = result.rows.at(-1);
        row.rowId += 10;
        const { batchId, rowId, pipelineRowId, position, outcome, active, isDefault } = row;
        const context = { workspaceId: 'default', purpose: 'pipeline-stage',
          recordId: JSON.stringify([batchId, rowId, pipelineRowId, position, outcome, active, isDefault]) };
        const { nonce, tag, ciphertext } = await createRecordEncryption(keys).seal(context, savedCatalog.stages.at(-1));
        Object.assign(row, { nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
      }
      return result;
    });
    assert.deepEqual(await repository(changedOrdinal).readCatalog('default', imported.batchId), savedCatalog);
    await assert.rejects(load(primary, repository(changedOrdinal)), mismatch);
    const changed = await readLegacyPipelineCatalog(directory, inventory, primary);
    changed.pipelines[0].description += ' descrição divergente';
    await assert.rejects(repository().applyCatalogImport('default', primary.planSha256, changed), mismatch);
    assert.equal((await load()).replayed, true);
  });

  await t.test('restaura o backup cifrado e verifica conteúdo e checkpoints com a custódia autorizada', async () => {
    const listener = await restorePool.connect();
    try {
      await listener.query('LISTEN crm_test_pipeline_restore_complete');
      const restored = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: catálogo de funis pronto para exportação.');
      await restored;
    } finally { listener.release(); }
    for (const [selection, checkpoint] of [[primary, imported], [secondary, historic]]) {
      const { workspaceId } = selection;
      assert.deepEqual(await repository(restorePool).readCatalog(workspaceId, checkpoint.batchId),
        await repository().readCatalog(workspaceId, checkpoint.batchId));
      const result = await load(selection, repository(restorePool));
      assert.equal(result.replayed, true);
      assert.equal(result.recordedAt, checkpoint.recordedAt);
    }
  });
});
