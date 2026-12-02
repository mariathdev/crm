import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import pg from 'pg';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';

const pgPassword = process.env.CRM_TEST_PG_PASSWORD;
const workspaceA = 'f87df68a-1b99-4cd2-942a-a7ed2e9effe7';
const workspaceB = 'aa518e97-d7cf-44b3-81a7-7285a016326f';
const marker = 'MIG02_CONTEUDO_SINTETICO_';

function fixturePool(applicationName) {
  assert.match(pgPassword, /^[a-f0-9]{64}$/);
  return new pg.Pool({
    host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password: pgPassword,
    application_name: applicationName, max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
}

const sha256 = value => createHash('sha256').update(value).digest('hex');

function fixtureBatch(overrides = {}) {
  return {
    batchId: randomUUID(), domain: 'atendimento', batchNumber: 1, transformVersion: 1,
    manifestSha256: sha256('manifesto sintético de MIG-02'), expectedCount: 1, ...overrides
  };
}

async function writeRecords(tx, workspaceId, batchId, count) {
  const ids = Array.from({ length: count }, (_, index) => `${marker}${batchId}_${index}`);
  const { rowCount } = await tx.query(`
    INSERT INTO crm.workspace_records (workspace_id, record_id)
    SELECT $1, id FROM pg_catalog.unnest($2::text[]) AS id
  `, [workspaceId, ids]);
  return rowCount;
}

async function runFixtureProcess() {
  const [input] = await once(process, 'message');
  const pool = fixturePool(input.applicationName);
  try {
    let callbackRan = false;
    const checkpoint = await applyImportBatch(pool, input.workspaceId, input.batch, async tx => {
      callbackRan = true;
      const count = await writeRecords(tx, input.workspaceId, input.batch.batchId, input.batch.expectedCount);
      if (input.pause) {
        process.send({ stage: 'written' });
        await once(process, 'message');
      }
      return count;
    });
    await new Promise(resolve => process.send({ stage: 'completed', checkpoint, callbackRan }, resolve));
  } finally {
    await pool.end();
    process.disconnect();
  }
}

function batchProcess(t, workspaceId, batch, pause = false) {
  const applicationName = `crm-import-fixture-${randomUUID()}`;
  const child = fork(fileURLToPath(import.meta.url), ['--fixture-import-process'], {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc']
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const waitFor = stage => Promise.race([
    new Promise(resolve => child.on('message', message => {
      if (message.stage === stage) resolve(message);
    })),
    exited.then(() => null)
  ]);
  const written = waitFor('written');
  const completed = waitFor('completed');
  child.send({ applicationName, workspaceId, batch, pause });
  return { child, applicationName, written, completed, exited };
}

async function waitUntilLocked(pool, applicationName) {
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    const { rows: [{ blocked }] } = await pool.query(`
      SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity
        WHERE application_name = $1 AND wait_event_type = 'Lock') AS blocked
    `, [applicationName]);
    if (blocked) return;
    await delay(20);
  }
  assert.fail('O segundo processo deveria aguardar a confirmação do mesmo lote.');
}

async function batchCounts(pool, workspaceId, batchId) {
  return withWorkspaceTransaction(pool, workspaceId, async tx => {
    const { rows: [checkpoint] } = await tx.query(`
      SELECT record_count FROM crm.import_batches WHERE workspace_id = $1 AND batch_id = $2
    `, [workspaceId, batchId]);
    const { rows: [records] } = await tx.query(`
      SELECT count(*)::integer AS count FROM crm.workspace_records
      WHERE workspace_id = $1 AND pg_catalog.starts_with(record_id, $2)
    `, [workspaceId, marker + batchId + '_']);
    return { checkpoint: checkpoint?.record_count, records: records.count };
  });
}

if (process.argv.includes('--fixture-import-process')) {
  await runFixtureProcess();
} else {
  test('valida metadados do lote antes de acessar o banco', async () => {
    const pool = { connect() { assert.fail('Metadados inválidos não devem obter conexão.'); } };
    for (const overrides of [
      { batchId: 'sem identificação' }, { domain: 'dados reservados' }, { batchNumber: 0 },
      { transformVersion: 2147483648 }, { manifestSha256: '00' }, { expectedCount: -1 }, { expectedCount: '1' }
    ]) {
      await assert.rejects(applyImportBatch(pool, workspaceA, fixtureBatch(overrides), () => 1), TypeError);
    }
    await assert.rejects(applyImportBatch(pool, workspaceA, fixtureBatch(), null), TypeError);
  });

  test('confirma checkpoints de importação no PostgreSQL interno', {
    skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 25_000
  }, async t => {
    const pool = fixturePool('crm-import-fixture-parent');
    t.after(() => pool.end());
    const interrupted = fixtureBatch();
    const contested = fixtureBatch({ batchNumber: 2 });
    const countCheck = fixtureBatch({ batchNumber: 3, expectedCount: 2 });

    await t.test('interrompe o processo antes do commit e retoma o lote em outro processo', async subtest => {
      const original = batchProcess(subtest, workspaceA, interrupted, true);
      assert.ok(await original.written);
      assert.deepEqual(await batchCounts(pool, workspaceA, interrupted.batchId), { checkpoint: undefined, records: 0 });
      original.child.kill('SIGKILL');
      await original.exited;
      assert.equal(await original.completed, null);

      const restarted = batchProcess(subtest, workspaceA, interrupted);
      const result = await restarted.completed;
      assert.equal(result.callbackRan, true);
      assert.equal(result.checkpoint.replayed, false);
      assert.deepEqual(await restarted.exited, [0, null]);
      assert.deepEqual(await batchCounts(pool, workspaceA, interrupted.batchId), { checkpoint: 1, records: 1 });
    });

    await t.test('dois processos concorrentes compartilham o mesmo checkpoint e aplicam uma única vez', async subtest => {
      const first = batchProcess(subtest, workspaceA, contested, true);
      assert.ok(await first.written);
      const second = batchProcess(subtest, workspaceA, contested);
      await waitUntilLocked(pool, second.applicationName);
      first.child.send({ resume: true });
      const [winner, replay] = await Promise.all([first.completed, second.completed]);
      assert.equal(winner.callbackRan, true);
      assert.equal(replay.callbackRan, false);
      assert.deepEqual(replay.checkpoint, { ...winner.checkpoint, replayed: true });
      assert.deepEqual(await batchCounts(pool, workspaceA, contested.batchId), { checkpoint: 1, records: 1 });
      assert.deepEqual(await first.exited, [0, null]);
      assert.deepEqual(await second.exited, [0, null]);
    });

    await t.test('diferença na quantidade reverte tanto os registros quanto o checkpoint', async () => {
      const write = count => tx => writeRecords(tx, workspaceA, countCheck.batchId, count);
      await assert.rejects(applyImportBatch(pool, workspaceA, countCheck, write(1)), { code: 'IMPORT_BATCH_COUNT' });
      assert.deepEqual(await batchCounts(pool, workspaceA, countCheck.batchId), { checkpoint: undefined, records: 0 });
      const result = await applyImportBatch(pool, workspaceA, countCheck, write(2));
      assert.equal(result.replayed, false);
      assert.deepEqual(await batchCounts(pool, workspaceA, countCheck.batchId), { checkpoint: 2, records: 2 });
    });

    await t.test('recusa metadados divergentes e outro ID na mesma posição do manifesto', async () => {
      const replay = () => assert.fail('Uma divergência não deve aplicar os registros.');
      for (const overrides of [
        { domain: 'agenda' }, { batchNumber: 8 }, { transformVersion: 2 },
        { manifestSha256: sha256('outro manifesto') }, { expectedCount: 0 }, { batchId: randomUUID() }
      ]) {
        await assert.rejects(applyImportBatch(pool, workspaceA, { ...contested, ...overrides }, replay),
          { code: 'IMPORT_BATCH_CONFLICT' });
      }
    });

    await t.test('conserva chaves independentes por empresa e bloqueia escrita cruzada e edição', async () => {
      assert.deepEqual(await batchCounts(pool, workspaceB, contested.batchId), { checkpoint: undefined, records: 0 });
      const secondCompany = { ...contested, expectedCount: 0 };
      assert.equal((await applyImportBatch(pool, workspaceB, secondCompany, () => 0)).replayed, false);
      assert.deepEqual(await batchCounts(pool, workspaceB, contested.batchId), { checkpoint: 0, records: 0 });
      assert.deepEqual(await batchCounts(pool, workspaceA, contested.batchId), { checkpoint: 1, records: 1 });
      assert.deepEqual((await pool.query('SELECT batch_id FROM crm.import_batches')).rows, []);

      await assert.rejects(withWorkspaceTransaction(pool, workspaceB, tx => tx.query(`
        INSERT INTO crm.import_batches
          (workspace_id, batch_id, domain, batch_number, transform_version, manifest_sha256, record_count)
        VALUES ($1, $2, 'atendimento', 7, 1, $3, 0)
      `, [workspaceA, randomUUID(), Buffer.alloc(32)])), { code: '42501' });
      const crossing = fixtureBatch({ batchNumber: 5 });
      await assert.rejects(applyImportBatch(pool, workspaceA, crossing, tx => writeRecords(tx, workspaceB, crossing.batchId, 1)),
        { code: '42501' });
      assert.deepEqual(await batchCounts(pool, workspaceA, crossing.batchId), { checkpoint: undefined, records: 0 });
      await assert.rejects(withWorkspaceTransaction(pool, workspaceA, tx => tx.query(`
        UPDATE crm.import_batches SET record_count = 2 WHERE batch_id = $1
      `, [contested.batchId])), { code: '42501' });
      await assert.rejects(withWorkspaceTransaction(pool, workspaceA, tx => tx.query(`
        DELETE FROM crm.import_batches WHERE batch_id = $1
      `, [contested.batchId])), { code: '42501' });
    });
  });
}
