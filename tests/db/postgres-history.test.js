import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../../src/crm.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const firstWorkspace = '77777777-7777-4777-8777-777777777777';
const secondWorkspace = '88888888-8888-4888-8888-888888888888';
const firstKeyId = 'history-v1';
const nextKeyId = 'history-v2';
const emptyPage = { messages: [], hasMore: false };

function projectMessage(row) {
  return {
    id: String(row.id), contactId: String(row.lead_id), direction: row.direction,
    createdAt: row.created_at, body: row.body, externalId: row.external_id
  };
}

function legacyPage(crm, contactId, before) {
  const { messages, hasMore } = crm.page(contactId, before);
  return { messages: messages.map(projectMessage), hasMore };
}

function fixtureKeys() {
  const keys = new Map();
  const accesses = [];
  let activeKeyId;
  const keyFor = ({ workspaceId, purpose, keyId }) => keys.get(`${workspaceId}/${purpose}/${keyId}`);
  return {
    accesses,
    activate(keyId) {
      for (const workspaceId of [firstWorkspace, secondWorkspace]) {
        for (const purpose of ['contact', 'message']) {
          keys.set(`${workspaceId}/${purpose}/${keyId}`, randomBytes(32));
        }
      }
      activeKeyId = keyId;
    },
    async getActiveKey(scope) {
      return { id: activeKeyId, key: keyFor({ ...scope, keyId: activeKeyId }) };
    },
    async getKey(scope) {
      accesses.push(scope);
      return keyFor(scope);
    }
  };
}

test('histórico cifrado preserva paginação, isolamento e integridade em PostgreSQL', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.'
}, async t => {
  assert.match(password, /^[a-f0-9]{64}$/, 'Execute pelo verificador de PostgreSQL descartável.');
  const pool = new pg.Pool({
    host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password,
    max: 1, connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
  t.after(() => pool.end());
  const legacy = openCrm(':memory:', { externalAutomations: true });
  t.after(() => legacy.close());
  const contact = { channel: 'demo', address: 'historico@example.test', name: 'João dos Ensaios' };
  let lead;
  for (let index = 0; index < 85; index += 1) {
    const second = Math.floor(((index * 13) % 85) / 3);
    lead = legacy.receive({
      ...contact, body: `Ação ${index + 1} 👋\nLinha de ensaio`, externalId: `fixture-${index + 1}`,
      direction: index % 2 ? 'in' : 'out', createdAt: new Date(Date.UTC(2026, 10, 28, 15, 0, second)).toISOString(),
      live: false
    });
  }
  const history = legacy.messages(lead.id).map(projectMessage);
  assert.equal(history.length, 85);
  assert.equal(history[4].createdAt, history[5].createdAt, 'O cursor deve desempatar registros na mesma data.');

  const keyProvider = fixtureKeys();
  keyProvider.activate(firstKeyId);
  const repository = createContactMessageRepository({ pool, keyProvider });
  const [first, ...remaining] = history;
  const contactId = String(lead.id);
  await repository.createContactWithMessage(firstWorkspace, { contact: { ...contact, id: contactId }, message: first });
  for (const message of remaining) {
    if (message === history[42]) keyProvider.activate(nextKeyId);
    assert.deepEqual(await repository.addMessage(firstWorkspace, contactId, message), {
      contactId, messageId: message.id
    });
  }
  const secondMessage = { ...first, body: 'Mensagem da segunda empresa.' };
  await repository.createContactWithMessage(secondWorkspace, {
    contact: { ...contact, id: contactId }, message: secondMessage
  });
  await repository.createContactWithMessage(firstWorkspace, {
    contact: { ...contact, id: '2', address: 'outro@example.test' }, message: { ...first, id: '86' }
  });
  await assert.rejects(repository.addMessage(secondWorkspace, '2', { ...first, id: '86' }), { code: '23503' });
  await assert.rejects(repository.addMessage(firstWorkspace, contactId, first), { code: '23505' });

  const page = await repository.page(firstWorkspace, contactId);
  assert.equal(page.messages.length, 80);
  assert.equal(page.hasMore, true);
  assert.deepEqual(page, legacyPage(legacy, lead.id));
  assert.deepEqual(keyProvider.accesses, [firstKeyId, nextKeyId].map(keyId => ({
    workspaceId: firstWorkspace, purpose: 'message', keyId
  })));
  const before = page.messages[0].id;
  const older = await repository.page(firstWorkspace, contactId, before);
  assert.deepEqual(older, legacyPage(legacy, lead.id, Number(before)));
  assert.equal(older.hasMore, false);
  assert.deepEqual([...older.messages, ...page.messages], history);
  assert.deepEqual(await repository.page(firstWorkspace, contactId, '86'), emptyPage);
  assert.deepEqual(await repository.page(secondWorkspace, contactId, before), emptyPage);
  assert.deepEqual(await repository.page(secondWorkspace, contactId), { messages: [secondMessage], hasMore: false });
  assert.deepEqual(await repository.page(secondWorkspace, '2'), emptyPage);
  await assert.rejects(repository.page(firstWorkspace, contactId, 'não-numérico'), TypeError);
  await assert.rejects(repository.page('fora-do-escopo', contactId), TypeError);

  const probe = older.messages.at(-1);
  const setProbeKey = keyId => withWorkspaceTransaction(pool, firstWorkspace, tx => tx.query(
    'UPDATE crm.messages SET key_id = $3 WHERE workspace_id = $1 AND id = $2', [firstWorkspace, probe.id, keyId]
  ));
  await setProbeKey('chave-de-teste-indisponivel');
  assert.deepEqual(await repository.page(firstWorkspace, contactId), page);
  await assert.rejects(repository.page(firstWorkspace, contactId, before), { code: 'RECORD_KEY_UNAVAILABLE' });
  await setProbeKey(firstKeyId);

  const timings = [];
  keyProvider.accesses.length = 0;
  for (let repetition = 0; repetition < 21; repetition += 1) {
    const start = performance.now();
    const result = await repository.page(firstWorkspace, contactId);
    timings.push(performance.now() - start);
    assert.equal(result.messages.length, 80);
  }
  timings.sort((left, right) => left - right);
  assert.equal(keyProvider.accesses.length, 42, 'Cada página tem uma consulta por versão de chave e uma vida útil separada.');
  t.diagnostic(`Páginas de 80 mensagens, 21 amostras, mediana ${timings[10].toFixed(2)}ms e p95 ${timings[19].toFixed(2)}ms.`);

  const unavailable = createContactMessageRepository({
    pool, keyProvider: {
      getActiveKey: scope => keyProvider.getActiveKey(scope),
      getKey: scope => scope.keyId === firstKeyId ? null : keyProvider.getKey(scope)
    }
  });
  await assert.rejects(unavailable.page(firstWorkspace, contactId), { code: 'RECORD_KEY_UNAVAILABLE' });

  const last = page.messages.at(-1);
  await withWorkspaceTransaction(pool, firstWorkspace, tx => tx.query(
    'UPDATE crm.messages SET direction = $3 WHERE workspace_id = $1 AND id = $2',
    [firstWorkspace, last.id, last.direction === 'in' ? 'out' : 'in']
  ));
  await assert.rejects(repository.page(firstWorkspace, contactId), { code: 'RECORD_ENVELOPE_INVALID' });
  assert.deepEqual(await repository.page(secondWorkspace, contactId), { messages: [secondMessage], hasMore: false });
});
