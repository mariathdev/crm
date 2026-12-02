import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import { passwordHash } from '../src/auth/index.js';
import { readAuthCookie } from '../src/auth/session.js';
import { allPermissions } from '../src/auth/permissions.js';
import { createDemoAuthIdentity } from '../src/db/demo/auth-identity.js';
import { createInboxMediaRefs, readLegacyMediaReservationIds } from '../src/db/inbox/media-refs.js';
import { createInboxScheduleHistory } from '../src/db/inbox/schedule-history.js';
import { createPipelineCatalogRepository } from '../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../src/db/core/postgres.js';
import { acquireRuntimeWriterLock } from '../src/db/core/runtime-writer-lock.js';

const directory = '/var/lib/follow-leadz';
const ownerEmail = 'demonstracao@crm.example.test';
const keyId = 'local-postgres-preview-v1';
const password = process.env.CRM_PREVIEW_APP_PASSWORD;
const externalPort = Number(process.env.CRM_PREVIEW_PORT ?? 4211);
if (!/^[a-f0-9]{64}$/.test(password ?? '') || !Number.isInteger(externalPort) || externalPort < 1024 || externalPort > 65535) {
  throw new Error('A configuração da prévia deve ser criada pelo iniciador.');
}
const database = 'crm_preview', host = 'postgres-preview', backendPort = 4184;
const backendHost = `127.0.0.1:${backendPort}`, localHost = `127.0.0.1:${externalPort}`;
const env = { PATH:process.env.PATH, DATA_DIR:directory, CRM_OWNER_EMAIL:ownerEmail, PORT:String(backendPort),
  CRM_REQUIRE_POSTGRES:'1', CRM_DEMO_POSTGRES:'1', CRM_DEMO_INVITATION_CAPTURE:'1', WHATSAPP_ENABLED:'0' };
const login = join(directory, 'preview-login.txt');
const writerConfig = join(directory, 'postgres-demo-writer.json');
const seedStateFile = join(directory, 'preview-seed-pending.json');
const objectDirectory = join(directory, 'objects');
const objectReady = join(directory, 'preview-object-volume.txt');
const workspaceId = 'default';
const replyCount = 51;
const seedContacts = ['Empresa Aurora', 'Estúdio Maré', 'Oficina do Horizonte'];
const backendOrigin = 'http://' + backendHost;
mkdirSync(directory, { recursive:true, mode:0o700 });
const dataVolume = lstatSync(directory);
if (!dataVolume.isDirectory() || dataVolume.uid !== process.getuid() || (dataVolume.mode & 0o022)) {
  throw new Error('O volume da prévia deve pertencer ao processo e ter escrita restrita.');
}
mkdirSync(objectDirectory, { recursive:true, mode:0o700 });
const objects = lstatSync(objectDirectory);
if (!objects.isDirectory() || objects.uid !== process.getuid() || (objects.mode & 0o077)) {
  throw new Error('O volume de anexos da prévia deve ser um diretório privado.');
}

function verifyLocalState(path) {
  const file = lstatSync(path);
  if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077) || file.nlink !== 1) {
    throw new Error('O volume da prévia deve conter arquivos privados do usuário da aplicação.');
  }
}

function readPrivateJson(path, message) {
  verifyLocalState(path);
  const source = readFileSync(path, 'utf8');
  try { return JSON.parse(source); }
  catch { throw new Error(message); }
}

// The startup lock also covers atomic replacement of files prepared by an interrupted launch.
function publishPrivateFile(path, data) {
  const temporary = path + '.part';
  if (existsSync(temporary)) {
    verifyLocalState(temporary);
    unlinkSync(temporary);
  }
  writeFileSync(temporary, data, { mode: 0o600, flag: 'wx', flush: true });
  renameSync(temporary, path);
}

