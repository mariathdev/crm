import { isDeepStrictEqual } from 'node:util';
import { RequestError } from './server-utils.js';

const fields = new Set(['pipeline_id', 'channel', 'source', 'channelId', 'emailAccountId', 'utm_source', 'utm_medium', 'utm_campaign',
  'utm_content', 'wa_ad_id', 'utm_term', 'utm_id', 'gclid', 'fbclid', 'gbraid', 'wbraid', 'fbc', 'fbp']);
const operators = new Set(['equals', 'contains', 'starts_with', 'exists']);

function fail(message) {
  throw Object.assign(new RequestError(400, message), { code: 'ads_error' });
}

export function normalizeAdRuleConditions(conditions) {
  if (!Array.isArray(conditions) || conditions.length > 20) fail('Use até vinte condições por regra.');
  return conditions.map(condition => {
    if (!condition || typeof condition !== 'object' || Array.isArray(condition)
      || !fields.has(condition.field) || !operators.has(condition.operator)) fail('Campo ou comparação da regra não permitido.');
    const { field, operator, value } = condition;
    if (operator === 'exists') return { field, operator };
    if (typeof value !== 'string' || !value.trim() || value.length > 500) fail('Informe o valor de cada condição.');
    return { field, operator, value: value.trim() };
  });
}

export function isStoredAdRuleConditions(conditions) {
  try { return isDeepStrictEqual(normalizeAdRuleConditions(conditions), conditions); }
  catch { return false; }
}
