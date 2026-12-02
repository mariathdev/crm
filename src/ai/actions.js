import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkedWebhookUrl, isPublicAddress } from '../workflow/index.js';
import { calendarActionKinds,nativeCalendarFields } from '../calendar/ai-actions.js';

export class AiActionError extends Error {
  constructor(status, message, code = 'action_error') { super(message); this.status = status; this.code = code; }
}
const fail = (status, message, code) => { throw new AiActionError(status, message, code); };
const MASK = '••••••••';
const MAX_RESULT_BYTES = 16384;
export const aiActionConfirmationLifetimeMs = 15 * 60_000;
const own = (object, key) => Object.hasOwn(object, key);
const digest = value => createHash('sha256').update(value).digest('hex');
const forbidden = new Set(['__proto__', 'constructor', 'prototype']);
const fieldName = /^[a-z][a-z0-9_]{0,63}$/;
const pointer = /^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/;
const plainObject = value => value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const string = (value, maximum, label, fallback = '') => {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > maximum || /[\x00\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) fail(400, `${label}: use um texto válido de até ${maximum} caracteres.`, 'invalid_action');
  return value.trim();
};
const pathValue = (object, path) => path.split('.').reduce((result, key) => result && !forbidden.has(key) && own(result, key) ? result[key] : undefined, object);
const canonical = value => JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))));