async function prepareExistingPreview() {
  verifyLocalState(login);
  const config = readPrivateJson(writerConfig, 'A configuração privada do banco da prévia é inválida.');
  if (config.objectDirectory !== undefined && config.objectDirectory !== objectDirectory) {
    throw new Error('A prévia foi configurada com outro volume de anexos.');
  }
  if (existsSync(objectReady)) verifyLocalState(objectReady);
  if (config.objectDirectory === undefined || !existsSync(objectReady)) {
    const pool = previewPool();
    try { await reconcileMedia(pool, previewKeyProvider(config.secret), join(directory, 'inbox.sqlite.source')); }
    finally { await pool.end(); }
    if (config.objectDirectory === undefined) {
      publishPrivateFile(writerConfig, JSON.stringify({ ...config, objectDirectory }));
    }
    if (!existsSync(objectReady)) publishPrivateFile(objectReady, 'Inventário de mídia conciliado.\n');
  }
  if (existsSync(seedStateFile)) {
    const completed = readSeedState();
    if (readFileSync(login, 'utf8') !== loginContents(completed.ownerPassword)) {
      throw new Error('A conclusão da carga sintética diverge do acesso registrado.');
    }
    unlinkSync(seedStateFile);
  }
}

function previewPool() {
  return new pg.Pool({ host,database,user:'crm_runtime',password,connectionTimeoutMillis:5000 });
}

function previewKeyProvider(secret) {
  const key = ({workspaceId,purpose}) => createHmac('sha256',Buffer.from(secret,'base64url')).update(workspaceId+'/'+purpose).digest();
  return { getActiveKey:scope=>({id:keyId,key:key(scope)}),getKey:scope=>scope.keyId===keyId?key(scope):undefined };
}

async function reconcileMedia(pool, keyProvider, source) {
  const media = createInboxMediaRefs({pool,keyProvider});
  const file = lstatSync(source);
  if (!file.isFile() || file.uid !== process.getuid() || file.nlink !== 1) throw new Error('O arquivo de origem sintética mudou.');
  await media.importLegacyReservations('default', readLegacyMediaReservationIds(source));
  await media.assertIndexed('default');
}

function readSeedState() {
  if (!existsSync(seedStateFile)) {
    const paths = ['preview-initializing.txt', 'auth.sqlite', 'inbox.sqlite', 'auth.sqlite.source', 'inbox.sqlite.source'];
    if (existsSync(writerConfig) || paths.some(name => existsSync(join(directory, name)))) {
      throw new Error('A prévia tem uma inicialização anterior ou dados legados. Os volumes foram preservados.');
    }
    const value = { version: 1, createdAt: Date.now(), ownerPassword: randomBytes(24).toString('base64url'),
      salt: randomBytes(16).toString('hex'), secret: randomBytes(32).toString('base64url'),
      replies: Array.from({ length: replyCount }, () => randomUUID()) };
    publishPrivateFile(seedStateFile, JSON.stringify(value));
  }
  const value = readPrivateJson(seedStateFile, 'A configuração privada da carga sintética é inválida.');
  const matches = (input, pattern) => typeof input === 'string' && pattern.test(input);
  if (value?.version !== 1 || !Number.isSafeInteger(value.createdAt) || value.createdAt < 1 || value.createdAt > 8640000000000000
    || !matches(value.ownerPassword, /^[A-Za-z0-9_-]{32}$/) || !matches(value.salt, /^[a-f0-9]{32}$/)
    || !matches(value.secret, /^[A-Za-z0-9_-]{43}$/)
    || !Array.isArray(value.replies) || value.replies.length !== replyCount || new Set(value.replies).size !== replyCount
    || value.replies.some(id => !matches(id, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/))) {
    throw new Error('A inicialização sintética tem uma configuração inválida.');
  }
  return value;
}

