import { randomUUID } from 'node:crypto';

export const initialPipeline = Object.freeze({ id: 'default', name: 'Funil principal', description: '', color: '#2463F4' });
export const defaultPipelineStages = Object.freeze([
  ['novo', 'Novo lead'],
  ['qualificacao', 'Em qualificação'],
  ['proposta', 'Proposta enviada'],
  ['ganho', 'Fechado']
].map(stage => Object.freeze(stage)));

export const routingFields = Object.freeze(['channel','channelId','emailAccountId','source','utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id','gclid','gbraid','wbraid','fbclid','fbc','fbp','referrer','landing_url']);
export const routingOperators = Object.freeze(['equals','contains','starts_with','exists']);
const fail = message => { throw Object.assign(new Error(message), { status:400, code:'invalid_pipeline_rule' }); };
const fold = value => String(value ?? '').normalize('NFKC').toLocaleLowerCase('pt-BR');

export function routingContext(input = {}) {
  const traffic = input.traffic || input.attribution?.firstTouch || input.attribution || {};
  const result = Object.fromEntries(routingFields.map(field => [field, input[field] ?? traffic[field] ?? '']));
  result.channelId ||= input.channel_id || '';
  result.landing_url ||= input.landingUrl || traffic.landingUrl || '';
  if (result.landing_url) {
    try { const url = new URL(String(result.landing_url)); for (const field of routingFields.filter(key => key.startsWith('utm_')||['gclid','gbraid','wbraid','fbclid','fbc','fbp'].includes(key))) result[field] ||= url.searchParams.get(field) || ''; } catch {}
  }
  return result;
}

export function checkedRoutingRules(input, pipelines) {
  const rules = Array.isArray(input) ? input : input?.rules;
  if (!Array.isArray(rules) || rules.length > 100) fail('Configure até 100 regras de distribuição.');
  const ids = new Set(), validPipelines = new Map(pipelines.map(pipeline => [pipeline.id,pipeline]));
  return rules.map((rule,index) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) fail('Preencha uma regra de distribuição válida.');
    const id = rule.id || randomUUID();
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || ids.has(id)) fail('Use identificadores de regra únicos.'); ids.add(id);
    const name = typeof rule.name === 'string' ? rule.name.trim() : '';
    if (!name || name.length > 100) fail('Dê um nome de até 100 caracteres à regra.');
    const target = validPipelines.get(rule.pipelineId);
    if (!target || !target.active && rule.enabled !== false) fail('Selecione um funil ativo para a regra.');
    const stageId = rule.stageId || target.stages?.[0]?.[0];
    if (!target.stages?.some(([id]) => id === stageId)) fail('A etapa de entrada precisa pertencer ao funil escolhido.');
    if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') fail('O estado da regra deve ser ativo ou inativo.');
    if (!Array.isArray(rule.conditions) || !rule.conditions.length || rule.conditions.length > 20) fail('Inclua de 1 a 20 condições por regra.');
    const conditions = rule.conditions.map(condition => {
      if (!condition || !routingFields.includes(condition.field) || !routingOperators.includes(condition.operator)) fail('Selecione um campo e uma comparação disponíveis.');
      if (condition.caseSensitive !== undefined && typeof condition.caseSensitive !== 'boolean') fail('Confira a comparação de maiúsculas e minúsculas.');
      const value = condition.operator === 'exists' ? '' : typeof condition.value === 'string' ? condition.value.trim() : '';
      if (condition.operator !== 'exists' && (!value || value.length > 2000)) fail('Informe o valor da condição em até 2.000 caracteres.');
      return { field:condition.field, operator:condition.operator, value, caseSensitive:condition.caseSensitive === true };
    });
    return { id,name,enabled:rule.enabled !== false,priority:index,pipelineId:target.id,stageId,conditions };
  });
}

export function choosePipeline(rules,input,pipelines,defaultPipelineId='default') {
  const context = routingContext(input), active = new Map(pipelines.filter(pipeline => pipeline.active).map(pipeline => [pipeline.id,pipeline]));
  for (const rule of [...rules].sort((a,b) => a.priority - b.priority)) {
    const target = active.get(rule.pipelineId); if (!rule.enabled || !target) continue;
    const matches = rule.conditions.every(condition => {
      const actual = condition.caseSensitive ? String(context[condition.field] ?? '') : fold(context[condition.field]);
      const expected = condition.caseSensitive ? condition.value : fold(condition.value);
      if (condition.operator === 'exists') return Boolean(actual.trim());
      if (condition.operator === 'equals') return actual === expected;
      if (condition.operator === 'contains') return actual.includes(expected);
      return actual.startsWith(expected);
    });
    if (matches) return {pipelineId:target.id,stageId:rule.stageId || target.stages[0][0],ruleId:rule.id,reason:'rule',ruleName:rule.name};
  }
  const target = active.get(defaultPipelineId) || active.values().next().value;
  return {pipelineId:target.id,stageId:target.stages[0][0],ruleId:null,reason:'default'};
}
