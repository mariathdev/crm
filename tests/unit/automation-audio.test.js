import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutomation } from '../../src/crm/automation.js';

// O node:sqlite do Node 24 recusa `undefined` como parâmetro ("Provided value cannot be bound"); o do Node 26 o
// converte em NULL. Os dados de grafo e de etapas são JSON configurável e podem omitir audio_id, então o valor
// ligado à fila precisa ser sempre null, nunca undefined.
function harness() {
  const bound = [];
  const db = {
    prepare: () => ({ run: (...args) => { bound.push(args); return { lastInsertRowid: 1, changes: 1 }; } }),
  };
  const noop = { run: () => ({ changes: 1 }), get: () => undefined };
  const enqueue = { run: (...args) => { bound.push(args); return { lastInsertRowid: 7 }; } };
  const automation = createAutomation({
    readConfig: noop, readSession: noop, updateSchedule: noop, stopSession: noop, db, enqueue, optedOut: noop, setHandoff: noop,
  });
  return { automation, bound };
}

test('um nó do grafo sem audio_id enfileira a mensagem com NULL', () => {
  const { automation, bound } = harness();
  const graph = { start: 'a', nodes: [{ id: 'a', body: 'Olá', options: [] }] };
  automation.enterNode(1, 'conta', graph, 'a');
  const [, , body, audio] = bound[0];
  assert.equal(body, 'Olá');
  assert.equal(audio, null);
  assert.equal(bound.flat().includes(undefined), false);
});

test('uma etapa de fluxo sem audio_id é agendada com NULL', () => {
  const { automation, bound } = harness();
  automation.enqueueFlow(1, 'conta', [{ body: 'Primeira', delay: 0 }, { body: 'Segunda', delay: 60 }], '2026-01-01T00:00:00.000Z');
  assert.equal(bound.length, 2);
  for (const args of bound) assert.equal(args.includes(undefined), false);
});

test('um audio_id informado é preservado', () => {
  const { automation, bound } = harness();
  automation.enterNode(1, 'conta', { nodes: [{ id: 'a', body: 'Áudio', audio_id: 42, options: [] }] }, 'a');
  assert.equal(bound[0][3], 42);
});

// Prova direta contra o SQLite real e o esquema real. No Node 24 (produção) a versão sem `?? null` falha com
// "Provided value cannot be bound to SQLite parameter"; no Node 26 o mesmo código passa, por isso este teste
// só distingue o defeito em produção. O teste anterior, com fila simulada, o distingue em qualquer versão.
test('com o SQLite real, nó, etapa e mídia sem valor gravam NULL e a etapa sem delay grava 0', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { migrateSchema } = await import('../../src/crm/schema.js');
  const db = new DatabaseSync(':memory:');
  migrateSchema(db);
  db.prepare("INSERT INTO leads (id, channel, address, name) VALUES (1, 'demo', 'a', 'A')").run();
  const enqueue = db.prepare('INSERT INTO scheduled_messages (lead_id, due_at, body, audio_id, account, automation_kind) VALUES (?, ?, ?, ?, ?, ?)');
  const stub = { run: () => ({ changes: 0 }), get: () => undefined };
  const withAi = { get: () => ({ config: JSON.stringify({ ai: { enabled: true } }) }) };
  const automation = createAutomation({
    readConfig: withAi, readSession: stub, updateSchedule: stub, stopSession: stub, db, enqueue, optedOut: stub, setHandoff: stub,
  });
  automation.enterNode(1, 'conta', { nodes: [{ id: 'a', body: 'Olá', options: [] }] }, 'a');
  automation.enqueueFlow(1, 'conta', [{ body: 'Sem atraso' }, { body: 'Com atraso', delay: 30 }], '2026-01-01T00:00:00.000Z');
  // Caminho da IA: mensagem recebida sem mídia (mediaId indefinido).
  automation.handleAutomation({ id: 1, handoff: 0 }, 'conta', 'ia', false, undefined, false, undefined);
  const rows = db.prepare('SELECT body, audio_id AS audio, delay_seconds AS delay FROM scheduled_messages ORDER BY id').all();
  assert.deepEqual(rows.map(row => [row.body, row.audio]), [['Olá', null], ['Sem atraso', null], ['Com atraso', null], ['ia', null]]);
  assert.deepEqual(rows.slice(1, 3).map(row => row.delay), [0, 30]);
});
