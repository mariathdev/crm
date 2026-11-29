import { createManualSendWorker } from './manual-send-worker.js';
import { createSendIntentRepository } from './send-intents.js';

const immediate = '1970-01-01T00:00:00.000Z';

/** Ports must authorize against the active writer and share its transaction for all local writes. */
export function createDurableManualSend({ workspaceId, pool, keyProvider, authorize, send, recordConfirmation }) {
  if (typeof recordConfirmation !== 'function') throw new TypeError('Informe a gravação transacional do histórico.');
  const repository = createSendIntentRepository({ pool, keyProvider, recordConfirmation });
  const run = createManualSendWorker({ repository, authorize, send });
  return async ({ commandId, actorId, leadId, channelId, body, resolveDelivery, assertCurrent }) => {
    const previous = await repository.findManualReplay(workspaceId, { commandId, actorId, leadId, channelId, body });
    let jobId;
    if (previous) {
      // A completed or uncertain attempt remains visible even after the channel changes state.
      jobId = previous.jobId;
      const result = await repository.result(workspaceId, jobId);
      if (['confirmed', 'blocked', 'uncertain'].includes(result?.state)) return result;
    } else {
      const { account: accountId, channelId: selectedChannel } = resolveDelivery();
      // Immediate commands use a stable availability value so retries compare the exact payload.
      const queued = await repository.enqueue(workspaceId, { kind: 'manual-message', commandId, availableAt: immediate,
        actorId, leadId, channelId: selectedChannel, accountId, body }, async tx => {
        assertCurrent();
        const denied = await authorize({ tx, workspaceId, actorId, leadId, channelId: selectedChannel, accountId });
        if (denied !== null) throw Object.assign(new Error('O envio perdeu a autorização.'), { code: 'SEND_NOT_AUTHORIZED' });
      });
      jobId = queued.jobId;
    }
    assertCurrent();
    await run(workspaceId, { jobId });
    const result = await repository.result(workspaceId, jobId);
    return result ?? { state: 'uncertain' };
  };
}
