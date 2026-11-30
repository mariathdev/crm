import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import { DEFAULT_HANDOFF_MESSAGE, responseDelay } from './ai-response-queue.js';

export class WorkflowError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = message => { throw new WorkflowError(400, message); };
const types = new Set(['message', 'choice', 'delay', 'media', 'tag', 'stage', 'condition', 'http', 'ai', 'handoff', 'stop']);
const triggers = new Set(['first', 'keyword', 'webhook', 'manual']);
const activeStates = ['pending', 'processing', 'waiting_input', 'waiting_delay'];
const normalize = value => String(value ?? '').normalize('NFC').trim().toLocaleLowerCase('pt-BR');
export { normalize as normalizeWorkflowTriggerText };
const optionalText = (value, max = 4000) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const required = (value, max, label) => { const result = optionalText(value, max + 1); if (!result || result.length > max) fail(label); return result; };
const idValue = value => value === null || value === undefined || value === '' ? null : required(value, 80, 'Identificador de bloco inválido.');
const iso = value => new Date(value).toISOString();
const clone = value => JSON.parse(JSON.stringify(value));
/** A direct request is different from mentioning, quoting or declining human assistance. */
export function requestsHumanAttendance(input) {
  const text=String(input||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/["“][^"”]*["”]|'[^']*'|`[^`]*`/g,' ');
  return text.split(/[.!?;\n]/).some(part=>{
    const person='(?:atendente|humano|pessoa|consultor|equipe humana|atendimento humano)';
    if(/\b(?:hipoteticamente|caso eu|se eu (?:quiser|pedir|precisar|disser|solicitar))\b/.test(part))return false;
    const clause=part.replace(new RegExp('\\b(?:nao|nem)\\s+(?:quero|preciso|desejo|prefiro|me (?:passe|transfira|encaminhe)|gostaria)[^,;.!?]{0,45}'+person,'g'),' ');
    const intent='(?:quero|preciso|desejo|prefiro|gostaria)(?:\\s+de)?';
    const direct=new RegExp('\\b'+intent+'\\s+(?:de\\s+)?(?:(?:um|uma|o|a)\\s+)?'+person+'\\b');
    const conversation=new RegExp('\\b'+intent+'\\s+(?:falar|conversar|ser atendid[oa]|receber atendimento|atendimento|ajuda)[^,;.!?]{0,25}\\b'+person+'\\b');
    const transfer=new RegExp('\\b(?:me transfira|me passe|me encaminhe|transfira|chame|pode chamar|pode me (?:passar|transferir|encaminhar)|posso falar|poderia chamar)[^,;.!?]{0,35}\\b'+person+'\\b');
    return direct.test(clause)||conversation.test(clause)||transfer.test(clause)||new RegExp('^\\s*'+person+'(?:\\s+(?:por favor|agora|pfv|pf))?\\s*$').test(clause);
  });
}
function aiCompletion(result,config={}) {
  const status=result?.conversationStatus;
  if(!['success','lost'].includes(status)||result.awaitReply===true||result.actions?.some(action=>action.status==='confirmation_required'))return null;
  const criterion=status==='success'?(config.completionCriteria?.success||config.training?.success):(config.completionCriteria?.loss||config.training?.loss);
  return typeof criterion==='string'&&criterion.trim()&&typeof result.completionReason==='string'&&result.completionReason.trim()?status:null;
}
const graphEdges = node => node.type === 'condition' ? [node.yes, node.no] : node.type === 'choice' ? node.options.map(item => item.next) : node.type === 'stop' || node.type === 'handoff' ? [] : [node.next, ...(node.type === 'http' ? [node.error] : [])];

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

export function checkedWebhookUrl(value) {
  let url; try { url = new URL(value); } catch { fail('Informe uma URL HTTPS válida para o webhook.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) fail('O webhook exige HTTPS público na porta 443, sem credenciais na URL.');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.test') || isIP(host) && !isPublicAddress(host)) fail('Webhooks só podem acessar endereços públicos.');
  return url;
}
export function isPublicAddress(address) {
  const ip = address.toLowerCase().split('%')[0];
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19) || a === 192 && b === 0 && (c === 0 || c === 2) || a === 192 && b === 88 && c === 99 || a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113);
  }
  if (isIP(ip) !== 6) return false;
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  if (canonical.startsWith('::ffff:')) {
    const [hi, lo] = canonical.slice(7).split(':').map(group => Number.parseInt(group, 16));
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const [high, next] = canonical.split(':');
  const first = Number.parseInt(high || '0', 16);
  const second = Number.parseInt(next || '0', 16);
  // Usar unicast global e excluir os prefixos especiais de protocolo, transição e documentação.
  return (first & 0xe000) === 0x2000
    && !(first === 0x2001 && (second < 0x0200 || second === 0x0db8))
    && first !== 0x2002 && !(first === 0x3fff && second < 0x1000);
}

