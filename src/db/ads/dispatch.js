import { createHash } from 'node:crypto';
import { withWorkspaceTransaction } from '../core/postgres.js';

export function createAdConversionDispatch({ pool, intents, relay }) {
  const transaction = (workspaceId, operation) => withWorkspaceTransaction(pool, workspaceId, operation);
  return {
    async dispatch(workspaceId, authorize) {
      if (!relay) return false;
      const reserved = await transaction(workspaceId, async tx => {
        const { rows: [candidate] } = await tx.query(`SELECT intent.sale_id AS "saleId",intent.contact_id AS "contactId",
            intent.pipeline_ordinal AS "pipelineOrdinal",intent.stage_revision AS "stageRevision",intent.provider,intent.state,
            intent.envelope_version AS version,intent.key_id AS "keyId",intent.nonce,intent.tag,intent.ciphertext
          FROM crm.ad_conversion_intents intent
          WHERE intent.workspace_id=$1 AND intent.state='queued' AND NOT EXISTS (
            SELECT 1 FROM crm.ad_conversion_relay_attempts attempt
            WHERE attempt.workspace_id=intent.workspace_id AND attempt.sale_id=intent.sale_id)
          ORDER BY intent.stage_revision,intent.sale_id LIMIT 1`, [workspaceId]);
        if (!candidate) return null;
        let record, authorized;
        try {
          record = await intents.openForDispatch(workspaceId, candidate);
          authorized = await authorize(tx, candidate, record);
        }
        catch (error) {
          if (!['AD_CONVERSION_INTENT_INVALID','INBOX_STAGE_MOVE_INVALID','RECORD_ENVELOPE_INVALID'].includes(error?.code)) throw error;
          record = null;
        }
        const state = authorized ? 'started' : record ? 'blocked' : 'invalid';
        const { rowCount } = await tx.query(`INSERT INTO crm.ad_conversion_relay_attempts
          (workspace_id,sale_id,state,started_at,ended_at)
          SELECT $1,$2,$3,stamp,CASE WHEN $3='started' THEN NULL ELSE stamp END
          FROM (SELECT pg_catalog.clock_timestamp() AS stamp) AS reservation
          ON CONFLICT (workspace_id,sale_id) DO NOTHING`, [workspaceId, candidate.saleId, state]);
        return rowCount === 1 ? { saleId: candidate.saleId, provider: candidate.provider, record: authorized ? record : null } : null;
      });
      if (!reserved) return false;
      if (!reserved.record) return true;
      const { id: eventId, occurredAt, value, currency, clicks } = reserved.record;
      let receipt = null;
      try {
        if (await relay({ provider: reserved.provider, eventId, occurredAt, value, currency, clicks }) === eventId) {
          receipt = createHash('sha256').update(eventId).digest();
        }
      } catch { /* The receiver can record the conversion before losing its response. */ }
      await transaction(workspaceId, tx => tx.query(`UPDATE crm.ad_conversion_relay_attempts
        SET state=$3,ended_at=GREATEST(started_at,pg_catalog.clock_timestamp()),accepted_reference_sha256=$4
        WHERE workspace_id=$1 AND sale_id=$2 AND state='started'`, [workspaceId, reserved.saleId, receipt ? 'accepted' : 'uncertain', receipt]));
      return true;
    },
    reconcile(workspaceId, startup) {
      return transaction(workspaceId, tx => tx.query(`UPDATE crm.ad_conversion_relay_attempts SET state='uncertain',
        ended_at=GREATEST(started_at,pg_catalog.clock_timestamp())
        WHERE workspace_id=$1 AND state='started'
          AND ($2::boolean OR started_at<pg_catalog.statement_timestamp()-INTERVAL '30 seconds')`, [workspaceId, startup]));
    },
    async prepareRestore(tx, workspaceId) {
      await tx.query(`UPDATE crm.ad_conversion_relay_attempts SET state='uncertain',
        ended_at=GREATEST(started_at,pg_catalog.clock_timestamp()) WHERE workspace_id=$1 AND state='started'`, [workspaceId]);
      await tx.query(`INSERT INTO crm.ad_conversion_relay_attempts (workspace_id,sale_id,state,started_at,ended_at)
        SELECT intent.workspace_id,intent.sale_id,'paused',stamp,stamp
        FROM crm.ad_conversion_intents intent CROSS JOIN (SELECT pg_catalog.clock_timestamp() AS stamp) AS pause
        WHERE intent.workspace_id=$1 AND intent.state='queued'
        ON CONFLICT (workspace_id,sale_id) DO NOTHING`, [workspaceId]);
    }
  };
}
