import { isDeepStrictEqual } from 'node:util';
import { legacyAiAgentArchiveMetadata, maxAiAgentArchiveBytes } from '../legacy/ai-agent-config.js';
import { legacyAiAgentPlanSha256, prepareLegacyAiAgentArchiveSource } from '../legacy/ai.js';
import { importOrdinalArchive, ordinalArchivePosition, withOrdinalArchive } from '../workflow/archive.js';

const paused = { generationPaused: true, actionsPaused: true, effectsPaused: true };
const archive = {
  plan: { key: 'aiAgentPlanSha256', column: 'ai_agent_plan_sha256', digest: legacyAiAgentPlanSha256 },
  table: 'ai_agent_configurations', domain: 'configuracoes-agentes-ia', purpose: 'ai-agent-configuration', stage: 'agent',
  scan: 'withRecords', maxBytes: maxAiAgentArchiveBytes, paused,
  failure: () => Object.assign(new Error('O arquivo de agentes de IA diverge da origem aceita.'), { code: 'AI_AGENT_ARCHIVE_FAILED' }),
  columns: { kind: 'kind', sourceOrdinal: 'source_ordinal', state: 'state', defaultState: 'default_state',
    providerState: 'provider_state', legacyState: 'legacy_state', resourcesPending: 'resources_pending',
    generationPaused: 'generation_paused', actionsPaused: 'actions_paused', effectsPaused: 'effects_paused' },
  validate: (payload, flags) => isDeepStrictEqual(legacyAiAgentArchiveMetadata(payload), flags),
  pending: ({ ordinal, codes = [] }, code) => ({ ordinal, codes, code }),
  report: (ordinal, flags) => ({ ordinal, ...flags })
};

export function aiAgentArchivePosition(selection) {
  return ordinalArchivePosition(archive, selection);
}

/** Archive private agent definitions and legacy settings with generation and actions paused. */
export function importLegacyAiAgents(ports, directory, manifest, options) {
  return importOrdinalArchive(archive, ports, () => prepareLegacyAiAgentArchiveSource(directory, manifest, options?.workspaceId));
}

export function withArchivedAiAgent(ports, selection, use) {
  return withOrdinalArchive(archive, ports, selection, use);
}
