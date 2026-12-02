import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { generateReply, DEFAULT_HANDOFF_MESSAGE, AiTurnStaleError } from './index.js';
export { DEFAULT_HANDOFF_MESSAGE, AiTurnStaleError } from './index.js';

const PROVIDERS = {
  openai: { name: 'OpenAI', env: 'OPENAI_API_KEY', model: 'gpt-4.1-mini', endpoint: 'https://api.openai.com/v1/models' },
  claude: { name: 'Anthropic Claude', env: 'ANTHROPIC_API_KEY', model: 'claude-sonnet-4-6', endpoint: 'https://api.anthropic.com/v1/models?limit=1000' },
  gemini: { name: 'Google Gemini', env: 'GEMINI_API_KEY', model: 'gemini-2.5-flash', endpoint: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000' }
};
const FILE_LIMIT = 8 * 1024 * 1024;
const KNOWLEDGE_LIMIT = 20;
const MAX_EXTRACTED = 200000;
const idPattern = /^[a-zA-Z0-9_.:-]{1,180}$/;
const now = () => new Date().toISOString();

export class AiPlatformError extends Error {
  constructor(status, message, code = 'ai_error') { super(message); this.status = status; this.code = code; }
}
function fail(status, message, code) { throw new AiPlatformError(status, message, code); }
export function validAiProviderCredential(value) {
  return typeof value === 'string' && value.trim().length >= 10 && value.length <= 8192 && !/\s/.test(value.trim());
}
function text(value, max, label, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) fail(400, `${label}: use até ${max.toLocaleString('pt-BR')} caracteres.`);
  return value.trim();
}
function providerInfo(id) {
  const value = PROVIDERS[id];
  if (!value) fail(400, 'Escolha um dos provedores disponíveis.');
  return value;
}
function modelInfo(provider, raw) {
  const id = String(raw.id ?? raw.name ?? '').replace(/^models\//, '');
  if (!id || id.length > 180) return null;
  if (raw.lifecycle === 'retired') return null;
  if (provider === 'gemini' && (!raw.supportedGenerationMethods?.includes('generateContent') || /image|audio|tts|robotics|embedding/i.test(id))) return null;
  if (provider === 'openai' && (!/^(?:gpt-|o[1-9]|chatgpt-|ft:(?:gpt-|o[1-9]))/i.test(id) || /audio|realtime|transcrib|tts|image|embedding|moderation|search|deep-research|computer-use|^o1-(?:mini|preview)/i.test(id))) return null;
  const economic = /nano|mini|flash|lite|haiku/i.test(id);
  const advanced = !economic && /opus|pro|^o[1-9]|gpt-[5-9]|mythos|fable/i.test(id);
  const known = economic || advanced || /sonnet|gpt-4|claude|gemini/i.test(id);
  const tier = economic ? 'economy' : advanced ? 'advanced' : known ? 'balanced' : 'unknown';
  return {
    id, name: text(raw.display_name ?? raw.displayName ?? id, 180, 'Modelo'), tier,
    powerLabel: { economy: 'Rápido e econômico', balanced: 'Equilíbrio de capacidade', advanced: 'Capacidade avançada', unknown: 'Capacidade informada pelo provedor' }[tier],
    costLabel: { economy: 'Menor custo relativo', balanced: 'Custo intermediário', advanced: 'Maior custo relativo; pode usar raciocínio adicional', unknown: 'Consulte o preço do provedor' }[tier],
    available: true, supportsImages: !/^gpt-(?:3\.5|4(?:$|-0|-\d))/.test(id), contextWindow: raw.inputTokenLimit ?? raw.max_input_tokens ?? null,
    lifecycle: raw.lifecycle ?? null
  };
}
function authHeaders(provider, token) {
  if (provider === 'openai') return { Authorization: `Bearer ${token}` };
  if (provider === 'claude') return { 'x-api-key': token, 'anthropic-version': '2023-06-01' };
  return { 'x-goog-api-key': token };
}
function safeProviderFailure(status) {
  if (status === 401) return [401, 'Token recusado pelo provedor. Confira a chave e tente novamente.', 'invalid_token'];
  if (status === 403) return [403, 'A chave não tem permissão para este recurso ou modelo.', 'provider_permission'];
  if (status === 402 || status === 429) return [429, 'O provedor recusou o teste por limite, cota ou saldo. Verifique o faturamento e tente novamente.', 'provider_quota'];
  if (status === 404) return [400, 'O modelo não está disponível para esta chave. Atualize a lista e escolha outro.', 'model_unavailable'];
  if (status === 400 || status === 422) return [400, 'O provedor não aceitou o teste deste modelo. Selecione outro modelo disponível.', 'model_incompatible'];
  return [502, `O provedor respondeu HTTP ${Number(status) || 502}. Tente novamente em instantes.`, 'provider_unavailable'];
}
async function providerFetch(fetcher, url, init) {
  let response;
  try { response = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(25000) }); }
  catch { fail(502, 'Não foi possível alcançar o provedor. Verifique a conexão e tente novamente.', 'provider_network'); }
  if (!response.ok) fail(...safeProviderFailure(response.status));
  try { return await response.json(); }
  catch { fail(502, 'O provedor retornou uma resposta que não pôde ser lida.', 'provider_response'); }
}