function fieldsFor(input = []) {
  if (!Array.isArray(input) || input.length > 24) fail(400, 'Configure até 24 campos de entrada.', 'invalid_action');
  const names = new Set();
  return input.map(item => {
    if (!plainObject(item)) fail(400, 'Configure os campos de entrada da ação.', 'invalid_action');
    const name = string(item.name, 64, 'Nome do campo');
    if (!fieldName.test(name) || forbidden.has(name) || names.has(name)) fail(400, 'Use nomes de campos únicos, com letras minúsculas, números e sublinhado.', 'invalid_action');
    names.add(name);
    const type = item.type || 'string';
    if (!['string', 'number', 'boolean'].includes(type)) fail(400, 'Selecione texto, número ou sim/não para os campos.', 'invalid_action');
    const field = { name, label: string(item.label, 80, 'Rótulo do campo', name), type, required: item.required === true, description: string(item.description, 500, 'Descrição do campo') };
    if (type === 'string') {
      field.maxLength = item.maxLength === undefined ? 1000 : Number(item.maxLength);
      if (!Number.isInteger(field.maxLength) || field.maxLength < 1 || field.maxLength > 4000) fail(400, 'O limite de um campo de texto deve ficar entre 1 e 4000 caracteres.', 'invalid_action');
      if (item.enum !== undefined) {
        if (!Array.isArray(item.enum) || !item.enum.length || item.enum.length > 30 || item.enum.some(value => typeof value !== 'string' || value.length > field.maxLength)) fail(400, 'Configure até 30 opções válidas para o campo.', 'invalid_action');
        field.enum = [...new Set(item.enum)];
      }
    } else if (type === 'number') {
      for (const key of ['minimum', 'maximum']) if (item[key] !== undefined && item[key] !== '') { if (!Number.isFinite(Number(item[key]))) fail(400, 'Informe limites numéricos válidos.', 'invalid_action'); field[key] = Number(item[key]); }
      if (field.minimum !== undefined && field.maximum !== undefined && field.minimum > field.maximum) fail(400, 'O mínimo deve ser menor ou igual ao máximo.', 'invalid_action');
    }
    return field;
  });
}
function parametersFor(fields) {
  return { type: 'object', properties: Object.fromEntries(fields.map(field => [field.name, {
    type: field.type, description: field.description || field.label,
    ...(field.maxLength !== undefined && { maxLength: field.maxLength }), ...(field.enum && { enum: field.enum }),
    ...(field.minimum !== undefined && { minimum: field.minimum }), ...(field.maximum !== undefined && { maximum: field.maximum })
  }])), required: fields.filter(field => field.required).map(field => field.name), additionalProperties: false };
}
function argumentsFor(fields, input) {
  if (!plainObject(input) || Object.keys(input).some(key => !fields.some(field => field.name === key))) fail(400, 'A ação recebeu campos não autorizados.', 'invalid_action_arguments');
  const result = {};
  for (const field of fields) {
    const value = input[field.name];
    if (value === undefined || value === null || value === '') { if (field.required) fail(400, `Informe ${field.label}.`, 'invalid_action_arguments'); continue; }
    if (typeof value !== field.type || field.type === 'number' && (!Number.isFinite(value) || field.minimum !== undefined && value < field.minimum || field.maximum !== undefined && value > field.maximum)) fail(400, `Confira o valor de ${field.label}.`, 'invalid_action_arguments');
    if (field.type === 'string' && (value.length > field.maxLength || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) || field.enum && !field.enum.includes(value))) fail(400, `Confira o texto de ${field.label}.`, 'invalid_action_arguments');
    result[field.name] = value;
  }
  return result;
}
function headersFor(input, previous = {}, clear = false, remove = []) {
  const result = clear ? {} : { ...previous };
  if (!Array.isArray(remove) || remove.some(value => typeof value !== 'string')) fail(400, 'Selecione cabeçalhos válidos para remover.', 'invalid_action');
  for (const name of remove) for (const key of Object.keys(result)) if (key.toLowerCase() === name.toLowerCase()) delete result[key];
  if (input === undefined) return result;
  if (!plainObject(input) || Object.keys(input).length > 20) fail(400, 'Configure até 20 cabeçalhos da integração.', 'invalid_action');
  for (const [name, value] of Object.entries(input)) {
    if (forbidden.has(name.toLowerCase()) || !/^[a-zA-Z0-9!#$%&'*+.^_`|~-]{1,80}$/.test(name) || /^(?:host|connection|content-length|transfer-encoding|cookie|set-cookie|proxy-authorization|proxy-connection|idempotency-key)$/i.test(name)) fail(400, 'Um cabeçalho da integração não é permitido.', 'invalid_action');
    if (typeof value !== 'string' || value.length > 8192 || /[\r\n\x00]/.test(value) || /\{\{/.test(value)) fail(400, 'Use valores fixos e válidos nos cabeçalhos.', 'invalid_action');
    if (!value || value === MASK) continue;
    for (const key of Object.keys(result)) if (key.toLowerCase() === name.toLowerCase()) delete result[key];
    result[name] = value;
  }
  return result;
}
function requireFreshHeadersForOrigin(input,previous,retained) {
  for(const [name,value] of Object.entries(previous||{})) {
    // Ordinary content types carry no authorization. Every other masked value is protected.
    if(name.toLowerCase()==='content-type'&&/^(?:application\/(?:json|xml|x-www-form-urlencoded|octet-stream)|text\/(?:plain|xml|calendar))(?:\s*;\s*charset=(?:utf-8|us-ascii))?$/i.test(value))continue;
    if(!Object.keys(retained).some(key=>key.toLowerCase()===name.toLowerCase()))continue;
    const fresh=Object.entries(input||{}).some(([key,current])=>key.toLowerCase()===name.toLowerCase()&&typeof current==='string'&&current.trim()&&current.trim()!==MASK);
    if(!fresh)fail(400,'Ao alterar o domínio da integração, informe novamente os valores protegidos dos cabeçalhos ou remova os cabeçalhos anteriores.','action_credential_required');
  }
}
function readPath(value, label, fallback = '') {
  const result = string(value, 120, label, fallback);
  if (result && (!pointer.test(result) || result.split('.').some(part => forbidden.has(part)))) fail(400, `${label}: use um caminho como dados.id.`, 'invalid_action');
  return result;
}
function configFor(input, previous = {}, { stored = false } = {}) {
  if (!plainObject(input)) fail(400, 'Configure uma ação válida.', 'invalid_action');
  const name = string(input.name, 64, 'Identificador', previous.name);
  if (!name || !fieldName.test(name) || forbidden.has(name)) fail(400, 'Use um identificador com letras minúsculas, números e sublinhado.', 'invalid_action');
  const title = string(input.title, 100, 'Nome da ação', previous.title || name);
  if (!title) fail(400, 'Informe o nome da ação.', 'invalid_action');
  const nativeKind=input.nativeKind??previous.nativeKind;
  if(previous.nativeKind&&input.nativeKind!==undefined&&input.nativeKind!==previous.nativeKind)fail(400,'Crie outra ação para trocar o tipo de integração.','invalid_action');
  if(nativeKind){
    if(!calendarActionKinds.includes(nativeKind))fail(400,'Escolha uma ação de agenda disponível.','invalid_action');
    const calendarId=string(input.calendarId,100,'Agenda',previous.calendarId),nativeOwnerUserId=string(input.nativeOwnerUserId,100,'Responsável',previous.nativeOwnerUserId);
    if(!/^[a-f0-9-]{36}$/.test(calendarId)||!nativeOwnerUserId||!/^[A-Za-z0-9_-]{1,100}$/.test(nativeOwnerUserId))fail(400,'Escolha uma agenda e um responsável válidos.','invalid_action');
    if(input.enabled!==undefined&&typeof input.enabled!=='boolean')fail(400,'Confira o estado da ação.','invalid_action');
    const effect=nativeKind==='calendar_book'?'write':'read';
    return {name,title,description:string(input.description,2000,'Quando usar',previous.description||''),nativeKind,calendarId,nativeOwnerUserId,method:effect==='write'?'POST':'GET',url:'',headers:{},bodyTemplate:'',fields:fieldsFor(nativeCalendarFields(nativeKind)),enabled:input.enabled??previous.enabled??true,effect,requireConfirmation:effect==='write',responsePath:'',successPath:'success',referencePath:effect==='write'?'eventId':'',revision:digest(JSON.stringify({nativeKind,calendarId,nativeOwnerUserId}))};
  }
  const method = input.method ?? previous.method ?? 'POST';
  if (!['GET', 'POST'].includes(method)) fail(400, 'Selecione GET ou POST para a integração.', 'invalid_action');
  // A stored canonical URL may contain percent-encoded UTF-8 from the accepted input.
  const url = string(input.url, stored ? 18432 : 2048, 'URL', previous.url || '');
  let checked; try { checked = checkedWebhookUrl(url); } catch { fail(400, 'Use uma URL HTTPS pública, sem credenciais no endereço, redirecionamento ou destino local.', 'invalid_action_url'); }
  if (/\{\{/.test(url)) fail(400, 'O destino é fixo. Configure os parâmetros nos campos da ação.', 'invalid_action_url');
  const effect = input.effect ?? previous.effect ?? (method === 'GET' ? 'read' : 'write');
  if (!['read', 'write'].includes(effect)) fail(400, 'Selecione consulta ou alteração para a ação.', 'invalid_action');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean' || input.requireConfirmation !== undefined && typeof input.requireConfirmation !== 'boolean') fail(400, 'Confira o estado e a confirmação da ação.', 'invalid_action');
  const fields = fieldsFor(input.fields ?? previous.fields ?? []);
  const bodyTemplate = string(input.bodyTemplate, 16000, 'Corpo JSON', previous.bodyTemplate || '');
  if (bodyTemplate) {
    let document; try { document = JSON.parse(bodyTemplate); } catch { fail(400, 'O corpo da ação precisa ser um JSON válido. Coloque variáveis dentro de strings.', 'invalid_action'); }
    validateTemplate(document, fields);
  }
  const config = {
    name, title, description: string(input.description, 2000, 'Quando usar', previous.description || ''),
    method, url: checked.href, headers: headersFor(input.headers, previous.headers, input.clearHeaders === true, input.removeHeaders), bodyTemplate,
    fields, enabled: input.enabled === undefined ? previous.enabled ?? true : input.enabled,
    effect, requireConfirmation: effect === 'write' && (input.requireConfirmation ?? previous.requireConfirmation ?? true),
    responsePath: readPath(input.responsePath, 'Dados da resposta', previous.responsePath),
    successPath: readPath(input.successPath, 'Confirmação da resposta', previous.successPath),
    referencePath: readPath(input.referencePath, 'Identificador da resposta', previous.referencePath),
    revision: ''
  };
  if(!previous.url||new URL(previous.url).origin!==checked.origin)requireFreshHeadersForOrigin(input.headers,previous.headers,config.headers);
  // Changing labels, formatting or pause state must not bypass operation deduplication.
  config.revision=digest(JSON.stringify({method:config.method,url:config.url,headers:canonical(Object.fromEntries(Object.entries(config.headers).map(([key,value])=>[key.toLowerCase(),value]))),body:config.bodyTemplate?JSON.parse(config.bodyTemplate):null,effect:config.effect}));
  return config;
}

/** Validate the persisted definition without resolving or contacting an integration. */
export function validStoredAiActionDefinition(config) {
  if (!plainObject(config) || !plainObject(config.headers)) return false;
  try {
    // Updates can accumulate protected headers across multiple accepted requests.
    const entries = Object.entries(config.headers);
    let headers = {};
    for (let start = 0; start < entries.length; start += 20) {
      headers = headersFor(Object.fromEntries(entries.slice(start, start + 20)), headers);
    }
    const normalized = configFor({ ...config, headers: undefined }, { url: config.url, headers }, { stored: true });
    // Historical HTTPS revisions include a header order that depends on the writer's locale.
    if (!normalized.nativeKind) {
      if (typeof config.revision !== 'string' || !/^[a-f0-9]{64}$/.test(config.revision)) return false;
      normalized.revision = config.revision;
    }
    return isDeepStrictEqual(normalized, config);
  } catch { return false; }
}
function validateTemplate(value, fields) {
  const known = new Set(fields.map(field => field.name));
  function walk(item, depth = 0) {
    if (depth > 12) fail(400, 'O corpo JSON da ação está muito aninhado.', 'invalid_action');
    if (typeof item === 'string') {
      const variables = [...item.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)];
      for (const [, key] of variables) if (!(key.startsWith('args.') && known.has(key.slice(5))) && !['lead.id','lead.name','lead.email','lead.address','context.account','context.channelId'].includes(key)) fail(400, 'Uma variável do corpo JSON não está nos campos autorizados.', 'invalid_action');
      if (item.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, '').includes('{{')) fail(400, 'Confira as variáveis do corpo JSON.', 'invalid_action');
    } else if (Array.isArray(item)) item.forEach(child => walk(child, depth + 1));
    else if (plainObject(item)) for (const [key, child] of Object.entries(item)) { if (forbidden.has(key) || key.includes('{{')) fail(400, 'As chaves do corpo JSON precisam ser fixas.', 'invalid_action'); walk(child, depth + 1); }
  }
  walk(value);
}
function renderedBody(config, args, context) {
  const values = { args, lead: { id: context.leadId, name: context.leadName || context.lead?.name || '', email: context.leadEmail || context.lead?.email || '', address: context.leadAddress || context.lead?.address || '' }, context: { account: context.account, channelId: context.channelId || '' } };
  if (!config.bodyTemplate) return JSON.stringify({ arguments: args, lead: values.lead, context: values.context });
  function render(value) {
    if (typeof value === 'string') {
      const exact = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(value);
      if (exact) return pathValue(values, exact[1]) ?? '';
      return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_, path) => String(pathValue(values, path) ?? ''));
    }
    if (Array.isArray(value)) return value.map(render);
    if (plainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, render(child)]));
    return value;
  }
  return JSON.stringify(render(JSON.parse(config.bodyTemplate)));
}