async function provisionDatabase({ createdAt, ownerPassword, salt, secret }) {
  const config = { host, port: 5432, database, password, secret, keyId, objectDirectory };
  const haveConfig = existsSync(writerConfig);
  const haveObjects = existsSync(objectReady);
  if (haveConfig && !isDeepStrictEqual(readPrivateJson(writerConfig, 'A configuração privada do banco da prévia é inválida.'), config)) {
    throw new Error('A configuração do banco da carga sintética mudou.');
  }
  if (haveObjects) verifyLocalState(objectReady);
  const timestamp = new Date(createdAt).toISOString();
  const pool = previewPool();
  const keyProvider = previewKeyProvider(secret);
  try {
    const identity = createDemoAuthIdentity({ pool, writePool: pool, keyProvider, directory, ownerEmail });
    await identity.importSnapshot({
      workspaces: [{ id: workspaceId, name: 'Minha empresa', createdAt }],
      users: [{ id: 'owner', email: ownerEmail, name: 'Administrador', salt, passwordHash: passwordHash(ownerPassword, salt),
        globalRole: 'owner', active: true }],
      memberships: [{ workspaceId, userId: 'owner', name: 'Administrador', role: 'admin', jobRole: 'administrador',
        permissions: allPermissions, permissionRevision: 1, createdAt, active: true, protectedOwner: true }]
    });
    const catalogs = createPipelineCatalogRepository({pool,keyProvider});
    const plan = createHash('sha256').update('follow-leadz-local-postgres-preview/catalog-v2').digest('hex');
    await catalogs.applyCatalogImport(workspaceId,plan,{
      pipelines:[
        {id:'default',name:'Funil comercial',description:'Dados fictícios para validação local',
          color:'#2463F4',createdAt:timestamp,updatedAt:timestamp,active:true,isDefault:true},
        {id:'pos-venda',name:'Pós-venda',description:'Acompanhamento sintético',
          color:'#193CC5',createdAt:timestamp,updatedAt:timestamp,active:true,isDefault:false}
      ],
      stages:[
        {id:'novo',pipelineId:'default',name:'Nova oportunidade',position:0,outcome:null},
        {id:'qualificacao',pipelineId:'default',name:'Em qualificação',position:1,outcome:null},
        {id:'proposta',pipelineId:'default',name:'Proposta',position:2,outcome:null},
        {id:'ganho',pipelineId:'default',name:'Ganho',position:3,outcome:'won'},
        {id:'pos-venda-inicio',pipelineId:'pos-venda',name:'Em acompanhamento',position:0,outcome:null},
        {id:'pos-venda-concluido',pipelineId:'pos-venda',name:'Concluído',position:1,outcome:'won'}
      ]
    });
    const media = createInboxMediaRefs({ pool, keyProvider });
    const schedules = createInboxScheduleHistory({ pool, keyProvider });
    await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await media.prepareForNewContact(tx, workspaceId, true);
      await schedules.prepareForNewContact(tx, workspaceId, true);
    });
  } finally { await pool.end(); }

  if (!haveConfig) publishPrivateFile(writerConfig, JSON.stringify(config));
  if (!haveObjects) publishPrivateFile(objectReady, 'Inventário de mídia conciliado.\n');
}

function loginContents(ownerPassword) {
  return ['Prévia sintética PostgreSQL', 'http://' + localHost + '/login', ownerEmail, ownerPassword, ''].join('\n');
}

