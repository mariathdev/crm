import { randomUUID } from 'node:crypto';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const columns=`id,workflow_id AS "workflowId",workflow_revision::text AS revision,contact_id::text AS "leadId",
  actor_id AS "actorId",state,created_at AS "createdAt",attempt_id AS "attemptId",
  started_at AS "startedAt",ended_at AS "endedAt",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const invalid=()=>Object.assign(new Error('O comprovante do efeito de automação diverge.'),{code:'WORKFLOW_HTTP_EFFECT_INVALID'});
const coordinates=(workspaceId,row)=>({workspaceId,purpose:'workflow-http-intent',
  recordId:JSON.stringify([row.id,row.workflowId,row.revision,row.leadId,row.actorId,row.state,row.createdAt.toISOString(),
    ...(row.attemptId?[row.attemptId,row.startedAt.toISOString(),row.endedAt?.toISOString()??null]:[])])});
const referencePattern=/^[A-Za-z0-9_.:-]{1,160}$/;
const validReference=value=>typeof value==='string' && referencePattern.test(value);
const values=sealed=>[sealed.version,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext];

export function admittedWorkflowHttpNode(graph) {
  if (!graph || graph.nodes.length>2) return null;
  const step=graph.nodes.find(node=>node.id===graph.start);
  if (step?.type!=='http' || step.method!=='POST' || !step.url ||
    step.error || Object.keys(step.headers).length!==0) return null;
  if (graph.nodes.length===2 && !graph.nodes.some(node=>node.type==='stop' && node.id===step.next)) return null;
  if (graph.nodes.length===1 && step.next) return null;
  let content;
  try { content=JSON.parse(step.body); }
  catch { return null; }
  if (content?.signal!=='qualification.validation' || Object.keys(content).length!==1) return null;
  return Object.freeze({ url:step.url,signal:content.signal });
}

export function checkedWorkflowHttpDestination(input) {
  const { connectionId,registrationRevision,signal }=input??{};
  if (typeof connectionId!=='string'||!uuid.test(connectionId)||typeof registrationRevision!=='string'||!uuid.test(registrationRevision)
    ||signal!=='qualification.validation'||Object.keys(input).length!==3) throw invalid();
  return Object.freeze({connectionId,registrationRevision,signal});
}

export function createWorkflowHttpOutbox(keyProvider) {
  async function enqueue(tx,workspaceId,run,destination) {
    const target=checkedWorkflowHttpDestination(destination);
    const {rows:[{time}]}=await tx.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS time");
    const row={id:run.commandId,workflowId:run.id,revision:run.revision,leadId:run.leadId,actorId:run.actorId,state:'queued',createdAt:time};
    const sealed=await withBatchRecordEncryption(keyProvider,encryption=>encryption.seal(coordinates(workspaceId,row),target));
    await tx.query(`INSERT INTO crm.workflow_http_outbox(workspace_id,id,workflow_id,workflow_revision,contact_id,actor_id,
      state,created_at,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [workspaceId,row.id,row.workflowId,row.revision,row.leadId,row.actorId,row.state,row.createdAt,...values(sealed)]);
  }

  async function open(encryption,workspaceId,row) {
    const value=await encryption.open(coordinates(workspaceId,row),row);
    if(!row.attemptId)return {target:checkedWorkflowHttpDestination(value),reference:null};
    if(!value || Object.keys(value).length!==2 ||
      (row.state==='confirmed' ? !validReference(value.reference) : value.reference!==null))throw invalid();
    return {target:checkedWorkflowHttpDestination(value.target),reference:value.reference};
  }

  async function transition(tx,encryption,workspaceId,row,next,value) {
    const sealed=await encryption.seal(coordinates(workspaceId,next),next.attemptId?value:value.target);
    const result=await tx.query(`UPDATE crm.workflow_http_outbox SET
      state=$3,attempt_id=$4,started_at=$5,ended_at=$6,envelope_version=$7,key_id=$8,nonce=$9,tag=$10,ciphertext=$11
      WHERE workspace_id=$1 AND id=$2 AND state=$12 AND attempt_id IS NOT DISTINCT FROM $13::uuid`,
    [workspaceId,row.id,next.state,next.attemptId,next.startedAt,next.endedAt,...values(sealed),row.state,row.attemptId]);
    return result.rowCount===1;
  }

  async function databaseTime(tx, minimum) {
    const {rows:[{time}]}=await tx.query(
      "SELECT GREATEST(date_trunc('milliseconds',clock_timestamp()),$1::timestamptz) AS time",[minimum]);
    return time;
  }

  const runPresent=`EXISTS(SELECT 1 FROM crm.operation_workflow_local_runs run
    WHERE run.workspace_id=intent.workspace_id AND run.command_id=intent.id AND run.publication_id=intent.id
      AND run.workflow_id=intent.workflow_id AND run.workflow_revision=intent.workflow_revision
      AND run.contact_id=intent.contact_id AND run.actor_user_id=intent.actor_id) AS "runPresent"`;
  const select=`SELECT ${columns},${runPresent} FROM crm.workflow_http_outbox intent WHERE workspace_id=$1`;

  async function claim(tx,workspaceId,authorize) {
    const {rows:[row]}=await tx.query(`${select} AND state='queued' ORDER BY created_at,id LIMIT 1`,[workspaceId]);
    if(!row)return null;
    if(!row.runPresent)throw invalid();
    return withBatchRecordEncryption(keyProvider,async encryption=>{
      const proof=await open(encryption,workspaceId,row);
      const allowed=await authorize(tx,row,proof.target);
      const startedAt=await databaseTime(tx,row.createdAt);
      const next={...row,state:allowed?'started':'cancelled',attemptId:randomUUID(),startedAt,endedAt:allowed?null:startedAt};
      if(!await transition(tx,encryption,workspaceId,row,next,proof))return null;
      return {state:next.state,id:next.id,attemptId:next.attemptId,target:proof.target};
    });
  }

  async function maySend(tx,workspaceId,claim,authorize,leaseSeconds) {
    const {rows:[row]}=await tx.query(`${select} AND id=$2 AND attempt_id=$3 AND state='started'`,
      [workspaceId,claim.id,claim.attemptId]);
    if(!row)return false;
    if(!row.runPresent)throw invalid();
    const {target}=await withBatchRecordEncryption(keyProvider,encryption=>open(encryption,workspaceId,row));
    if(Object.keys(target).some(key=>target[key]!==claim.target[key]) || !await authorize(tx,row,target))return false;
    const {rows:[{eligible}]}=await tx.query(
      "SELECT clock_timestamp()<=$1::timestamptz+make_interval(secs=>$2) AS eligible",[row.startedAt,leaseSeconds]);
    return eligible;
  }

  async function finish(tx,workspaceId,claim,state,reference) {
    if(state==='confirmed' ? !validReference(reference) : !['uncertain','cancelled'].includes(state) || reference!==null)throw invalid();
    const {rows:[row]}=await tx.query(`${select} AND id=$2 AND attempt_id=$3 AND state='started'`,
      [workspaceId,claim.id,claim.attemptId]);
    if(!row)return false;
    if(!row.runPresent)throw invalid();
    return withBatchRecordEncryption(keyProvider,async encryption=>{
      const {target}=await open(encryption,workspaceId,row);
      if(Object.keys(target).some(key=>target[key]!==claim.target[key]))throw invalid();
      const endedAt=await databaseTime(tx,row.startedAt);
      return transition(tx,encryption,workspaceId,row,{...row,state,endedAt},{target,reference});
    });
  }

  async function verify(tx,workspaceId,run) {
    const {rows:[row]}=await tx.query(`SELECT ${columns} FROM crm.workflow_http_outbox
      WHERE workspace_id=$1 AND id=$2 AND workflow_id=$3 AND workflow_revision=$4 AND contact_id=$5 AND actor_id=$6`,
    [workspaceId,run.publicationId,run.id,run.revision,run.leadId,run.actorId]);
    if(!row)throw invalid();
    await withBatchRecordEncryption(keyProvider,encryption=>open(encryption,workspaceId,row));
  }

  async function readLatest(tx,workspaceId,{ id,revision,leadId,actorId }) {
    const {rows:[row]}=await tx.query(`${select} AND workflow_id=$2 AND workflow_revision=$3 AND contact_id=$4 AND actor_id=$5
      ORDER BY created_at DESC,id DESC LIMIT 1`,[workspaceId,id,revision,leadId,actorId]);
    if(!row)return null;
    if(!row.runPresent)throw invalid();
    await withBatchRecordEncryption(keyProvider,encryption=>open(encryption,workspaceId,row));
    return { commandId:row.id,publicationState:row.state };
  }

  async function reconcile(tx,workspaceId,{restored=false,leaseSeconds=30}={}) {
    return withBatchRecordEncryption(keyProvider,async encryption=>{
      let after=null,paused=0,uncertain=0;
      for(;;){
        const {rows}=await tx.query(`${select} AND ($2::uuid IS NULL OR id>$2)
          AND ($3::boolean OR (state='started' AND started_at<clock_timestamp()-make_interval(secs=>$4)))
          ORDER BY id LIMIT 32`,[workspaceId,after,restored,leaseSeconds]);
        for(const row of rows){
          if(!row.runPresent)throw invalid();
          const proof=await open(encryption,workspaceId,row);
          if(row.state==='queued' && restored){
            if(!await transition(tx,encryption,workspaceId,row,{...row,state:'paused'},proof))throw invalid();
            paused++;
          }
          if(row.state==='started'){
            const endedAt=await databaseTime(tx,row.startedAt);
            if(!await transition(tx,encryption,workspaceId,row,{...row,state:'uncertain',endedAt},proof))throw invalid();
            uncertain++;
          }
        }
        if(rows.length<32)return {paused,uncertain};
        after=rows.at(-1).id;
      }
    });
  }

  return {enqueue,verify,claim,maySend,finish,readLatest,reconcile};
}
