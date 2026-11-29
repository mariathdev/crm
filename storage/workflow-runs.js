import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { legacyWorkflowRunFingerprint, maxWorkflowRunBytes, prepareLegacyWorkflowRunSource, validLegacyWorkflowRun } from './legacy-workflows.js';
import { withWorkspaceTransaction } from './postgres.js';
import { importWorkflowArchive, openWorkflowEnvelope, readWorkflowEnvelope, withWorkflowArchive, workflowArchiveFailure,
  workflowArchivePosition } from './workflow-archive.js';
import { proveWorkflowDefinition } from './workflow-definitions.js';

const paused = { workersPaused: true, effectsPaused: true };
const parentFields = ['definitionOrdinal', 'definitionBatchId', 'definitionEnvelopeVersion', 'definitionKeyId', 'definitionArchiveSha256'];

const archive = {
  table: 'workflow_runs', domain: 'execucoes-automacao', purpose: 'workflow-run', stage: 'run',
  scan: 'withRuns', maxBytes: maxWorkflowRunBytes, paused,
  columns: { definitionOrdinal: 'definition_ordinal', definitionBatchId: 'definition_batch_id',
    definitionEnvelopeVersion: 'definition_envelope_version', definitionKeyId: 'definition_key_id',
    definitionArchiveSha256: 'definition_archive_sha256', state: 'state', disposition: 'disposition',
    workersPaused: 'workers_paused', effectsPaused: 'effects_paused' },
  validate: (payload, row) => row.workersPaused === true && row.effectsPaused === true
    && validLegacyWorkflowRun(payload, row.state, row.disposition),
  pending: ({ ordinal, state, disposition, codes }, code) => ({ ordinal, state, disposition, codes, code }),
  report: (ordinal, flags, { codes }) => ({ ordinal, workflowOrdinal: flags.definitionOrdinal, state: flags.state,
    disposition: flags.disposition, codes, ...paused }),
  planParent(pool, encryption) {
    const definitions = new Map();
    return async (scope, item) => {
      const ordinal = item.workflowOrdinal;
      if (!definitions.has(ordinal)) {
        definitions.set(ordinal, await proveWorkflowDefinition(pool, encryption, { ...scope, ordinal }, item.definitionDigest));
      }
      return definitions.get(ordinal);
    };
  },
  async readParent(pool, encryption, scope, row, definitionDigest) {
    const parent = await proveWorkflowDefinition(pool, encryption, { ...scope, ordinal: row.definitionOrdinal }, definitionDigest);
    if (!parent || !isDeepStrictEqual(parentFields.map(name => parent.flags[name]), parentFields.map(name => row[name]))) {
      throw workflowArchiveFailure();
    }
    return parent;
  }
};

export function workflowRunPosition(selection) {
  return workflowArchivePosition(archive.purpose, selection);
}

/** Archive runs and their outcome evidence. Triggers and workers remain paused. */
export function importLegacyWorkflowRuns(ports, directory, inventory, options) {
  return importWorkflowArchive(archive, ports, () => prepareLegacyWorkflowRunSource(directory, inventory, options?.workspaceId));
}

/** Borrow a run only after authenticating it and its exact definition archive. */
export function withArchivedWorkflowRun(ports, selection, use) {
  return withWorkflowArchive(archive, ports, selection, use);
}

function runArchiveCoordinate(row) {
  const flags = [...parentFields.map(name => row[name]), row.state, row.disposition, Number(row.workersPaused), Number(row.effectsPaused)];
  const sha256 = createHash('sha256').update(flags.join('|') + '|').update(row.nonce).update(row.tag).update(row.ciphertext).digest('hex');
  return [row.version, row.keyId, sha256];
}

/** Borrow only the private coordinates needed to verify an archived run's evidence. */
export async function proveWorkflowRun(pool, encryption, selection, source) {
  const scope = workflowRunPosition(selection);
  const row = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readWorkflowEnvelope(tx, archive, scope, { optional: true }));
  if (!row) return null;
  if (source && row.definitionOrdinal !== source.workflowOrdinal) throw workflowArchiveFailure();
  const expected = runArchiveCoordinate(row);
  const [runEnvelopeVersion, runKeyId, runArchiveSha256] = expected;
  const parent = await archive.readParent(pool, encryption, scope, row, source?.definitionDigest);
  const evidence = await openWorkflowEnvelope(encryption, archive, scope, row, (bytes, payload) => {
    parent.verifyPayload(payload);
    if (source && legacyWorkflowRunFingerprint(bytes, row) !== source.runDigest) throw workflowArchiveFailure();
    return { id: payload.id, flowId: payload.flowId, leadId: payload.leadId, address: payload.account,
      createdAt: payload.createdAt, definitionOrdinal: row.definitionOrdinal, disposition: row.disposition };
  });
  return {
    evidence,
    flags: { runOrdinal: scope.ordinal, runBatchId: scope.batchId, runEnvelopeVersion, runKeyId, runArchiveSha256 },
    async assertUnchanged(tx) {
      await parent.assertUnchanged(tx);
      if (!isDeepStrictEqual(expected, runArchiveCoordinate(await readWorkflowEnvelope(tx, archive, scope)))) throw workflowArchiveFailure();
    }
  };
}
