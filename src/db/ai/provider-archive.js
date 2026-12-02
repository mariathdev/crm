import { isDeepStrictEqual } from 'node:util';
import { legacyAiProviderMetadata, legacyAiProviderPlanSha256, maxAiProviderArchiveBytes, prepareLegacyAiProviderSource } from '../legacy/ai-provider-config.js';
import { importOrdinalArchive, withOrdinalArchive } from '../workflow/archive.js';

const archive = {
  plan: { key: 'aiProviderPlanSha256', column: 'ai_provider_plan_sha256', digest: legacyAiProviderPlanSha256 },
  table: 'ai_provider_configurations', domain: 'configuracoes-provedores-ia', purpose: 'ai-provider-configuration', stage: 'provider',
  scan: 'withRecords', maxBytes: maxAiProviderArchiveBytes, paused: { providersPaused: true, generationPaused: true, effectsPaused: true },
  failure: () => Object.assign(new Error('O arquivo de provedores de IA diverge da origem aceita.'), { code: 'AI_PROVIDER_ARCHIVE_FAILED' }),
  columns: { state: 'state', provenance: 'provenance', reviewRequired: 'review_required',
    providersPaused: 'providers_paused', generationPaused: 'generation_paused', effectsPaused: 'effects_paused' },
  validate: (payload, flags, { ordinal }) => isDeepStrictEqual(legacyAiProviderMetadata(payload, ordinal), flags),
  pending: ({ ordinal, codes = [] }, code) => ({ ordinal, codes, code }),
  report: (ordinal, flags) => ({ ordinal, ...flags })
};

/** Preserve historical fallback blocks and credentials under custody with generation paused. */
export function importLegacyAiProviders(ports, directory, manifest, options) {
  return importOrdinalArchive(archive, ports, () => prepareLegacyAiProviderSource(directory, manifest, options?.workspaceId, ports?.legacyCustody));
}

export function withArchivedAiProvider(ports, selection, use) {
  return withOrdinalArchive(archive, ports, selection, use);
}
