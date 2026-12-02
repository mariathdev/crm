import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { deterministicImportBatchId } from '../import/batches.js';
import { isLegacyAttachmentMetadata } from '../legacy/history.js';
import { maximumAttachmentBytes } from '../inbox/message-attachments.js';

const boundedText = (field, limit) => `CASE WHEN typeof(${field})='text' AND length(CAST(${field} AS BLOB))<=${limit} THEN ${field} END`;
const safeInteger = field => `CASE WHEN typeof(${field})='integer' AND ${field} BETWEEN 1 AND 9007199254740991 THEN ${field} END`;
const originFields = `${safeInteger('s.id')} AS id,${safeInteger('s.lead_id')} AS lead_id,
  ${boundedText('s.due_at', 64)} AS due_at,${boundedText('s.body', 16000)} AS body,
  ${safeInteger('s.audio_id')} AS audio_id,s.audio_id IS NOT NULL AS has_media,
  ${boundedText('s.channel_id', 64)} AS channel_id,s.channel_id IS NOT NULL AS has_channel,
  ${boundedText('s.sender_user_id', 64)} AS sender_user_id,${boundedText('s.status', 64)} AS status,
  ${boundedText('s.blocked_reason', 128)} AS blocked_reason,s.blocked_reason IS NOT NULL AS has_reason`;
const originScope = `FROM scheduled_messages s
  JOIN leads l ON l.id=s.lead_id AND l.channel='demo'
  WHERE s.campaign_id IS NULL AND s.run_id IS NULL AND s.automation_kind IS NULL AND s.account='demo'
    AND NOT EXISTS (SELECT 1 FROM auto_sessions a WHERE a.job_id=s.id)`;
const invalid = () => Object.assign(new Error('O agendamento de origem não possui evidência suficiente.'), { code: 'DEMO_LEGACY_SCHEDULE_INVALID' });
const actorPattern = /^(?:owner|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

export function legacyDemoScheduleHistory(source) {
  const recovered = source.prepare("SELECT 1 FROM sqlite_schema WHERE name='recovered_manual_sends' AND type='table'").get();
  const optional = ['run_id','step_no','delay_seconds','campaign_id','automation_kind','channel_id','sender_user_id','blocked_reason'];
  const columns = new Set(source.prepare('PRAGMA table_info(scheduled_messages)').all().map(row => row.name));
  const select = optional.map(field => columns.has(field) ? 's.' + field : 'NULL AS ' + field);
  const records = source.prepare(`SELECT s.id,s.lead_id,s.due_at,s.body,s.audio_id,s.account,s.status,${select.join(',')},l.address AS source_address,
    ${recovered ? 'r.intent_id' : 'NULL'} AS recovered_intent
    FROM scheduled_messages s JOIN leads l ON l.id=s.lead_id AND l.channel='demo'
    ${recovered ? 'LEFT JOIN recovered_manual_sends r ON r.schedule_id=s.id' : ''}
    ORDER BY s.lead_id,s.due_at DESC,s.id`);
  return function* iterate() {
    for (const { id, recovered_intent, source_address, ...data } of records.iterate()) {
      yield { sourceId: id, sourceAddress: source_address, record: { id: recovered_intent ?? id, ...data } };
    }
  };
}

export function legacyDemoScheduleReaders(source) {
  const readJob = source.prepare(`SELECT ${originFields} ${originScope} AND s.id=?`);
  const outstanding = source.prepare(`SELECT ${originFields} ${originScope} AND s.status IN ('pending','sending','uncertain') ORDER BY s.id`);
  const media = source.prepare(`SELECT a.bytes,d.id IS NOT NULL AS detailed,
    ${boundedText('d.kind', 32)} AS kind,${boundedText('d.name', 960)} AS name,${boundedText('d.mime', 480)} AS mime FROM audio_clips a
    LEFT JOIN attachment_details d ON d.id=a.id WHERE a.id=? AND typeof(a.bytes)='blob' AND length(a.bytes) BETWEEN 1 AND ?`);

  function prepare(row) {
    const date = new Date(row.due_at);
    if (!Number.isSafeInteger(row.id) || row.id < 1 || !Number.isSafeInteger(row.lead_id) || row.lead_id < 1
      || typeof row.due_at !== 'string' || !Number.isFinite(date.getTime()) || row.due_at !== date.toISOString()
      || typeof row.body !== 'string' || row.body.length > 4000 || !row.body.isWellFormed() || (!row.audio_id && !row.body.trim())
      || !actorPattern.test(row.sender_user_id) || ![null, 'demo'].includes(row.channel_id)
      || (row.has_media && !row.audio_id) || (row.has_channel && row.channel_id === null)
      || (row.has_reason && row.blocked_reason === null)) throw invalid();
    let upload;
    if (row.audio_id !== null) {
      const object = media.get(row.audio_id, maximumAttachmentBytes);
      if (!object) throw invalid();
      const { bytes, detailed, kind, name, mime } = object;
      try {
        const metadata = !detailed
          ? { kind: 'audio', name: 'Áudio.ogg', mime: 'audio/ogg' } : { kind, name, mime };
        if (!isLegacyAttachmentMetadata(metadata)) throw invalid();
        upload = { ...metadata, bytes: Buffer.from(bytes) };
      } finally { bytes.fill(0); }
    }
    return { legacyScheduleId: String(row.id), leadId: String(row.lead_id), actorId: row.sender_user_id,
      dueAt: row.due_at, body: row.body, channelId: 'demo', upload, state: row.status, reason: row.blocked_reason };
  }

  return { outstanding: () => outstanding.iterate(), prepare, get(id) {
    const row = readJob.get(Number(id));
    if (!row) throw invalid();
    return prepare(row);
  } };
}

/** The cutover caller holds both writer locks. The stock SQLite process stays stopped. */
export async function importDemoLegacySchedules(workspaces, runtimeFor) {
  let imported = 0, replayed = 0, requiresReview = 0;
  for (const { id: workspaceId, directory } of workspaces) {
    const filename = join(directory, 'inbox.sqlite');
    if (!existsSync(filename)) continue;
    const source = new DatabaseSync(filename, { readOnly: true });
    try {
      const readers = legacyDemoScheduleReaders(source);
      for (const row of readers.outstanding()) {
        if (row.status !== 'pending' || row.has_reason) {
          requiresReview += 1;
          continue;
        }
        let job;
        try {
          job = readers.prepare(row);
          const commandId = deterministicImportBatchId(['follow-leadz.crm.demo-legacy-schedule', 1, workspaceId, job.legacyScheduleId]);
          const result = await runtimeFor(workspaceId).importLegacySchedule({ ...job, commandId });
          if (result.replayed) replayed += 1;
          else imported += 1;
        } catch (error) {
          if (!['DEMO_LEGACY_SCHEDULE_INVALID', 'SEND_NOT_AUTHORIZED', 'SEND_SCHEDULE_LIMIT'].includes(error.code)) throw error;
          requiresReview += 1;
        } finally { job?.upload?.bytes.fill(0); }
      }
    } finally { source.close(); }
  }
  return { workspaces: workspaces.length, imported, replayed, requiresReview };
}
