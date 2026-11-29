import { createManualSendWorker } from './manual-send-worker.js';
import { createSendIntentRepository } from './send-intents.js';
import { describeSendMedia } from './send-media.js';

const immediate = '1970-01-01T00:00:00.000Z';

/** Ports must authorize against the active writer and share its transaction for all local writes. */
export function createDurableManualSend({ workspaceId, pool, keyProvider, authorize, send, recordConfirmation, mediaStore }) {
  if (typeof recordConfirmation !== 'function') throw new TypeError('Informe a gravação transacional do histórico.');
  const repository = createSendIntentRepository({ pool, keyProvider, recordConfirmation });
  const run = createManualSendWorker({ repository, authorize, send });
  return async ({ commandId, actorId, leadId, channelId, body, resolveDelivery, assertCurrent, upload }) => {
    let media = upload && describeSendMedia(upload);
    if (media && !mediaStore) throw new TypeError('Informe o volume cifrado da intenção.');
    if (upload?.prepareBytes) media.sourceSha256 = media.sha256;
    const previous = await repository.findManualReplay(workspaceId, { commandId, actorId, leadId, channelId, body, media });
    let jobId;
    if (previous) {
      // A completed or uncertain attempt remains visible even after the channel changes state.
      jobId = previous.jobId;
      const result = await repository.result(workspaceId, jobId);
      if (['confirmed', 'blocked', 'uncertain'].includes(result?.state)) return result;
    } else {
      const { account: accountId, channelId: selectedChannel } = resolveDelivery();
      const bytes = upload?.prepareBytes ? await upload.prepareBytes() : upload?.bytes;
      // Immediate commands use a stable availability value so retries compare the exact payload.
      try {
        if (upload?.prepareBytes) media = describeSendMedia({ ...upload, bytes, sourceSha256: media.sourceSha256 });
        const queued = await repository.enqueue(workspaceId, { kind: 'manual-message', commandId, availableAt: immediate,
          actorId, leadId, channelId: selectedChannel, accountId, body, ...(media && { media }) }, async (tx, newJobId) => {
          assertCurrent();
          const denied = await authorize({ tx, workspaceId, actorId, leadId, channelId: selectedChannel, accountId });
          if (denied !== null) throw Object.assign(new Error('O envio perdeu a autorização.'), { code: 'SEND_NOT_AUTHORIZED' });
          if (media) {
            await mediaStore.stage(workspaceId, newJobId, media, bytes);
            assertCurrent();
          }
        });
        jobId = queued.jobId;
      } finally { if (bytes !== upload?.bytes) bytes?.fill(0); }
    }
    assertCurrent();
    await run(workspaceId, { jobId });
    const result = await repository.result(workspaceId, jobId);
    return result ?? { state: 'uncertain' };
  };
}
