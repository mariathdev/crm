import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createSendIntentRepository } from '../../src/db/send/intents.js';

const pgPassword = process.env.CRM_TEST_PG_PASSWORD;
const workspaceA = 'fba14815-d140-447b-ac5f-683a70e610a1';
const workspaceB = '7cca02eb-fb4e-4660-8ef6-1e24cb7d0335';
const body = 'JOB01A_CONTEUDO_SINTETICO_Ação agendada';
const allowSyntheticSend = async () => null;

function manualCommand(overrides = {}) {
  return {
    kind: 'manual-message', commandId: randomUUID(), availableAt: '2026-01-01T00:00:00.000Z',
    actorId: 'owner', leadId: 27, channelId: 'canal-fixture-1', accountId: 'conta-fixture-1', body,
    ...overrides
  };
}

function businessChange(workspaceId, recordId) {
  return (tx, jobId) => tx.query(`
    INSERT INTO crm.workspace_records (workspace_id, record_id) VALUES ($1, $2), ($1, $3)
  `, [workspaceId, recordId, jobId]);
}

function keysForFixture() {
  const keys = new Map();
  function keyFor(workspaceId) {
    if (!keys.has(workspaceId)) keys.set(workspaceId, randomBytes(32));
    return keys.get(workspaceId);
  }
  return {
    getActiveKey({ workspaceId, purpose }) {
      assert.equal(purpose, 'send-intent');
      return { id: 'send-fixture-1', key: keyFor(workspaceId) };
    },
    getKey({ workspaceId, purpose, keyId }) {
      assert.equal(purpose, 'send-intent');
      assert.equal(keyId, 'send-fixture-1');
      return keyFor(workspaceId);
    }
  };
}

