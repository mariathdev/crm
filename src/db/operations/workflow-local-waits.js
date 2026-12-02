import { createRecordEncryption } from '../core/record-encryption.js';
import { RequestError } from '../../http/utils.js';
import { isDeepStrictEqual } from 'node:util';
import { isWorkflowInputEvidence, workflowInputCommandId } from '../workflow/input-validation-profile.js';

const fields = `command_id AS "commandId",workflow_id AS id,workflow_revision::text AS revision,
  contact_id::text AS "leadId",actor_user_id AS "actorId",queued_at::text AS "queuedAt",due_at::text AS "dueAt",
  inbound_message_id::text AS "inboundMessageId",webhook_wait AS "webhookWait",state,closed_at::text AS "closedAt",attempt_count AS "attemptCount",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const restoreGeneration = `(SELECT held.generation::text FROM crm.workflow_wait_restore_holds held
  WHERE held.workspace_id=wait.workspace_id AND held.command_id=wait.command_id)`;
const restoredHold = `EXISTS (SELECT 1 FROM crm.workflow_wait_restore_holds held
  WHERE held.workspace_id=wait.workspace_id AND held.command_id=wait.command_id
    AND NOT EXISTS (SELECT 1 FROM crm.workflow_wait_restore_resumes resumed
      WHERE resumed.workspace_id=held.workspace_id AND resumed.command_id=held.command_id AND resumed.generation=held.generation))`;
const invalid = () => Object.assign(new Error('A espera da automação diverge dos dados autenticados.'), {
  code:'WORKFLOW_LOCAL_WAIT_INVALID'
});
const scope = (workspaceId,{commandId,id,revision,leadId,actorId,queuedAt,dueAt,state,closedAt,inboundMessageId,webhookWait}) => ({
  workspaceId,purpose:'operation-workflow-local-wait',
  recordId:JSON.stringify([commandId,id,revision,leadId,actorId,queuedAt,dueAt,state,closedAt,
    ...(inboundMessageId ? [{inboundMessageId}] : []), ...(webhookWait ? [{webhookWait}] : [])])
});
const waitDetails = ({ tags, stage, branching, message, inbound, webhook }) => ({
  ...(message ? {version:3,tags,stage,branching,message:true} : {version:branching?2:1,tags,stage}),
  ...(inbound && {inboundType:inbound.type}), ...(webhook && {webhook})
});
const resumeScope = (workspaceId, commandId, generation) => ({ workspaceId, purpose:'operation-workflow-wait-resume',
  recordId:JSON.stringify([commandId,generation]) });
const resumeDetails = ({ id, revision, leadId, actorId, inbound, webhook }) => ({ id, revision, leadId, actorId, ...(inbound&&{inbound}), ...(webhook&&{webhook}) });
const resumeUnavailable = () => new RequestError(409,'A pausa mudou. Confira a espera antes de retomar.');

export function createOperationWorkflowLocalWaits(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function open(workspaceId,row) {
    if(!row)return null;
    const value=await encryption.open(scope(workspaceId,row),row);
    const message=value.version===3;
    const branching=message?value.branching:value.version===2;
    const inbound=row.inboundMessageId ? {messageId:row.inboundMessageId,type:value.inboundType} : undefined;
    const webhook=value.webhook;
    if(![1,2,3].includes(value.version)||typeof value.tags!=='boolean'||typeof value.stage!=='boolean'
      ||Object.keys(value).length!==(message?5:3)+(inbound?1:0)+(row.webhookWait?1:0)||message&&(value.message!==true||typeof branching!=='boolean')
      ||(inbound ? !['first','keyword'].includes(inbound.type)
        || workflowInputCommandId(workspaceId,'inbox:'+row.id,inbound.messageId)!==row.commandId : value.inboundType!==undefined)
      ||(row.webhookWait ? inbound || !isWorkflowInputEvidence(workspaceId,row.commandId,webhook) : webhook!==undefined)
      ||!(value.tags||value.stage||message)
      ||!Number.isSafeInteger(Number(row.dueAt))||!['pending','applied','blocked'].includes(row.state))throw invalid();
    return { ...row,tags:value.tags,stage:value.stage,branching,message,...(inbound&&{inbound}),...(webhook&&{webhook}) };
  }

  async function readResume(tx, workspaceId, { commandId, generation }) {
    const { rows: [record] } = await tx.query(`SELECT generation::text AS generation,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.workflow_wait_restore_resumes WHERE workspace_id=$1 AND command_id=$2 AND generation>=$3
      ORDER BY generation DESC LIMIT 1`,
    [workspaceId, commandId, generation]);
    return record;
  }
  async function verifyResume(workspaceId, wait, confirmed) {
    const evidence = confirmed?.generation === wait.generation
      && await encryption.open(resumeScope(workspaceId, wait.commandId, wait.generation), confirmed);
    if (!isDeepStrictEqual(evidence, resumeDetails(wait))) throw invalid();
  }

  return {
    open,
    async verifyRestored(tx,workspaceId) {
      let after=null;
      for(;;) {
        const { rows }=await tx.query(`SELECT ${fields} FROM crm.operation_workflow_local_waits
          WHERE workspace_id=$1 AND ($2::uuid IS NULL OR command_id>$2) ORDER BY command_id LIMIT 64`,[workspaceId,after]);
        for(const row of rows)await open(workspaceId,row);
        if(rows.length<64)return;
        after=rows.at(-1).commandId;
      }
    },
    async read(tx,workspaceId,commandId) {
      const {rows:[row]}=await tx.query(`SELECT ${fields}, ${restoredHold} AS "restoredHold", ${restoreGeneration} AS generation
        FROM crm.operation_workflow_local_waits wait
        WHERE workspace_id=$1 AND command_id=$2`,[workspaceId,commandId]);
      return open(workspaceId,row);
    },
    async confirmResume(tx, workspaceId, wait, generation) {
      if (wait.generation !== generation) throw resumeUnavailable();
      const confirmed = await readResume(tx, workspaceId, wait);
      if (confirmed) {
        await verifyResume(workspaceId, wait, confirmed);
        return { commandId: wait.commandId, resumed: true, replayed: true };
      }
      if (wait.state !== 'pending' || !wait.restoredHold) throw resumeUnavailable();
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(resumeScope(workspaceId, wait.commandId, generation),
        resumeDetails(wait));
      await tx.query(`INSERT INTO crm.workflow_wait_restore_resumes
        (workspace_id,command_id,generation,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [workspaceId,wait.commandId,generation,version,keyId,nonce,tag,ciphertext]);
      return { commandId: wait.commandId, resumed: true, replayed: false };
    },
    async assertResume(tx, workspaceId, wait) {
      if (wait.generation !== null) await verifyResume(workspaceId, wait, await readResume(tx, workspaceId, wait));
    },
    async latestCommand(tx,workspaceId,{id,revision,leadId,actorId,waitSource='manual'}) {
      const {rows:[row]}=await tx.query(`SELECT command_id FROM crm.operation_workflow_local_waits
        WHERE workspace_id=$1 AND workflow_id=$2 AND workflow_revision=$3 AND contact_id=$4 AND actor_user_id=$5
          AND (CASE WHEN webhook_wait THEN 'webhook' WHEN inbound_message_id IS NOT NULL THEN 'inbox' ELSE 'manual' END)=$6
        ORDER BY queued_at DESC,command_id DESC LIMIT 1`,[workspaceId,id,revision,leadId,actorId,waitSource]);
      return row?.command_id??null;
    },
    async enqueue(tx,workspaceId,requested,{tags,stage,branching=false,message=false,seconds,inbound,webhook},now) {
      if(!Number.isSafeInteger(seconds)||seconds<1||seconds>604800||typeof tags!=='boolean'||typeof stage!=='boolean'
        ||typeof message!=='boolean'||!(tags||stage||message))throw invalid();
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-workflow-target-wait',workspaceId,requested.id,requested.revision,requested.leadId,requested.actorId])]);
      const {rows:[existing]}=await tx.query(`SELECT ${fields} FROM crm.operation_workflow_local_waits
        WHERE workspace_id=$1 AND workflow_id=$2 AND workflow_revision=$3 AND contact_id=$4 AND actor_user_id=$5 AND state='pending'`,
      [workspaceId,requested.id,requested.revision,requested.leadId,requested.actorId]);
      if(existing){
        const active=await open(workspaceId,existing);
        if(active.tags!==tags||active.stage!==stage||active.branching!==branching||active.message!==message
          ||Number(active.dueAt)-Number(active.queuedAt)!==seconds*1000)throw invalid();
        throw new RequestError(409,'Esta conversa já tem uma espera pendente nesta revisão do fluxo.');
      }
      const row={...requested,inboundMessageId:inbound?.messageId??null,webhookWait:Boolean(webhook),queuedAt:String(now),dueAt:String(now+seconds*1000),state:'pending',closedAt:null};
      const {version,keyId,nonce,tag,ciphertext}=await encryption.seal(scope(workspaceId,row),waitDetails({tags,stage,branching,message,inbound,webhook}));
      await tx.query(`INSERT INTO crm.operation_workflow_local_waits
        (workspace_id,command_id,workflow_id,workflow_revision,contact_id,actor_user_id,queued_at,due_at,state,
          envelope_version,key_id,nonce,tag,ciphertext,inbound_message_id,webhook_wait)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10,$11,$12,$13,$14,$15)`,
      [workspaceId,row.commandId,row.id,row.revision,row.leadId,row.actorId,row.queuedAt,row.dueAt,version,keyId,nonce,tag,ciphertext,row.inboundMessageId,row.webhookWait]);
      return row;
    },
    async claim(tx,workspaceId,now) {
      const {rows:[row]}=await tx.query(`SELECT ${fields}, ${restoreGeneration} AS generation FROM crm.operation_workflow_local_waits wait
        WHERE workspace_id=$1 AND state='pending' AND COALESCE(next_attempt_at,due_at)<=$2 AND NOT ${restoredHold}
        ORDER BY COALESCE(next_attempt_at,due_at),command_id LIMIT 1 FOR UPDATE SKIP LOCKED`,[workspaceId,now]);
      return row;
    },
    async defer(tx,workspaceId,pending,now) {
      const delay=Math.min(60000,1000*2**Math.min(pending.attemptCount,6));
      const {rowCount}=await tx.query(`UPDATE crm.operation_workflow_local_waits SET
        attempt_count=LEAST(attempt_count+1,30),next_attempt_at=$3
        WHERE workspace_id=$1 AND command_id=$2 AND state='pending'`,[workspaceId,pending.commandId,now+delay]);
      if(rowCount!==1)throw invalid();
    },
    async resolve(tx,workspaceId,pending,state,now) {
      if(!['applied','blocked'].includes(state)||pending.state!=='pending'||now<Number(pending.dueAt))throw invalid();
      const row={...pending,state,closedAt:String(now)};
      const {keyId,nonce,tag,ciphertext}=await encryption.seal(scope(workspaceId,row),waitDetails(pending));
      const {rowCount}=await tx.query(`UPDATE crm.operation_workflow_local_waits SET
        state=$3,closed_at=$4,key_id=$5,nonce=$6,tag=$7,ciphertext=$8,next_attempt_at=NULL
        WHERE workspace_id=$1 AND command_id=$2 AND state='pending'`,
      [workspaceId,pending.commandId,state,now,keyId,nonce,tag,ciphertext]);
      if(rowCount!==1)throw invalid();
    }
  };
}
