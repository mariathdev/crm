import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';

const triggers=new Set(['first','keyword','webhook','manual']);
const nodeTypes=new Set(['message','choice','condition','delay','media','tag','stage','http','ai','handoff','stop']);
const invalid=()=>Object.assign(new Error('O catálogo de automações diverge dos dados autenticados.'),{code:'WORKFLOW_DIRECTORY_INVALID'});
const scopeParameters=({workspaceId,sourceManifestSha256})=>[workspaceId,Buffer.from(sourceManifestSha256,'hex')];
const capsule=`d.envelope_version AS version,d.key_id AS "keyId",d.nonce,d.tag,d.ciphertext`;
const flags=`w.ordinal,w.historical_enabled AS "historicalEnabled",w.graph_state AS "graphState",w.webhook_binding AS "webhookBinding"`;

function text(value,max){
  return typeof value==='string'&&value.length<=max&&value.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(value)?value:'';
}

function context(scope,row){
  return {workspaceId:scope.workspaceId,purpose:'workflow-definition-directory',
    recordId:JSON.stringify([scope.sourceManifestSha256,scope.workflowPlanSha256,row.ordinal??scope.ordinal,
      row.historicalEnabled,row.graphState,row.webhookBinding])};
}

function validate(value){
  if(!text(value?.id,512)||Object.keys(value).length!==5||!text(value.name,160)||!triggers.has(value.trigger)
    ||!Array.isArray(value.nodes)||value.nodes.length>80
    ||value.nodes.some(node=>!node||Object.keys(node).length!==3||(!nodeTypes.has(node.type)&&node.type!=='other')
      ||!text(node.id,120)||typeof node.name!=='string'||text(node.name,100)!==node.name)
    ||!Number.isSafeInteger(value.nodeCount)||value.nodeCount<value.nodes.length)throw invalid();
  return value;
}

function project(payload){
  const nodes=Array.isArray(payload.graph?.nodes)?payload.graph.nodes:[];
  const trigger=triggers.has(payload.trigger?.type)?payload.trigger.type:'manual';
  const visible=nodes.slice(0,80).map((node,index)=>({id:text(node?.id,120)||String(index+1),
    type:nodeTypes.has(node?.type)?node.type:'other',name:text(node?.title??node?.name,100)}));
  return validate({id:text(payload.id,512),name:text(payload.name,160)||'Automação arquivada',trigger,
    nodeCount:nodes.length,nodes:visible});
}

export async function sealWorkflowDirectory(encryption,scope,row,payload){
  const expected=project(payload);
  const envelope=await encryption.seal(context(scope,row),expected);
  if(!isDeepStrictEqual(await encryption.open(context(scope,row),envelope),expected))throw invalid();
  return envelope;
}

export async function verifyWorkflowDirectory(encryption,scope,row,payload){
  if(!row||!isDeepStrictEqual(validate(await encryption.open(context(scope,row),row)),project(payload)))throw invalid();
}

export async function recordWorkflowDirectory(tx,scope,{version,keyId,nonce,tag,ciphertext}){
  return (await tx.query(`INSERT INTO crm.workflow_definition_directory
    (workspace_id,source_manifest_sha256,ordinal,envelope_version,key_id,nonce,tag,ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
  [...scopeParameters(scope),scope.ordinal,version,keyId,nonce,tag,ciphertext])).rowCount===1;
}

export async function openWorkflowDirectory(encryption,scope,row){
  if(row.version===null)throw new RequestError(409,'O catálogo de automações ainda está pendente de migração.');
  const info=validate(await encryption.open(context(scope,row),row));
  const {id,name,nodeCount,nodes}=info;
  return {id,name,nodeCount,nodes:nodes.map(({id,type,name})=>({id,type,name})),ordinal:row.ordinal,
    trigger:{type:info.trigger},enabled:false,archived:true,
    historicalEnabled:row.historicalEnabled,graphState:row.graphState,webhookBinding:row.webhookBinding};
}

export async function selectWorkflowDirectory(tx,scope,{ordinal=null,after=0,limit=201}={}){
  return (await tx.query(`SELECT ${flags},${capsule}
    FROM crm.workflow_definitions w LEFT JOIN crm.workflow_definition_directory d
      ON d.workspace_id=w.workspace_id AND d.source_manifest_sha256=w.source_manifest_sha256 AND d.ordinal=w.ordinal
    WHERE w.workspace_id=$1 AND w.source_manifest_sha256=$2 AND w.workflow_plan_sha256=$3
      AND ($4::integer IS NULL OR w.ordinal=$4) AND w.ordinal>$5 ORDER BY w.ordinal LIMIT $6`,
  [...scopeParameters(scope),Buffer.from(scope.workflowPlanSha256,'hex'),ordinal,after,limit])).rows;
}