async function seedThroughRoutes({ ownerPassword, replies }) {
  const deadline = Date.now() + 30000;
  let ready;
  do {
    ready = await fetch(backendOrigin + '/health/postgres', { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (ready?.status === 204) break;
    await delay(150);
  } while (Date.now() < deadline);
  if (ready?.status !== 204) throw new Error('O PostgreSQL não ficou pronto para carregar a demonstração.');

  async function api(path, { method = 'GET', data, cookie, commandId, status = 200 } = {}) {
    const response = await fetch(backendOrigin + '/api' + path, { method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Origin: backendOrigin, ...(cookie && { Cookie: cookie }), ...(commandId && { 'Idempotency-Key': commandId }),
        ...(data && { 'Content-Type': 'application/json' }) }, ...(data && { body: JSON.stringify(data) }) });
    if (response.status !== status) {
      await response.body?.cancel();
      throw new Error('Falha na carga sintética de ' + path + ' (HTTP ' + response.status + ').');
    }
    return response;
  }

  const authenticated = await api('/auth/login', { method: 'POST', data: { email: ownerEmail, password: ownerPassword } });
  const cookie = authenticated.headers.getSetCookie().map(value => value.split(';', 1)[0]).join('; ');
  await authenticated.body?.cancel();
  if (!readAuthCookie({ headers: { cookie } })) throw new Error('A carga sintética não obteve uma sessão PostgreSQL.');
  try {
    const { leads } = await (await api('/board', { cookie })).json();
    for (const [index, name] of seedContacts.entries()) {
      const address = 'contato-demo-' + (index + 1);
      if (leads.some(lead => lead.channel === 'demo' && lead.address === address)) continue;
      const added = await api('/demo/inbound', { method: 'POST', cookie, status: 201,
        data: { name, address, body: 'Olá! Gostaria de saber mais sobre o atendimento comercial.' } });
      await added.body?.cancel();
    }
    for (const [index, commandId] of replies.entries()) {
      const number = index + 1;
      const data = number === replyCount
        ? { title: 'Documento sintético da biblioteca', body: 'Material sintético para demonstração.',
          upload: { mode: 'document', name: 'Modelo de documento.csv', mime: 'text/csv', data: Buffer.from('id;nome\n1;sintetico\n').toString('base64') } }
        : { title: 'Modelo sintético ' + String(number).padStart(2, '0'), body: 'Resposta sintética do PostgreSQL número ' + number + '.' };
      const stored = await api('/quick-replies', { method: 'POST', cookie, commandId, status: 201, data });
      await stored.body?.cancel();
    }
  } finally {
    const ended = await api('/auth/logout', { method: 'POST', cookie });
    await ended.body?.cancel();
  }
  publishPrivateFile(login, loginContents(ownerPassword));
  unlinkSync(seedStateFile);
}

const releaseStartup = acquireRuntimeWriterLock(join(directory, '.preview-bootstrap'));
let child;
try {
  let pendingSeed;
  if (existsSync(login)) await prepareExistingPreview();
  else {
    pendingSeed = readSeedState();
    await provisionDatabase(pendingSeed);
  }
  child = spawn(process.execPath, ['src/server.js'], { env, stdio: ['ignore', 'inherit', 'inherit'] });
  child.once('exit', code => process.exit(code ?? 1));
  if (pendingSeed) await seedThroughRoutes(pendingSeed);
} finally { releaseStartup(); }
const proxy=createServer((incoming,outgoing)=>{
  const hosts=incoming.headersDistinct.host??[],origins=incoming.headersDistinct.origin??[];
  if (hosts.length!==1 || hosts[0]!==localHost || origins.length>1 || (origins.length===1 && origins[0]!=='http://'+localHost)) {
    outgoing.writeHead(403);
    return outgoing.end();
  }
  const headers={...incoming.headers,host:backendHost};
  if (headers.origin) headers.origin='http://'+backendHost;
  const upstream=request({hostname:'127.0.0.1',port:backendPort,path:incoming.url,method:incoming.method,headers},reply=>{
    outgoing.writeHead(reply.statusCode,reply.headers);
    reply.pipe(outgoing);
  });
  upstream.once('error',()=>{
    if(!outgoing.headersSent)outgoing.writeHead(503);
    outgoing.end();
  });
  outgoing.once('close',()=>upstream.destroy());
  incoming.pipe(upstream);
});
proxy.listen(4185,'0.0.0.0');

process.once('SIGTERM',()=>{proxy.close();child.kill('SIGTERM');});
