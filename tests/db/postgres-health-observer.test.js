import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPostgresHealthEvents, openPostgresHealthJournal, probePostgresHealth } from '../../ops/postgres-health-observer.mjs';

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


test('reabre o alerta PostgreSQL no diário privado após reiniciar o observador', {
  skip:process.platform!=='linux' && 'O registro persistente usa a trava Linux.'
}, async () => {
  const directory=await mkdtemp(join(tmpdir(),'crm-health-journal-'));
  const file=join(directory,'postgres-observer-4211','events.jsonl');
  let journal;
  try{
    journal=openPostgresHealthJournal(directory);
    assert.equal(journal.active,null);
    assert.throws(()=>openPostgresHealthJournal(directory),/Já existe um processo/);
    const observe=createPostgresHealthEvents(journal.append,journal.active);
    for(const time of [1100,2300,3400])observe(false,'transport',time);
    const first=JSON.parse((await readFile(file,'utf8')).trim());
    assert.equal(first.event.event,'postgres_unready');
    assert.equal(first.active.firstFailure,1100);
    assert.equal((await stat(file)).mode&0o077,0);
    assert.throws(()=>journal.append({...first.event,private:'synthetic'},first.active),/diverge/);
    journal.close();
    await appendFile(file,'{"version":1,"event":{"event":');
    journal=openPostgresHealthJournal(directory);
    assert.deepEqual(journal.active,first.active);
    const anotherPort=openPostgresHealthJournal(directory,4212);
    try{assert.equal(anotherPort.active,null);}finally{anotherPort.close();}
    const invalidRecovery={event:'postgres_recovered',severity:'info',incident:'00000000-0000-4000-a000-000000000000',
      observedAt:'1970-01-01T00:00:08.900Z',observedDurationMs:7800};
    assert.throws(()=>journal.append(invalidRecovery,null),/diverge/);
    const restarted=createPostgresHealthEvents(journal.append,journal.active);
    for(const time of [4500,5600,6700])restarted(false,'unready',time);
    restarted(true,undefined,7800);
    restarted(true,undefined,8900);
    const rows=(await readFile(file,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
    assert.equal(rows.length,2);
    assert.equal(rows[1].event.event,'postgres_recovered');
    assert.equal(rows[1].event.incident,first.event.incident);
    assert.equal(rows[1].event.observedDurationMs,7800);
    journal.close();
    journal=openPostgresHealthJournal(directory);
    assert.equal(journal.active,null);
    journal.close();
    await appendFile(file,'{}\n');
    assert.throws(()=>openPostgresHealthJournal(directory),/diverge/);
  }finally{
    journal?.close();
    await rm(directory,{recursive:true,force:true});
  }
});


test('o coletor recebe a queda e a recuperação do mesmo incidente após reiniciar o processo', {
  skip: process.platform !== 'linux' && 'O registro persistente usa a trava Linux.',
  timeout: 35_000
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'crm-observer-drill-'));
  const privateBody = 'conteudo-sintetico-privado';
  const received = [];
  let ready = false;
  let beforeRestart, afterRestart;
  const endpoint = createServer((request, response) => {
    response.writeHead(ready ? 204 : 503);
    response.end(ready ? undefined : privateBody);
  });

  function launch(port) {
    const command = fileURLToPath(new URL('../../ops/postgres-health-observer.mjs', import.meta.url));
    const child = spawn(process.execPath, [command], {
      env: { ...process.env, CRM_PREVIEW_PORT: String(port), CRM_HEALTH_JOURNAL_DIRECTORY: directory },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const ended = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    lines.on('line', line => received.push(line));
    return { child, ended, lines, get stderr() { return stderr; } };
  }

  async function next(process, expected) {
    const signal = AbortSignal.timeout(12_000);
    const line = await Promise.race([
      once(process.lines, 'line', { signal }).then(([entry]) => entry),
      process.ended.then(([status, cause]) => {
        throw new Error(`Observador saiu antes de ${expected}: ${status ?? cause}.`);
      })
    ]);
    const event = JSON.parse(line);
    assert.equal(event.event, expected);
    return event;
  }

  async function stop(process, signal) {
    if (!process) return;
    process.child.kill(signal);
    const deadline = AbortSignal.timeout(4000);
    try {
      return await Promise.race([
        process.ended,
        once(deadline, 'abort').then(() => { throw new Error('O observador excedeu o prazo de parada.'); })
      ]);
    } finally {
      if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill('SIGKILL');
    }
  }

  try {
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening', { signal: AbortSignal.timeout(3000) });
    const { port } = endpoint.address();
    const file = join(directory, `postgres-observer-${port}`, 'events.jsonl');
    beforeRestart = launch(port);
    const failure = await next(beforeRestart, 'postgres_unready');
    assert.equal(failure.reason, 'unready');
    const { active } = JSON.parse((await readFile(file, 'utf8')).trim());
    assert.equal(active.incident, failure.incident);
    assert.deepEqual(await stop(beforeRestart, 'SIGKILL'), [null, 'SIGKILL']);

    ready = true;
    afterRestart = launch(port);
    const recovery = await next(afterRestart, 'postgres_recovered');
    assert.equal(recovery.incident, failure.incident);
    assert.equal(recovery.observedDurationMs, Date.parse(recovery.observedAt) - active.firstFailure);
    assert.deepEqual(await stop(afterRestart, 'SIGTERM'), [0, null]);
    assert.equal(beforeRestart.stderr + afterRestart.stderr, '');
    const journal = await readFile(file, 'utf8');
    const entries = journal.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(received.map(line => JSON.parse(line)), [failure, recovery]);
    assert.deepEqual(entries.map(entry => entry.event), [failure, recovery]);
    assert.equal(entries[1].active, null);
    assert.equal((await stat(file)).mode & 0o077, 0);
    assert.ok(!journal.includes(privateBody) && received.every(line => !line.includes(privateBody)));
  } finally {
    try {
      await Promise.all([stop(beforeRestart, 'SIGKILL'), stop(afterRestart, 'SIGKILL')]);
    } finally {
      try {
        if (endpoint.listening) {
          const closed = once(endpoint, 'close');
          endpoint.close();
          await closed;
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
});
