import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { legacyAiActionRunArchiveMetadata, prepareLegacyAiActionHistorySource } from '../legacy/ai-action-history.js';
import { importOrdinalArchive, withOrdinalArchive } from '../workflow/archive.js';

const paused = { actionsPaused: true, workersPaused: true, effectsPaused: true };
const maxBytes = 24 * 1024;
const planDigest = manifestSha256 =>
  createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ai-action-runs', 1, manifestSha256])).digest('hex');
const failure = () => Object.assign(new Error('O arquivo de execuções de ações diverge da origem aceita.'), { code: 'AI_ACTION_RUN_ARCHIVE_FAILED' });
const archive = {
  plan: { key: 'aiActionRunPlanSha256', column: 'ai_action_run_plan_sha256', digest: planDigest },
  table: 'ai_action_run_history', domain: 'execucoes-acoes-ia', purpose: 'ai-action-run-history', stage: 'action_run',
  scan: 'withRuns', maxBytes, paused, failure,
  columns: { state: 'state', definitionState: 'definition_state', envelopeBinding: 'envelope_binding',
    actionsPaused: 'actions_paused', workersPaused: 'workers_paused', effectsPaused: 'effects_paused' },
  validate: (payload, flags) => isDeepStrictEqual(legacyAiActionRunArchiveMetadata(payload), flags),
  pending: ({ ordinal, state, disposition, codes }, code) => ({ ordinal, state, disposition, codes, code }),
  report: (ordinal, flags) => ({ ordinal, ...flags })
};

async function prepareSource(directory, manifest, workspaceId, custody) {
  const source = await prepareLegacyAiActionHistorySource(directory, manifest, workspaceId, custody);
  const selection = { ...source.selection, aiActionRunPlanSha256: planDigest(source.selection.sourceManifestSha256) };
  return { selection, status: source.status, count: source.counts.run,
    async withRuns(use) {
      let operationFailure;
      // The source reader rechecks the accepted copy before we return the coordinator's error.
      const report = await source.withRecords(async scan => {
        try {
          return await use(consume => scan('run', ({ bytes, ...evidence }) => {
            if (!bytes || bytes.length > maxBytes) return consume({ ...evidence, code: 'action_run_requires_review' });
            const metadata = legacyAiActionRunArchiveMetadata(JSON.parse(bytes));
            if (!metadata) throw failure();
            return consume({ ...evidence, metadata, bytes });
          }));
        } catch (error) { operationFailure = { error }; }
      });
      if (operationFailure) throw operationFailure.error;
      return report;
    } };
}

/** Archive evidence under the destination key. The archive has no worker reservation or effect API. */
export function importLegacyAiActionRuns(ports, directory, manifest, options) {
  return importOrdinalArchive(archive, ports, () => prepareSource(directory, manifest, options?.workspaceId, ports?.legacyCustody));
}

export function withArchivedAiActionRun(ports, selection, use) {
  return withOrdinalArchive(archive, ports, selection, use);
}
