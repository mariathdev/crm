import { legacyUtcMillis } from './legacy-snapshot.js';

export const legacyAiProviderIds = Object.freeze(['openai', 'claude', 'gemini']);
export const legacyAiRecordId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$(?!\s)/;
export const legacyAiModel = /^[a-zA-Z0-9_.:-]{0,180}$(?!\s)/;
export const maxAiAgentArchiveBytes = 262144;

const currentKeys = ['provider', 'enabled', 'isDefault', 'instructions', 'training', 'attachmentIds'];
const currentOptional = ['description', 'model', 'responseDelaySeconds', 'handoffMessage', 'actionIds'];
const trainingKeys = ['identity', 'knowledge', 'rules', 'transfer', 'success', 'loss'];
const legacyKeys = ['provider', 'model', 'enabled', 'instructions', 'attachmentIds'];
const providerStates = ['protected_unverified', 'requires_review', 'disabled', 'environment_unverified', 'unconfigured', 'unverified'];
const actionStates = ['protected_unverified', 'requires_review', 'ambiguous', 'missing', 'unrecorded'];
const attachmentStates = ['present_unverified', 'ambiguous', 'missing', 'unrecorded', 'ineligible'];
const pendingDefaults = ['ambiguous', 'unverified'];
const legacyStates = ['legacy_only', 'migration_recorded', 'requires_review'];

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, required, optional = []) => object(value) && required.every(key => Object.hasOwn(value, key))
  && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const text = (value, max) => typeof value === 'string' && value.isWellFormed() && value.length <= max;
const name = (value, max) => text(value, max) && value.length > 0 && value === value.trim();
const ordinal = value => Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
const identifier = value => typeof value === 'string' && legacyAiRecordId.test(value);
const model = value => typeof value === 'string' && legacyAiModel.test(value);
const attachmentIds = value => Array.isArray(value) && value.length <= 30 && value.every(item => Number.isSafeInteger(item) && item > 0);
const actions = value => Array.isArray(value) && value.length <= 20 && value.every(identifier) && new Set(value).size === value.length;

function validCurrent({ id, name: agentName, config, createdAt, updatedAt } = {}) {
  if (!identifier(id) || !name(agentName, 80) || !keys(config, currentKeys, currentOptional) || !legacyAiProviderIds.includes(config.provider)
    || typeof config.enabled !== 'boolean' || typeof config.isDefault !== 'boolean'
    || !text(config.instructions, 16000) || !keys(config.training, [], trainingKeys)
    || !Object.values(config.training).every(value => text(value, 16000))
    || config.instructions.length + Object.values(config.training).join('').length > 24000
    || !attachmentIds(config.attachmentIds) || new Set(config.attachmentIds).size !== config.attachmentIds.length) return false;
  if ((Object.hasOwn(config, 'description') && !text(config.description, 500))
    || (Object.hasOwn(config, 'model') && !model(config.model))
    || (Object.hasOwn(config, 'responseDelaySeconds') && (!Number.isInteger(config.responseDelaySeconds)
      || config.responseDelaySeconds < 0 || config.responseDelaySeconds > 120))
    || (Object.hasOwn(config, 'handoffMessage') && (!text(config.handoffMessage, 1000) || !config.handoffMessage.trim()))
    || (Object.hasOwn(config, 'actionIds') && !actions(config.actionIds))) return false;
  try { return legacyUtcMillis(createdAt) <= legacyUtcMillis(updatedAt); }
  catch { return false; }
}

function validLegacy({ account, config, mappedAgentId }) {
  if (!name(account, 120) || account.includes('\0') || (mappedAgentId !== null && !identifier(mappedAgentId))
    || !keys(config, [], legacyKeys)) return false;
  return (config.provider == null || typeof config.provider === 'string' && /^[a-zA-Z0-9_-]{1,96}$(?!\s)/.test(config.provider))
    && (config.model == null || model(config.model))
    && (config.enabled == null || typeof config.enabled === 'boolean')
    && (config.instructions == null || text(config.instructions, 16000))
    && (config.attachmentIds == null || attachmentIds(config.attachmentIds));
}

function evidenceLinks(config, evidence) {
  const { actions: actionEvidence, attachments: attachmentEvidence, knowledgeCount } = evidence;
  if (!keys(actionEvidence, ['source', 'links']) || !Array.isArray(actionEvidence.links)
    || !Array.isArray(attachmentEvidence) || attachmentEvidence.length !== (config.attachmentIds?.length ?? 0)
    || (knowledgeCount !== null && (!Number.isSafeInteger(knowledgeCount) || knowledgeCount < 0))) return false;
  if (!attachmentEvidence.every((link, index) => keys(link, ['position', 'state']) && link.position === index + 1
    && attachmentStates.includes(link.state))) return false;
  if (!Object.hasOwn(config, 'actionIds')) return actionEvidence.source === 'unrecorded' && actionEvidence.links.length === 0;
  return actionEvidence.source === 'present' && actionEvidence.links.length === config.actionIds.length
    && actionEvidence.links.every((link, index) => keys(link, ['position', 'state'], ['actionOrdinal'])
      && link.position === index + 1 && actionStates.includes(link.state)
      && (['protected_unverified', 'requires_review'].includes(link.state) ? ordinal(link.actionOrdinal) : !Object.hasOwn(link, 'actionOrdinal')));
}

/** Validate admitted contents and derive the technical flags authenticated with the envelope. */
export function legacyAiAgentArchiveMetadata(payload) {
  if (!keys(payload, ['kind', 'sourceOrdinal', 'definition', 'evidence']) || !ordinal(payload.sourceOrdinal)) return null;
  const { kind, sourceOrdinal, definition, evidence } = payload;
  if (!keys(evidence, ['defaultState', 'providerState', 'legacyState', 'actions', 'attachments', 'knowledgeCount'])
    || !providerStates.includes(evidence.providerState)) return null;
  const { defaultState, providerState, legacyState } = evidence;
  if (kind === 'agent') {
    if (!keys(definition, ['id', 'name', 'config', 'createdAt', 'updatedAt']) || !validCurrent(definition) || legacyState !== 'not_applicable') return null;
    const { enabled, isDefault } = definition.config;
    if (!isDefault ? defaultState !== 'not_selected'
      : ![enabled ? 'selected' : 'recorded_disabled', ...pendingDefaults].includes(defaultState)) return null;
  } else if (kind === 'legacy') {
    if (!keys(definition, ['account', 'config', 'mappedAgentId']) || !validLegacy(definition) || defaultState !== 'unrecorded'
      || !legacyStates.includes(legacyState) || evidence.knowledgeCount !== null
      || (legacyState === 'legacy_only' && definition.mappedAgentId !== null)
      || (legacyState === 'migration_recorded' && definition.mappedAgentId === null)) return null;
    if (!legacyAiProviderIds.includes(definition.config.provider) && providerState !== 'unverified') return null;
  } else return null;
  if (!evidenceLinks(definition.config, evidence)) return null;
  const enabled = definition.config.enabled;
  return { kind, sourceOrdinal, state: enabled == null ? 'unrecorded' : enabled ? 'enabled' : 'disabled', defaultState, providerState,
    legacyState, resourcesPending: Boolean(evidence.attachments.length || evidence.actions.links.length || evidence.knowledgeCount),
    generationPaused: true, actionsPaused: true, effectsPaused: true };
}
