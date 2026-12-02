import { isDeepStrictEqual } from 'node:util';
import { legacyAiActionDefinitionMetadata, legacyAiActionPlanSha256, prepareLegacyAiActionDefinitionSource } from '../legacy/ai-action-definitions.js';
import { maxAiActionArchiveBytes } from '../legacy/ai.js';
import { importOrdinalArchive, ordinalArchivePosition, withOrdinalArchive } from '../workflow/archive.js';

const paused = { actionsPaused: true, connectorsPaused: true, effectsPaused: true };
const archive = {
  plan: { key: 'aiActionPlanSha256', column: 'ai_action_plan_sha256', digest: legacyAiActionPlanSha256 },
  table: 'ai_action_definitions', domain: 'definicoes-acoes-ia', purpose: 'ai-action-definition', stage: 'action',
  scan: 'withRecords', maxBytes: maxAiActionArchiveBytes, paused,
  failure: () => Object.assign(new Error('O arquivo de ações de IA diverge da origem aceita.'), { code: 'AI_ACTION_ARCHIVE_FAILED' }),
  columns: { kind: 'kind', effect: 'effect', historicalEnabled: 'historical_enabled', confirmationRequired: 'confirmation_required',
    targetState: 'target_state', actionsPaused: 'actions_paused', connectorsPaused: 'connectors_paused', effectsPaused: 'effects_paused' },
  validate: (payload, flags) => isDeepStrictEqual(legacyAiActionDefinitionMetadata(payload), flags),
  pending: ({ ordinal, codes = [] }, code) => ({ ordinal, codes, code }),
  report: (ordinal, flags) => ({ ordinal, ...flags })
};

export function aiActionArchivePosition(selection) {
  return ordinalArchivePosition(archive, selection);
}

/** Authenticate legacy actions under custody and archive definitions with execution paused. */
export function importLegacyAiActions(ports, directory, manifest, options) {
  return importOrdinalArchive(archive, ports, () => prepareLegacyAiActionDefinitionSource(directory, manifest, options?.workspaceId, ports?.legacyCustody));
}

export function withArchivedAiAction(ports, selection, use) {
  return withOrdinalArchive(archive, ports, selection, use);
}
