import { DEFAULT_HANDOFF_MESSAGE } from '../ai/response-queue.js';
import { fail, required, optionalText, idValue, normalize } from './core.js';
import { checkedWebhookUrl } from './webhook.js';

// Validação do grafo do fluxo e do gatilho.
export const types = new Set(['message', 'choice', 'delay', 'media', 'tag', 'stage', 'condition', 'http', 'ai', 'handoff', 'stop']);
export const triggers = new Set(['first', 'keyword', 'webhook', 'manual']);
export const activeStates = ['pending', 'processing', 'waiting_input', 'waiting_delay'];
export const graphEdges = node => node.type === 'condition' ? [node.yes, node.no] : node.type === 'choice' ? node.options.map(item => item.next) : node.type === 'stop' || node.type === 'handoff' ? [] : [node.next, ...(node.type === 'http' ? [node.error] : [])];
export function validateGraph(input, { strict = true } = {}) {
  if (!input) { if (strict) fail('Adicione o primeiro bloco antes de ativar o fluxo.'); return null; }
  if (!Array.isArray(input.nodes) || input.nodes.length > 100 || strict && !input.nodes.length) fail('Use de 1 a 100 blocos no fluxo.');
  const nodes = input.nodes.map((raw, index) => {
    if (!raw || typeof raw !== 'object') fail('Bloco inválido.');
    const type = raw.type || (raw.options?.length ? 'choice' : 'message');
    if (!types.has(type)) fail('Tipo de bloco não reconhecido.');
    const node = { id: required(raw.id, 80, 'Identificador de bloco inválido.'), type, title: optionalText(raw.title, 100) || `Bloco ${index + 1}`, x: Math.max(0, Math.min(10000, Number(raw.x) || 0)), y: Math.max(0, Math.min(10000, Number(raw.y) || 0)), next: idValue(raw.next) };
    if (type === 'message' || type === 'choice' || type === 'media') {
      node.body = optionalText(raw.body, 4000);
      if (raw.quickId !== undefined && raw.quickId !== null && raw.quickId !== '') {
        const id = typeof raw.quickId === 'string' || typeof raw.quickId === 'number' ? Number(raw.quickId) : NaN;
        if (!Number.isSafeInteger(id) || id < 1) fail('Selecione uma mensagem salva válida.');
        node.quickId = id;
      }
      if (raw.audioId || raw.audio_id) { node.audioId = Number(raw.audioId || raw.audio_id); if (!Number.isSafeInteger(node.audioId) || node.audioId < 1) fail('Mídia legada inválida.'); }
      if (strict && !node.body && !node.quickId && !node.audioId) fail(`Preencha a mensagem do bloco “${node.title}”.`);
      if (type === 'media' && strict && !node.quickId && !node.audioId) fail(`Selecione a mídia do bloco “${node.title}”.`);
      if (type === 'choice') {
        const options = raw.options ?? [];
        if (!Array.isArray(options) || options.length > 10 || strict && !options.length) fail('Inclua de 1 a 10 respostas no menu.');
        if (options.some(branch => !branch || typeof branch !== 'object' || Array.isArray(branch))) fail('Confira as opções do menu.');
        node.options = options.map((branch, number) => ({ id: optionalText(branch.id, 80) || `${node.id}-option-${number}`, label: strict ? required(branch.label ?? branch.word, 120, 'Preencha o texto de cada opção.') : optionalText(branch.label ?? branch.word, 120), value: optionalText(branch.value ?? branch.word ?? branch.label, 120), next: idValue(branch.next) }));
        if (new Set(node.options.map(item => normalize(item.value || item.label))).size !== node.options.length) fail('Use respostas diferentes nas opções do menu.');
        node.next = null;
      }
    } else if (type === 'delay') {
      const seconds = Number(raw.seconds ?? 60);
      if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 604800) fail('O temporizador deve durar entre 1 segundo e 7 dias.');
      node.seconds = seconds;
    } else if (type === 'tag') {
      node.action = raw.action === 'remove' ? 'remove' : 'add';
      node.label = strict ? required(raw.label, 32, `Preencha a etiqueta do bloco “${node.title}”.`) : optionalText(raw.label, 32);
    } else if (type === 'stage') {
      node.stageId = strict ? required(raw.stageId, 100, `Selecione a etapa do bloco “${node.title}”.`) : optionalText(raw.stageId, 100);
      if(raw.pipelineId!==undefined&&raw.pipelineId!==null&&raw.pipelineId!=='')node.pipelineId=required(raw.pipelineId,100,'Selecione um funil de destino válido.');
    } else if (type === 'condition') {
      node.field = optionalText(raw.field, 100) || 'tag';
      if (!['tag', 'stage', 'pipeline_id', 'message', 'name', 'address'].includes(node.field) && !/^field:[A-Za-z0-9_.-]{1,80}$/.test(node.field)) fail('Selecione um campo válido para a condição.');
      node.operator = raw.operator || 'equals';
      if (!['equals', 'contains', 'not_equals', 'exists', 'not_exists'].includes(node.operator)) fail('Operador de condição inválido.');
      node.value = optionalText(raw.value, 500);
      node.yes = idValue(raw.yes); node.no = idValue(raw.no); node.next = null;
      if (strict && !['exists', 'not_exists'].includes(node.operator) && !node.value) fail(`Informe o valor da condição “${node.title}”.`);
    } else if (type === 'http') {
      node.url = optionalText(raw.url, 2048);
      if (node.url) checkedWebhookUrl(node.url);
      else if (strict) fail(`Informe a URL HTTPS do bloco “${node.title}”.`);
      node.method = raw.method === 'GET' ? 'GET' : 'POST';
      if (raw.headers !== undefined && (!raw.headers || typeof raw.headers !== 'object' || Array.isArray(raw.headers))) fail('Os cabeçalhos devem ser um objeto JSON.');
      node.headers = Object.fromEntries(Object.entries(raw.headers ?? {}).map(([key, value]) => {
        if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,80}$/.test(key) || /^(host|cookie|connection|content-length|transfer-encoding|proxy-authorization)$/i.test(key) || typeof value !== 'string' || value.length > 2000 || /[\r\n]/.test(value)) fail('Há um cabeçalho HTTP inválido.');
        return [key, value];
      }));
      if (Object.keys(node.headers).length > 20) fail('Use até 20 cabeçalhos no webhook.');
      node.body = optionalText(typeof raw.body === 'string' ? raw.body : raw.body ? JSON.stringify(raw.body) : '', 16000);
      node.error = idValue(raw.error);
      if (node.body && node.method === 'POST') { try { JSON.parse(node.body); } catch { if (strict) fail('O corpo do webhook deve ser um JSON válido. Use variáveis dentro de aspas.'); } }
    } else if (type === 'ai') {
      node.agentId = strict ? required(raw.agentId, 100, `Selecione o agente de IA do bloco “${node.title}”.`) : optionalText(raw.agentId, 100);
    }
    if(type==='handoff')node.message=optionalText(raw.message,1000)||DEFAULT_HANDOFF_MESSAGE;
    if (type === 'handoff' || type === 'stop') node.next = null;
    return node;
  });
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (byId.size !== nodes.length) fail('Os identificadores dos blocos devem ser únicos.');
  const start = idValue(input.start) ?? nodes[0]?.id ?? null;
  if (start && !byId.has(start)) fail('Selecione um primeiro bloco existente.');
  for (const node of nodes) for (const target of graphEdges(node)) if (target && !byId.has(target)) fail(`O bloco “${node.title}” aponta para um bloco inexistente.`);
  const visiting = new Set(), visited = new Set();
  function walk(id) {
    if (!id || visited.has(id)) return;
    if (visiting.has(id)) fail('Conexões em círculo não são permitidas. Crie uma nova etapa para continuar.');
    visiting.add(id); for (const target of graphEdges(byId.get(id))) walk(target); visiting.delete(id); visited.add(id);
  }
  if (start) walk(start);
  if (strict && visited.size !== nodes.length) fail('Conecte todos os blocos ao início do fluxo antes de ativá-lo.');
  // Even disconnected draft branches cannot contain a cycle.
  for (const node of nodes) walk(node.id);
  return { start, nodes };
}
export function validateWorkflowTrigger(input = {}) {
  const type = input.type || 'manual';
  if (!triggers.has(type)) fail('Selecione um gatilho válido.');
  return { type, keyword: type === 'keyword' ? required(input.keyword, 100, 'Informe a palavra-chave do gatilho.') : '' };
}