export async function safeWebhookRequest(urlValue, options = {}, { resolver = lookup, fetcher } = {}) {
  const url = checkedWebhookUrl(urlValue);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const records = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host, { all: true, verbatim: true });
  if (!records.length || records.some(row => !isPublicAddress(row.address))) throw new WorkflowError(400, 'O destino do webhook não é um endereço público permitido.');
  if (fetcher) {
    const result = await fetcher(url.href, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (result.status >= 300 && result.status < 400) throw new Error('Redirecionamento de webhook não permitido.');
    return { ok: result.ok, status: result.status };
  }
  // Pin the checked DNS address to this socket, preventing DNS rebinding between validation and connect.
  const record = records[0];
  return new Promise((resolveRequest, reject) => {
    const req = httpsRequest(url, {
      method: options.method || 'POST', headers: options.headers,
      servername: isIP(host) ? undefined : host,
      lookup: (_hostname, lookupOptions, callback) => callback(null, lookupOptions?.all ? [record] : record.address, lookupOptions?.all ? undefined : record.family),
      timeout: 15000, signal: AbortSignal.timeout(15000)
    }, res => {
      res.on('data', () => {}); res.on('end', () => {
        if (res.statusCode >= 300 && res.statusCode < 400) reject(new Error('Redirecionamento de webhook não permitido.'));
        else resolveRequest({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode });
      });
      let bytes = 0;
      res.on('data', chunk => { bytes += chunk.length; if (bytes > 1024 * 1024) { res.destroy(); reject(new Error('Resposta de webhook excede o limite.')); } });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Webhook excedeu o tempo limite.')));
    req.on('error', reject); if (options.body) req.write(options.body); req.end();
  });
}

function template(value, lead, context, jsonEscape = false, maximum = Infinity) {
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

export function createWorkflowEngine({ directory, getLead, send, resolveQuick = () => null, addTag = () => {}, removeTag = () => {}, moveStage = () => {}, setHandoff = () => {}, aiReply, getAgentConfig = () => ({enabled:true,responseDelaySeconds:0}), onAiWarning = () => {}, account = () => '', canUseAccount = selected => Boolean(selected && selected === account()), canSend = () => true, isOptedOut = () => false, resolveIncoming, onUpdate = () => {}, fetcher, resolver = lookup, now = Date.now } = {}) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = resolve(directory, 'workflows.sqlite');
  const db = new DatabaseSync(filename); try { chmodSync(filename, 0o600); } catch {}
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY,name TEXT NOT NULL,enabled INTEGER NOT NULL,trigger_json TEXT NOT NULL,graph_json TEXT,webhook_token TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_runs(id TEXT PRIMARY KEY,flow_id TEXT NOT NULL,lead_id INTEGER NOT NULL,account TEXT NOT NULL,snapshot TEXT NOT NULL,node_id TEXT,status TEXT NOT NULL,due_at TEXT,context TEXT NOT NULL,steps INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS workflow_run_lead ON workflow_runs(lead_id,status);
    CREATE INDEX IF NOT EXISTS workflow_run_due ON workflow_runs(status,due_at);
    CREATE TABLE IF NOT EXISTS workflow_logs(id INTEGER PRIMARY KEY,flow_id TEXT NOT NULL,run_id TEXT,node_id TEXT,type TEXT,status TEXT NOT NULL,message TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_events(event_key TEXT PRIMARY KEY,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  `);
  if (!db.prepare('PRAGMA table_info(workflows)').all().some(row => row.name === 'account')) db.exec("ALTER TABLE workflows ADD COLUMN account TEXT NOT NULL DEFAULT ''");
  // A request interrupted during a side effect must be reviewed, never sent again automatically.
  const crashed = db.prepare("SELECT * FROM workflow_runs WHERE status='processing'").all();
  db.prepare("UPDATE workflow_runs SET status='uncertain',updated_at=? WHERE status='processing'").run(iso(now()));
  for (const run of crashed) log(run, null, 'uncertain', 'A execução foi interrompida. Confira a conversa antes de reiniciar.');
  for(const run of crashed){
    const node=JSON.parse(run.snapshot).nodes.find(item=>item.id===run.node_id);
    if(node?.type==='ai'){const context=JSON.parse(run.context);context._aiInterrupted=true;db.prepare("UPDATE workflow_runs SET status='pending',context=? WHERE id=?").run(JSON.stringify(context),run.id);}
  }
  let ticking = false, closed = false;
  const inFlight = new Set();
  const handoffJobs = new Map();
  const handoffContinuations = new Set();
  function transaction(callback) { db.exec('BEGIN IMMEDIATE'); try { const result = callback(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } }
  function parsed(row) { return row && { id: row.id, name: row.name, account: row.account || '', enabled: Boolean(row.enabled), trigger: JSON.parse(row.trigger_json), graph: row.graph_json ? JSON.parse(row.graph_json) : null, createdAt: row.created_at, updatedAt: row.updated_at }; }
  function get(id) { return parsed(db.prepare('SELECT * FROM workflows WHERE id=?').get(id)); }
  function needFlow(id) { const flow = get(id); if (!flow) throw new WorkflowError(404, 'Fluxo não encontrado.'); return flow; }
  function writeLog({ flowId, runId = null, nodeId = null, type = null, status, message }) {
    db.prepare('INSERT INTO workflow_logs(flow_id,run_id,node_id,type,status,message,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(flowId, runId, nodeId, type, status, optionalText(message, 1000), iso(now()));
  }
  function log(run, node, status, message) {
    writeLog({ flowId: run.flow_id, runId: run.id, nodeId: node?.id || run.node_id || null,
      type: node?.type || null, status, message });
  }
  function flowData(input, previous) {
    const enabled = input.enabled === undefined ? previous?.enabled || false : input.enabled === true;
    return { name: required(input.name ?? previous?.name, 100, 'Dê um nome de até 100 caracteres ao fluxo.'), account: optionalText(input.account ?? previous?.account, 120), enabled, trigger: validateWorkflowTrigger(input.trigger ?? previous?.trigger), graph: validateGraph(input.graph === undefined ? previous?.graph : input.graph, { strict: enabled }) };
  }
  function create(input) {
    const flow = flowData(input); const id = randomUUID(), time = iso(now());
    db.prepare('INSERT INTO workflows(id,name,enabled,trigger_json,graph_json,webhook_token,created_at,updated_at,account) VALUES(?,?,?,?,?,?,?,?,?)').run(id, flow.name, Number(flow.enabled), JSON.stringify(flow.trigger), flow.graph ? JSON.stringify(flow.graph) : null, randomBytes(32).toString('base64url'), time, time, flow.account);
    onUpdate(); return get(id);
  }
  function update(id, input) {
    const flow = flowData(input, needFlow(id));
    transaction(() => {
      db.prepare('UPDATE workflows SET name=?,enabled=?,trigger_json=?,graph_json=?,updated_at=?,account=? WHERE id=?').run(flow.name, Number(flow.enabled), JSON.stringify(flow.trigger), flow.graph ? JSON.stringify(flow.graph) : null, iso(now()), flow.account, id);
      if (!flow.enabled) db.prepare("UPDATE workflow_runs SET status='cancelled',updated_at=? WHERE flow_id=? AND status IN ('pending','waiting_input','waiting_delay')").run(iso(now()), id);
    });
    onUpdate(); return get(id);
  }
  function remove(id) { needFlow(id); transaction(() => { db.prepare("UPDATE workflow_runs SET status='cancelled',updated_at=? WHERE flow_id=? AND status IN ('pending','processing','waiting_input','waiting_delay')").run(iso(now()), id); db.prepare('DELETE FROM workflows WHERE id=?').run(id); }); onUpdate(); return { deleted: true }; }
  function setRun(run, changes) {
    const latest = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(run.id);
    const next = { ...latest, ...changes, updated_at: iso(now()) };
    db.prepare('UPDATE workflow_runs SET node_id=?,status=?,due_at=?,context=?,steps=?,updated_at=? WHERE id=?').run(next.node_id, next.status, next.due_at ?? null, typeof next.context === 'string' ? next.context : JSON.stringify(next.context), next.steps, next.updated_at, run.id);
    return next;
  }
  function cancelLead(leadId) { const result = db.prepare("UPDATE workflow_runs SET status='cancelled',updated_at=? WHERE lead_id=? AND status IN ('pending','processing','waiting_input','waiting_delay')").run(iso(now()), leadId); if (result.changes) onUpdate(); return result.changes; }
  function hasHandoffContinuation(leadId, selectedAccount, runId, nodeId) {
    return db.prepare("SELECT id,node_id,context FROM workflow_runs WHERE lead_id=? AND account=? AND status IN ('pending','processing','waiting_input','waiting_delay')").all(leadId,selectedAccount).some(row=>(!runId||row.id===runId)&&(!nodeId||row.node_id===nodeId)&&JSON.parse(row.context)._handoffContinuation===true);
  }
  function mayContinue(run, lead) {
    if (!lead || lead.handoff && !JSON.parse(run.context)._handoffContinuation || isOptedOut(run.lead_id)) { setRun(run, { status: 'cancelled' }); return false; }
    const flow = get(run.flow_id);
    if (!flow?.enabled) { setRun(run, { status: 'cancelled' }); return false; }
    if (lead.channel !== 'demo' && (!run.account || !canUseAccount(run.account, lead) || !canSend(lead, run.account))) return false;
    return true;
  }
  async function run(flowId, leadId, { incoming = '', fields = {}, eventId, replace = false, account: requestedAccount, mediaId, mediaUnavailable = false, channelId } = {}) {
    const flow = needFlow(flowId); if (!flow.enabled) throw new WorkflowError(409, 'Ative o fluxo antes de iniciar uma execução real. Use o simulador para testar rascunhos.');
    const graph = validateGraph(flow.graph); const lead = getLead(Number(leadId));
    if (!lead) throw new WorkflowError(404, 'Conversa não encontrada.');
    if (lead.handoff || isOptedOut(lead.id)) throw new WorkflowError(409, 'Esta conversa está em atendimento humano ou pediu para sair.');
    const runAccount = lead.channel === 'demo' ? 'demo' : optionalText(requestedAccount, 120) || flow.account || account();
    if (lead.channel !== 'demo' && !runAccount) throw new WorkflowError(409, 'Conecte ou selecione o WhatsApp antes de iniciar este fluxo.');
    if (flow.account && lead.channel !== 'demo' && flow.account !== runAccount) throw new WorkflowError(409, 'Este fluxo pertence a outro número do WhatsApp.');
    const eventKey = eventId ? `run:${flowId}:${lead.id}:${runAccount}:${eventId}` : null;
    if (eventKey && db.prepare('SELECT 1 FROM workflow_events WHERE event_key=?').get(eventKey)) return { duplicate: true };
    const active = db.prepare("SELECT * FROM workflow_runs WHERE lead_id=? AND status IN ('pending','processing','waiting_input','waiting_delay') AND account=? LIMIT 1").get(lead.id, runAccount);
    if (active && !replace) throw new WorkflowError(409, 'Esta conversa já tem um fluxo em andamento.');
    const runId = randomUUID(); const time = iso(now());
    const context = { incoming:optionalText(incoming,4000),_aiBodies:[optionalText(incoming,4000)],confirmationText:optionalText(incoming,4000),fields:checkedFields(fields),mediaIds:mediaId?[mediaId]:[],mediaUnavailable:Boolean(mediaUnavailable),channelId:optionalText(channelId,100)||null };
    const duplicate = transaction(() => {
      if (eventKey) { const inserted = db.prepare('INSERT OR IGNORE INTO workflow_events VALUES(?,?)').run(eventKey, time); if (!inserted.changes) return true; }
      if (active) setRun(active, { status: 'cancelled' });
      db.prepare('INSERT INTO workflow_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(runId, flowId, lead.id, runAccount, JSON.stringify(graph), graph.start, 'pending', null, JSON.stringify(context), 0, time, time);
      return false;
    });
    if (duplicate) return { duplicate: true };
    const created = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
    log(created, null, 'started', 'Fluxo iniciado.'); onUpdate();
    await execute(created.id); return runSummary(runId);
  }
  function runSummary(id) { const row = db.prepare('SELECT id,flow_id,lead_id,account,node_id,status,due_at,created_at,updated_at FROM workflow_runs WHERE id=?').get(id); return row && { id: row.id, flowId: row.flow_id, leadId: row.lead_id, account: row.account, nodeId: row.node_id, status: row.status, dueAt: row.due_at, createdAt: row.created_at, updatedAt: row.updated_at }; }
  async function sendNode(run, node, lead, context) {
    const saved = node.quickId ? resolveQuick(node.quickId) : null;
    if (node.quickId && !saved) throw new Error('A mídia ou mensagem salva não está mais disponível.');
    let body = template(node.body || saved?.body || '', lead, context);
    if (node.type === 'choice') body += '\n\n' + node.options.map((option, index) => `${index + 1}. ${option.label}`).join('\n');
    if (!body && !saved?.audio_id && !node.audioId) throw new Error('Mensagem vazia.');
    await send(lead, { body, audio_id: saved?.audio_id || node.audioId || null, workflowRunId: run.id, workflowNodeId: node.id, account: run.account });
  }
  function runCurrent(run,node){
    if(closed)return false;
    const latest=db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(run.id),lead=getLead(run.lead_id);
    return latest?.status==='processing'&&latest.node_id===node.id&&lead&&(!lead.handoff||JSON.parse(latest.context)._handoffContinuation)&&!isOptedOut(run.lead_id)&&get(run.flow_id)?.enabled;
  }
  function aiTurnCurrent(run,node,revision){
    if(!runCurrent(run,node))return false;
    let config;try{config=getAgentConfig(node.agentId);}catch{return false;}
    const current=db.prepare('SELECT context FROM workflow_runs WHERE id=?').get(run.id);
    return config?.enabled!==false&&JSON.parse(current.context)._aiRevision===revision;
  }
  async function finishHandoff(run,node,lead,message,isCurrent,reason){
    if(!isCurrent())return;
    if(reason){log(run,node,'warning',reason);onAiWarning(lead.id,run.account,reason);}
    let confirmed=false;
    try{await send(getLead(lead.id),{body:message||DEFAULT_HANDOFF_MESSAGE,account:run.account,workflowRunId:run.id,workflowNodeId:node.id,senderKind:node.type==='ai'?'ai':'automation'});confirmed=true;}
    catch{if(closed)return;const warning='Atendimento transferido, mas o WhatsApp não confirmou o aviso ao cliente. Confira a conversa antes de reenviar.';log(run,node,'warning',warning);onAiWarning(lead.id,run.account,warning);}
    if(closed||!isCurrent())return;
    const current=getLead(lead.id);if(current&&!current.handoff)await setHandoff(lead.id,true);
    const continuation=node.type==='ai';
    if(continuation){
      const context=JSON.parse(db.prepare('SELECT context FROM workflow_runs WHERE id=?').get(run.id).context);
      context._handoffContinuation=true;context.fields={...context.fields,ai_outcome:'handoff',ai_completion_reason:reason||'Atendimento encaminhado para a equipe humana.'};
      for(const key of ['_aiNode','_aiRevision','_aiResult','_aiAwaitingReply','_humanRequested','_aiInterrupted'])delete context[key];
      context.mediaIds=[];context.mediaUnavailable=false;
      setRun(run,{status:node.next?'pending':'completed',node_id:node.next||null,due_at:null,context});
    }else setRun(run,{status:'handed_off',node_id:null});log(run,node,'success',confirmed?'Cliente avisado e atendimento transferido para uma pessoa.':'Atendimento transferido; aviso ao cliente precisa de revisão.');
    if(continuation){log(run,node,'completed',node.next?'A IA liberou a saída; seguindo os próximos blocos com atendimento humano ativo.':'Fluxo concluído após a transferência da IA.');if(node.next){if(inFlight.has(run.id))handoffContinuations.add(run.id);else await execute(run.id);}}
    onUpdate();
  }
  function observeInbound({leadId,body='',eventId,account:eventAccount,mediaId,mediaUnavailable,channelId}={}){
    if(closed)return false;
    const lead=getLead(leadId);if(!lead||isOptedOut(leadId)){cancelLead(leadId);return false;}
    if(lead.handoff)return false;
    const incomingAccount=lead.channel==='demo'?'demo':optionalText(eventAccount,120)||account();
    const active=db.prepare("SELECT * FROM workflow_runs WHERE lead_id=? AND account=? AND status IN ('pending','processing','waiting_delay','waiting_input') ORDER BY created_at LIMIT 1").get(leadId,incomingAccount);
    if(!active)return false;
    const node=JSON.parse(active.snapshot).nodes.find(node=>node.id===active.node_id);if(node?.type!=='ai')return false;
    if(eventId){const inserted=db.prepare('INSERT OR IGNORE INTO workflow_events VALUES(?,?)').run(`inbound:${leadId}:${incomingAccount}:${eventId}`,iso(now()));if(!inserted.changes)return true;}
    if(/^(sair|stop|cancelar)$/i.test(body.trim())){cancelLead(leadId);return true;}
    let config;try{config=getAgentConfig(node.agentId);}catch{config={enabled:false};}
    const context=JSON.parse(active.context);if(context._humanRequested)return true;
    if(requestsHumanAttendance(body)){
      context._humanRequested=true;context._aiRevision=(context._aiRevision||0)+1;delete context._aiResult;
      setRun(active,{status:'processing',due_at:null,context});
      const job=finishHandoff(active,node,lead,config?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,()=>runCurrent(active,node));
      handoffJobs.set(active.id,{leadId,account:incomingAccount,promise:job});
      void job.catch(()=>{}).finally(()=>handoffJobs.delete(active.id));onUpdate();return true;
    }
    if(config?.enabled===false){setRun(active,{status:'cancelled'});onUpdate();return true;}
    const newTurn=Boolean(context._aiAwaitingReply),previousIncoming=context.incoming;context.incoming=[...(newTurn?[]:[context.incoming]),optionalText(body,4000)].filter(Boolean).join('\n');context.confirmationText=optionalText(body,4000);
    context._aiBodies=[...(newTurn?[]:context._aiBodies||[previousIncoming]),optionalText(body,4000)].filter(Boolean);
    context._aiNode=node.id;context._aiRevision=(context._aiRevision||0)+1;delete context._aiResult;delete context._aiAwaitingReply;
    context.mediaIds=[...new Set([...(newTurn?[]:context.mediaIds||[]),...(mediaId?[mediaId]:[])])].slice(-10);context.mediaUnavailable=Boolean((!newTurn&&context.mediaUnavailable)||mediaUnavailable);context.channelId=channelId||context.channelId;
    setRun(active,{status:'waiting_delay',due_at:iso(now()+responseDelay(config)*1000),context});onUpdate();return true;
  }
  async function execute(runId) {
    if (closed || inFlight.has(runId)) return;
    inFlight.add(runId);
    try {
      let run = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
      if (!run || run.status !== 'pending') return;
      const graph = JSON.parse(run.snapshot); const nodes = new Map(graph.nodes.map(node => [node.id, node]));
      for (let batch = 0; batch < 100; batch++) {
        run = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
        if (!run || run.status !== 'pending') return;
        const lead = getLead(run.lead_id);
        if (!mayContinue(run, lead)) return;
        const node = nodes.get(run.node_id), context = JSON.parse(run.context);
        if (!node) { setRun(run, { status: 'completed', node_id: null }); log(run, null, 'completed', 'Fluxo concluído.'); break; }
        if(node.type==='ai'&&context._handoffContinuation){
          setRun(run,{node_id:node.next,status:node.next?'pending':'completed'});log(run,node,'skipped','IA ignorada: o atendimento humano permanece ativo.');continue;
        }
        if(node.type==='ai'){
          let config;try{config=getAgentConfig(node.agentId);}catch{config={enabled:false};}
          if(config?.enabled===false){setRun(run,{status:'cancelled'});log(run,node,'cancelled','O agente foi pausado ou removido; a execução foi interrompida.');return;}
          if(context._aiNode!==node.id){
            context._aiNode=node.id;context._aiRevision=0;delete context._aiResult;
            const seconds=responseDelay(config);
            if(seconds>0&&!requestsHumanAttendance(context.confirmationText||context.incoming)){setRun(run,{status:'waiting_delay',due_at:iso(now()+seconds*1000),context});log(run,node,'waiting','Aguardando '+seconds+' segundos de silêncio para reunir as mensagens.');return;}
            setRun(run,{context});
          }
        }
        if (run.steps >= 200) { setRun(run, { status: 'failed' }); log(run, node, 'failed', 'A execução atingiu o limite de segurança de etapas.'); break; }
        if (!db.prepare("UPDATE workflow_runs SET status='processing',steps=steps+1,updated_at=? WHERE id=? AND status='pending'").run(iso(now()), run.id).changes) return;
        try {
          let next = node.next;
          if (node.type === 'delay') {
            setRun(run, { node_id: next, status: 'waiting_delay', due_at: iso(now() + node.seconds * 1000) });
            log(run, node, 'waiting', `Temporizador: ${node.seconds} segundos.`); break;
          } else if (node.type === 'message' || node.type === 'media' || node.type === 'choice') {
            await sendNode(run, node, lead, context);
            log(run, node, 'sent', node.type === 'media' ? 'Mídia enviada.' : 'Mensagem enviada.');
            if (node.type === 'choice') { setRun(run, { node_id: node.id, status: 'waiting_input' }); break; }
          } else if (node.type === 'tag') {
            if (node.action === 'remove') await removeTag(lead.id, node.label); else await addTag(lead.id, node.label);
            log(run, node, 'success', node.action === 'remove' ? 'Etiqueta removida.' : 'Etiqueta adicionada.');
          } else if (node.type === 'stage') {
            await moveStage(lead.id, node.stageId,node.pipelineId); log(run, node, 'success', 'Contato movido para a etapa configurada.');
          } else if (node.type === 'condition') {
            const result = conditionMatches(node, lead, context); next = result ? node.yes : node.no;
            log(run, node, 'success', `Condição: ${result ? 'sim' : 'não'}.`);
          } else if (node.type === 'http') {
            try {
              const headers = Object.fromEntries(Object.entries(node.headers).map(([key, value]) => [key, template(value, lead, context)]));
              const body = node.method === 'POST' ? template(node.body || '{}', lead, context, true) : undefined;
              if (body) JSON.parse(body);
              const result = await safeWebhookRequest(node.url, { method: node.method, headers: { 'Content-Type': 'application/json', ...headers }, body }, { resolver, fetcher });
              if (!result.ok) throw new Error('Resposta HTTP sem sucesso.');
              log(run, node, 'success', `Webhook concluído (HTTP ${result.status}).`);
            } catch { if (!node.error) throw new Error('O webhook falhou. Confira o destino e as configurações.'); next = node.error; log(run, node, 'error_branch', 'Webhook falhou; seguindo a saída de erro.'); }
          } else if (node.type === 'ai') {
            if (!aiReply) throw new Error('Integração de IA indisponível.');
            const isCurrent=()=>aiTurnCurrent(run,node,context._aiRevision);
            if(context._aiInterrupted){await finishHandoff(run,node,lead,getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent,'A execução do agente foi interrompida. O atendimento foi transferido para evitar repetir mensagens ou ações externas.');return;}
            if(context.mediaUnavailable){await finishHandoff(run,node,lead,getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent,'A IA não pôde analisar um arquivo recebido.');return;}
            if(requestsHumanAttendance(context.confirmationText||context.incoming)){await finishHandoff(run,node,lead,getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent);return;}
            let result=context._aiResult;
            if(!result)result=await aiReply({agentId:node.agentId,lead,incoming:context.incoming,fields:context.fields,account:run.account,bodies:context._aiBodies||[context.incoming],mediaIds:context.mediaIds||[],executionContext:{leadId:lead.id,account:run.account,channelId:context.channelId,turnId:run.id+':'+node.id+':'+context._aiRevision,confirmationText:context.confirmationText||context.incoming,isCurrent}});
            if(!isCurrent())return;
            context._aiResult=result;setRun(run,{context});
            if(result?.handoff){await finishHandoff(run,node,lead,result.handoffMessage||getAgentConfig(node.agentId)?.handoffMessage||DEFAULT_HANDOFF_MESSAGE,isCurrent,result.operatorWarning);return;}
            const selected = result?.attachmentId && resolveQuick(result.attachmentId);
            if (!result?.reply && !result?.audio_id && !selected?.audio_id) throw new Error('O agente de IA não retornou uma resposta.');
            const latestLead=getLead(run.lead_id),latestRun=db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
            if(!mayContinue(latestRun,latestLead)){if(latestRun.status==='processing'&&!latestLead?.handoff)setRun(run,{status:'pending',due_at:null,context});return;}
            await send(latestLead,{body:result.reply||'',audio_id:result.audio_id||selected?.audio_id||null,workflowRunId:run.id,workflowNodeId:node.id,account:run.account,senderKind:'ai'});
            // An inbound message may arrive while the transport is confirming the previous reply.
            // Preserve that new revision rather than overwriting it with an old completion.
            if(!isCurrent())return;
            const completion=aiCompletion(result,getAgentConfig(node.agentId));
            if(!completion){
              delete context._aiResult;context._aiAwaitingReply=true;context.mediaIds=[];context.mediaUnavailable=false;
              setRun(run,{status:'waiting_input',due_at:null,context});log(run,node,'waiting','O agente continua no atendimento e aguarda a próxima mensagem do cliente.');onUpdate();return;
            }
            context.fields={...context.fields,ai_outcome:completion,ai_completion_reason:result.completionReason.slice(0,500)};
            delete context._aiNode;delete context._aiRevision;delete context._aiResult;context.mediaIds=[];context.mediaUnavailable=false;
            setRun(run,{context});log(run,node,'completed',completion==='success'?'O agente concluiu a condição de sucesso do atendimento.':'O agente concluiu a condição de perda do atendimento.');
          } else if (node.type === 'handoff') {
            await finishHandoff(run,node,lead,node.message||DEFAULT_HANDOFF_MESSAGE,()=>runCurrent(run,node));return;
          } else if (node.type === 'stop') {
            setRun(run, { status: 'completed', node_id: null }); log(run, node, 'completed', 'Fluxo encerrado.'); break;
          }
          const latest = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(runId);
          if (latest.status === 'cancelled') break;
          setRun(run, { node_id: next, status: next ? 'pending' : 'completed' });
          if (!next) { log(run, node, 'completed', 'Fluxo concluído.'); break; }
        } catch (error) {
          if(node.type==='ai'){
            if(error.code==='AI_TURN_STALE'){const latest=db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(run.id);if(latest?.status==='processing')setRun(run,{status:'cancelled'});return;}
            const isCurrent=()=>aiTurnCurrent(run,node,context._aiRevision);
            if(isCurrent()){let message;try{message=getAgentConfig(node.agentId)?.handoffMessage;}catch{}await finishHandoff(run,node,lead,message||DEFAULT_HANDOFF_MESSAGE,isCurrent,'O agente ficou indisponível; o atendimento foi encaminhado à equipe.');}
            return;
          }
          const uncertain = ['message', 'choice', 'media', 'ai', 'http'].includes(node.type);
          setRun(run, { status: uncertain ? 'uncertain' : 'failed' });
          log(run, node, uncertain ? 'uncertain' : 'failed', uncertain ? 'Operação sem confirmação. Revise a conversa ou o destino externo antes de reiniciar.' : 'Não foi possível executar a ação configurada.');
          break;
        }
      }
    } finally {
      inFlight.delete(runId);onUpdate();
      if(handoffContinuations.delete(runId)&&!closed){const latest=db.prepare('SELECT status FROM workflow_runs WHERE id=?').get(runId);if(latest?.status==='pending')await execute(runId);}
    }
  }
  async function inbound({ leadId, body = '', first = false, eventId, account: eventAccount, mediaId,mediaUnavailable,channelId } = {}) {
    const lead = getLead(leadId);if(!lead||isOptedOut(leadId)){cancelLead(leadId);return {handled:false};}
    const incomingAccount = lead.channel === 'demo' ? 'demo' : optionalText(eventAccount, 120) || account();
    if(lead.handoff&&!hasHandoffContinuation(leadId,incomingAccount)){cancelLead(leadId);return {handled:false};}
    if (lead.channel !== 'demo' && (!incomingAccount || !canUseAccount(incomingAccount, lead))) return { handled: false };
    if(observeInbound({leadId,body,eventId,account:incomingAccount,mediaId,mediaUnavailable,channelId})){const handoff=[...handoffJobs.values()].find(job=>job.leadId===leadId&&job.account===incomingAccount);if(handoff)await handoff.promise;return {handled:true,buffered:true,run:api.activeRun(leadId,incomingAccount)};}
    if (eventId) { const result = db.prepare('INSERT OR IGNORE INTO workflow_events VALUES(?,?)').run(`inbound:${leadId}:${incomingAccount}:${eventId}`, iso(now())); if (!result.changes) return { handled: true, duplicate: true }; }
    if (/^(sair|stop|cancelar)$/i.test(body.trim())) { cancelLead(leadId); return { handled: true, cancelled: true }; }
    const active = db.prepare("SELECT * FROM workflow_runs WHERE lead_id=? AND status IN ('pending','processing','waiting_input','waiting_delay') AND account=? ORDER BY created_at LIMIT 1").get(leadId, incomingAccount);
    if (active) {
      if (active.status !== 'waiting_input') return { handled: true, run: runSummary(active.id) };
      const context=JSON.parse(active.context);context.incoming=optionalText(body,4000);context._aiBodies=[optionalText(body,4000)];context.confirmationText=optionalText(body,4000);context.mediaIds=mediaId?[mediaId]:[];context.mediaUnavailable=Boolean(mediaUnavailable);context.channelId=channelId||context.channelId;
      const node = JSON.parse(active.snapshot).nodes.find(node => node.id === active.node_id);
      const branch = node?.options.find((item, index) => normalize(item.value || item.label) === normalize(body) || normalize(item.label) === normalize(body) || String(index + 1) === body.trim()) ?? node?.options.find(item => (item.value || item.label) === '*');
      if (!branch) return { handled: true, waiting: true, run: runSummary(active.id) };
      setRun(active, { node_id: branch.next, status: branch.next ? 'pending' : 'completed', context });
      log(active, node, 'input', 'Resposta recebida; caminho selecionado.');
      if (branch.next) await execute(active.id); else onUpdate();
      return { handled: true, run: runSummary(active.id) };
    }
    const candidates = api.list().filter(flow => flow.enabled && (!flow.account || lead.channel === 'demo' || flow.account === incomingAccount) && (flow.trigger.type === 'keyword' && normalize(flow.trigger.keyword) === normalize(body) || flow.trigger.type === 'first' && first));
    candidates.sort((a, b) => (a.trigger.type === 'keyword' ? -1 : 1) - (b.trigger.type === 'keyword' ? -1 : 1));
    if (!candidates.length) return { handled: false };
    return { handled: true, run: await run(candidates[0].id, leadId, { incoming: body, account: incomingAccount,mediaId,mediaUnavailable,channelId }) };
  }
  async function tick() {
    if (ticking || closed) return;
    ticking = true;
    try {
      db.prepare("UPDATE workflow_runs SET status='pending',due_at=NULL,updated_at=? WHERE status='waiting_delay' AND due_at<=?").run(iso(now()), iso(now()));
      const jobs = db.prepare("SELECT id FROM workflow_runs WHERE status='pending' ORDER BY created_at LIMIT 30").all();
      for (const job of jobs) await execute(job.id);
    } finally { ticking = false; }
  }
  function webhookInfo(id) {
    needFlow(id); const token = db.prepare('SELECT webhook_token FROM workflows WHERE id=?').get(id).webhook_token;
    return { urlPath: `/webhooks/${id}/${token}`, token, method: 'POST', payloadExample: { channel: 'whatsapp', address: '5511999999999', name: 'Novo contato', body: 'Olá', fields: { origem: 'site' }, eventId: 'id-unico-do-evento' } };
  }
  function rotateWebhook(id) { needFlow(id); db.prepare('UPDATE workflows SET webhook_token=?,updated_at=? WHERE id=?').run(randomBytes(32).toString('base64url'), iso(now()), id); return webhookInfo(id); }
  async function receiveWebhook(id, token, payload = {}) {
    const row = db.prepare('SELECT * FROM workflows WHERE id=?').get(id);
    const expected = row?.webhook_token || randomBytes(32).toString('base64url');
    const supplied = Buffer.from(String(token)); const stored = Buffer.from(expected);
    if (!row || supplied.length !== stored.length || !timingSafeEqual(supplied, stored)) throw new WorkflowError(404, 'Webhook não encontrado.');
    const flow = parsed(row); if (!flow.enabled || flow.trigger.type !== 'webhook') throw new WorkflowError(409, 'Este webhook está desativado.');
    if (!resolveIncoming) throw new WorkflowError(503, 'Entrada de contatos indisponível.');
    const eventId = optionalText(payload.eventId, 160);
    const incoming = { channel: payload.channel === 'demo' ? 'demo' : 'whatsapp', address: required(payload.address, 120, 'Informe o número ou identificador do contato.'), name: optionalText(payload.name, 100), body: optionalText(payload.body, 4000), eventId: `${id}:${eventId || randomUUID()}` };
    const fields = checkedFields(payload.fields);
    incoming.fields = fields;
    incoming.channelId = optionalText(payload.channelId, 80);
    incoming.account = optionalText(payload.account, 120);
    incoming.traffic = payload.traffic || Object.fromEntries(Object.entries(payload).filter(([key]) => /^(utm_source|utm_medium|utm_campaign|utm_content|utm_term|gclid|fbclid|landing_url|landingUrl|referrer)$/.test(key)));
    // Reserve before awaiting the contact adapter: simultaneous deliveries cannot duplicate an inbound message.
    if (eventId) {
      const inserted = db.prepare('INSERT INTO workflow_events(event_key,created_at) VALUES(?,?) ON CONFLICT(event_key) DO NOTHING')
        .run(`webhook:${id}:${eventId}`, iso(now()));
      if (!inserted.changes) return { accepted: true, duplicate: true };
    }
    try {
      const lead = await resolveIncoming(incoming);
      const result = await run(id, typeof lead === 'number' ? lead : lead.id, { incoming: incoming.body, fields, eventId, account: typeof lead === 'object' && lead.account ? lead.account : incoming.account || undefined });
      return { accepted: true, run: result };
    } catch (error) {
      // The adapter may have committed an inbound message before failing. Keep the receipt to avoid an unsafe replay.
      try {
        writeLog({ flowId: id, status: 'uncertain',
          message: 'A entrada do webhook não foi concluída. Confira o contato e o histórico do fluxo antes de tentar novamente.' });
      } catch {
        console.error('Falha ao registrar a incerteza da entrada do webhook.');
      } finally {
        throw error;
      }
    }
  }
  function simulate(id, input = {}) {
    return simulateWorkflowGraph(needFlow(id).graph, input, resolveQuick);
  }
  function migrateLegacy(config, key = 'default') {
    if (!config?.graph?.nodes?.length && !(config?.welcomeEnabled && config?.welcome)) return null;
    const migrationKey = 'legacy:' + key;
    const existing = db.prepare('SELECT value FROM workflow_meta WHERE key=?').get(migrationKey);
    if (existing) { const ids = JSON.parse(existing.value); return ids.map(id => get(id)).filter(Boolean); }
    const graph = config.graph;
    const nodes = (graph?.nodes || []).map(raw => ({ id: raw.id, type: raw.options?.length ? 'choice' : raw.quickId || raw.audio_id ? 'media' : 'message', title: raw.title, body: raw.body, quickId: raw.quickId, audioId: raw.audio_id, x: raw.x, y: raw.y, next: raw.next, options: (raw.options || []).map((branch, index) => ({ id: `${raw.id}-${index}`, label: branch.label || branch.word, value: branch.word || branch.label, next: branch.next })) }));
    const created = [];
    const boundAccount = key === 'default' ? '' : key;
    const welcome = config.welcomeEnabled && config.welcome;
    if (nodes.length) {
      let start = graph.start;
      if (welcome && config.graphEnabled && graph.trigger === 'first') {
        const welcomeId = randomUUID();
        nodes.unshift({ id: welcomeId, type: 'message', title: 'Boas-vindas da versão anterior', body: config.welcome, next: start, x: 20, y: 20 }); start = welcomeId;
      }
      const data = { name: 'Fluxo da versão anterior', account: boundAccount, enabled: config.graphEnabled === true, trigger: { type: graph.trigger === 'keyword' ? 'keyword' : 'first', keyword: graph.keyword || '' }, graph: { start, nodes } };
      try { created.push(create(data)); }
      catch { created.push(create({ ...data, enabled: false })); }
    }
    if (welcome && (!nodes.length || !config.graphEnabled || graph.trigger !== 'first')) {
      const id = randomUUID();
      created.push(create({ name: 'Boas-vindas da versão anterior', account: boundAccount, enabled: true, trigger: { type: 'first' }, graph: { start: id, nodes: [{ id, type: 'message', title: 'Dar boas-vindas', body: config.welcome, x: 220, y: 80 }] } }));
    }
    db.prepare('INSERT INTO workflow_meta VALUES(?,?)').run(migrationKey, JSON.stringify(created.map(flow => flow.id))); return created;
  }
  const api = { hasHandoffContinuation, observeInbound, list: () => db.prepare('SELECT * FROM workflows ORDER BY updated_at DESC,id').all().map(parsed), get, create, update, delete: remove, validateGraph, run, inbound, tick, hasActiveLead: (id, selectedAccount) => Boolean(db.prepare("SELECT 1 FROM workflow_runs WHERE lead_id=? AND (? IS NULL OR account=?) AND status IN ('pending','processing','waiting_input','waiting_delay') LIMIT 1").get(id, selectedAccount ?? null, selectedAccount ?? null)), activeRun: (id, selectedAccount) => { const row = db.prepare("SELECT id FROM workflow_runs WHERE lead_id=? AND (? IS NULL OR account=?) AND status IN ('pending','processing','waiting_input','waiting_delay') ORDER BY created_at LIMIT 1").get(id, selectedAccount ?? null, selectedAccount ?? null); return row ? runSummary(row.id) : null; }, logs: id => { needFlow(id); return db.prepare('SELECT * FROM workflow_logs WHERE flow_id=? ORDER BY id DESC LIMIT 200').all(id).map(row => ({ id: row.id, runId: row.run_id, nodeId: row.node_id, type: row.type, status: row.status, message: row.message, createdAt: row.created_at })); }, runs: id => db.prepare('SELECT id FROM workflow_runs WHERE flow_id=? ORDER BY created_at DESC LIMIT 100').all(id).map(row => runSummary(row.id)), webhookInfo, rotateWebhook, receiveWebhook, simulate, cancelLead, migrateLegacy, close: () => { closed = true; db.close(); } };
  return api;
}
function checkedFields(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 40) fail('Envie até 40 campos adicionais no formato de objeto.');
  const result = Object.fromEntries(Object.entries(input).map(([key, value]) => {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(key) || ['__proto__', 'constructor', 'prototype'].includes(key) || !['string', 'number', 'boolean'].includes(typeof value) || String(value).length > 2000) fail('Campo adicional inválido. Use textos, números ou booleanos curtos.');
    return [key, value];
  }));
  if (JSON.stringify(result).length > 20000) fail('Os campos adicionais excedem o limite de tamanho.'); return result;
}
