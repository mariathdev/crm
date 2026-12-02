// Erro, normalização de texto e validadores básicos compartilhados pelo módulo de fluxos.
export class WorkflowError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const fail = message => { throw new WorkflowError(400, message); };
export const normalize = value => String(value ?? '').normalize('NFC').trim().toLocaleLowerCase('pt-BR');
export const optionalText = (value, max = 4000) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export const required = (value, max, label) => { const result = optionalText(value, max + 1); if (!result || result.length > max) fail(label); return result; };
export const idValue = value => value === null || value === undefined || value === '' ? null : required(value, 80, 'Identificador de bloco inválido.');
export const iso = value => new Date(value).toISOString();
export const clone = value => JSON.parse(JSON.stringify(value));
export function checkedFields(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 40) fail('Envie até 40 campos adicionais no formato de objeto.');
  const result = Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key) || !['string', 'number', 'boolean'].includes(typeof value) || String(value).length > 2000) fail('Campo adicional inválido. Use textos, números ou booleanos curtos.');
    return [key, value];
  }));
  if (JSON.stringify(result).length > 20000) fail('Os campos adicionais excedem o limite de tamanho.'); return result;
}
