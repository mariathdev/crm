import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openCrm } from '../crm.js';
import { withWorkspaceTransaction } from './postgres.js';
import { targetAttachmentId } from './legacy-history.js';
import { legacyDemoScheduleReaders } from './demo-legacy-schedules.js';
import { describeSendMedia, sameSendMedia } from './send-media.js';

const receiptPrefix = 'demo-';
export const demoProviderReference = id => receiptPrefix + id;
const pending = () => Object.assign(new Error('Existem envios sem conciliação no escritor PostgreSQL.'), { code: 'DEMO_ROLLBACK_PENDING' });
const mismatch = () => Object.assign(new Error('O histórico local diverge dos envios confirmados.'), { code: 'DEMO_ROLLBACK_MISMATCH' });

export const demoMediaOffset = 2 ** 52;
export function demoMediaId(messageId) {
  const id = Number(messageId);
  if (!Number.isSafeInteger(id) || id < 1 || id >= demoMediaOffset) throw mismatch();
  return String(demoMediaOffset + id);
}

function matches(row, message) {
  const { account, channelId, senderUserId, senderKind } = message.metadata;
  return String(row.id) === message.id && row.body === message.body && row.created_at === message.createdAt && row.account === account
    && row.channel_id === channelId && row.sender_user_id === senderUserId && row.sender_kind === senderKind
    && (row.audio_id === null ? undefined : String(row.audio_id)) === message.metadata.legacyAttachmentId;
}

function matchesMedia(object, media) {
  return object?.bytes?.length === media.length && object.kind === media.kind && object.name === media.name && object.mime === media.mime
    && createHash('sha256').update(object.bytes).digest('hex') === media.sha256;
}

async function useConfirmedMedia(attachments, workspaceId, message, media, consume) {
  if (!media) {
    if (message.metadata.legacyAttachmentId !== undefined || message.metadata.attachmentId !== undefined) throw mismatch();
    return consume();
  }
  const mediaId = demoMediaId(message.id);
  const id = targetAttachmentId(workspaceId, message.id, mediaId);
  const metadata = message.metadata;
  if (!attachments || metadata.legacyAttachmentId !== mediaId || metadata.attachmentId !== id
    || metadata.attachmentKind !== media.kind || metadata.attachmentName !== media.name || metadata.attachmentMime !== media.mime) throw mismatch();
  const object = await attachments.get(workspaceId, { id, messageId: message.id });
  try {
    if (!matchesMedia(object && { ...object, kind: media.kind }, media)) throw mismatch();
    return await consume({ ...object, id: Number(mediaId), kind: media.kind });
  } finally { object?.bytes.fill(0); }
}

function planLegacySchedules(source, schedules) {
  if (!schedules.length) return new Map();
  const readers = legacyDemoScheduleReaders(source);
  const states = { confirmed: 'sent', cancelled: 'cancelled', blocked: 'blocked' };
  return new Map(schedules.map(schedule => {
    const local = readers.get(schedule.legacyScheduleId);
    try {
      const status = states[schedule.state];
      const reason = status === 'blocked' ? schedule.reason : null;
      const media = local.upload ? describeSendMedia(local.upload) : undefined;
      if (!status || schedule.accountId !== 'demo' || local.leadId !== schedule.leadId || local.actorId !== schedule.actorId
        || local.channelId !== schedule.channelId || local.dueAt !== schedule.dueAt || local.body !== schedule.body
        || !sameSendMedia(media, schedule.media)
        || (local.state === 'pending' ? local.reason !== null : local.state !== status || local.reason !== reason)) throw mismatch();
      return [schedule.jobId, { id: Number(schedule.legacyScheduleId), leadId: Number(schedule.leadId), status, reason,
        pending: local.state === 'pending' }];
    } finally { local.upload?.bytes.fill(0); }
  }));
}