/** Public HTTPS only; DNS is checked and pinned to the socket, redirects never followed. */
export async function requestAction(urlValue, options = {}, { resolver = lookup } = {}) {
  const url = checkedWebhookUrl(urlValue), host = url.hostname.replace(/^\[|\]$/g, '');
  const records = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host, { all: true, verbatim: true });
  if (!records.length || records.some(row => !isPublicAddress(row.address))) throw new AiActionError(400, 'O destino da ação não é público.', 'invalid_action_url');
  const record = records[0];
  if (typeof options.isCurrent === 'function' && !await options.isCurrent()) throw new AiActionError(409,'A conversa mudou antes de executar a ferramenta.','action_cancelled');
  return new Promise((resolve, reject) => {
    const request = httpsRequest(url, {
      method: options.method || 'POST', headers: options.headers,
      servername: isIP(host) ? undefined : host,
      lookup: (_hostname, lookupOptions, callback) => callback(null, lookupOptions?.all ? [record] : record.address, lookupOptions?.all ? undefined : record.family),
      timeout: 15000, signal: AbortSignal.timeout(15000)
    }, response => {
      let bytes = 0; const chunks = [];
      response.on('data', chunk => { bytes += chunk.length; if (bytes > 65536) { response.destroy(); reject(new Error('action_response_limit')); } else chunks.push(chunk); });
      response.on('end', () => {
        if (response.statusCode >= 300 && response.statusCode < 400) { reject(new Error('action_redirect')); return; }
        const body = Buffer.concat(chunks).toString('utf8');
        let data = null; try { data = body.trim() ? JSON.parse(body) : null; } catch { data = { text: body.slice(0, 12000) }; }
        resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, data });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('action_timeout')));
    request.on('error', reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}
function sanitizedResult(value, config) {
  const secrets = [config.url,...Object.values(config.headers),...Object.values(config.headers).map(value=>value.replace(/^(?:Bearer|Basic|Token)\s+/i,''))];
  const sensitiveKey=key=>/(?:authorization|password|secret|credential|api.?key|token|signature|(?:^|[_-])key(?:$|[_-]))/i.test(key);
  try{const url=new URL(config.url);for(const [key,value]of url.searchParams)if(sensitiveKey(key))secrets.push(value);for(const part of url.pathname.split('/'))if(/^[a-zA-Z0-9_-]{24,}$/.test(part))secrets.push(part);}catch{}
  function configuredSecrets(value){if(Array.isArray(value))value.forEach(configuredSecrets);else if(plainObject(value))for(const [key,item]of Object.entries(value)){if(sensitiveKey(key)&&typeof item==='string'&&!item.includes('{{'))secrets.push(item);else configuredSecrets(item);}}
  try{if(config.bodyTemplate)configuredSecrets(JSON.parse(config.bodyTemplate));}catch{}
  const protectedValues=secrets.filter(value=>typeof value==='string'&&value.length>=6);
  function clean(item, depth = 0) {
    if (depth > 10) return '[Limite de profundidade]';
    if (typeof item === 'string') { let output = item.slice(0, 8000); for (const secret of protectedValues) output = output.split(secret).join('[protegido]'); return output; }
    if (Array.isArray(item)) return item.slice(0, 100).map(value => clean(value, depth + 1));
    if (plainObject(item)) return Object.fromEntries(Object.entries(item).slice(0, 100).filter(([key]) => !forbidden.has(key) && !sensitiveKey(key)).map(([key, value]) => [key, clean(value, depth + 1)]));
    return typeof item === 'number' && !Number.isFinite(item) ? null : item;
  }
  const cleanValue = clean(value);
  const serialized = JSON.stringify(cleanValue ?? null);
  if (Buffer.byteLength(serialized) <= 12000) return cleanValue;
  return { truncated: true, preview: Buffer.from(serialized).subarray(0, 11000).toString('utf8') };
}
function businessResult(response, config) {
  const source = response.data ?? response.body ?? null;
  const data = config.responsePath ? pathValue(source, config.responsePath) : source;
  if(config.effect==='write'&&(response.status>=500||response.status===408))return{ok:false,status:'uncertain',message:'A integração retornou uma falha sem confirmar o resultado da alteração. Confira a agenda antes de tentar novamente; não repita automaticamente.'};
  const negative = value => plainObject(value) && (value.ok === false || value.success === false || Boolean(value.error) || ['error','failed','failure','cancelled'].includes(String(value.status || '').toLowerCase()));
  if (!response.ok || response.status >= 300 || negative(source) || negative(data) || config.successPath && pathValue(source, config.successPath) !== true) return { ok: false, status: 'failed', message: 'A ferramenta não confirmou a operação. Não informe que o agendamento foi realizado.' };
  const reference = config.referencePath ? pathValue(source, config.referencePath) : data?.bookingId || data?.eventId || data?.id || data?.event?.id || data?.booking?.id;
  const confirmed = config.effect === 'read' || response.status !== 202 && (!config.referencePath || Boolean(reference)) && (config.successPath ? pathValue(source, config.successPath) === true : data?.success === true || data?.ok === true || Boolean(reference) || ['confirmed','booked','created','scheduled','success','succeeded'].includes(String(data?.status || '').toLowerCase()));
  if (!confirmed) return { ok: false, status: 'uncertain', message: 'A ferramenta aceitou a solicitação, mas não confirmou sua conclusão. Não repita automaticamente nem informe que a reunião está marcada.' };
  return { ok: true, status: 'succeeded', ...(reference && { reference: sanitizedResult(String(reference).slice(0, 200),config) }), data: sanitizedResult(data, config) };
}
const affirmative = text => /^(?:sim(?:\s+(?:pode|agendar|marcar|confirmar|confirmo|por|favor|prosseguir|reservar|isso|mesmo))*|confirmo(?:\s+(?:o|a|agendamento|reuniao|reserva))*|pode\s+(?:agendar|marcar|confirmar|prosseguir|reservar)|confirmad[oa]|yes|i confirm)$/i.test(String(text || '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[,!.?;]/g, ' ').replace(/\s+/g, ' ').trim());

const actionTemplates = [
  { key: 'availability', name: 'consultar_horarios', title: 'Consultar horários disponíveis', description: 'Consultar disponibilidade da agenda antes de oferecer horários ao cliente. Use data e fuso informados pelo cliente.', method: 'GET', url: '', headers: {}, bodyTemplate: '', effect: 'read', requireConfirmation: false, enabled: true, responsePath: '', successPath: '', referencePath: '', fields: [{name:'date',label:'Data',type:'string',required:true,description:'Data desejada no formato YYYY-MM-DD.'},{name:'timezone',label:'Fuso horário',type:'string',required:true,description:'Fuso IANA, por exemplo America/Sao_Paulo.'}] },
  { key: 'book_meeting', name: 'agendar_reuniao', title: 'Agendar reunião', description: 'Criar uma reunião somente depois de consultar a disponibilidade, reunir os dados e obter confirmação do cliente.', method: 'POST', url: '', headers: {}, bodyTemplate: '', effect: 'write', requireConfirmation: true, enabled: true, responsePath: '', successPath: 'success', referencePath: 'bookingId', fields: [{name:'name',label:'Nome do cliente',type:'string',required:true,description:'Nome da pessoa convidada.'},{name:'email',label:'E-mail',type:'string',required:true,description:'E-mail da pessoa convidada.'},{name:'start',label:'Início',type:'string',required:true,description:'Data/hora ISO 8601 com offset, por exemplo 2026-11-13T14:00:00-03:00.'},{name:'end',label:'Fim',type:'string',required:true,description:'Data/hora ISO 8601 com offset.'},{name:'timezone',label:'Fuso horário',type:'string',required:true,description:'Fuso IANA, por exemplo America/Sao_Paulo.'}] }
];

export function createAiActions({ directory, workspaceId = 'default', transport, nativeExecutor, resolver = lookup, now = Date.now } = {}) {
  if (!directory || typeof directory !== 'string') throw new TypeError('An action directory is required.');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = join(directory, 'ai-actions.sqlite'), keyFile = join(directory, 'action-vault.key');
  const db = new DatabaseSync(filename); try { chmodSync(filename, 0o600); } catch {}
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS ai_actions(id TEXT PRIMARY KEY,name TEXT UNIQUE NOT NULL,encrypted TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_action_runs(id TEXT PRIMARY KEY,action_id TEXT NOT NULL,fingerprint TEXT NOT NULL,turn_key TEXT UNIQUE NOT NULL,turn_scope TEXT NOT NULL,status TEXT NOT NULL,encrypted TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS action_run_fingerprint ON ai_action_runs(fingerprint,status);
    CREATE INDEX IF NOT EXISTS action_run_turn ON ai_action_runs(turn_scope);
    CREATE TABLE IF NOT EXISTS ai_action_confirmations(fingerprint TEXT PRIMARY KEY,turn_id TEXT NOT NULL,expires_at INTEGER NOT NULL,encrypted TEXT NOT NULL);
  `);
  db.prepare("UPDATE ai_action_runs SET status='uncertain' WHERE status='processing'").run();
  const locks = new Map(); let cachedKey, closed = false;
  const storageError = () => new AiActionError(500, 'Não foi possível acessar as configurações protegidas das ações. Preserve as chaves locais da empresa.', 'action_storage');
  const timestamp = () => { const value = Number(now()); return Number.isFinite(value) ? value : Date.now(); };
  function key(create = false) {
    if (cachedKey) return cachedKey;
    try {
      if (!existsSync(keyFile)) {
        if (!create || db.prepare('SELECT count(*) AS count FROM ai_actions').get().count || db.prepare('SELECT count(*) AS count FROM ai_action_runs').get().count) throw storageError();
        const descriptor = openSync(keyFile, 'wx', 0o600); try { writeFileSync(descriptor, randomBytes(32)); } finally { closeSync(descriptor); }
      }
      const value = readFileSync(keyFile); if (value.length !== 32) throw storageError();
      try { chmodSync(keyFile, 0o600); } catch {}
      cachedKey = value; return value;
    } catch { throw storageError(); }
  }
  function encrypt(value) {
    const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(true), iv); cipher.setAAD(Buffer.from('follow-leadz-actions:' + workspaceId));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  }
  function decrypt(value) {
    try { const bytes = Buffer.from(value, 'base64'), decipher = createDecipheriv('aes-256-gcm', key(), bytes.subarray(0, 12)); decipher.setAAD(Buffer.from('follow-leadz-actions:' + workspaceId)); decipher.setAuthTag(bytes.subarray(12, 28)); return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')); }
    catch { throw storageError(); }
  }
  function rowFor(id) { const row = db.prepare('SELECT * FROM ai_actions WHERE id=?').get(id); if (!row) fail(404, 'Ação não encontrada nesta empresa.', 'action_not_found'); return row; }
  function internal(row) { return { id: row.id, ...decrypt(row.encrypted), createdAt: row.created_at, updatedAt: row.updated_at }; }
  function dto(row, includeSecrets = false) {
    const config = internal(row), { revision, ...safe } = config;
    if (!includeSecrets) safe.headers = Object.fromEntries(Object.keys(config.headers).map(name => [name, MASK]));
    safe.headersConfigured = Boolean(Object.keys(config.headers).length); return safe;
  }
  function get(id, options = {}) { return dto(rowFor(id), options.includeSecrets === true); }
  function list() { return db.prepare('SELECT * FROM ai_actions ORDER BY created_at,id').all().map(row => dto(row)); }
  function create(input) {
    if (closed) fail(503, 'O serviço de ações está encerrado.', 'action_closed');
    if (db.prepare('SELECT count(*) AS count FROM ai_actions').get().count >= 100) fail(400, 'Configure até 100 ações por empresa.', 'action_limit');
    const config = configFor(input), id = randomUUID(), time = new Date(timestamp()).toISOString();
    if (db.prepare('SELECT id FROM ai_actions WHERE name=?').get(config.name)) fail(409, 'Já existe uma ação com esse identificador.', 'action_name_conflict');
    db.prepare('INSERT INTO ai_actions VALUES(?,?,?,?,?)').run(id, config.name, encrypt(config), time, time); return get(id);
  }
  function update(id, input) {
    const previous = internal(rowFor(id)), config = configFor(input, previous);
    const duplicate = db.prepare('SELECT id FROM ai_actions WHERE name=? AND id<>?').get(config.name, id); if (duplicate) fail(409, 'Já existe uma ação com esse identificador.', 'action_name_conflict');
    db.prepare('UPDATE ai_actions SET name=?,encrypted=?,updated_at=? WHERE id=?').run(config.name, encrypt(config), new Date(timestamp()).toISOString(), id); return get(id);
  }
  function remove(id) { rowFor(id); db.prepare('DELETE FROM ai_actions WHERE id=?').run(id); return { deleted: true }; }
  function catalogFor(ids = []) {
    if (!Array.isArray(ids) || ids.length > 30 || ids.some(id => typeof id !== 'string')) fail(400, 'Escolha até 30 ações para o agente.', 'invalid_actions');
    return [...new Set(ids)].flatMap(id => {
      let action; try { action = internal(rowFor(id)); } catch (error) { if (error.code === 'action_not_found') return []; throw error; }
      if (!action.enabled) return [];
      return [{ name: action.name, description: `${action.description || action.title}${action.requireConfirmation ? '\nEsta ação exige confirmação do cliente antes de alterar a agenda. Respeite confirmation_required e não informe sucesso sem confirmação da ferramenta.' : ''}`, parameters: parametersFor(action.fields) }];
    });
  }
  function actionFor(input) {
    const row = input.actionId ? rowFor(input.actionId) : db.prepare('SELECT * FROM ai_actions WHERE name=?').get(String(input.name || ''));
    if (!row) fail(404, 'Ação não encontrada nesta empresa.', 'action_not_found');
    const action = internal(row); if (!action.enabled) fail(409, 'Esta ação está pausada.', 'action_disabled'); return action;
  }
  function preview(id, input = {}, context = {}) {
    const action = actionFor({ actionId: id }), args = argumentsFor(action.fields, input);
    return { ok: true, status: 'preview', message: 'Simulação: a ferramenta não foi chamada e nenhum horário foi reservado.', action: { id: action.id, title: action.title, method: action.method, effect: action.effect, requireConfirmation: action.requireConfirmation }, arguments: args };
  }
  function confirmationPrompt(action, args) {
    const lines = action.fields.filter(field => own(args, field.name)).map(field => `${field.label}: ${String(args[field.name]).slice(0, 200)}`);
    return `Estes são os dados para ${action.title.toLocaleLowerCase('pt-BR')}:\n${lines.join('\n')}\n\nPosso confirmar? Responda “sim” ou diga o que deseja alterar.`.slice(0, 3000);
  }
  function saveRun(id, result) {
    const serialized = JSON.stringify(result);
    if (Buffer.byteLength(serialized) > MAX_RESULT_BYTES) result = { ok: false, status: 'uncertain', message: 'A ferramenta retornou mais dados do que o permitido. Confira a operação antes de tentar novamente.' };
    db.prepare('UPDATE ai_action_runs SET status=?,encrypted=?,updated_at=? WHERE id=?').run(result.status, encrypt(result), timestamp(), id); return result;
  }
  async function execute(input) {
    if (closed) fail(503, 'O serviço de ações está encerrado.', 'action_closed');
    const action = actionFor(input), args = argumentsFor(action.fields, input.arguments || {}), context = input.context || {};
    if (input.dryRun === true) return preview(action.id, args, context);
    if (!Number.isSafeInteger(context.leadId) || context.leadId < 1 || typeof context.account !== 'string' || !context.account || context.account.length > 160 || typeof context.turnId !== 'string' || !context.turnId || context.turnId.length > 200) fail(400, 'A execução exige uma conversa e um turno válidos.', 'invalid_action_context');
    if (typeof context.isCurrent === 'function' && !await context.isCurrent()) return { ok: false, status: 'cancelled', message: 'A conversa mudou antes de executar a ferramenta.' };
    const fingerprint = digest(JSON.stringify([workspaceId, action.id, action.revision, context.leadId, context.account, canonical(args)]));
    const turnScope = digest(JSON.stringify([workspaceId, context.leadId, context.account, context.turnId]));
    const turnKey = digest(fingerprint + ':' + turnScope);
    if (locks.has(turnKey)) return locks.get(turnKey);
    const existing = db.prepare('SELECT * FROM ai_action_runs WHERE turn_key=?').get(turnKey);
    if (existing) return { ...decrypt(existing.encrypted), replayed: true };
    if (db.prepare('SELECT count(*) AS count FROM ai_action_runs WHERE turn_scope=?').get(turnScope).count >= 4) return { ok: false, status: 'failed', message: 'O limite de quatro ações deste turno foi atingido.' };
    const succeeded = action.effect === 'write' && db.prepare("SELECT * FROM ai_action_runs WHERE fingerprint=? AND status='succeeded' AND created_at>? ORDER BY created_at DESC LIMIT 1").get(fingerprint,timestamp()-24*60*60000);
    if(succeeded)return {...decrypt(succeeded.encrypted),replayed:true};
    const uncertain = action.effect === 'write' && db.prepare("SELECT * FROM ai_action_runs WHERE fingerprint=? AND status IN ('uncertain','processing') ORDER BY created_at DESC LIMIT 1").get(fingerprint);
    if (uncertain) return { ok: false, status: 'uncertain', message: 'Uma tentativa anterior desta mesma operação ficou sem confirmação. Confira a agenda antes de tentar novamente; não repita automaticamente.', replayed: true };
    const id = randomUUID(), initial = { ok: false, status: 'uncertain', message: 'A execução foi interrompida e não pode ser repetida automaticamente.' };
    db.prepare('INSERT INTO ai_action_runs VALUES(?,?,?,?,?,?,?,?,?)').run(id, action.id, fingerprint, turnKey, turnScope, 'processing', encrypt(initial), timestamp(), timestamp());
    if (action.requireConfirmation) {
      const pending = db.prepare('SELECT * FROM ai_action_confirmations WHERE fingerprint=? AND expires_at>?').get(fingerprint, timestamp());
      if (!pending || pending.turn_id === context.turnId || !affirmative(context.confirmationText)) {
        db.prepare('INSERT OR REPLACE INTO ai_action_confirmations VALUES(?,?,?,?)').run(fingerprint, context.turnId, timestamp() + aiActionConfirmationLifetimeMs, encrypt(args));
        return saveRun(id, { ok: false, status: 'confirmation_required', confirmationPrompt: confirmationPrompt(action, args), message: 'Peça confirmação explícita ao cliente e aguarde uma nova mensagem antes de executar.' });
      }
      db.prepare('DELETE FROM ai_action_confirmations WHERE fingerprint=?').run(fingerprint);
    }
    const operation = Promise.resolve().then(async () => {
      try {
        const current = internal(rowFor(action.id));
        if (!current.enabled || current.revision !== action.revision || typeof context.isCurrent === 'function' && !await context.isCurrent()) return saveRun(id, { ok: false, status: 'cancelled', message: 'A conversa ou a configuração mudou antes de executar a ferramenta.' });
        if(action.nativeKind){
          if(typeof nativeExecutor!=='function')return saveRun(id,{ok:false,status:'failed',message:'As ações de agenda conectada não estão disponíveis nesta instalação.'});
          const response=await nativeExecutor({action:current,args,context,idempotencyKey:'flz-'+fingerprint});
          return saveRun(id,businessResult(response,action));
        }
        const url = new URL(action.url), headers = { 'Content-Type': 'application/json', ...action.headers, 'Idempotency-Key': 'flz-' + fingerprint };
        if (action.method === 'GET') for (const [key, value] of Object.entries(args)) url.searchParams.append(key, String(value));
        const request = { method: action.method, headers,isCurrent:context.isCurrent, ...(action.method === 'POST' && { body: renderedBody(action, args, context) }) };
        // Validate fixed target again immediately before transport. Injected transports are test-only.
        checkedWebhookUrl(url.href);
        const response = await (transport ? transport(url.href, request, { actionId: action.id, context }) : requestAction(url.href, request, { resolver }));
        return saveRun(id, businessResult(response, action));
      } catch (error) {
        if (error instanceof AiActionError && error.code === 'action_storage') throw error;
        if(error?.code==='action_cancelled')return saveRun(id,{ok:false,status:'cancelled',message:'A conversa mudou antes de executar a ferramenta.'});
        if(action.nativeKind&&Number(error?.status)>=400&&Number(error?.status)<500)return saveRun(id,{ok:false,status:'failed',message:'Não foi possível executar a ação na agenda liberada. Confira os dados, os acessos do responsável e a disponibilidade antes de tentar novamente.'});
        return saveRun(id, { ok: false, status: action.effect === 'write' ? 'uncertain' : 'failed', message: action.effect === 'write' ? 'A integração não confirmou a conclusão. Confira a agenda antes de tentar novamente; não repita automaticamente.' : 'Não foi possível consultar a ferramenta. Tente novamente mais tarde ou encaminhe à equipe.' });
      }
    }).finally(()=>{locks.delete(turnKey);});
    locks.set(turnKey, operation);
    return operation;
  }
  function executions({ limit = 50 } = {}) {
    return db.prepare('SELECT id,action_id AS actionId,status,created_at AS createdAt,updated_at AS updatedAt FROM ai_action_runs ORDER BY created_at DESC LIMIT ?').all(Math.max(1, Math.min(100, Number(limit) || 50)));
  }
  return { list, get, create, update, remove, catalogFor, execute, preview, templates: () => structuredClone(actionTemplates), executions, close() { if(closed)return;closed = true; db.close(); } };
}
