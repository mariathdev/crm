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