async function planWorkspace({ pool, messages, intents, attachments }, { id: workspaceId, directory }) {
  const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx =>
    tx.query(`SELECT job.id,job.state FROM crm.send_intents job WHERE job.workspace_id=$1
      AND (job.state NOT IN ('blocked','cancelled') OR EXISTS (SELECT 1 FROM crm.send_attempts attempt
        WHERE attempt.workspace_id=job.workspace_id AND attempt.intent_id=job.id))`, [workspaceId]));
  if (rows.some(row => row.state !== 'confirmed')) throw pending();
  const receipts = new Map();
  const legacy = await intents.legacySchedulesForRollback(workspaceId);
  for (const { id } of rows) {
    const result = await intents.result(workspaceId, id, { includeMessage: true });
    if (result?.state !== 'confirmed' || !result.externalId.startsWith(receiptPrefix) || receipts.has(result.externalId)) throw mismatch();
    receipts.set(result.externalId, { ...result, jobId: id });
  }
  const filename = join(directory, 'inbox.sqlite');
  if (!existsSync(filename)) {
    if (receipts.size || legacy.length) throw mismatch();
    return { filename, changes: [], scheduleChanges: [] };
  }
  const source = new DatabaseSync(filename, { readOnly: true });
  try {
    const local = source.prepare(`SELECT id, body, created_at, account, channel_id, sender_user_id, sender_kind, audio_id FROM messages
      WHERE lead_id=? AND direction='out' AND (raw_external_id=? OR external_id=?)`);
    const occupied = source.prepare('SELECT 1 FROM messages WHERE id=?');
    const localMedia = source.prepare('SELECT a.bytes,d.kind,d.name,d.mime FROM audio_clips a JOIN attachment_details d ON d.id=a.id WHERE a.id=?');
    const occupiedMedia = source.prepare('SELECT 1 FROM audio_clips WHERE id=? UNION SELECT 1 FROM attachment_details WHERE id=?');
    const schedules = planLegacySchedules(source, legacy);
    const changes = [];
    for (const { id } of source.prepare("SELECT id FROM leads WHERE channel='demo' ORDER BY id").iterate()) {
      let page, before;
      do {
        page = await messages.page(workspaceId, id, before);
        for (const message of page.messages) {
          if (!message.externalId.startsWith(receiptPrefix)) continue;
          const receipt = receipts.get(message.externalId);
          if (!receipt || message.direction !== 'out' || receipt.channelId !== 'demo' || receipt.accountId !== 'demo'
            || message.contactId !== receipt.leadId || message.metadata?.channelId !== receipt.channelId
            || message.metadata.account !== receipt.accountId || message.metadata.senderKind !== 'human'
            || message.metadata.senderUserId !== receipt.actorId || message.body !== receipt.body) throw mismatch();
          const schedule = schedules.get(receipt.jobId);
          if ((schedule ? String(schedule.id) : undefined) !== receipt.legacyScheduleId || (schedule && schedule.status !== 'sent')) throw mismatch();
          schedules.delete(receipt.jobId);
          receipts.delete(message.externalId);
          const existing = local.all(id, message.externalId, 'channel:demo:' + message.externalId);
          if (existing.length > 1 || (existing[0] && !matches(existing[0], message))) throw mismatch();
          if (schedule && !schedule.pending && !existing.length) throw mismatch();
          await useConfirmedMedia(attachments, workspaceId, message, receipt.media, media => {
            if (!media) return;
            if (existing.length) {
              const previous = localMedia.get(media.id);
              try { if (!matchesMedia(previous, receipt.media)) throw mismatch(); }
              finally { previous?.bytes.fill(0); }
            } else if (occupiedMedia.get(media.id, media.id)) throw mismatch();
          });
          if (!existing.length) {
            const messageId = Number(message.id);
            if (!Number.isSafeInteger(messageId) || messageId < 1 || occupied.get(messageId)) throw mismatch();
            changes.push({ id, message, media: receipt.media, schedule });
          } else if (schedule?.pending) {
            changes.push({ schedule });
          }
        }
        before = page.messages[0]?.id;
      } while (page.hasMore);
    }
    if (receipts.size) throw mismatch();
    if ([...schedules.values()].some(row => row.status === 'sent')) throw mismatch();
    return { workspaceId, filename, changes, scheduleChanges: [...schedules.values()].filter(row => row.pending) };
  } finally { source.close(); }
}

/** Release the marker separately, after verifying the report. The caller holds the writer lock throughout. */
export async function restoreDemoHistory(ports, workspaces) {
  const plans = [];
  for (const scope of workspaces) plans.push(await planWorkspace(ports, scope));
  let restored = 0, restoredSchedules = 0;
  for (const { workspaceId, filename, changes, scheduleChanges } of plans) {
    if (!changes.length && !scheduleChanges.length) continue;
    const crm = openCrm(filename, { externalAutomations: true });
    try {
      for (const { id, message, media, schedule } of changes) {
        if (schedule?.pending) restoredSchedules += 1;
        if (!message) {
          crm.restoreLegacyScheduleState(schedule);
          continue;
        }
        const { account, channelId, senderUserId, senderKind } = message.metadata;
        await useConfirmedMedia(ports.attachments, workspaceId, message, media, restoredMedia =>
          crm.restoreConfirmedOutbound(Number(message.id), id, message.externalId, message.body, account,
            { channelId, userId: senderUserId, senderKind, createdAt: message.createdAt }, restoredMedia, schedule));
        restored += 1;
      }
      for (const schedule of scheduleChanges) {
        crm.restoreLegacyScheduleState(schedule);
        restoredSchedules += 1;
      }
    } finally { crm.close(); }
  }
  for (const scope of workspaces) {
    const verified = await planWorkspace(ports, scope);
    if (verified.changes.length || verified.scheduleChanges.length) throw mismatch();
  }
  return { workspaces: workspaces.length, restored, ...(restoredSchedules && { restoredSchedules }) };
}
