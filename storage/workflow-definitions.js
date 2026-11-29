import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../server-utils.js';
import { legacyWorkflowDefinitionFingerprint, legacyWorkflowDefinitionMetadata, maxWorkflowDefinitionBytes,
  prepareLegacyWorkflowDefinitionSource } from './legacy-workflows.js';
import { withWorkspaceTransaction } from './postgres.js';
import { importWorkflowArchive, openWorkflowEnvelope, readWorkflowEnvelope, withWorkflowArchive,
  workflowArchiveFailure, workflowArchivePosition } from './workflow-archive.js';
import { openWorkflowDirectory, recordWorkflowDirectory, sealWorkflowDirectory, selectWorkflowDirectory,
  verifyWorkflowDirectory } from './workflow-definition-directory.js';
import { withBatchRecordEncryption } from './record-encryption.js';

const archive = {
  table: 'workflow_definitions', domain: 'definicoes-automacao', purpose: 'workflow-definition', stage: 'definition',
  scan: 'withDefinitions', maxBytes: maxWorkflowDefinitionBytes, paused: { triggersPaused: true, effectsPaused: true },
  columns: { historicalEnabled: 'historical_enabled', graphState: 'graph_state', webhookBinding: 'webhook_binding',
    triggersPaused: 'triggers_paused', effectsPaused: 'effects_paused' },
  validate: (payload, flags) => isDeepStrictEqual(legacyWorkflowDefinitionMetadata(payload, flags.historicalEnabled), flags),
  pending: ({ ordinal }, code) => ({ ordinal, code }),
  report: (ordinal, flags) => ({ ordinal, ...flags }),
  directory: {
    seal:sealWorkflowDirectory,write:recordWorkflowDirectory,verify:verifyWorkflowDirectory,
    async read(tx,scope){
      const [row]=await selectWorkflowDirectory(tx,scope,{ordinal:scope.ordinal,limit:1});
      return row?.version?row:null;
    }
  }
};

export function workflowDefinitionPosition(selection) {
  return workflowArchivePosition(archive.purpose, selection);
}

export function importLegacyWorkflowDefinitions(ports, directory, inventory, options) {
  return importWorkflowArchive(archive, ports, () => prepareLegacyWorkflowDefinitionSource(directory, inventory, options?.workspaceId));
}

export function withArchivedWorkflowDefinition(ports, selection, use) {
  return withWorkflowArchive(archive, ports, selection, use);
}

export async function findWorkflowArchiveRoot(tx, workspaceId) {
  const { rows: [integrity] } = await tx.query(`SELECT EXISTS (
    SELECT 1 FROM crm.import_batches b LEFT JOIN crm.workflow_definitions d
      ON d.workspace_id=b.workspace_id AND d.batch_id=b.batch_id
    WHERE b.workspace_id=$1 AND b.domain='definicoes-automacao' AND (b.record_count<>1 OR d.ordinal IS NULL)
  ) AS incomplete`, [workspaceId]);
  if (integrity.incomplete) throw workflowArchiveFailure();
  const { rows } = await tx.query(`SELECT pg_catalog.encode(source_manifest_sha256,'hex') AS "sourceManifestSha256",
    pg_catalog.encode(workflow_plan_sha256,'hex') AS "workflowPlanSha256"
    FROM crm.workflow_definitions WHERE workspace_id=$1 GROUP BY source_manifest_sha256,workflow_plan_sha256 LIMIT 2`, [workspaceId]);
  if (rows.length>1) throw workflowArchiveFailure();
  return rows.length ? workflowDefinitionPosition({workspaceId,...rows[0],ordinal:1}) : null;
}

export async function readArchivedWorkflowDirectory(tx, keyProvider, workspaceId, {id=null,ordinal=null,after=0}={},
  root = undefined) {
  const scope = root ?? await findWorkflowArchiveRoot(tx, workspaceId);
  if (!scope) return {flows:[],nextAfter:null};
  const directory=await selectWorkflowDirectory(tx,scope,{ordinal,after,limit:id?201:51});
  if(id&&directory.length>200)throw new RequestError(409,'Abra a automação por sua página no catálogo.');
  const page=id?directory:directory.slice(0,50);
  return withBatchRecordEncryption(keyProvider,async encryption=>{
    const result=[],seen=new Set();
    for(const row of page){
      const entry=await openWorkflowDirectory(encryption,scope,row);
      if(seen.has(entry.id))throw workflowArchiveFailure();
      seen.add(entry.id);
      if(id===entry.id)result.push(entry);
      if(id===null){
        const {nodes:_nodes,...summary}=entry;
        result.push(summary);
      }
    }
    return {flows:result,nextAfter:page.length<directory.length?page.at(-1).ordinal:null};
  });
}

function definitionArchiveCoordinate(row) {
  const flags = [Number(row.historicalEnabled), row.graphState, row.webhookBinding, Number(row.triggersPaused), Number(row.effectsPaused)];
  const archiveSha256 = createHash('sha256').update(flags.join('|') + '|').update(row.nonce).update(row.tag).update(row.ciphertext).digest('hex');
  return [row.version, row.keyId, archiveSha256];
}

/** Return the authenticated parent coordinate without retaining the decrypted definition or its envelope. */
export async function proveWorkflowDefinition(pool, encryption, selection, sourceDigest) {
  const scope = workflowDefinitionPosition(selection);
  const row = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readWorkflowEnvelope(tx, archive, scope, { optional: true }));
  if (!row) return null;
  const [envelopeVersion, keyId, archiveSha256] = definitionArchiveCoordinate(row);
  const expected = [envelopeVersion, keyId, archiveSha256];
  const definitionId = await openWorkflowEnvelope(encryption, archive, scope, row, (bytes, payload) => {
    if (sourceDigest && legacyWorkflowDefinitionFingerprint(bytes, row) !== sourceDigest) throw workflowArchiveFailure();
    return payload.id;
  });
  return {
    flags: { definitionOrdinal: scope.ordinal, definitionBatchId: scope.batchId, definitionEnvelopeVersion: envelopeVersion,
      definitionKeyId: keyId, definitionArchiveSha256: archiveSha256 },
    async assertUnchanged(tx) {
      if (!isDeepStrictEqual(expected, definitionArchiveCoordinate(await readWorkflowEnvelope(tx, archive, scope)))) throw workflowArchiveFailure();
    },
    verifyPayload(payload) {
      if (payload.flowId !== definitionId) throw workflowArchiveFailure();
    }
  };
}
