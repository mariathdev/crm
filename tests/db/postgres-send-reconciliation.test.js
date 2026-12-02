import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createDurableManualSend } from '../../src/db/send/durable-manual.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createManualSendAuthorization, createManualSendWorker } from '../../src/db/send/manual-worker.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createSendIntentRepository } from '../../src/db/send/intents.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const workspace = '9c550003-e023-469a-9aee-2d211dc509c5';
const otherWorkspace = '19fdb673-6b35-4c9c-8f94-74a0116f14c0';
const commandData = {
  kind: 'manual-message', availableAt: '2026-01-01T00:00:00.000Z',
  actorId: 'owner', leadId: '27', channelId: 'canal-fixture', accountId: 'conta-fixture',
  body: 'JOB01B_CONTEUDO_SINTETICO_Envio da prova'
};
const providerReference = 'JOB01B_RECIBO_SINTETICO_001';

async function hasFixtureRecord({ tx, workspaceId }, id) {
  const record = await tx.query(`
    SELECT 1 FROM crm.workspace_records WHERE workspace_id = $1 AND record_id = $2 FOR SHARE
  `, [workspaceId, id]);
  return record.rowCount > 0;
}

function receipt(overrides = {}) {
  return { accepted: true, leadId: commandData.leadId, channelId: commandData.channelId,
    accountId: commandData.accountId, providerReference, ...overrides };
}

