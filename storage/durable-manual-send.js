import { createManualSendWorker } from './manual-send-worker.js';
import { createSendIntentRepository } from './send-intents.js';
import { describeSendMedia } from './send-media.js';

const immediate = '1970-01-01T00:00:00.000Z';

/** Ports must authorize against the active writer and share its transaction for all local writes. */
export function createDurableManualSend({ workspaceId, pool, keyProvider, authorize, authorizeCampaign, send, recordConfirmation,
  recordCampaignStart, mediaStore, onReconciled }) {
  if (typeof recordConfirmation !== 'function') throw new TypeError('Informe a gravação transacional do histórico.');
  const repository = createSendIntentRepository({ pool, keyProvider, recordConfirmation, recordCampaignStart });
  const run = createManualSendWorker({ repository, authorize, send, onReconciled });
  const runCampaign = authorizeCampaign && createManualSendWorker({ repository, authorize: authorizeCampaign, send, onReconciled });
  async function accept({ commandId, actorId, leadId, channelId, body, resolveDelivery, assertCurrent, upload, dueAt, usedDraft = false }, legacyScheduleId) {
    const availableAt = dueAt ?? immediate;
    let media = upload && describeSendMedia(upload);
    if (media && !mediaStore) throw new TypeError('Informe o volume cifrado da intenção.');
    if (upload?.prepareBytes) media.sourceSha256 = media.sha256;
    const previous = await repository.findManualReplay(workspaceId, { commandId, actorId, leadId, channelId, body, media, availableAt,
      scheduled: Boolean(dueAt), legacyScheduleId, usedDraft });
    let jobId;
    let replayed = Boolean(previous);
    if (previous) {
      // A completed or uncertain attempt remains visible even after the channel changes state.
      jobId = previous.jobId;
      const result = await repository.result(workspaceId, jobId);
      if (!dueAt && ['confirmed', 'blocked', 'uncertain', 'paused'].includes(result?.state)) return result;
      if (legacyScheduleId && media && ['pending', 'reserved'].includes(result?.state)) {
        try {
          await mediaStore.use(workspaceId, jobId, media, () => {});
        } catch (error) {
          if (error.code !== 'ATTACHMENT_OBJECT_MISSING') throw error;
          await mediaStore.stage(workspaceId, jobId, media, upload.bytes);
          await mediaStore.use(workspaceId, jobId, media, () => {});
        }
      }
    } else {
      if (dueAt && !legacyScheduleId && Date.parse(dueAt) <= Date.now()) {
        throw Object.assign(new Error('Escolha uma data e hora futuras.'), { code: 'SEND_SCHEDULE_TIME' });
      }
      const { account: accountId, channelId: selectedChannel, whatsappRecipient } = await resolveDelivery();
      const bytes = upload?.prepareBytes ? await upload.prepareBytes() : upload?.bytes;
      // Immediate commands use a stable availability value so retries compare the exact payload.
      try {
        if (upload?.prepareBytes) media = describeSendMedia({ ...upload, bytes, sourceSha256: media.sourceSha256 });
        const queued = await repository.enqueue(workspaceId, { kind: 'manual-message', commandId, availableAt,
          actorId, leadId, channelId: selectedChannel, accountId, body, ...(media && { media }), ...(dueAt && { scheduled: true }),
          ...(legacyScheduleId && { legacyScheduleId }), ...(usedDraft && { usedDraft }),
          ...(whatsappRecipient !== undefined && { whatsappRecipient }) }, async (tx, newJobId) => {
          await assertCurrent(tx);
          const denied = await authorize({ tx, workspaceId, actorId, leadId, channelId: selectedChannel, accountId,
            ...(whatsappRecipient !== undefined && { whatsappRecipient }) });
          if (denied !== null) throw Object.assign(new Error('O envio perdeu a autorização.'), { code: 'SEND_NOT_AUTHORIZED' });
          if (dueAt) await repository.linkScheduleInTransaction(tx, workspaceId, leadId, newJobId, legacyScheduleId);
          if (media) {
            await mediaStore.stage(workspaceId, newJobId, media, bytes);
            await assertCurrent(tx);
          }
        });
        jobId = queued.jobId;
        replayed = queued.replayed;
      } finally { if (bytes !== upload?.bytes) bytes?.fill(0); }
    }
    await assertCurrent();
    if (dueAt) {
      const [job] = await repository.schedules(workspaceId, leadId, { jobId });
      if (!job) throw new Error('O agendamento confirmado não está disponível.');
      return legacyScheduleId ? { replayed } : job;
    }
    await run(workspaceId, { jobId });
    const result = await repository.result(workspaceId, jobId);
    return result ?? { state: 'uncertain' };
  }
  return {
    accept: command => accept(command),
    importSchedule: (command, legacyScheduleId) => accept(command, legacyScheduleId),
    dispatchScheduled: () => run(workspaceId, { scheduledOnly: true }),
    ...(runCampaign && {
      enqueueCampaign: (tx, command, link) => repository.enqueue(workspaceId, { ...command, kind: 'campaign-message' }, link, tx),
      dispatchCampaign: jobId => runCampaign(workspaceId, { jobId, kind: 'campaign-message' })
    }),
    schedules: leadId => repository.schedules(workspaceId, leadId),
    cancelSchedule: (leadId, jobId, assertCurrent) => repository.cancelSchedule(workspaceId, leadId, jobId, assertCurrent)
  };
}
