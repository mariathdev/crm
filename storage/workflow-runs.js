import { isDeepStrictEqual } from 'node:util';
import { maxWorkflowRunBytes, prepareLegacyWorkflowRunSource, validLegacyWorkflowRun } from './legacy-workflows.js';
import { importWorkflowArchive, withWorkflowArchive, workflowArchiveFailure, workflowArchivePosition } from './workflow-archive.js';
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
  async readParent(pool, encryption, scope, row) {
    const parent = await proveWorkflowDefinition(pool, encryption, { ...scope, ordinal: row.definitionOrdinal });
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
