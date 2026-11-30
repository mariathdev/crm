import { withBatchRecordEncryption } from './record-encryption.js';

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const columns=`id,workflow_id AS "workflowId",workflow_revision::text AS revision,contact_id::text AS "leadId",
  actor_id AS "actorId",state,created_at AS "createdAt",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const invalid=()=>Object.assign(new Error('O comprovante do efeito de automação diverge.'),{code:'WORKFLOW_HTTP_EFFECT_INVALID'});
const coordinates=(workspaceId,row)=>({workspaceId,purpose:'workflow-http-intent',
  recordId:JSON.stringify([row.id,row.workflowId,row.revision,row.leadId,row.actorId,row.state,row.createdAt.toISOString()])});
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

  async function verify(tx,workspaceId,run) {
    const {rows:[row]}=await tx.query(`SELECT ${columns} FROM crm.workflow_http_outbox
      WHERE workspace_id=$1 AND id=$2 AND workflow_id=$3 AND workflow_revision=$4 AND contact_id=$5 AND actor_id=$6`,
    [workspaceId,run.publicationId,run.id,run.revision,run.leadId,run.actorId]);
    if (!row) throw invalid();
    await withBatchRecordEncryption(keyProvider,async encryption=>
      checkedWorkflowHttpDestination(await encryption.open(coordinates(workspaceId,row),row)));
  }

  async function pauseRestored(tx,workspaceId) {
    return withBatchRecordEncryption(keyProvider,async encryption=>{
      let after=null,paused=0;
      for (;;) {
        const {rows}=await tx.query(`SELECT ${columns},EXISTS(
          SELECT 1 FROM crm.operation_workflow_local_runs run
          WHERE run.workspace_id=intent.workspace_id AND run.command_id=intent.id AND run.publication_id=intent.id
            AND run.workflow_id=intent.workflow_id AND run.workflow_revision=intent.workflow_revision
            AND run.contact_id=intent.contact_id AND run.actor_user_id=intent.actor_id) AS "runPresent"
          FROM crm.workflow_http_outbox intent WHERE workspace_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 32`,[workspaceId,after]);
        for(const row of rows){
          if (!row.runPresent) throw invalid();
          const target=checkedWorkflowHttpDestination(await encryption.open(coordinates(workspaceId,row),row));
          if(row.state==='paused')continue;
          const sealed=await encryption.seal(coordinates(workspaceId,{...row,state:'paused'}),target);
          const updated=await tx.query(`UPDATE crm.workflow_http_outbox
            SET state='paused',envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7
            WHERE workspace_id=$1 AND id=$2 AND state='queued'`,[workspaceId,row.id,...values(sealed)]);
          if(updated.rowCount!==1)throw invalid();
          paused++;
        }
        if(rows.length<32)return paused;
        after=rows.at(-1).id;
      }
    });
  }

  return {enqueue,verify,pauseRestored};
}