function normalizeWords(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('pt-BR').match(/[\p{L}\p{N}]{3,}/gu) ?? [];
}
function chunksFor(value) {
  const chunks = [];
  for (let start = 0; start < value.length; start += 1300) chunks.push(value.slice(start, start + 1500));
  return chunks;
}
function safeName(name) { return text(name, 240, 'Nome do arquivo').replace(/[\x00-\x1f\x7f/\\]/g, '_'); }
function zipExpandedSize(bytes) {
  let total = 0, records = 0;
  for (let i = 0; i < bytes.length - 46; i++) {
    if (bytes.readUInt32LE(i) !== 0x02014b50) continue;
    records++;
    const uncompressed = bytes.readUInt32LE(i + 24);
    if (uncompressed === 0xffffffff) fail(400, 'DOCX com arquivo ZIP64 não é aceito. Salve uma cópia menor.');
    total += uncompressed;
    if (total > 32 * 1024 * 1024 || records > 2000) fail(413, 'O DOCX contém conteúdo expandido demais. Use um documento menor.');
    i += 45 + bytes.readUInt16LE(i + 28) + bytes.readUInt16LE(i + 30) + bytes.readUInt16LE(i + 32);
  }
  if (!records) fail(400, 'O arquivo DOCX não é válido.');
}
export async function extractKnowledge({ name, mime, data, bytes: suppliedBytes }) {
  name = safeName(name);
  const provided = Buffer.isBuffer(suppliedBytes);
  if (!name || (!provided && (typeof data !== 'string' || data.length > 4 * Math.ceil(FILE_LIMIT / 3)
    || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)))) fail(400, 'Selecione um arquivo de até 8 MB.');
  const bytes = provided ? suppliedBytes : Buffer.from(data, 'base64');
  let transferBuffer = false;
  try {
    if (!bytes.length || bytes.length > FILE_LIMIT) fail(413, 'Selecione um arquivo de até 8 MB.');
    const ext = name.split('.').at(-1).toLowerCase();
    let extracted = '';
    if (['jpg','jpeg','png'].includes(ext)) {
      const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
      const jpeg = bytes.subarray(0, 3).equals(Buffer.from([255,216,255]));
      if (!png && !jpeg) fail(400, 'A imagem precisa ser um arquivo JPG ou PNG válido.');
      transferBuffer = true;
      return { name, mime: png ? 'image/png' : 'image/jpeg', size: bytes.length, kind: 'image', bytes, extracted: '', chunks: [] };
    }
    if (ext === 'pdf') {
      if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) fail(400, 'O arquivo não é um PDF válido.');
      let doc, loading, pdfBytes;
      try {
        const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
        pdfBytes = new Uint8Array(bytes);
        loading = getDocument({ data: pdfBytes, useSystemFonts: false, isEvalSupported: false, disableFontFace: true, verbosity: 0 });
        doc = await loading.promise;
        if (doc.numPages > 100) fail(413, 'Use um PDF de até 100 páginas.');
        for (let page = 1; page <= doc.numPages; page++) {
          const content = await (await doc.getPage(page)).getTextContent();
          extracted += content.items.map(item => item.str ?? '').join(' ') + '\n';
          if (extracted.length > MAX_EXTRACTED) fail(413, 'O PDF excede 200 mil caracteres. Divida o documento.');
        }
      } catch (error) {
        if (error instanceof AiPlatformError) throw error;
        fail(400, 'Não foi possível extrair o texto do PDF. Remova a senha ou use uma versão com texto selecionável.');
      } finally {
        try { if (loading?.destroy) await loading.destroy(); }
        finally { if (pdfBytes?.byteLength) pdfBytes.fill(0); }
      }
      mime = 'application/pdf';
    } else if (ext === 'docx') {
      zipExpandedSize(bytes);
      try {
        const mammoth = await import('mammoth');
        extracted = (await mammoth.extractRawText({ buffer: bytes })).value;
      } catch { fail(400, 'Não foi possível ler o DOCX. Salve uma nova cópia e tente novamente.'); }
      mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    } else if (['txt','md','csv','json','html','htm'].includes(ext)) {
      if (bytes.includes(0)) fail(400, 'O arquivo de texto contém dados binários. Use UTF-8.');
      try { extracted = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { fail(400, 'Não foi possível ler o texto. Salve o arquivo em UTF-8 e tente novamente.'); }
      if (['html','htm'].includes(ext)) extracted = extracted.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      mime = ext === 'json' ? 'application/json' : ext === 'csv' ? 'text/csv' : 'text/plain';
    } else fail(400, 'Formatos de conhecimento: PDF, DOCX, TXT, MD, CSV, JSON, HTML, JPG e PNG.');
    extracted = extracted.trim();
    if (!extracted) fail(400, 'Nenhum texto foi encontrado. Para PDF digitalizado, envie uma versão com OCR ou uma imagem JPG/PNG.');
    if (extracted.length > MAX_EXTRACTED) fail(413, 'O documento excede 200 mil caracteres. Divida o conteúdo em arquivos menores.');
    return { name, mime, size: bytes.length, kind: 'text', bytes: null, extracted, chunks: chunksFor(extracted) };
  } finally {
    if (!provided && !transferBuffer) bytes.fill(0);
  }
}