test('intenção de envio é atômica, isolada e reservada por um worker no PostgreSQL', {
  skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 15_000
}, async t => {
  assert.match(pgPassword, /^[a-f0-9]{64}$/);
  const pool = new pg.Pool({
    host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password: pgPassword,
    max: 5, connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
  t.after(() => pool.end());
  const keyProvider = keysForFixture();
  const jobs = createSendIntentRepository({ pool, keyProvider });
  const worker = createSendIntentRepository({ pool, keyProvider });
  const command = manualCommand();
  let jobA;
  let jobB;

  await t.test('duas transações iguais aplicam uma só mudança e conflitos encerram antes do efeito', async () => {
    const matches = await Promise.all([
      jobs.enqueue(workspaceA, command, businessChange(workspaceA, 'agenda-1')),
      worker.enqueue(workspaceA, command, businessChange(workspaceA, 'agenda-1'))
    ]);
    assert.equal(matches[0].jobId, matches[1].jobId);
    assert.deepEqual(matches.map(row => row.replayed).sort(), [false, true]);
    jobA = matches[0];
    await assert.rejects(jobs.enqueue(workspaceA, { ...command, body: 'Comando divergente' },
      businessChange(workspaceA, 'duplicata')), { code: 'SEND_COMMAND_CONFLICT' });
    await assert.rejects(jobs.enqueue(workspaceA, { ...command, availableAt: '2026-01-02T00:00:00.000Z' },
      businessChange(workspaceA, 'duplicata')), { code: 'SEND_COMMAND_CONFLICT' });

    const rollback = manualCommand();
    await assert.rejects(jobs.enqueue(workspaceA, rollback, async (tx, jobId) => {
      await businessChange(workspaceA, 'mudanca-revertida')(tx, jobId);
      throw new Error('Falha sintética de negócio');
    }), /Falha sintética de negócio/);
    await withWorkspaceTransaction(pool, workspaceA, async tx => {
      const { rows: business } = await tx.query('SELECT record_id FROM crm.workspace_records ORDER BY record_id');
      assert.deepEqual(business.map(row => row.record_id).sort(), ['agenda-1', jobA.jobId].sort());
      const { rows: stored } = await tx.query('SELECT id, ciphertext FROM crm.send_intents');
      assert.deepEqual(stored.map(row => row.id), [jobA.jobId]);
      assert.equal(stored[0].ciphertext.includes(Buffer.from(body)), false);
    });
  });

  await t.test('a mesma chave é independente em outra empresa e metadados cifrados têm acesso restrito', async () => {
    jobB = await jobs.enqueue(workspaceB, command, businessChange(workspaceB, 'agenda-1'));
    assert.notEqual(jobA.jobId, jobB.jobId);
    assert.equal(jobB.replayed, false);
    const noContext = await pool.query('SELECT id FROM crm.send_intents');
    assert.deepEqual(noContext.rows, []);
    await withWorkspaceTransaction(pool, workspaceB, async tx => {
      const other = await tx.query('SELECT id FROM crm.send_intents WHERE id = $1', [jobA.jobId]);
      assert.deepEqual(other.rows, []);
    });
    await assert.rejects(withWorkspaceTransaction(pool, workspaceB, tx => tx.query(`
      INSERT INTO crm.send_attempts (workspace_id, id, intent_id, lease_id) VALUES ($1, $2, $3, $4)
    `, [workspaceA, randomUUID(), jobA.jobId, randomUUID()])), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, workspaceB, tx => tx.query(`
      INSERT INTO crm.send_attempts (workspace_id, id, intent_id, lease_id) VALUES ($1, $2, $3, $4)
    `, [workspaceB, randomUUID(), jobA.jobId, randomUUID()])), { code: '23503' });
    await assert.rejects(withWorkspaceTransaction(pool, workspaceA, tx => tx.query(`
      UPDATE crm.send_intents SET available_at = pg_catalog.clock_timestamp() WHERE id = $1
    `, [jobA.jobId])), { code: '42501' });
  });

  await t.test('reserva concorrente, retomada antes de iniciar e início atômico por uma única posse', async () => {
    await jobs.enqueue(workspaceA, manualCommand({ availableAt: '2100-12-31T23:59:59.000Z' }),
      businessChange(workspaceA, 'agenda-futura'));
    const scopes = await Promise.all([
      jobs.reserveNext(workspaceA, { leaseMs: 400 }), worker.reserveNext(workspaceA, { leaseMs: 400 })
    ]);
    assert.equal(scopes.filter(Boolean).length, 1);
    const original = scopes.find(Boolean);
    assert.equal(original.jobId, jobA.jobId);
    assert.equal(original.body, undefined);
    await assert.rejects(jobs.startAttempt(workspaceA, original), TypeError);
    assert.equal(await jobs.startAttempt(workspaceB, original, allowSyntheticSend), null);
    const stale = await withWorkspaceTransaction(pool, workspaceA, async tx => {
      await tx.query('SELECT 1 FROM crm.send_intents WHERE id = $1 FOR UPDATE', [original.jobId]);
      const deferredStart = jobs.startAttempt(workspaceA, original, allowSyntheticSend);
      await waitForExpiry(tx, original.leaseExpiresAt);
      return { deferredStart };
    });
    assert.equal(await stale.deferredStart, null);
    const recovered = await worker.reserveNext(workspaceA);
    assert.equal(recovered.jobId, original.jobId);
    assert.notEqual(recovered.leaseId, original.leaseId);
    assert.equal(await jobs.startAttempt(workspaceA, original, allowSyntheticSend), null);

    const start = await Promise.all([
      jobs.startAttempt(workspaceA, recovered, allowSyntheticSend), worker.startAttempt(workspaceA, recovered, allowSyntheticSend)
    ]);
    assert.equal(start.filter(Boolean).length, 1);
    const firstAttempt = start.find(Boolean);
    assert.deepEqual(firstAttempt.job, {
      jobId: jobA.jobId, actorId: 'owner', leadId: '27', channelId: command.channelId, accountId: command.accountId, body
    });
    await withWorkspaceTransaction(pool, workspaceA, async tx => {
      const { rows } = await tx.query(`
        SELECT i.state, a.id, a.intent_id, a.lease_id
        FROM crm.send_intents i JOIN crm.send_attempts a ON a.workspace_id = i.workspace_id AND a.intent_id = i.id
        WHERE i.id = $1
      `, [jobA.jobId]);
      assert.deepEqual(rows, [{ state: 'started', id: firstAttempt.attemptId, intent_id: jobA.jobId, lease_id: recovered.leaseId }]);
      await tx.query(`UPDATE crm.send_intents SET lease_expires_at = pg_catalog.clock_timestamp() WHERE id = $1`, [jobA.jobId]);
    });
    assert.equal(await jobs.reserveNext(workspaceA), null);
    assert.equal(await jobs.startAttempt(workspaceA, recovered, allowSyntheticSend), null);
    assert.equal((await worker.reserveNext(workspaceB)).jobId, jobB.jobId);
  });

  async function waitForExpiry(tx, expiresAt) {
    await tx.query(`
      SELECT pg_catalog.pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM ($1::timestamptz - pg_catalog.clock_timestamp()))) + 0.025)
    `, [expiresAt]);
  }
});
