import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { legacyWorkflowDefinitionFingerprint, legacyWorkflowDefinitionMetadata, maxWorkflowDefinitionBytes,
  prepareLegacyWorkflowDefinitionSource } from './legacy-workflows.js';
import { withWorkspaceTransaction } from './postgres.js';
import { importWorkflowArchive, openWorkflowEnvelope, readWorkflowEnvelope, withWorkflowArchive,
  workflowArchiveFailure, workflowArchivePosition } from './workflow-archive.js';

const archive = {
  table: 'workflow_definitions', domain: 'definicoes-automacao', purpose: 'workflow-definition', stage: 'definition',
  scan: 'withDefinitions', maxBytes: maxWorkflowDefinitionBytes, paused: { triggersPaused: true, effectsPaused: true },
  columns: { historicalEnabled: 'historical_enabled', graphState: 'graph_state', webhookBinding: 'webhook_binding',
    triggersPaused: 'triggers_paused', effectsPaused: 'effects_paused' },
  validate: (payload, flags) => isDeepStrictEqual(legacyWorkflowDefinitionMetadata(payload, flags.historicalEnabled), flags),
  pending: ({ ordinal }, code) => ({ ordinal, code }),
  report: (ordinal, flags) => ({ ordinal, ...flags })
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