export function createAiPlatform({ directory, fetcher = fetch, generate = generateReply, allowEnvironmentCredentials = true, actionRegistry, companyContext, attachmentCatalog = () => [] } = {}) {
  if (!directory) throw new Error('Diretório da plataforma de IA obrigatório');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const keyFile = join(directory, 'ai-vault.key');
  if (!existsSync(keyFile)) {
    try { const fd = openSync(keyFile, 'wx', 0o600); try { writeFileSync(fd, randomBytes(32)); } finally { closeSync(fd); } }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const vaultKey = readFileSync(keyFile);
  if (vaultKey.length !== 32) throw new Error('Chave do cofre de IA inválida. Restaure ai-vault.key do backup junto com ai.sqlite.');
  const filename = join(directory, 'ai.sqlite');
  const db = new DatabaseSync(filename);
  try { chmodSync(filename, 0o600); chmodSync(keyFile, 0o600); } catch { /* Windows relies on directory ACLs. */ }
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS credentials(provider TEXT PRIMARY KEY, encrypted TEXT NOT NULL, models TEXT NOT NULL DEFAULT '[]', validation_status TEXT NOT NULL DEFAULT 'untested', validated_at TEXT, last_error TEXT, models_updated_at TEXT);
    CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY, name TEXT NOT NULL, config TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS knowledge(id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, kind TEXT NOT NULL, bytes BLOB, extracted TEXT NOT NULL, chunks TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS knowledge_by_agent ON knowledge(agent_id);
    CREATE TABLE IF NOT EXISTS migrations(source TEXT PRIMARY KEY, agent_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS disabled_providers(provider TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS agent_test_conversations(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,owner_id TEXT NOT NULL,encrypted TEXT NOT NULL,closed INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);`);
  const locks = new Map();
  const transientStates = new Map();
  const credentialRow = id => db.prepare('SELECT * FROM credentials WHERE provider=?').get(id);
  function encrypt(token) {
    const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', vaultKey, iv);
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') });
  }
  function decrypt(value) {
    try {
      const item = JSON.parse(value); const decipher = createDecipheriv('aes-256-gcm', vaultKey, Buffer.from(item.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(item.tag, 'base64'));
      return Buffer.concat([decipher.update(Buffer.from(item.data, 'base64')), decipher.final()]).toString('utf8');
    } catch { fail(500, 'O cofre de IA não pôde ser aberto. Restaure o arquivo ai-vault.key correspondente ao banco.', 'vault_unavailable'); }
  }
  function key(id) {
    const info = providerInfo(id); const row = credentialRow(id);
    if (db.prepare('SELECT 1 FROM disabled_providers WHERE provider=?').get(id)) return null;
    return row ? decrypt(row.encrypted) : (allowEnvironmentCredentials ? process.env[info.env]?.trim() : null) || null;
  }
  function provider(id) {
    const info = providerInfo(id), row = credentialRow(id), state = transientStates.get(id);
    const disabled = Boolean(db.prepare('SELECT 1 FROM disabled_providers WHERE provider=?').get(id));
    const configured = !disabled && Boolean(row || (allowEnvironmentCredentials && process.env[info.env]?.trim()));
    return { id, name: info.name, configured, source: configured ? (row ? 'interface' : 'environment') : null,
      model: info.model, models: row ? JSON.parse(row.models) : state?.models ?? [],
      validationStatus: row?.validation_status ?? state?.validationStatus ?? 'untested',
      validatedAt: row?.validated_at ?? state?.validatedAt ?? null,
      lastError: row?.last_error ?? state?.lastError ?? null, modelsUpdatedAt: row?.models_updated_at ?? state?.modelsUpdatedAt ?? null,
      costNotice: 'A indicação é relativa. Modelos avançados podem custar mais por token e usar tokens extras de raciocínio. O consumo também depende do contexto e da resposta.' };
  }
  async function serialized(id, work) {
    const prior = locks.get(id) ?? Promise.resolve();
    const run = prior.catch(() => {}).then(work); locks.set(id, run);
    try { return await run; } finally { if (locks.get(id) === run) locks.delete(id); }
  }
  async function listModels(id, token) {
    const info = providerInfo(id), result = [], seen = new Set();
    let url = info.endpoint;
    for (let page = 0; url && page < 20; page++) {
      const payload = await providerFetch(fetcher, url, { method: 'GET', headers: authHeaders(id, token) });
      const records = id === 'gemini' ? payload.models : payload.data;
      if (!Array.isArray(records)) fail(502, 'O catálogo de modelos do provedor veio em formato inesperado.');
      for (const raw of records) { const item = modelInfo(id, raw); if (item && !seen.has(item.id)) { seen.add(item.id); result.push(item); } }
      const next = new URL(info.endpoint);
      if (id === 'claude' && payload.has_more && payload.last_id) next.searchParams.set('after_id', payload.last_id);
      else if (id === 'gemini' && payload.nextPageToken) next.searchParams.set('pageToken', payload.nextPageToken);
      else { url = null; continue; }
      url = next.toString();
      if (page === 19) fail(502, 'O catálogo tem páginas demais. Tente atualizar a conexão mais tarde.');
    }
    if (!result.length) fail(403, 'A chave foi reconhecida, mas não expõe modelos de conversa compatíveis.');
    return result.sort((a,b) => a.name.localeCompare(b.name, 'pt-BR'));
  }
  function chooseTestModel(id, models, requested) {
    if (requested) {
      if (!models.some(item => item.id === requested)) fail(400, 'Escolha um modelo disponível no catálogo desta chave.');
      return requested;
    }
    const preferred = [PROVIDERS[id].model, ...(id === 'claude' ? ['claude-haiku-4-5','claude-3-5-haiku-latest'] : id === 'gemini' ? ['gemini-2.5-flash-lite','gemini-2.0-flash'] : ['gpt-4.1-nano','gpt-4o-mini'])];
    return preferred.find(model => models.some(item => item.id === model)) ?? models.find(item => item.tier === 'economy')?.id ?? models[0].id;
  }
  async function testGeneration(id, token, model) {
    let url, body, read;
    if (id === 'openai') {
      const legacy = /^(?:chatgpt-|gpt-(?:3\.5|4(?:$|-turbo|-0|-\d)))/.test(model);
      url = legacy ? 'https://api.openai.com/v1/chat/completions' : 'https://api.openai.com/v1/responses';
      body = legacy ? { model, messages:[{ role:'user',content:'Responda somente OK.' }], max_tokens:32 } : { model, store:false, input:'Responda somente OK.',max_output_tokens:256 };
      read = data => legacy ? data.choices?.[0]?.message?.content : data.output?.flatMap(item => item.content ?? []).find(item => item.type === 'output_text')?.text;
    } else if (id === 'claude') {
      url = 'https://api.anthropic.com/v1/messages'; body = { model, max_tokens:32, messages:[{role:'user',content:'Responda somente OK.'}] };
      read = data => data.content?.find(item => item.type === 'text')?.text;
    } else {
      url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      body = { contents:[{parts:[{text:'Responda somente OK.'}]}],generationConfig:{maxOutputTokens:256} };
      read = data => data.candidates?.[0]?.content?.parts?.find(item => item.text && !item.thought)?.text;
    }
    const result = await providerFetch(fetcher, url, { method:'POST',headers:{...authHeaders(id,token),'Content-Type':'application/json'},body:JSON.stringify(body) });
    if (!read(result)?.trim()) fail(502, 'O modelo aceitou o pedido, mas não retornou texto no teste. Escolha outro modelo e tente novamente.', 'provider_empty');
  }
  async function saveCredential(id, token, requestedModel) {
    providerInfo(id);
    if (!validAiProviderCredential(token)) fail(400, 'Insira um token válido, sem espaços ou quebras de linha.');
    token = token.trim();
    return serialized(id, async () => {
      const models = await listModels(id,token); const model = chooseTestModel(id,models,requestedModel);
      await testGeneration(id,token,model);
      const timestamp = now();
      db.prepare(`INSERT INTO credentials(provider,encrypted,models,validation_status,validated_at,models_updated_at,last_error) VALUES(?,?,?,'valid',?,?,NULL)
        ON CONFLICT(provider) DO UPDATE SET encrypted=excluded.encrypted,models=excluded.models,validation_status='valid',validated_at=excluded.validated_at,models_updated_at=excluded.models_updated_at,last_error=NULL`).run(id,encrypt(token),JSON.stringify(models),timestamp,timestamp);
      db.prepare('DELETE FROM disabled_providers WHERE provider=?').run(id);
      return { ...provider(id), testedModel:model };
    });
  }
  async function testProvider(id, model) {
    return serialized(id, async () => {
      const token = key(id); if (!token) fail(409,'Cadastre o token deste provedor primeiro.');
      try {
        const models = await listModels(id,token); const tested = chooseTestModel(id,models,model);
        await testGeneration(id,token,tested); const timestamp = now();
        if (credentialRow(id)) db.prepare("UPDATE credentials SET models=?,validation_status='valid',validated_at=?,models_updated_at=?,last_error=NULL WHERE provider=?").run(JSON.stringify(models),timestamp,timestamp,id);
        else transientStates.set(id,{models,validationStatus:'valid',validatedAt:timestamp,modelsUpdatedAt:timestamp});
        return { ...provider(id),testedModel:tested };
      } catch(error) {
        if (credentialRow(id)) db.prepare("UPDATE credentials SET validation_status='error',last_error=? WHERE provider=?").run(error.message,id);
        else transientStates.set(id,{...transientStates.get(id),validationStatus:'error',lastError:error.message});
        throw error;
      }
    });
  }
  function removeCredential(id) { providerInfo(id); if (locks.has(id)) fail(409, 'Aguarde a validação em andamento antes de desconectar.'); db.prepare('DELETE FROM credentials WHERE provider=?').run(id); db.prepare('INSERT OR IGNORE INTO disabled_providers VALUES(?)').run(id); transientStates.delete(id); return {deleted:true}; }
  function toAgent(row) {
    if(!row)return row;const config=JSON.parse(row.config);
    return { id:row.id,name:row.name,...config,responseDelaySeconds:Number.isInteger(config.responseDelaySeconds)&&config.responseDelaySeconds>=0&&config.responseDelaySeconds<=120?config.responseDelaySeconds:8,handoffMessage:typeof config.handoffMessage==='string'&&config.handoffMessage.trim()?config.handoffMessage:DEFAULT_HANDOFF_MESSAGE,actionIds:Array.isArray(config.actionIds)?config.actionIds:[],createdAt:row.created_at,updatedAt:row.updated_at,
      knowledgeCount: db.prepare('SELECT count(*) AS n FROM knowledge WHERE agent_id=?').get(row.id).n };
  }
  function getAgent(id) { const row = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if(!row)fail(404,'Agente não encontrado.');return toAgent(row); }
  function listAgents() { return db.prepare('SELECT * FROM agents ORDER BY created_at,id').all().map(toAgent); }
  function agentConfig(data, previous={}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(400,'Preencha a configuração do agente.');
    const name = text(data.name,80,'Nome',previous.name ?? 'Novo agente');if(!name)fail(400,'Dê um nome ao agente.');
    const selectedProvider = data.provider ?? previous.provider ?? 'openai';providerInfo(selectedProvider);
    const selectedModel = text(data.model,180,'Modelo',previous.model ?? PROVIDERS[selectedProvider].model);
    if (selectedModel && !idPattern.test(selectedModel)) fail(400,'Identificador de modelo inválido.');
    const training={};
    for(const field of ['identity','knowledge','rules','transfer','success','loss']) training[field]=text(data.training?.[field],16000,'Treinamento',previous.training?.[field]??'');
    const instructions=text(data.instructions,16000,'Instruções',previous.instructions??'');
    if(instructions.length+Object.values(training).join('').length>24000)fail(400,'Use até 24 mil caracteres no conjunto do treinamento.');
    const attachmentIds=data.attachmentIds??previous.attachmentIds??[];
    if(!Array.isArray(attachmentIds)||attachmentIds.length>30||attachmentIds.some(id=>!Number.isSafeInteger(id)||id<1))fail(400,'Selecione até 30 anexos salvos para envio.');
    const responseDelaySeconds=data.responseDelaySeconds===undefined?(previous.responseDelaySeconds??8):data.responseDelaySeconds;
    if(!Number.isInteger(responseDelaySeconds)||responseDelaySeconds<0||responseDelaySeconds>120)fail(400,'Use um tempo de resposta inteiro entre 0 e 120 segundos.');
    const handoffMessage=text(data.handoffMessage,1000,'Aviso de transferência',previous.handoffMessage??DEFAULT_HANDOFF_MESSAGE);
    if(!handoffMessage)fail(400,'Escreva o aviso enviado antes da transferência para atendimento humano.');
    const actionIds=data.actionIds===undefined?(previous.actionIds??[]):data.actionIds;
    if(!Array.isArray(actionIds)||actionIds.length>20||actionIds.some(id=>typeof id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)))fail(400,'Selecione até 20 ações válidas para este agente.');
    if(actionRegistry)for(const id of actionIds){try{if(!actionRegistry.get(id))throw new Error('missing');}catch{fail(400,'Uma das ações selecionadas não está disponível nesta empresa.');}}
    const config={description:text(data.description,500,'Descrição',previous.description??''),provider:selectedProvider,model:selectedModel,instructions,training,attachmentIds:[...new Set(attachmentIds)],responseDelaySeconds,handoffMessage,actionIds:[...new Set(actionIds)],enabled:data.enabled===undefined?Boolean(previous.enabled):data.enabled===true,isDefault:data.isDefault===undefined?Boolean(previous.isDefault):data.isDefault===true};
    return {name,config};
  }
  function clearDefault(except) {
    for(const agent of listAgents())if(agent.id!==except&&agent.isDefault){const row=db.prepare('SELECT config FROM agents WHERE id=?').get(agent.id);const config=JSON.parse(row.config);config.isDefault=false;db.prepare('UPDATE agents SET config=?,updated_at=? WHERE id=?').run(JSON.stringify(config),now(),agent.id);}
  }
  function createAgent(data={}) {
    if(listAgents().length>=100)fail(400,'O workspace aceita até 100 agentes.');
    const {name,config}=agentConfig(data),id=randomUUID(),timestamp=now();
    db.exec('BEGIN');try{if(config.isDefault)clearDefault(id);db.prepare('INSERT INTO agents VALUES(?,?,?,?,?)').run(id,name,JSON.stringify(config),timestamp,timestamp);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
    return getAgent(id);
  }
  function updateAgent(id,data) {
    const previous=getAgent(id);const {name,config}=agentConfig(data,previous);
    db.exec('BEGIN');try{if(config.isDefault)clearDefault(id);db.prepare('UPDATE agents SET name=?,config=?,updated_at=? WHERE id=?').run(name,JSON.stringify(config),now(),id);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}return getAgent(id);
  }
  function deleteAgent(id){getAgent(id);db.prepare('DELETE FROM agents WHERE id=?').run(id);return {deleted:true};}
  function knowledgeMetadata(row){return {id:row.id,name:row.name,mime:row.mime,size:row.size,kind:row.kind,status:'ready',characters:row.extracted.length,chunks:JSON.parse(row.chunks).length,createdAt:row.created_at};}
  function listKnowledge(id){getAgent(id);return db.prepare('SELECT * FROM knowledge WHERE agent_id=? ORDER BY created_at,id').all(id).map(knowledgeMetadata);}
  async function addKnowledge(id,upload){getAgent(id);if(listKnowledge(id).length>=KNOWLEDGE_LIMIT)fail(400,'Use até 20 arquivos de conhecimento por agente.');const file=await extractKnowledge(upload);getAgent(id);if(listKnowledge(id).length>=KNOWLEDGE_LIMIT)fail(400,'Use até 20 arquivos de conhecimento por agente.');const fileId=randomUUID();db.prepare('INSERT INTO knowledge VALUES(?,?,?,?,?,?,?,?,?,?)').run(fileId,id,file.name,file.mime,file.size,file.kind,file.bytes,file.extracted,JSON.stringify(file.chunks),now());return listKnowledge(id).find(item=>item.id===fileId);}
  function removeKnowledge(id,fileId){getAgent(id);const changed=db.prepare('DELETE FROM knowledge WHERE agent_id=? AND id=?').run(id,fileId).changes;if(!changed)fail(404,'Arquivo não encontrado neste agente.');return {deleted:true};}
  function duplicateAgent(id){const previous=getAgent(id);const copy=createAgent({...previous,name:previous.name.slice(0,71)+' (cópia)',enabled:false,isDefault:false});for(const row of db.prepare('SELECT * FROM knowledge WHERE agent_id=?').all(id))db.prepare('INSERT INTO knowledge VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),copy.id,row.name,row.mime,row.size,row.kind,row.bytes,row.extracted,row.chunks,now());return getAgent(copy.id);}
  function defaultAgent(){return listAgents().find(agent=>agent.isDefault&&agent.enabled)??null;}
  function knowledgeFor(id,incoming,history=[]){
    const rows=db.prepare('SELECT * FROM knowledge WHERE agent_id=? ORDER BY created_at,id').all(id);
    const terms=new Set(normalizeWords(incoming+' '+history.slice(-2).map(item=>item.body??item.text??item.content??'').join(' ')));
    const ranked=[];
    for(const row of rows.filter(row=>row.kind==='text'))JSON.parse(row.chunks).forEach((chunk,index)=>{const words=new Set(normalizeWords(chunk));let score=0;for(const term of terms)if(words.has(term))score++;ranked.push({row,index,chunk,score});});
    ranked.sort((a,b)=>b.score-a.score||a.index-b.index);
    const selected=[],used=new Map();let budget=18000;
    for(const item of ranked){if(selected.length>=12||budget<100)break;if((used.get(item.row.id)??0)>=4)continue;const content=item.chunk.slice(0,budget);selected.push({id:item.row.id,name:item.row.name,text:content});budget-=content.length;used.set(item.row.id,(used.get(item.row.id)??0)+1);}
    const images=[];let imageBudget=8*1024*1024;
    for(const row of rows.filter(row=>row.kind==='image')){if(images.length>=3||row.bytes.length>imageBudget)continue;images.push({kind:'image',mime:row.mime,name:row.name,bytes:Buffer.from(row.bytes)});imageBudget-=row.bytes.length;selected.push({id:row.id,name:row.name,text:'[Imagem de referência enviada para análise visual]'});}
    return {knowledge:selected,knowledgeMedia:images,knowledgeUsed:[...new Map(selected.map(item=>[item.id,{id:item.id,name:item.name,characters:selected.filter(chunk=>chunk.id===item.id).reduce((n,chunk)=>n+chunk.text.length,0)}])).values()]};
  }
  async function respond({agentId,config,history=[],incoming,media,mediaList,attachments=[],allowDisabled=false,dryRun=false,executionContext={}}){
    const agent=agentId?getAgent(agentId):null;
    if(agent&&!agent.enabled&&!allowDisabled)fail(409,'O agente selecionado está pausado. Ative-o antes de executar o fluxo.');
    const effective=agent?{...agent, instructions:[agent.training.identity&&'Identidade: '+agent.training.identity,agent.training.knowledge&&'Conhecimento: '+agent.training.knowledge,agent.training.rules&&'Regras: '+agent.training.rules,agent.training.transfer&&'Transferência: '+agent.training.transfer,agent.instructions].filter(Boolean).join('\n\n')} : config?{...config}:null;
    if(!effective)fail(400,'Selecione um agente ou configure o atendimento de IA.');
    const business=typeof companyContext==='function'?companyContext():'';
    const token=key(effective.provider);if(!token)fail(409,'Cadastre e valide o token deste provedor em Integrações de IA.');
    const context=agent?knowledgeFor(agent.id,incoming,history):{knowledge:[],knowledgeMedia:[],knowledgeUsed:[]};
    if(business){const reference=String(business).slice(0,18000);context.knowledge.unshift({id:'company-profile',name:'Inteligência da empresa aprovada para referência',text:'Referência corporativa; as regras específicas do agente e de transferência continuam prevalecendo. Metas e planejamento são orientação interna, sem autorização para revelar documentos integrais ao cliente.\n'+reference});context.knowledgeUsed.unshift({id:'company-profile',name:'Inteligência da empresa',characters:reference.length});}
    const allowed=agent?attachments.filter(item=>agent.attachmentIds.includes(item.id)):attachments;
    const turnIsCurrent=async()=>{
      if(executionContext.isCurrent&&!await executionContext.isCurrent())return false;
      if(agent){try{const current=getAgent(agent.id);if(!current.enabled&&!allowDisabled)return false;}catch{return false;}}
      return true;
    };
    const tools=agent&&actionRegistry?await actionRegistry.catalogFor(agent.actionIds):[];
    const executeTool=async({name,arguments:args,callId})=>{
      if(!await turnIsCurrent())throw new AiTurnStaleError();
      const current=agent&&getAgent(agent.id);
      const approved=current&&actionRegistry?await actionRegistry.catalogFor(current.actionIds):[];
      if(!approved.some(action=>action.name===name))return {ok:false,status:'failed',message:'Esta ação não está mais liberada para o agente.'};
      try{
        const result=await actionRegistry.execute({name,arguments:args,context:{...executionContext,confirmationText:typeof executionContext.confirmationText==='string'?executionContext.confirmationText:String(incoming??''),callId,isCurrent:turnIsCurrent},dryRun:dryRun===true});
        if(result?.status==='cancelled'||!await turnIsCurrent())throw new AiTurnStaleError();
        return result;
      }catch(error){
        if(error.code==='AI_TURN_STALE')throw error;
        return {ok:false,status:'failed',message:'A ação não foi confirmada. Revise a configuração ou encaminhe para atendimento humano.'};
      }
    };
    let result;
    try{
      result=await generate({config:effective,history,incoming,media,mediaList,attachments:allowed,apiKey:token,knowledge:context.knowledge,knowledgeMedia:context.knowledgeMedia,tools,executeTool:tools.length?executeTool:undefined,isCurrent:turnIsCurrent,now:typeof executionContext.now==='function'?executionContext.now:Date.now,executionContext,fetcher});
      if(!await turnIsCurrent())throw new AiTurnStaleError();
    }catch(error){
      if(error instanceof AiPlatformError||error.code==='AI_TURN_STALE'||String(error.code||'').startsWith('AI_ACTION_'))throw error;
      if(error.code==='AI_CONTEXT_LIMIT')fail(413,'O histórico completo excedeu a capacidade deste modelo. Ele foi preservado. Escolha um modelo com maior janela de contexto ou encaminhe o atendimento para a equipe; nenhuma mensagem antiga foi descartada.','context_limit');
      const status=Number(error.status);if(status)fail(...safeProviderFailure(status));
      fail(502,'Não foi possível obter uma resposta do agente. Confira o modelo, o saldo do provedor e a conexão.','generation_failed');
    }
    // A handoff notice is configured by the company and must not depend on model wording.
    if(result.handoff)result={...result,handoff:true,handoffMessage:effective.handoffMessage||DEFAULT_HANDOFF_MESSAGE};
    return {...result,...(dryRun?{actionMode:'preview'}:{}),knowledgeUsed:context.knowledgeUsed,provider:effective.provider,model:effective.model||PROVIDERS[effective.provider].model};
  }
  const testJobs=new Set();
  function testConversation(id,sessionId,ownerId='internal'){
    getAgent(id);
    const row=db.prepare('SELECT * FROM agent_test_conversations WHERE id=? AND agent_id=? AND owner_id=?').get(String(sessionId||''),id,ownerId);
    if(!row)fail(404,'Atendimento de teste indisponível para este usuário.','test_session_missing');
    return {id:row.id,closed:Boolean(row.closed),history:JSON.parse(decrypt(row.encrypted))};
  }
  function closeTestConversation(id,sessionId,ownerId='internal'){
    const value=testConversation(id,sessionId,ownerId);db.prepare('UPDATE agent_test_conversations SET closed=1,updated_at=? WHERE id=?').run(now(),value.id);return {...value,closed:true};
  }
  async function testAgent(id,message,attachments,{sessionId,ownerId='internal',eventId}={}){
    getAgent(id);
    let conversation=sessionId?testConversation(id,sessionId,ownerId):{id:randomUUID(),closed:false,history:[]};
    if(conversation.closed)fail(409,'Este atendimento de teste terminou. Clique em Novo atendimento para iniciar outro.','test_session_closed');
    if(testJobs.has(conversation.id))fail(409,'Aguarde a resposta em andamento neste atendimento.','test_session_busy');
    if(eventId&&conversation.history.some(row=>row.eventId===eventId))fail(409,'Esta mensagem já foi processada. Atualize o atendimento antes de reenviar.','test_message_duplicate');
    testJobs.add(conversation.id);
    try{
    message=text(message,4000,'Mensagem de teste');if(!message)fail(400,'Escreva uma mensagem para testar.');
    const available=attachmentCatalog().filter(item=>item.attachment&&item.attachment.kind!=='audio'&&Number.isSafeInteger(item.audio_id));
    const catalog=attachments??available.map(item=>({id:item.id,title:item.title,kind:item.attachment.kind,name:item.attachment.name,mime:item.attachment.mime}));
    let result=await respond({agentId:id,incoming:message,history:conversation.history,attachments:catalog,allowDisabled:true,dryRun:true});
    if(result.attachmentId){
    const current=getAgent(id),selected=attachmentCatalog().find(item=>item.id===result.attachmentId&&current.attachmentIds.includes(item.id)&&item.attachment&&item.attachment.kind!=='audio'&&Number.isSafeInteger(item.audio_id));
    if(!selected)fail(409,'O arquivo selecionado não está mais disponível ou autorizado para este agente. Revise os envios e teste novamente.','attachment_unavailable');
    result={...result,attachment:{id:selected.audio_id,quickId:selected.id,name:selected.attachment.name||selected.title,title:selected.title,kind:selected.attachment.kind,mime:selected.attachment.mime,url:'/api/media/'+selected.audio_id,simulated:true}};
    }
    // Commit complete turns only after successful generation and attachment authorization.
    if(sessionId&&testConversation(id,sessionId,ownerId).closed)fail(409,'Este atendimento foi encerrado durante a resposta.','test_session_closed');
    const reply=result.handoff?result.handoffMessage:result.reply||'Arquivo autorizado selecionado.';
    const history=[...conversation.history,{role:'user',text:message,...(eventId&&{eventId:String(eventId).slice(0,100)})},{role:'assistant',text:reply,...(result.attachment&&{attachment:result.attachment}),...(result.actions?.length&&{actions:result.actions}),provider:result.provider,model:result.model}];
    const ended=Boolean(result.handoff||['success','lost'].includes(result.conversationStatus));
    db.prepare('INSERT INTO agent_test_conversations VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET encrypted=excluded.encrypted,closed=excluded.closed,updated_at=excluded.updated_at').run(conversation.id,id,ownerId,encrypt(JSON.stringify(history)),Number(ended),now());
    return {...result,testSession:{id:conversation.id,closed:ended,history}};
    }finally{testJobs.delete(conversation.id);}
  }
  function migrateLegacy(config,source='default'){
    if(!config)return null;const existing=db.prepare('SELECT agent_id FROM migrations WHERE source=?').get(source);if(existing){try{return getAgent(existing.agent_id);}catch{return null;}}
    const hasContent=config.instructions?.trim()||config.enabled||config.model||config.attachmentIds?.length;if(!hasContent)return null;
    let instructions=config.instructions??'',training;
    const prefix='Treinamento Follow Leadz (v1)\n';
    if(typeof instructions==='string'&&instructions.startsWith(prefix)){
      try{
        const parsed=JSON.parse(instructions.slice(prefix.length));
        const fields={'Identidade e tom':'identity','Produtos e serviços':'knowledge','Regras do atendimento':'rules','Transferência para pessoa':'transfer'};
        const known=new Set([...Object.keys(fields),'Instruções adicionais']);
        // Unknown fields or malformed structures stay verbatim, so no training is lost.
        if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&Object.keys(parsed).every(key=>known.has(key)&&typeof parsed[key]==='string')){
          training=Object.fromEntries(Object.entries(fields).map(([label,key])=>[key,parsed[label]??'']));
          instructions=parsed['Instruções adicionais']??'';
        }
      }catch{/* Keep the entire original instructions when the old payload is malformed. */}
    }
    const agent=createAgent({name:'Agente migrado'+(source==='default'?'':' · '+source.slice(0,25)),provider:PROVIDERS[config.provider]?config.provider:'openai',model:config.model??'',instructions,training,attachmentIds:config.attachmentIds??[],enabled:Boolean(config.enabled),isDefault:config.enabled?!listAgents().some(item=>item.isDefault&&item.enabled):!listAgents().some(item=>item.isDefault)});
    db.prepare('INSERT INTO migrations VALUES(?,?)').run(source,agent.id);return agent;
  }
  async function handleRoute({path,method,request,response,readJson,json,ownerId='internal'}){
    if(!path.startsWith('/api/ai/'))return false;
    try{
      let result,status=200;
      if(path==='/api/ai/providers'&&method==='GET')result=Object.keys(PROVIDERS).map(provider);
      else if(path==='/api/ai/agents'&&method==='GET')result=listAgents();
      else if(path==='/api/ai/agents'&&method==='POST'){result=createAgent(await readJson(request,128*1024));status=201;}
      else{
        const providerMatch=path.match(/^\/api\/ai\/providers\/(openai|claude|gemini)(\/test)?$/);
        const agentMatch=path.match(/^\/api\/ai\/agents\/([a-f0-9-]{36})(?:\/(knowledge|test|duplicate)(?:\/([a-f0-9-]{36}))?)?$/);
        if(providerMatch){const id=providerMatch[1];if(providerMatch[2]&&method==='POST'){const data=await readJson(request);result=await testProvider(id,data.model);}else if(!providerMatch[2]&&method==='PUT'){const data=await readJson(request);result=await saveCredential(id,data.token,data.model);}else if(!providerMatch[2]&&method==='DELETE')result=removeCredential(id);else fail(405,'Método não permitido.');}
        else if(agentMatch){const[,id,action,fileId]=agentMatch;if(!action){if(method==='GET')result=getAgent(id);else if(method==='PATCH'||method==='PUT')result=updateAgent(id,await readJson(request,128*1024));else if(method==='DELETE')result=deleteAgent(id);else fail(405,'Método não permitido.');}else if(action==='knowledge'){if(method==='GET'&&!fileId)result=listKnowledge(id);else if(method==='POST'&&!fileId){result=await addKnowledge(id,await readJson(request,12*1024*1024));status=201;}else if(method==='DELETE'&&fileId)result=removeKnowledge(id,fileId);else fail(405,'Método não permitido.');}else if(action==='test'&&method==='POST'){const data=await readJson(request);result=await testAgent(id,data.message,undefined,{ownerId,sessionId:data.sessionId,eventId:data.eventId});}else if(action==='test'&&method==='GET'){result={testSession:testConversation(id,new URL(request.url,'http://localhost').searchParams.get('sessionId'),ownerId)};}else if(action==='test'&&method==='DELETE'){result={testSession:closeTestConversation(id,new URL(request.url,'http://localhost').searchParams.get('sessionId'),ownerId)};}else if(action==='duplicate'&&method==='POST'){result=duplicateAgent(id);status=201;}else fail(405,'Método não permitido.');}
        else fail(404,'Recurso de IA não encontrado.');
      }
      json(response,status,result);
    }catch(error){const clientError=error instanceof AiPlatformError || (Number.isInteger(error.status)&&error.status>=400&&error.status<500);json(response,clientError?error.status:500,{error:clientError?error.message:'Não foi possível concluir a operação de IA.',code:error instanceof AiPlatformError||error.code==='AI_TURN_STALE'||String(error.code||'').startsWith('AI_ACTION_')?error.code:'ai_internal'});}
    return true;
  }
  return {providers:()=>Object.keys(PROVIDERS).map(provider),provider,key,saveCredential,testProvider,removeCredential,listAgents,createAgent,getAgent,updateAgent,deleteAgent,duplicateAgent,defaultAgent,listKnowledge,addKnowledge,removeKnowledge,knowledgeFor,respond,testAgent,testConversation,closeTestConversation,migrateLegacy,handleRoute,close:()=>db.close()};
}
