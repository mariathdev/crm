import { DEFAULT_HANDOFF_MESSAGE } from '../ai/response-queue.js';
import { fail, normalize, optionalText, checkedFields } from './core.js';
import { validateGraph } from './graph.js';

// Modelos de mensagem, condições e simulação do fluxo sem envio real.
export function template(value, lead, context, jsonEscape = false, maximum = Infinity) {
  const data = { name: lead.name || '', address: lead.address || '', message: context.incoming || '', stage: lead.stage || '', lead: { name: lead.name || '', address: lead.address || '', stage: lead.stage || '' }, fields: context.fields || {} };
  const input = String(value ?? '');
  let remaining = maximum - input.length;
  if (remaining < 0) fail('O texto gerado pela automação excedeu o limite da prévia.');
  return input.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (match, key) => {
    const found = key.split('.').reduce((obj, part) => obj && Object.hasOwn(obj, part) ? obj[part] : undefined, data);
    const text = found === undefined || found === null ? '' : typeof found === 'object' ? JSON.stringify(found) : String(found);
    const output = jsonEscape ? JSON.stringify(text).slice(1, -1) : text;
    remaining -= output.length - match.length;
    if (remaining < 0) fail('O texto gerado pela automação excedeu o limite da prévia.');
    return output;
  });
}
export function renderLocalWorkflowMessage(body, lead) {
  const rendered = template(body, lead, {}, false, 4000).trim();
  if (!rendered || !rendered.isWellFormed()) fail('Informe um texto válido para o fluxo.');
  return rendered;
}
export function conditionMatches(node, lead, context) {
  const actual = node.field === 'tag' ? lead.labels || [] : node.field === 'message' ? context.incoming : node.field?.startsWith('field:') ? (context.fields || {})[node.field.slice(6)] : lead[node.field];
  const values = Array.isArray(actual) ? actual.map(normalize) : [normalize(actual)];
  const expected = normalize(node.value);
  if (node.operator === 'exists') return node.field === 'tag' && expected ? values.includes(expected) : values.some(Boolean);
  if (node.operator === 'not_exists') return node.field === 'tag' && expected ? !values.includes(expected) : !values.some(Boolean);
  if (node.operator === 'contains') return values.some(value => value.includes(expected));
  if (node.operator === 'not_equals') return values.every(value => value !== expected);
  return values.some(value => value === expected);
}
export function simulateWorkflowGraph(graph, input = {}, resolveQuick = () => null,
  { maximumMessageChars = Infinity, maximumOutputBytes = Infinity } = {}) {
  graph = validateGraph(input.graph ?? graph);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const lead = { id: 0, name: 'Contato de teste', address: 'teste', stage: 'novo', pipeline_id:'default', labels: [], ...input.lead };
  lead.labels = [...(lead.labels || [])];
  const context = { incoming: optionalText(input.message, 4000), fields: checkedFields(input.fields) };
  const answers = Array.isArray(input.answers) ? [...input.answers] : [];
  const steps = [];
  let current = graph.start, waiting = false, bytes = 0;
  function append(step) {
    if (Number.isFinite(maximumOutputBytes)) {
      bytes += Buffer.byteLength(JSON.stringify(step)) + 1;
      if (bytes > maximumOutputBytes) fail('O resultado excedeu o limite da prévia.');
    }
    steps.push(step);
  }
  for (let i = 0; current && i < 100; i++) {
    const node = nodes.get(current); let next = node.next;
    const step = { nodeId: node.id, type: node.type, title: node.title, status: 'simulated', message: '' };
    if (node.type === 'message' || node.type === 'media' || node.type === 'choice') {
      const saved = node.quickId && resolveQuick(node.quickId);
      step.message = template(node.body || saved?.body || '', lead, context, false, maximumMessageChars);
      if (saved?.audio_id) step.attachment = { quickId: saved.id || node.quickId, name: saved.attachment?.name || saved.title || 'Mídia salva' };
      if (node.type === 'choice') {
        step.options = node.options.map(option => ({ label: option.label, value: option.value || option.label }));
        if (!answers.length) { step.status = 'waiting'; waiting = true; append(step); break; }
        const answer = String(answers.shift()); context.incoming = answer;
        const branch = node.options.find((item, index) => normalize(item.value || item.label) === normalize(answer) || normalize(item.label) === normalize(answer) || String(index + 1) === answer.trim()) ?? node.options.find(item => (item.value || item.label) === '*');
        if (!branch) { step.status = 'waiting'; step.message += '\nA resposta não corresponde a uma opção.'; waiting = true; append(step); break; }
        next = branch.next;
      }
    } else if (node.type === 'delay') { step.message = `Aguardar ${node.seconds} segundos (tempo não consumido na simulação).`; step.seconds = node.seconds; }
    else if (node.type === 'tag') { if (node.action === 'remove') lead.labels = lead.labels.filter(label => normalize(label) !== normalize(node.label)); else if (!lead.labels.some(label => normalize(label) === normalize(node.label))) lead.labels.push(node.label); step.message = `${node.action === 'remove' ? 'Remover' : 'Adicionar'} etiqueta: ${node.label}`; }
    else if (node.type === 'stage') { lead.stage = node.stageId;if(node.pipelineId)lead.pipeline_id=node.pipelineId; step.message = `${node.pipelineId?'Mover para o funil '+node.pipelineId+' e a etapa: ':'Mover para a etapa: '}${node.stageId}`; }
    else if (node.type === 'condition') { step.result = conditionMatches(node, lead, context); step.message = `Condição: ${step.result ? 'sim' : 'não'}`; next = step.result ? node.yes : node.no; }
    else if (node.type === 'http') { step.status = 'skipped'; step.message = `Webhook ${node.method} preparado. Chamadas externas não são executadas no simulador.`; }
    else if (node.type === 'ai') { step.status = 'skipped'; step.message = 'O agente de IA responderia aqui. Use o teste do agente para validar uma resposta real.'; }
    else if (node.type === 'handoff') { step.message = (node.message||DEFAULT_HANDOFF_MESSAGE)+'\nTransferir para atendimento humano.'; next = null; }
    else { step.message = 'Encerrar fluxo.'; next = null; }
    append(step); current = next;
  }
  const outcome = { waiting, finished: !waiting && !current, lead, fields: context.fields };
  if (Number.isFinite(maximumOutputBytes) && bytes + Buffer.byteLength(JSON.stringify(outcome)) + 12 > maximumOutputBytes) {
    fail('O resultado excedeu o limite da prévia.');
  }
  return { steps, ...outcome };
}