test('autoriza o efeito e reconcilia a mesma tentativa com PostgreSQL', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 20_000
}, async t => {
  assert.match(password, /^[a-f0-9]{64}$/);
  const pool = new pg.Pool({
    host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password,
    max: 5, connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
  t.after(() => pool.end());
  const keys = new Map();
  const keyProvider = {
    getActiveKey({ workspaceId, purpose }) {
      assert.ok(['send-intent', 'send-receipt', 'contact', 'message'].includes(purpose));
      const slot = `${workspaceId}:${purpose}`;
      if (!keys.has(slot)) keys.set(slot, randomBytes(32));
      return { id: 'fixture-local', key: keys.get(slot) };
    },
    getKey({ workspaceId, purpose, keyId }) {
      assert.equal(keyId, 'fixture-local');
      return this.getActiveKey({ workspaceId, purpose }).key;
    }
  };
  const repo = createSendIntentRepository({ pool, keyProvider });
  const other = createSendIntentRepository({ pool, keyProvider });
  const policy = createManualSendAuthorization({
    async findActor(scope) {
      if (!await hasFixtureRecord(scope, `actor:${scope.actorId}`)) return null;
      const canReply = await hasFixtureRecord(scope, 'reply');
      return { id: scope.actorId, active: true, permissions: ['inbox.view', ...(canReply ? ['inbox.reply'] : [])] };
    },
    async findLead(scope) {
      return { id: scope.leadId, assignedUserId: await hasFixtureRecord(scope, `lead:${scope.leadId}`) ? 'owner' : randomUUID() };
    },
    async findDestination(scope) {
      return { channelId: scope.channelId, accountId: scope.accountId,
        ready: await hasFixtureRecord(scope, `destination:${scope.channelId}:${scope.accountId}`) };
    },
    isSuppressed: scope => hasFixtureRecord(scope, 'suppressed')
  });

  const actor = `actor:${commandData.actorId}`;
  const lead = `lead:${commandData.leadId}`;
  const destination = `destination:${commandData.channelId}:${commandData.accountId}`;
  const normal = [actor, 'reply', lead, destination];
  async function setPolicy(workspaceId, records) {
    await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await tx.query(`DELETE FROM crm.workspace_records WHERE workspace_id = $1 AND record_id = ANY($2)`,
        [workspaceId, [...normal, 'suppressed']]);
      await tx.query(`INSERT INTO crm.workspace_records (workspace_id, record_id)
        SELECT $1, pg_catalog.unnest($2::text[])`, [workspaceId, records]);
    });
  }

  const enqueue = (workspaceId = workspace) => repo.enqueue(workspaceId, {
    ...commandData, commandId: randomUUID()
  }, async () => {});
  async function storedIntent(id) {
    return withWorkspaceTransaction(pool, workspace, async tx => {
      const { rows } = await tx.query(`
        SELECT i.state, i.blocked_reason, i.uncertain_reason, a.lease_id, a.id AS attempt_id, a.confirmed_at,
          a.receipt_ciphertext FROM crm.send_intents i LEFT JOIN crm.send_attempts a
            ON i.workspace_id = a.workspace_id AND i.id = a.intent_id
          WHERE i.workspace_id = $1 AND i.id = $2
      `, [workspace, id]);
      return rows[0];
    });
  }
  async function waitExpiry(jobId) {
    await withWorkspaceTransaction(pool, workspace, tx => tx.query(`
      SELECT pg_catalog.pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM (lease_expires_at - pg_catalog.clock_timestamp()))) + 0.025)
      FROM crm.send_intents WHERE workspace_id = $1 AND id = $2
    `, [workspace, jobId]));
  }

  await t.test('bloqueia autor revogado, capacidade removida, lead transferido, destino indisponível e supressão', async () => {
    let calls = 0;
    const run = createManualSendWorker({ repository: repo, authorize: policy, async send() { calls += 1; } });
    for (const [reason, current] of [
      ['membership_inactive', normal.filter(record => record !== actor)],
      ['reply_denied', normal.filter(record => record !== 'reply')],
      ['lead_out_of_scope', normal.filter(record => record !== lead)],
      ['destination_unavailable', normal.filter(record => record !== destination)],
      ['suppressed', [...normal, 'suppressed']]
    ]) {
      await setPolicy(workspace, normal);
      const { jobId } = await enqueue();
      await setPolicy(workspace, current);
      assert.deepEqual(await run(workspace), { jobId, state: 'blocked', reason });
      const row = await storedIntent(jobId);
      assert.equal(row.blocked_reason, reason);
      assert.equal(row.attempt_id, null);
      assert.equal(await run(workspace), null);
    }
    assert.equal(calls, 0);
  });

  await t.test('conserva o destinatário WhatsApp cifrado entre aceite, tentativa e recibo', async () => {
    const recipient = '19995550110@s.whatsapp.net';
    const changed = '19995550111@s.whatsapp.net';
    const policyForWhatsApp = createManualSendAuthorization({
      findActor: ({ actorId }) => ({ id: actorId, active: true, permissions: ['inbox.view', 'inbox.reply'] }),
      async findLead(scope) {
        const address = await hasFixtureRecord(scope, 'whatsapp-fixed') ? recipient : changed;
        return { id: scope.leadId, assignedUserId: 'owner', channel: 'whatsapp', address };
      },
      findDestination: ({ channelId, accountId }) => ({ channelId, accountId, ready: true }),
      isSuppressed: () => false
    });
    const enqueueTo = whatsappRecipient => repo.enqueue(workspace, {
      ...commandData, commandId: randomUUID(), ...(whatsappRecipient && { whatsappRecipient })
    }, async () => {});
    async function setRecipient(fixed) {
      await withWorkspaceTransaction(pool, workspace, tx => fixed
        ? tx.query("INSERT INTO crm.workspace_records (workspace_id,record_id) VALUES ($1,'whatsapp-fixed')", [workspace])
        : tx.query("DELETE FROM crm.workspace_records WHERE workspace_id=$1 AND record_id='whatsapp-fixed'", [workspace]));
    }
    await assert.rejects(enqueueTo('19995550110@lid'), TypeError);
    await assert.rejects(enqueueTo('19995550110:2@s.whatsapp.net'), TypeError);
    await setRecipient(true);
    const noRecipient = await enqueueTo();
    let calls = 0;
    const run = createManualSendWorker({ repository: other, authorize: policyForWhatsApp, async send(job) {
      calls++;
      assert.equal(job.whatsappRecipient, recipient);
      return receipt({ whatsappRecipient: changed });
    } });
    assert.equal((await run(workspace, { jobId: noRecipient.jobId })).reason, 'destination_unavailable');
    const outdated = await enqueueTo(recipient);
    await setRecipient(false);
    assert.equal((await run(workspace, { jobId: outdated.jobId })).reason, 'destination_unavailable');
    assert.equal((await storedIntent(outdated.jobId)).attempt_id, null);
    assert.equal(calls, 0);

    await setRecipient(true);
    const pending = await enqueueTo(recipient);
    const claimed = await run(workspace, { jobId: pending.jobId });
    assert.equal(claimed.state, 'uncertain');
    assert.equal(await run(workspace, { jobId: pending.jobId }), null);
    assert.equal(calls, 1);
    const identity = { jobId: pending.jobId, attemptId: claimed.attemptId, leaseId: (await storedIntent(pending.jobId)).lease_id };
    assert.equal(await repo.confirmReceipt(workspace, identity, receipt()), false);
    const verified = receipt({ whatsappRecipient: recipient });
    assert.equal(await repo.confirmReceipt(workspace, identity, verified), true);
    assert.equal(await repo.confirmReceipt(workspace, identity, verified), true);
    assert.equal(await repo.confirmReceipt(workspace, identity, receipt({ whatsappRecipient: changed })), false);
    const publicResult = await repo.result(workspace, pending.jobId, { includeMessage: true });
    assert.equal(publicResult.state, 'confirmed');
    assert.equal(Object.hasOwn(publicResult, 'whatsappRecipient'), false);

    await withWorkspaceTransaction(pool, workspace, async tx => {
      const { rows: [encrypted] } = await tx.query(
        'SELECT ciphertext FROM crm.send_intents WHERE workspace_id=$1 AND id=$2', [workspace, pending.jobId]);
      const { receipt_ciphertext: ciphertext } = await storedIntent(pending.jobId);
      for (const bytes of [encrypted.ciphertext, ciphertext]) assert.equal(bytes.includes(Buffer.from(recipient)), false);
    });
    await setRecipient(false);
  });

  await t.test('reserva perdida sem início pode ser retomada e a posse antiga não envia', async () => {
    await setPolicy(workspace, normal);
    const { jobId } = await enqueue();
    const abandoned = await repo.reserveNext(workspace, { leaseMs: 80 });
    await waitExpiry(jobId);
    assert.equal(await repo.startAttempt(workspace, abandoned, policy), null);
    let calls = 0;
    const run = createManualSendWorker({ repository: other, authorize: policy, async send(command) {
      assert.equal(command.jobId, jobId);
      assert.equal(command.actorId, commandData.actorId);
      calls += 1;
      return receipt();
    } });
    const confirmed = await run(workspace);
    assert.equal(confirmed.state, 'confirmed');
    assert.equal(calls, 1);
    assert.equal(await run(workspace), null);
  });

  await t.test('dois workers e provedor sem idempotência preservam uma chamada com recibo tardio', async () => {
    const { jobId } = await enqueue();
    let calls = 0;
    const entered = Promise.withResolvers();
    const response = Promise.withResolvers();
    const send = async command => {
      calls += 1;
      assert.equal(command.workspaceId, workspace);
      assert.equal(command.body, commandData.body);
      entered.resolve();
      return response.promise;
    };
    const first = createManualSendWorker({ repository: repo, authorize: policy, send });
    const second = createManualSendWorker({ repository: other, authorize: policy, send });
    const inFlight = first(workspace, { leaseMs: 700 });
    try {
      await Promise.race([entered.promise, inFlight.then(() => { throw new Error('O transporte não iniciou.'); })]);
      await waitExpiry(jobId);
      assert.equal(await other.reconcileExpired(otherWorkspace), 0);
      assert.equal((await storedIntent(jobId)).state, 'started');
      assert.equal(await second(workspace), null);
      const uncertain = await storedIntent(jobId);
      assert.equal(uncertain.state, 'uncertain');
      assert.equal(uncertain.uncertain_reason, 'lease_expired');
      assert.equal(uncertain.confirmed_at, null);
      assert.equal(calls, 1);
      const identity = { jobId, attemptId: uncertain.attempt_id, leaseId: uncertain.lease_id };
      assert.equal(await other.confirmReceipt(otherWorkspace, identity, receipt()), false);
      assert.equal(await other.confirmReceipt(workspace, { ...identity, attemptId: randomUUID() }, receipt()), false);
      assert.equal(await other.confirmReceipt(workspace, { ...identity, leaseId: randomUUID() }, receipt()), false);
      assert.equal(await other.confirmReceipt(workspace, identity, receipt({ leadId: '28' })), false);
      assert.equal(await other.confirmReceipt(workspace, identity, receipt({ accountId: 'conta-incorreta' })), false);
      assert.equal(await other.confirmReceipt(workspace, identity, receipt({ channelId: 'canal-incorreto' })), false);
    } finally { response.resolve(receipt()); }

    const completion = await inFlight;
    assert.deepEqual(completion, { jobId, attemptId: completion.attemptId, state: 'confirmed' });
    const settled = await storedIntent(jobId);
    assert.equal(settled.attempt_id, completion.attemptId);
    assert.equal(settled.uncertain_reason, null);
    assert.ok(settled.confirmed_at instanceof Date);
    assert.ok(settled.receipt_ciphertext.length > 0);
    assert.equal(settled.receipt_ciphertext.includes(Buffer.from(providerReference)), false);
    const identity = { jobId, attemptId: settled.attempt_id, leaseId: settled.lease_id };
    assert.equal(await other.confirmReceipt(workspace, identity, receipt()), true);
    assert.equal(await other.confirmReceipt(workspace, identity, receipt({ providerReference: 'outro-recibo' })), false);
    assert.equal(await repo.markUncertain(workspace, identity), false);
    assert.equal(await second(workspace), null);
    assert.equal(calls, 1);
  });

  await t.test('uma resposta inconclusiva conserva a tentativa para revisão após reinicialização', async () => {
    const { jobId } = await enqueue();
    const run = createManualSendWorker({ repository: repo, authorize: policy, async send() {
      throw new Error('Provedor sem confirmação');
    } });
    const result = await run(workspace);
    assert.equal(result.state, 'uncertain');
    const original = await storedIntent(jobId);
    assert.equal(original.uncertain_reason, 'transport_unconfirmed');
    assert.equal(original.attempt_id, result.attemptId);
    const restarted = createManualSendWorker({ repository: other, authorize: policy, async send() {
      assert.fail('A tentativa incerta não pode voltar ao transporte.');
    } });
    assert.equal(await restarted(workspace), null);
    assert.equal((await storedIntent(jobId)).state, 'uncertain');
  });

  await t.test('o worker devolve a confirmação que outra execução persistiu durante o envio', async () => {
    const { jobId } = await enqueue();
    const run = createManualSendWorker({ repository: repo, authorize: policy, async send() {
      const stored = await storedIntent(jobId);
      const identity = { jobId, attemptId: stored.attempt_id, leaseId: stored.lease_id };
      assert.equal(await other.attemptState(otherWorkspace, identity), null);
      assert.equal(await other.confirmReceipt(workspace, identity, receipt()), true);
      throw new Error('Resposta do transporte simulada como inconclusiva.');
    } });
    const completed = await run(workspace);
    assert.equal(completed.state, 'confirmed');
    assert.equal((await storedIntent(jobId)).state, 'confirmed');
  });

  await t.test('reconcilia recibo e histórico em um commit, mesmo após perda da gravação local', async () => {
    const history = createContactMessageRepository({ pool, keyProvider });
    const createdAt = commandData.availableAt;
    const contactId = commandData.leadId;
    const messageId = '2030';
    const ids = { contactId, messageId };
    await history.createContactWithMessage(workspace, {
      contact: { id: contactId, channel: 'whatsapp', address: '5511980000027@s.whatsapp.net', name: 'Contato sintético' },
      message: { id: '2029', direction: 'in', createdAt, body: 'Contato iniciado', externalId: 'incoming-fixture' }
    });
    let failHistory = true, writes = 0, calls = 0;
    const recordConfirmation = async ({ tx, workspaceId, message }) => {
      writes += 1;
      const saved = await history.addMessageInTransaction(tx, workspaceId, message.leadId, {
        id: messageId, direction: 'out', createdAt, body: message.body, externalId: message.providerReference,
        metadata: { channelId: message.channelId, account: message.accountId, senderUserId: message.actorId, senderKind: 'human' }
      });
      if (!failHistory) return saved;
    };
    const send = async () => { calls += 1; return receipt(); };
    const first = createSendIntentRepository({ pool, keyProvider, recordConfirmation });
    const second = createSendIntentRepository({ pool, keyProvider, recordConfirmation });
    const run = repository => createManualSendWorker({ repository, authorize: policy, send });
    const { jobId } = await first.enqueue(workspace, { ...commandData, commandId: randomUUID() }, async () => {});
    assert.equal(await run(other)(workspace, { leaseMs: 80 }), null);
    assert.equal(calls, 0);
    await waitExpiry(jobId);
    assert.equal((await run(first)(workspace)).state, 'uncertain');
    const uncertain = await storedIntent(jobId);
    assert.equal(uncertain.confirmed_at, null);
    assert.equal(await history.getContactWithMessage(workspace, ids), null);
    assert.equal(await run(second)(workspace), null);
    const identity = { jobId, attemptId: uncertain.attempt_id, leaseId: uncertain.lease_id };
    assert.equal(await other.confirmReceipt(workspace, identity, receipt()), false);
    assert.equal(await second.confirmReceipt(workspace, identity, receipt({ channelId: 'canal-incorreto' })), false);
    assert.equal(writes, 1);

    failHistory = false;
    assert.deepEqual(await Promise.all([first, second].map(repository => repository.confirmReceipt(workspace, identity, receipt()))),
      [true, true]);
    const result = await history.getContactWithMessage(workspace, ids);
    assert.equal(result.message.body, commandData.body);
    assert.equal(result.message.externalId, providerReference);
    assert.equal(result.message.metadata.senderUserId, commandData.actorId);
    assert.equal(result.message.metadata.channelId, commandData.channelId);
    assert.equal(await history.getContactWithMessage(otherWorkspace, ids), null);
    assert.equal((await storedIntent(jobId)).state, 'confirmed');
    assert.equal(writes, 2);
    assert.equal(calls, 1);
  });

  await t.test('aceite manual usa o destinatário resolvido pelo servidor e repete um envio confirmado', async () => {
    const history = createContactMessageRepository({ pool, keyProvider });
    const whatsappRecipient = '5511980000027@s.whatsapp.net';
    const { actorId, leadId, channelId, accountId, body } = commandData;
    const command = { commandId: randomUUID(), actorId, leadId, channelId, body,
      assertCurrent: () => {}, resolveDelivery: () => ({ account: accountId, channelId, whatsappRecipient }) };
    const authorize = createManualSendAuthorization({
      findActor: ({ actorId }) => ({ id: actorId, active: true, permissions: ['inbox.view', 'inbox.reply'] }),
      findLead: ({ leadId }) => ({ id: leadId, assignedUserId: 'owner', channel: 'whatsapp', address: whatsappRecipient }),
      findDestination: ({ channelId, accountId }) => ({ channelId, accountId, ready: true }),
      isSuppressed: () => false
    });
    let calls = 0;
    const service = createDurableManualSend({ workspaceId: workspace, pool, keyProvider, authorize,
      async send(job) {
        calls++;
        assert.equal(job.whatsappRecipient, whatsappRecipient);
        return receipt({ whatsappRecipient, providerReference: 'CRM_SYNTHETIC_WHATSAPP_BOUND' });
      },
      recordConfirmation: ({ tx, workspaceId, message }) => history.addMessageInTransaction(tx, workspaceId, leadId, {
        id: '2031', direction: 'out', createdAt: commandData.availableAt, body: message.body, externalId: message.providerReference
      })
    });
    const result = await service.accept(command);
    assert.deepEqual(result, { state: 'confirmed', externalId: 'CRM_SYNTHETIC_WHATSAPP_BOUND' });
    const replay = await service.accept({ ...command, resolveDelivery() { assert.fail('O replay não resolve outro destino.'); } });
    assert.deepEqual(replay, result);
    assert.equal(calls, 1);
    assert.equal((await history.getContactWithMessage(workspace, { contactId: leadId, messageId: '2031' })).message.body, body);
  });

  await t.test('interrupção após persistir a tentativa não libera outra chamada ao transporte', async () => {
    const { jobId } = await enqueue();
    const claim = await repo.reserveNext(workspace, { leaseMs: 400 });
    const interrupted = await repo.startAttempt(workspace, claim, policy);
    assert.ok(interrupted.attemptId);
    // A execução anterior termina entre o registro durável e a chamada ao provedor.
    await waitExpiry(jobId);
    const restarted = createManualSendWorker({ repository: other, authorize: policy, async send() {
      assert.fail('Uma tentativa iniciada sem recibo exige conciliação.');
    } });
    assert.equal(await restarted(workspace), null);
    const recovered = await storedIntent(jobId);
    assert.equal(recovered.state, 'uncertain');
    assert.equal(recovered.uncertain_reason, 'lease_expired');
    assert.equal(recovered.attempt_id, interrupted.attemptId);
    assert.equal(recovered.confirmed_at, null);
  });
});
