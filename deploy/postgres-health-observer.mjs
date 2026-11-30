import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

/** Require sustained failure and stable recovery before emitting an event. */
export function createPostgresHealthEvents(emit) {
  let incident = null;
  let failures = 0;
  let recoveries = 0;
  let firstFailure;

  return function observe(ready, reason, now = Date.now()) {
    if (!ready) {
      recoveries = 0;
      if (incident) return;
      firstFailure ??= now;
      failures += 1;
      if (failures === 3) {
        incident = randomUUID();
        emit({ event: 'postgres_unready', severity: 'error', incident, reason, observedAt: new Date(now).toISOString() });
      }
      return;
    }
    failures = 0;
    if (incident) {
      recoveries += 1;
      if (recoveries < 2) return;
      emit({ event: 'postgres_recovered', severity: 'info', incident,
        observedAt: new Date(now).toISOString(), observedDurationMs: Math.max(0, now - firstFailure) });
      incident = null;
      recoveries = 0;
    }
    firstFailure = undefined;
  };
}

export async function probePostgresHealth(port, signal, fetcher = fetch) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new TypeError('Informe uma porta local válida.');
  try {
    const result = await fetcher(`http://127.0.0.1:${port}/health/postgres`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]), redirect: 'error', cache: 'no-store'
    });
    await result.body?.cancel();
    if (result.status === 204) return { ready: true };
    return { ready: false, reason: result.status === 503 ? 'unready' : 'unexpected_status' };
  } catch {
    return { ready: false, reason: 'transport' };
  }
}

if (import.meta.main) {
  const port = Number(process.env.CRM_PREVIEW_PORT ?? 4211);
  const shutdown = new AbortController();
  process.once('SIGINT', () => shutdown.abort());
  process.once('SIGTERM', () => shutdown.abort());
  const observe = createPostgresHealthEvents(event => process.stdout.write(JSON.stringify(event) + '\n'));
  while (!shutdown.signal.aborted) {
    const { ready, reason } = await probePostgresHealth(port, shutdown.signal);
    if (shutdown.signal.aborted) break;
    observe(ready, reason);
    try { await sleep(2000, undefined, { signal: shutdown.signal }); }
    catch (error) { if (error.name !== 'AbortError') throw error; }
  }
}
