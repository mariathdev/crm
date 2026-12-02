import { hasPermission } from '../auth/permissions.js';
import { RequestError } from '../http/utils.js';

/** Even URLs and JSON payloads may contain credentials; viewers receive an explicit metadata allowlist. */
export function visibleAction(user, action) {
  if (hasPermission(user, 'integrations.manage')) return action;
  const keys = ['id','name','title','description','enabled','effect','requireConfirmation','fields','parameters','createdAt','updatedAt'];
  return Object.fromEntries(keys.filter(key => Object.hasOwn(action, key)).map(key => [key, action[key]]));
}

export function requireActionBindingAccess(user, input, previous = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RequestError(400, 'Preencha uma configuração válida para o agente.');
  const before = Array.isArray(previous.actionIds) ? previous.actionIds : [];
  const after = input.actionIds === undefined ? before : input.actionIds;
  const changed = Array.isArray(after) && JSON.stringify([...new Set(after)].sort()) !== JSON.stringify([...new Set(before)].sort());
  const hasActions = Array.isArray(after) && after.length > 0;
  const activating = hasActions && ((input.enabled === true && !previous.enabled) || (input.isDefault === true && !previous.isDefault && (input.enabled ?? previous.enabled)));
  if ((changed || activating) && !hasPermission(user, 'integrations.manage')) {
    const error = new RequestError(403, 'Gerenciar integrações é necessário para vincular ações ou ativar um agente que usa ferramentas externas.');
    error.code = 'permission_denied';
    throw error;
  }
}
