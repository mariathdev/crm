import { randomUUID } from 'node:crypto';
import { RequestError } from '../../http/utils.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const envelopeValues = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const runColumns = `run.campaign_id AS "campaignId",run.command_id AS "commandId",run.actor_user_id AS "actorId",
  run.activated_at AS "activatedAt",run.expires_at AS "expiresAt",run.next_at AS "nextAt",run.interval_seconds AS "interval",
  run.paused_after_restore AS paused,run.envelope_version AS version,run.key_id AS "keyId",run.nonce,run.tag,run.ciphertext`;
const context = (workspaceId, run) => ({ workspaceId, purpose: 'operation-campaign-dispatch', recordId: JSON.stringify([
  run.campaignId,run.commandId,run.actorId,run.activatedAt.toISOString(),run.expiresAt.toISOString(),run.interval
]) });

export function createOperationCampaignDispatch({ pool, keyProvider, clock = Date.now }) {
  const encryption = createRecordEncryption(keyProvider);

  async function read(tx, workspaceId, campaignId) {
    const { rows: [row] } = await tx.query(`SELECT ${runColumns} FROM crm.operation_campaign_dispatches run
      WHERE run.workspace_id=$1 AND run.campaign_id=$2`, [workspaceId, campaignId]);
    return row;
  }

  async function open(workspaceId, row) {
    return encryption.open(context(workspaceId, row), row);
  }

  async function proveAudience(tx, workspaceId, run, total) {
    const { recipients } = await open(workspaceId, run);
    const { rows: [proof] } = await tx.query(`SELECT array_agg(item.contact_id::text ORDER BY item.ordinal) AS audience,
      count(*) FILTER (WHERE job.state='confirmed' AND item.message_id IS NOT NULL)::int AS sent,
      count(*) FILTER (WHERE job.state IN ('pending','reserved','started'))::int AS remaining,
      count(*) FILTER (WHERE job.state='uncertain')::int AS uncertain,
      count(*) FILTER (WHERE job.state='blocked')::int AS blocked,
      count(*) FILTER (WHERE job.state='cancelled')::int AS cancelled,
      count(*) FILTER (WHERE (job.state='confirmed') <> (item.message_id IS NOT NULL)
        OR (job.state='confirmed') <> (attempt.confirmed_at IS NOT NULL)
        OR (job.state IN ('started','uncertain','confirmed')) <> (attempt.id IS NOT NULL))::int AS divergent
      FROM crm.operation_campaign_intents item JOIN crm.send_intents job
        ON job.workspace_id=item.workspace_id AND job.id=item.intent_id AND job.kind='campaign-message'
      LEFT JOIN crm.send_attempts attempt ON attempt.workspace_id=job.workspace_id AND attempt.intent_id=job.id AND attempt.lease_id=job.lease_id
      WHERE item.workspace_id=$1 AND item.campaign_id=$2`, [workspaceId, run.campaignId]);
    const { audience, divergent, ...counts } = proof;
    if (!Array.isArray(recipients) || recipients.length !== total || !audience
      || audience.length !== recipients.length || audience.some((id, index) => id !== recipients[index]) || divergent) {
      throw new Error('A campanha diverge das intenções ou do histórico confirmado.');
    }
    return { recipients, counts };
  }

  async function summary(tx, workspaceId, draft) {
    const run = await read(tx, workspaceId, draft.id);
    if (!run) return draft;
    const { counts } = await proveAudience(tx, workspaceId, run, draft.total);
    const status = draft.status === 'cancelled' ? 'cancelled'
      : run.paused ? 'paused' : counts.uncertain ? 'uncertain' : !counts.remaining ? 'finished'
        : Number(run.expiresAt) <= clock() ? 'expired' : 'active';
    return { ...draft, status, ...counts, activatedAt: run.activatedAt.toISOString(), expiresAt: run.expiresAt.toISOString() };
  }

  return {
    summary,
    async activate(tx, workspaceId, actorId, commandId, { draft, input, hasSuppression }, enqueue) {
      if (!uuid.test(commandId ?? '')) throw new RequestError(400, 'Informe uma chave de idempotência para a ativação.');
      const existing = await read(tx, workspaceId, draft.id);
      if (existing) {
        if (existing.actorId !== actorId || existing.commandId !== commandId) throw new RequestError(409, 'Esta campanha já foi ativada.');
        return summary(tx, workspaceId, draft);
      }
      if (draft.status === 'cancelled') throw new RequestError(409, 'Esta campanha foi cancelada.');
      if (hasSuppression) throw new RequestError(409, 'Revise a seleção. Um contato pediu para sair.');
      const alreadyUsed = await tx.query(`SELECT 1 FROM crm.operation_campaign_dispatches
        WHERE workspace_id=$1 AND actor_user_id=$2 AND command_id=$3`, [workspaceId, actorId, commandId]);
      if (alreadyUsed.rowCount) throw new RequestError(409, 'Esta chave já ativou outra campanha.');
      const active = await tx.query(`SELECT 1 FROM crm.operation_campaign_dispatches run JOIN crm.operation_campaign_drafts draft
        ON draft.workspace_id=run.workspace_id AND draft.id=run.campaign_id
        WHERE run.workspace_id=$1 AND draft.cancellation_id IS NULL AND run.expires_at>pg_catalog.statement_timestamp()
          AND EXISTS (SELECT 1 FROM crm.operation_campaign_intents item JOIN crm.send_intents job
            ON job.workspace_id=item.workspace_id AND job.id=item.intent_id WHERE item.workspace_id=run.workspace_id AND item.campaign_id=run.campaign_id
              AND job.state IN ('pending','reserved','started','uncertain')) LIMIT 1`, [workspaceId]);
      if (active.rowCount) throw new RequestError(409, 'Já existe uma campanha a conferir neste canal.');
      const now = clock(), activatedAt = new Date(now), expiresAt = new Date(now + input.duration * 1000);
      const run = { campaignId: draft.id, commandId, actorId, activatedAt, expiresAt, interval: input.interval };
      const sealed = await encryption.seal(context(workspaceId, run), { recipients: input.leads.map(String) });
      await tx.query(`INSERT INTO crm.operation_campaign_dispatches
        (workspace_id,campaign_id,command_id,actor_user_id,activated_at,expires_at,next_at,interval_seconds,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$5,$7,$8,$9,$10,$11,$12)`,
      [workspaceId,draft.id,commandId,actorId,activatedAt,expiresAt,input.interval,...envelopeValues(sealed)]);
      for (const [index, leadId] of input.leads.entries()) {
        await enqueue(tx, { campaignId: draft.id, commandId: randomUUID(), actorId, leadId, channelId: 'demo',
          accountId: 'demo', body: input.body, availableAt: activatedAt.toISOString() }, async (connection, jobId) => {
          await connection.query(`INSERT INTO crm.operation_campaign_intents (workspace_id,campaign_id,contact_id,intent_id,ordinal)
            VALUES ($1,$2,$3,$4,$5)`, [workspaceId, draft.id, leadId, jobId, index + 1]);
        });
      }
      return summary(tx, workspaceId, draft);
    },
    async next(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows: [row] } = await tx.query(`SELECT item.intent_id FROM crm.operation_campaign_dispatches run
          JOIN crm.operation_campaign_drafts draft ON draft.workspace_id=run.workspace_id AND draft.id=run.campaign_id
          JOIN crm.operation_campaign_intents item ON item.workspace_id=run.workspace_id AND item.campaign_id=run.campaign_id
          JOIN crm.send_intents job ON job.workspace_id=item.workspace_id AND job.id=item.intent_id AND job.kind='campaign-message'
          WHERE run.workspace_id=$1 AND run.paused_after_restore IS FALSE AND draft.cancellation_id IS NULL
            AND run.next_at<=pg_catalog.statement_timestamp() AND run.expires_at>pg_catalog.statement_timestamp()
            AND (job.state='pending' OR (job.state='reserved' AND job.lease_expires_at<=pg_catalog.statement_timestamp()))
            AND NOT EXISTS (SELECT 1 FROM crm.operation_campaign_intents queued JOIN crm.send_intents outgoing
              ON outgoing.workspace_id=queued.workspace_id AND outgoing.id=queued.intent_id
              WHERE queued.workspace_id=run.workspace_id AND queued.campaign_id=run.campaign_id
                AND (outgoing.state IN ('started','uncertain')
                  OR (queued.ordinal<item.ordinal AND outgoing.state IN ('pending','reserved'))))
          ORDER BY run.next_at,run.campaign_id,item.ordinal LIMIT 1`, [workspaceId]);
        return row?.intent_id;
      });
    },
    async authorize({ tx, workspaceId, campaignId, jobId, actorId, leadId }) {
      const run = await read(tx, workspaceId, campaignId);
      if (!run || run.actorId !== actorId || run.paused) return 'destination_unavailable';
      const { rows: [row] } = await tx.query(`SELECT item.contact_id,item.ordinal,draft.recipient_count,draft.cancellation_id
        FROM crm.operation_campaign_intents item JOIN crm.operation_campaign_drafts draft
          ON draft.workspace_id=item.workspace_id AND draft.id=item.campaign_id
        WHERE item.workspace_id=$1 AND item.campaign_id=$2 AND item.intent_id=$3`, [workspaceId,campaignId,jobId]);
      if (!row || row.contact_id !== leadId || row.cancellation_id) return 'destination_unavailable';
      const { recipients } = await proveAudience(tx, workspaceId, run, row.recipient_count);
      return recipients[row.ordinal - 1] === leadId ? null : 'destination_unavailable';
    },
    async recordStart({ tx, workspaceId, campaignId, jobId, attemptId }) {
      const started = await tx.query(`UPDATE crm.operation_campaign_dispatches SET
        next_at=attempt.started_at+interval_seconds*INTERVAL '1 second'
        FROM crm.send_attempts attempt, crm.operation_campaign_intents candidate, crm.operation_campaign_drafts draft
        WHERE operation_campaign_dispatches.workspace_id=$1 AND operation_campaign_dispatches.campaign_id=$2
          AND attempt.workspace_id=$1 AND attempt.intent_id=$3 AND attempt.id=$4
          AND candidate.workspace_id=$1 AND candidate.campaign_id=$2 AND candidate.intent_id=$3
          AND draft.workspace_id=$1 AND draft.id=$2 AND draft.cancellation_id IS NULL
          AND paused_after_restore IS FALSE AND next_at<=attempt.started_at AND expires_at>attempt.started_at
          AND NOT EXISTS (SELECT 1 FROM crm.operation_campaign_intents item JOIN crm.send_intents job
            ON job.workspace_id=item.workspace_id AND job.id=item.intent_id
            WHERE item.workspace_id=$1 AND item.campaign_id=$2 AND job.id<>$3
              AND (job.state IN ('started','uncertain') OR (item.ordinal<candidate.ordinal AND job.state IN ('pending','reserved'))))`,
      [workspaceId,campaignId,jobId,attemptId]);
      return started.rowCount === 1;
    },
    async linkMessage(tx, workspaceId, campaignId, jobId, messageId) {
      const linked = await tx.query(`UPDATE crm.operation_campaign_intents SET message_id=$4
        WHERE workspace_id=$1 AND campaign_id=$2 AND intent_id=$3 AND message_id IS NULL`,
      [workspaceId,campaignId,jobId,messageId]);
      if (linked.rowCount !== 1) throw new Error('O histórico da campanha não pôde ser vinculado.');
      const paced = await tx.query(`UPDATE crm.operation_campaign_dispatches SET
        next_at=GREATEST(next_at,pg_catalog.clock_timestamp()+interval_seconds*INTERVAL '1 second')
        WHERE workspace_id=$1 AND campaign_id=$2`, [workspaceId,campaignId]);
      if (paced.rowCount !== 1) throw new Error('A janela da campanha não pôde ser confirmada.');
    },
    async cancel(tx, workspaceId, campaignId) {
      await tx.query(`UPDATE crm.send_intents job SET state='cancelled',lease_id=NULL,lease_expires_at=NULL
        FROM crm.operation_campaign_intents item WHERE item.workspace_id=$1 AND item.campaign_id=$2
          AND job.workspace_id=item.workspace_id AND job.id=item.intent_id AND job.kind='campaign-message'
          AND job.state IN ('pending','reserved')`, [workspaceId,campaignId]);
    },
    async pauseRestored(tx, workspaceId) {
      const paused = await tx.query(`UPDATE crm.operation_campaign_dispatches run SET paused_after_restore=TRUE
        WHERE run.workspace_id=$1 AND run.paused_after_restore IS FALSE
          AND EXISTS (SELECT 1 FROM crm.operation_campaign_intents item JOIN crm.send_intents job
            ON job.workspace_id=item.workspace_id AND job.id=item.intent_id
            WHERE item.workspace_id=run.workspace_id AND item.campaign_id=run.campaign_id
              AND job.state IN ('pending','reserved','started','uncertain'))`, [workspaceId]);
      return paused.rowCount;
    }
  };
}
