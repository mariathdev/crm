import { randomUUID } from 'node:crypto';

export async function reserveInvitationDelivery(tx, { workspace_id, id, token_hash }, now) {
  const attemptId = randomUUID();
  const inserted = await tx.query(`INSERT INTO crm.auth_invitation_delivery_attempts
    (workspace_id,invitation_id,token_hash,attempt_id,state,started_at)
    VALUES ($1,$2,$3,$4,'started',$5) ON CONFLICT (workspace_id,invitation_id,token_hash) DO NOTHING`,
  [workspace_id, id, token_hash, attemptId, now]);
  return inserted.rowCount === 1 ? attemptId : null;
}

export async function closeInvitationDelivery(tx, { workspaceId, id, attemptId, version }, state, now) {
  const closed = await tx.query(`UPDATE crm.auth_invitation_delivery_attempts
    SET state=$5,ended_at=GREATEST(started_at,$6)
    WHERE workspace_id=$1 AND invitation_id=$2 AND attempt_id=$3 AND token_hash=$4 AND state='started'`,
  [workspaceId, id, attemptId, version, state, now]);
  return closed.rowCount === 1;
}

export async function reconcileInterruptedInvitationDelivery(tx, workspaceId, now) {
  return (await tx.query(`UPDATE crm.auth_invitation_delivery_attempts SET state='uncertain',ended_at=GREATEST(started_at,$2)
    WHERE workspace_id=$1 AND state='started'`, [workspaceId, now])).rowCount;
}
