import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isCanonicalWhatsAppPhoneAddress } from '../../leads/contacts.js';
import { isPostgresWorkspaceId, postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';
import { sameSendMedia, validSendMediaDescriptor } from './media.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reference = /^[a-zA-Z0-9][a-zA-Z0-9_.:@+-]{0,127}$/;
const purpose = 'send-intent';
const intentKinds = new Set(['manual-message', 'campaign-message']);
const blockedReasons = new Set(['membership_inactive', 'reply_denied', 'lead_out_of_scope', 'destination_unavailable', 'suppressed', 'schedule_unverified']);
const scheduleColumns = `job.id, job.kind, job.command_id, job.available_at, job.state, job.blocked_reason,
  job.envelope_version, job.key_id, job.nonce, job.tag, job.ciphertext, schedule.legacy_schedule_id::text AS legacy_schedule_id`;
const restoredHold = `EXISTS (SELECT 1 FROM crm.manual_send_restore_holds hold
  WHERE hold.workspace_id=job.workspace_id AND hold.intent_id=job.id)`;
class CampaignAttemptDeferred extends Error {}

function checkWorkspace(workspaceId) {
  if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe a empresa autorizada para a intenção de envio.');
}

function isUuid(value) {
  return typeof value === 'string' && uuid.test(value);
}

function validLegacyScheduleId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

function isReference(value) {
  return typeof value === 'string' && reference.test(value);
}

function parseCommand(command) {
  if (!command || typeof command !== 'object' || Object.keys(command).length
    !== 8 + ['media', 'scheduled', 'legacyScheduleId', 'usedDraft', 'campaignId', 'whatsappRecipient'].filter(field => Object.hasOwn(command, field)).length) {
    throw new TypeError('Informe o comando de envio manual completo.');
  }
  const { kind, commandId, availableAt, actorId, leadId, channelId, accountId, body, media, scheduled, legacyScheduleId, usedDraft, campaignId, whatsappRecipient } = command;
  const campaign = kind === 'campaign-message';
  if (!intentKinds.has(kind) || !isUuid(commandId) || !(actorId === 'owner' || isUuid(actorId))
    || !isReference(channelId) || !isReference(accountId)
    || (campaign ? !isUuid(campaignId) || media || scheduled || legacyScheduleId || usedDraft : Object.hasOwn(command, 'campaignId'))
    || (Object.hasOwn(command, 'whatsappRecipient') && (campaign || !isCanonicalWhatsAppPhoneAddress(whatsappRecipient)))
    || (Object.hasOwn(command, 'media') && !validSendMediaDescriptor(media))
    || (Object.hasOwn(command, 'scheduled') && scheduled !== true)
    || (Object.hasOwn(command, 'legacyScheduleId') && (!scheduled || !validLegacyScheduleId(legacyScheduleId)))
    || (Object.hasOwn(command, 'usedDraft') && (usedDraft !== true || media || scheduled))
    || typeof body !== 'string' || body.length > 4000 || (!media && !body.trim()) || !body.isWellFormed()) {
    throw new TypeError('Informe os identificadores e o conteúdo do envio manual.');
  }
  const timestamp = typeof availableAt === 'string' ? new Date(availableAt) : new Date(NaN);
  if (!Number.isFinite(timestamp.getTime()) || availableAt !== timestamp.toISOString()) {
    throw new TypeError('Informe o horário do envio em UTC com precisão de milissegundos.');
  }
  const contact = postgresRecordId(leadId);
  if (BigInt(contact) < 1n) throw new TypeError('Informe um lead válido para o envio.');
  return { kind, commandId, availableAt, payload: { actorId, leadId: contact, channelId, accountId, body,
    ...(media && { media }), ...(scheduled && { scheduled }), ...(legacyScheduleId && { legacyScheduleId }), ...(usedDraft && { usedDraft }),
    ...(campaign && { campaignId }), ...(whatsappRecipient && { whatsappRecipient }) } };
}

function encryptionContext(workspaceId, { id, kind, commandId, availableAt }) {
  return { workspaceId, purpose, recordId: [id, kind, commandId, availableAt] };
}

function describeIntent(row) {
  return { id: row.id, kind: row.kind, commandId: row.command_id, availableAt: row.available_at.toISOString() };
}

function envelopeFrom(row) {
  return { version: row.envelope_version, keyId: row.key_id, nonce: row.nonce, tag: row.tag, ciphertext: row.ciphertext };
}

function receiptContext(workspaceId, { jobId, attemptId, leaseId }) {
  return { workspaceId, purpose: 'send-receipt', recordId: [jobId, attemptId, leaseId] };
}

function receiptEnvelope(row) {
  return { version: row.receipt_version, keyId: row.receipt_key_id, nonce: row.receipt_nonce,
    tag: row.receipt_tag, ciphertext: row.receipt_ciphertext };
}

function checkAttempt({ jobId, attemptId, leaseId }) {
  if (![jobId, attemptId, leaseId].every(isUuid)) throw new TypeError('Informe a intenção, a tentativa e a posse.');
}

function matchesSendDestination(payload, evidence) {
  return payload.leadId === evidence.leadId && payload.channelId === evidence.channelId &&
    payload.accountId === evidence.accountId && payload.whatsappRecipient === evidence.whatsappRecipient;
}

function parseReceipt(receipt) {
  if (receipt?.accepted !== true || !isReference(receipt.channelId) || !isReference(receipt.accountId)
    || typeof receipt.leadId !== 'string' || !/^[1-9]\d{0,18}$/.test(receipt.leadId)
    || typeof receipt.providerReference !== 'string' || !receipt.providerReference.trim()
    || receipt.providerReference.length > 256 || !receipt.providerReference.isWellFormed()
    || (Object.hasOwn(receipt, 'whatsappRecipient') && !isCanonicalWhatsAppPhoneAddress(receipt.whatsappRecipient))
    || /[\u0000-\u001F\u007F]/.test(receipt.providerReference)) return null;
  const { leadId, channelId, accountId, providerReference, whatsappRecipient } = receipt;
  return { leadId, channelId, accountId, providerReference, ...(whatsappRecipient && { whatsappRecipient }) };
}

/** Callers obtain the workspace and author from authenticated context and authorize the resource before enqueueing. */
export function createSendIntentRepository({ pool, keyProvider, recordConfirmation, recordCampaignStart }) {
  if (recordConfirmation !== undefined && typeof recordConfirmation !== 'function') {
    throw new TypeError('Informe o gravador transacional da confirmação.');
  }
  if (recordCampaignStart !== undefined && typeof recordCampaignStart !== 'function') {
    throw new TypeError('Informe o gravador transacional do início da campanha.');
  }
  const encryption = createRecordEncryption(keyProvider);
  async function schedulePayload(workspaceId, contactId, row) {
    const intent = describeIntent(row);
    const payload = await encryption.open(encryptionContext(workspaceId, intent), envelopeFrom(row));
    if (contactId !== payload.leadId || !payload.historyRequired || payload.scheduled !== true
      || (payload.legacyScheduleId ?? null) !== row.legacy_schedule_id) return null;
    return payload;
  }

  async function openSchedule(workspaceId, contactId, row) {
    const payload = await schedulePayload(workspaceId, contactId, row);
    if (!payload) return null;
    const { body, media, accountId, channelId, legacyScheduleId } = payload;
    const state = row.restored_hold ? 'paused' : ({ started: 'sending', reserved: 'sending', confirmed: 'sent' }[row.state] ?? row.state);
    return { id: legacyScheduleId ? Number(legacyScheduleId) : row.id, due_at: row.available_at.toISOString(), body, status: state, blocked_reason: row.blocked_reason,
      channel_id: channelId, account: accountId,
      ...(media && { attachment: { kind: media.kind, name: media.name, mime: media.mime } }) };
  }

  return {
    /** applyBusinessChange may use only this transaction for persistence. External effects follow startAttempt. */
    async enqueue(workspaceId, command, applyBusinessChange, transaction) {
      checkWorkspace(workspaceId);
      if (typeof applyBusinessChange !== 'function') throw new TypeError('Informe a alteração de negócio transacional.');
      const { kind, commandId, availableAt, payload } = parseCommand(command);
      if ((payload.media || payload.scheduled || payload.usedDraft || payload.campaignId) && !recordConfirmation) throw new TypeError('Informe a gravação transacional do histórico.');
      if (recordConfirmation) payload.historyRequired = true;
      const intent = { id: randomUUID(), kind, commandId, availableAt };
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(encryptionContext(workspaceId, intent), payload);

      const enqueueInTransaction = async tx => {
        // At READ COMMITTED the replay lookup uses a fresh snapshot after the unique constraint resolves the race.
        const inserted = await tx.query(`
          INSERT INTO crm.send_intents (
            workspace_id, id, kind, command_id, available_at, envelope_version, key_id, nonce, tag, ciphertext, campaign_link_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          ON CONFLICT (workspace_id, kind, command_id) DO NOTHING
        `, [workspaceId, intent.id, kind, commandId, availableAt, version, keyId, nonce, tag, ciphertext, payload.campaignId ? intent.id : null]);
        if (inserted.rowCount) {
          await applyBusinessChange(tx, intent.id);
          return null;
        }
        const { rows: [row] } = await tx.query(`
          SELECT id, kind, command_id, available_at, envelope_version, key_id, nonce, tag, ciphertext
          FROM crm.send_intents WHERE workspace_id = $1 AND kind = $2 AND command_id = $3
        `, [workspaceId, kind, commandId]);
        if (!row) throw new Error('A intenção existente não pôde ser localizada.');
        return row;
      };
      const existing = transaction ? await enqueueInTransaction(transaction) : await withWorkspaceTransaction(pool, workspaceId, enqueueInTransaction);
      if (!existing) return { jobId: intent.id, availableAt, replayed: false };

      const original = describeIntent(existing);
      const originalPayload = await encryption.open(encryptionContext(workspaceId, original), envelopeFrom(existing));
      const { media: originalMedia, ...originalCommand } = originalPayload;
      const { media, ...replayedCommand } = payload;
      if (original.availableAt !== availableAt || !isDeepStrictEqual(originalCommand, replayedCommand) || !sameSendMedia(originalMedia, media)) {
        throw Object.assign(new Error('A chave do comando já está vinculada a outro envio.'), { code: 'SEND_COMMAND_CONFLICT' });
      }
      return { jobId: original.id, availableAt, replayed: true };
    },

    /** The HTTP caller has revalidated access to the lead before matching a previous command. */
    async findManualReplay(workspaceId, { commandId, actorId, leadId, channelId, body, media, availableAt, scheduled = false, legacyScheduleId, usedDraft = false }) {
      if (!isUuid(commandId)) throw new TypeError('Informe uma chave de comando válida.');
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        SELECT id, kind, command_id, available_at, envelope_version, key_id, nonce, tag, ciphertext
        FROM crm.send_intents WHERE workspace_id=$1 AND kind='manual-message' AND command_id=$2
      `, [workspaceId, commandId]));
      if (!row) return null;
      const original = describeIntent(row);
      const payload = await encryption.open(encryptionContext(workspaceId, original), envelopeFrom(row));
      if (original.availableAt !== availableAt || Boolean(payload.scheduled) !== scheduled
        || payload.legacyScheduleId !== legacyScheduleId || Boolean(payload.usedDraft) !== usedDraft
        || !payload.historyRequired || payload.actorId !== actorId || payload.leadId !== leadId
        || payload.body !== body || !sameSendMedia(payload.media, media) || (channelId && payload.channelId !== channelId)) {
        throw Object.assign(new Error('A chave do comando já está vinculada a outro envio.'), { code: 'SEND_COMMAND_CONFLICT' });
      }
      return { jobId: original.id };
    },

    async linkScheduleInTransaction(tx, workspaceId, contact, jobId, legacyScheduleId = null) {
      const contactId = postgresRecordId(contact);
      await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('crm.schedule:' || $1 || ':' || $2, 0))", [workspaceId, contactId]);
      const { rows: [count] } = await tx.query(`SELECT count(*)::int AS pending FROM crm.manual_scheduled_sends schedule
        JOIN crm.send_intents job ON job.workspace_id=schedule.workspace_id AND job.id=schedule.intent_id
        WHERE schedule.workspace_id=$1 AND schedule.contact_id=$2 AND job.state IN ('pending', 'reserved', 'started')`, [workspaceId, contactId]);
      if (count.pending >= 50) throw Object.assign(new Error('Limite de agendamentos atingido.'), { code: 'SEND_SCHEDULE_LIMIT' });
      await tx.query('INSERT INTO crm.manual_scheduled_sends(workspace_id,contact_id,intent_id,legacy_schedule_id) VALUES($1,$2,$3,$4)',
        [workspaceId, contactId, jobId, legacyScheduleId]);
    },

    async schedules(workspaceId, contact, { jobId = null } = {}) {
      const contactId = postgresRecordId(contact);
      if (jobId !== null && !isUuid(jobId)) throw new TypeError('Informe a intenção agendada.');
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows } = await tx.query(`SELECT ${scheduleColumns}, ${restoredHold}
            AND job.state IN ('pending','reserved') AS restored_hold FROM crm.manual_scheduled_sends schedule
          JOIN crm.send_intents job ON job.workspace_id=schedule.workspace_id AND job.id=schedule.intent_id
          WHERE schedule.workspace_id=$1 AND schedule.contact_id=$2 AND ($3::uuid IS NULL OR job.id=$3)
          ORDER BY job.state IN ('pending','reserved','started') DESC, job.available_at DESC, job.id LIMIT 100`, [workspaceId, contactId, jobId]);
        const schedules = [];
        for (const row of rows) {
          const schedule = await openSchedule(workspaceId, contactId, row);
          if (schedule) schedules.push(schedule);
        }
        return schedules;
      });
    },

    async cancelSchedule(workspaceId, contact, jobId, assertCurrent) {
      const legacyId = validLegacyScheduleId(jobId) ? jobId : null;
      const intentId = isUuid(jobId) ? jobId : null;
      if (typeof assertCurrent !== 'function') throw new TypeError('Informe o agendamento autorizado.');
      if (!intentId && !legacyId) return false;
      const contactId = postgresRecordId(contact);
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows: [row] } = await tx.query(`SELECT ${scheduleColumns} FROM crm.manual_scheduled_sends schedule
          JOIN crm.send_intents job ON job.workspace_id=schedule.workspace_id AND job.id=schedule.intent_id
          WHERE schedule.workspace_id=$1 AND schedule.contact_id=$2 AND (job.id=$3 OR schedule.legacy_schedule_id=$4)
            AND job.state IN ('pending','reserved','blocked')
          FOR UPDATE OF job`, [workspaceId, contactId, intentId, legacyId]);
        if (!row || !await openSchedule(workspaceId, contactId, row)) return false;
        await assertCurrent(tx);
        const cancelled = await tx.query(`UPDATE crm.send_intents job SET state='cancelled', lease_id=NULL, lease_expires_at=NULL, blocked_reason=NULL
          WHERE workspace_id=$1 AND id=$2 AND NOT EXISTS (SELECT 1 FROM crm.send_attempts attempt
            WHERE attempt.workspace_id=job.workspace_id AND attempt.intent_id=job.id)`, [workspaceId, row.id]);
        return cancelled.rowCount === 1;
      });
    },

    async schedulesForRollback(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows } = await tx.query(`SELECT ${scheduleColumns}, schedule.contact_id::text AS contact_id FROM crm.send_intents job
          LEFT JOIN crm.manual_scheduled_sends schedule ON schedule.workspace_id=job.workspace_id AND schedule.intent_id=job.id
          WHERE job.workspace_id=$1 ORDER BY schedule.legacy_schedule_id,job.id`, [workspaceId]);
        const schedules = [];
        for (const row of rows) {
          const payload = await encryption.open(encryptionContext(workspaceId, describeIntent(row)), envelopeFrom(row));
          if (payload.scheduled !== true && payload.legacyScheduleId === undefined && row.legacy_schedule_id === null) continue;
          if (!payload.historyRequired || payload.scheduled !== true
            || (payload.legacyScheduleId !== undefined && !validLegacyScheduleId(payload.legacyScheduleId))
            || (payload.legacyScheduleId ?? null) !== row.legacy_schedule_id || payload.leadId !== row.contact_id) {
            throw Object.assign(new Error('O agendamento de origem diverge da intenção.'), { code: 'DEMO_ROLLBACK_MISMATCH' });
          }
          schedules.push({ ...payload, jobId: row.id, dueAt: row.available_at.toISOString(), state: row.state, reason: row.blocked_reason });
        }
        return schedules;
      });
    },

    async reserveNext(workspaceId, { leaseMs = 30_000, jobId = null, scheduledOnly = false, kind = 'manual-message' } = {}) {
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 15 * 60_000) {
        throw new TypeError('Informe um prazo de reserva entre 1 ms e 15 minutos.');
      }
      if (jobId !== null && !isUuid(jobId)) throw new TypeError('Informe uma intenção válida para a reserva.');
      if (!intentKinds.has(kind) || (kind === 'campaign-message' && (!jobId || scheduledOnly))) {
        throw new TypeError('Informe uma intenção vinculada à campanha.');
      }
      const leaseId = randomUUID();
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        WITH next_intent AS (
          SELECT job.id FROM crm.send_intents job
          WHERE job.workspace_id = $1 AND available_at <= pg_catalog.statement_timestamp()
            AND job.kind = $6
            AND NOT ${restoredHold}
            AND ($4::uuid IS NULL OR job.id = $4)
            AND (NOT $5::boolean OR EXISTS (SELECT 1 FROM crm.manual_scheduled_sends schedule
              WHERE schedule.workspace_id=job.workspace_id AND schedule.intent_id=job.id))
            AND state IN ('pending', 'reserved')
            AND (state = 'pending' OR lease_expires_at <= pg_catalog.statement_timestamp())
          ORDER BY available_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        UPDATE crm.send_intents AS job
        SET state = 'reserved', lease_id = $2,
            lease_expires_at = pg_catalog.clock_timestamp() + ($3::integer * INTERVAL '1 millisecond')
        FROM next_intent
        WHERE job.workspace_id = $1 AND job.id = next_intent.id
        RETURNING job.id, job.kind, job.command_id, job.available_at, job.lease_expires_at
      `, [workspaceId, leaseId, leaseMs, jobId, scheduledOnly, kind]));
      if (!row) return null;

      const intent = describeIntent(row);
      return {
        jobId: intent.id, kind: intent.kind, commandId: intent.commandId, availableAt: intent.availableAt,
        leaseId, leaseExpiresAt: row.lease_expires_at.toISOString(), ...(scheduledOnly && { scheduledOnly: true })
      };
    },

    /** The authorizer protects mutable permissions through this transaction. An attempt authorizes one call. */
    async startAttempt(workspaceId, { jobId, leaseId, scheduledOnly = false }, authorize) {
      if (!isUuid(jobId) || !isUuid(leaseId)) throw new TypeError('Informe a intenção e o identificador da posse.');
      if (typeof authorize !== 'function') throw new TypeError('Informe a revalidação de envio.');
      const attemptId = randomUUID();
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows: [held] } = await tx.query(`
          SELECT id, kind, command_id, available_at, envelope_version, key_id, nonce, tag, ciphertext
          FROM crm.send_intents AS job
          WHERE workspace_id = $1 AND id = $2 AND lease_id = $3 AND state = 'reserved'
            AND NOT ${restoredHold}
          FOR UPDATE
        `, [workspaceId, jobId, leaseId]);
        if (!held) return null;

        const intent = describeIntent(held);
        const payload = await encryption.open(encryptionContext(workspaceId, intent), envelopeFrom(held));
        if (payload.historyRequired && !recordConfirmation) return null;
        const { actorId, leadId, channelId, accountId, campaignId, whatsappRecipient } = payload;
        if (intent.kind === 'campaign-message' && (!isUuid(campaignId) || !recordCampaignStart)) return null;
        let reason = null;
        if (scheduledOnly || payload.scheduled) {
          const { rowCount } = await tx.query(`SELECT 1 FROM crm.manual_scheduled_sends WHERE workspace_id=$1 AND intent_id=$2 AND contact_id=$3
            AND legacy_schedule_id IS NOT DISTINCT FROM $4::bigint`, [workspaceId, jobId, leadId, payload.legacyScheduleId ?? null]);
          if (!payload.scheduled || rowCount !== 1) reason = 'schedule_unverified';
        }
        reason ??= await authorize({ tx, workspaceId, actorId, leadId, channelId, accountId, ...(campaignId && { campaignId, jobId }),
          ...(whatsappRecipient && { whatsappRecipient }) });
        if (reason !== null) {
          if (!blockedReasons.has(reason)) throw new TypeError('A autorização deve devolver um motivo conhecido ou null.');
          const blocked = await tx.query(`
            UPDATE crm.send_intents SET state = 'blocked', blocked_reason = $4
            WHERE workspace_id = $1 AND id = $2 AND lease_id = $3 AND state = 'reserved'
              AND lease_expires_at > pg_catalog.clock_timestamp()
          `, [workspaceId, jobId, leaseId, reason]);
          return blocked.rowCount ? { jobId, state: 'blocked', reason } : null;
        }

        // Check the database clock after the lock and authorization have completed.
        const { rows: [attempt] } = await tx.query(`
          WITH started AS (
            UPDATE crm.send_intents SET state = 'started'
            WHERE workspace_id = $1 AND id = $2 AND lease_id = $3 AND state = 'reserved'
              AND lease_expires_at > pg_catalog.clock_timestamp()
            RETURNING workspace_id, id, lease_id
          )
          INSERT INTO crm.send_attempts (workspace_id, id, intent_id, lease_id)
          SELECT workspace_id, $4, id, lease_id FROM started
          RETURNING started_at
        `, [workspaceId, jobId, leaseId, attemptId]);
        if (!attempt) return null;
        if (campaignId && !await recordCampaignStart({ tx, workspaceId, campaignId, jobId, attemptId })) {
          throw new CampaignAttemptDeferred();
        }
        return { jobId, attemptId, startedAt: attempt.started_at.toISOString(),
          job: Object.freeze({ jobId, actorId, leadId, channelId, accountId, body: payload.body, ...(payload.media && { media: payload.media }),
            ...(whatsappRecipient && { whatsappRecipient }) }) };
      }).catch(error => {
        if (error instanceof CampaignAttemptDeferred) return null;
        throw error;
      });
    },

    async reconcileExpired(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const result = await tx.query(`
          WITH expired AS (
            SELECT id FROM crm.send_intents WHERE workspace_id = $1 AND state = 'started'
              AND lease_expires_at <= pg_catalog.statement_timestamp()
            ORDER BY lease_expires_at, id LIMIT 100 FOR UPDATE SKIP LOCKED
          )
          UPDATE crm.send_intents job SET state = 'uncertain', uncertain_reason = 'lease_expired'
          FROM expired WHERE job.workspace_id = $1 AND job.id = expired.id
        `, [workspaceId]);
        return result.rowCount;
      });
    },

    async markUncertain(workspaceId, identity) {
      checkAttempt(identity);
      const { jobId, attemptId, leaseId } = identity;
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const result = await tx.query(`
          UPDATE crm.send_intents job SET state = 'uncertain', uncertain_reason = 'transport_unconfirmed'
          WHERE job.workspace_id = $1 AND job.id = $2 AND job.lease_id = $3 AND job.state = 'started'
            AND EXISTS (SELECT 1 FROM crm.send_attempts a WHERE a.workspace_id = job.workspace_id
              AND a.intent_id = job.id AND a.lease_id = job.lease_id AND a.id = $4)
        `, [workspaceId, jobId, leaseId, attemptId]);
        return result.rowCount > 0;
      });
    },

    async attemptState(workspaceId, identity) {
      checkAttempt(identity);
      const { jobId, attemptId, leaseId } = identity;
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        SELECT job.state FROM crm.send_intents job
        JOIN crm.send_attempts attempt ON attempt.workspace_id = job.workspace_id
          AND attempt.intent_id = job.id AND attempt.lease_id = job.lease_id
        WHERE job.workspace_id = $1 AND job.id = $2 AND job.lease_id = $3 AND attempt.id = $4
      `, [workspaceId, jobId, leaseId, attemptId]));
      return row?.state ?? null;
    },

    /** Called only after a successful scoped enqueue or replay authorizes this exact intent. */
    async result(workspaceId, jobId, { includeMessage = false } = {}) {
      if (!isUuid(jobId)) throw new TypeError('Informe uma intenção válida.');
      const { rows: [row] } = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
        SELECT job.id, job.kind, job.command_id, job.available_at, job.state, job.lease_id,
          job.envelope_version, job.key_id, job.nonce, job.tag, job.ciphertext, a.id AS attempt_id,
          ${restoredHold} AND job.state IN ('pending','reserved') AS restored_hold,
          a.receipt_version, a.receipt_key_id, a.receipt_nonce, a.receipt_tag, a.receipt_ciphertext
        FROM crm.send_intents job LEFT JOIN crm.send_attempts a ON a.workspace_id = job.workspace_id
          AND a.intent_id = job.id AND a.lease_id = job.lease_id
        WHERE job.workspace_id = $1 AND job.id = $2
      `, [workspaceId, jobId]));
      if (row?.state !== 'confirmed') return row ? { state: row.restored_hold ? 'paused' : row.state } : null;
      const identity = { jobId, attemptId: row.attempt_id, leaseId: row.lease_id };
      const receipt = await encryption.open(receiptContext(workspaceId, identity), receiptEnvelope(row));
      const payload = await encryption.open(encryptionContext(workspaceId, describeIntent(row)), envelopeFrom(row));
      if (!matchesSendDestination(payload, receipt)) throw new Error('O recibo diverge do comando de envio.');
      const result = { state: row.state, externalId: receipt.providerReference };
      if (!includeMessage) return result;
      const { leadId, actorId, accountId, channelId, body, media, legacyScheduleId, scheduled } = payload;
      return { ...result, leadId, actorId, accountId, channelId, body, ...(media && { media }), ...(scheduled && { scheduled }),
        ...(legacyScheduleId && { legacyScheduleId }) };
    },

    async confirmReceipt(workspaceId, identity, receipt) {
      checkAttempt(identity);
      const evidence = parseReceipt(receipt);
      if (!evidence) return false;
      const { jobId, attemptId, leaseId } = identity;
      const context = receiptContext(workspaceId, identity);
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows: [row] } = await tx.query(`
          SELECT job.id, job.kind, job.command_id, job.available_at, job.state,
            job.envelope_version, job.key_id, job.nonce, job.tag, job.ciphertext,
            a.confirmed_at, a.receipt_version, a.receipt_key_id, a.receipt_nonce, a.receipt_tag, a.receipt_ciphertext
          FROM crm.send_intents job JOIN crm.send_attempts a ON a.workspace_id = job.workspace_id
            AND a.intent_id = job.id AND a.lease_id = job.lease_id
          WHERE job.workspace_id = $1 AND job.id = $2 AND job.lease_id = $3 AND a.id = $4
            AND job.state IN ('started', 'uncertain', 'confirmed')
          FOR UPDATE OF job, a
        `, [workspaceId, jobId, leaseId, attemptId]);
        if (!row) return false;
        const payload = await encryption.open(encryptionContext(workspaceId, describeIntent(row)), envelopeFrom(row));
        if (!matchesSendDestination(payload, evidence)) return false;
        if (row.state === 'confirmed') {
          return isDeepStrictEqual(await encryption.open(context, receiptEnvelope(row)), evidence);
        }
        if (payload.historyRequired) {
          if (!recordConfirmation) return false;
          const { actorId, leadId, channelId, accountId, body, media, usedDraft, campaignId } = payload;
          const saved = await recordConfirmation({
            tx, workspaceId, jobId, attemptId,
            message: Object.freeze({ actorId, leadId, channelId, accountId, body, ...(media && { media }), ...(usedDraft && { usedDraft }),
              ...(campaignId && { campaignId }), providerReference: evidence.providerReference })
          });
          if (saved?.contactId !== leadId || typeof saved.messageId !== 'string' || BigInt(postgresRecordId(saved.messageId)) < 1n) {
            throw Object.assign(new Error('O histórico da confirmação não foi registrado.'), { code: 'SEND_HISTORY_UNCONFIRMED' });
          }
        }

        const envelope = await encryption.seal(context, evidence);
        await tx.query(`
          UPDATE crm.send_attempts SET confirmed_at = pg_catalog.clock_timestamp(), receipt_version = $4,
            receipt_key_id = $5, receipt_nonce = $6, receipt_tag = $7, receipt_ciphertext = $8
          WHERE workspace_id = $1 AND id = $2 AND lease_id = $3
        `, [workspaceId, attemptId, leaseId, envelope.version, envelope.keyId, envelope.nonce, envelope.tag, envelope.ciphertext]);
        await tx.query(`
          UPDATE crm.send_intents SET state = 'confirmed', uncertain_reason = NULL WHERE workspace_id = $1 AND id = $2
        `, [workspaceId, jobId]);
        return true;
      });
    }
  };
}
