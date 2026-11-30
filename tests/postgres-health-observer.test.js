import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresHealthEvents, probePostgresHealth } from '../deploy/postgres-health-observer.mjs';

test('emite um incidente e uma recuperação após oscilações da prontidão', () => {
  const emitted = [];
  const observe = createPostgresHealthEvents(event => emitted.push(event));
  observe(false, 'transport', 1000);
  observe(true, undefined, 2000);
  observe(false, 'unready', 3000);
  observe(false, 'unready', 4000);
  assert.deepEqual(emitted, []);
  observe(false, 'unready', 5000);
  observe(false, 'transport', 6000);
  observe(true, undefined, 7000);
  observe(false, 'unready', 8000);
  observe(true, undefined, 9000);
  assert.equal(emitted.length, 1);
  observe(true, undefined, 10000);
  observe(true, undefined, 11000);
  const [failure, recovery] = emitted;
  assert.equal(emitted.length, 2);
  assert.equal(failure.event, 'postgres_unready');
  assert.equal(failure.reason, 'unready');
  assert.deepEqual(recovery, { event: 'postgres_recovered', severity: 'info', incident: failure.incident,
    observedAt: '1970-01-01T00:00:10.000Z', observedDurationMs: 7000 });
  for (const now of [12000, 13000, 14000]) observe(false, 'transport', now);
  assert.notEqual(emitted[2].incident, failure.incident);
});

test('descarta corpos e detalhes da sonda e recusa expansão de destino', async () => {
  const signal = new AbortController().signal;
  const body = new Response('conversa sintética privada', { status: 503 });
  assert.deepEqual(await probePostgresHealth(4211, signal, async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:4211/health/postgres');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    return body;
  }), { ready: false, reason: 'unready' });
  assert.equal(body.bodyUsed, true);
  assert.deepEqual(await probePostgresHealth(4211, signal, async () => new Response(null, { status: 204 })), { ready: true });
  assert.deepEqual(await probePostgresHealth(4211, signal, async () => new Response(null, { status: 401 })),
    { ready: false, reason: 'unexpected_status' });
  assert.deepEqual(await probePostgresHealth(4211, signal, async () => { throw new Error('dados do transporte'); }),
    { ready: false, reason: 'transport' });
  await assert.rejects(probePostgresHealth(-1, signal), { name: 'TypeError' });
});
