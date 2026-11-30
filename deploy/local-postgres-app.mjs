import { spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import pg from 'pg';
import { createAuth } from '../auth.js';
import { openCrm } from '../crm.js';
import { createContactMessageRepository } from '../storage/contact-messages.js';
import { createInboxMediaRefs, readLegacyMediaReservationIds } from '../storage/inbox-media-refs.js';
import { createPipelineCatalogRepository } from '../storage/pipeline-catalog.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { reconcileLegacyIdentity } from '../storage/legacy-identity.js';
import { importLegacyMemberships } from '../storage/import-memberships.js';
import { importLegacySavedReplies } from '../storage/saved-reply-archives.js';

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
  CRM_REQUIRE_POSTGRES:'1', CRM_DEMO_POSTGRES:'1', WHATSAPP_ENABLED:'0' };
const login = join(directory, 'preview-login.txt');
const writerConfig = join(directory, 'postgres-demo-writer.json');
const initializing = join(directory, 'preview-initializing.txt');
const objectDirectory = join(directory, 'objects');
const objectReady = join(directory, 'preview-object-volume.txt');
mkdirSync(directory, { recursive:true, mode:0o700 });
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

if (existsSync(login)) {
  verifyLocalState(login);
  verifyLocalState(writerConfig);
  const config = JSON.parse(readFileSync(writerConfig, 'utf8'));
  if (config.objectDirectory !== undefined && config.objectDirectory !== objectDirectory) {
    throw new Error('A prévia foi configurada com outro volume de anexos.');
  }
  if (existsSync(objectReady)) verifyLocalState(objectReady);
  if (config.objectDirectory === undefined || !existsSync(objectReady)) {
    const pool = previewPool();
    try { await reconcileMedia(pool, previewKeyProvider(config.secret), join(directory, 'inbox.sqlite.source')); }
    finally { await pool.end(); }
    if (config.objectDirectory === undefined) {
      const pending = join(directory, 'writer-config-' + randomUUID() + '.tmp');
      writeFileSync(pending, JSON.stringify({ ...config, objectDirectory }), { mode:0o600, flag:'wx' });
      renameSync(pending, writerConfig);
    }
    if (!existsSync(objectReady)) writeFileSync(objectReady, 'Inventário de mídia conciliado.\n', {mode:0o600,flag:'wx'});
  }
} else {
  if (existsSync(initializing) || existsSync(writerConfig)) {
    throw new Error('A inicialização anterior da prévia ficou incompleta. Os volumes foram preservados.');
  }
  await seed();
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

async function seed() {
  writeFileSync(initializing,'Preparando a prévia sintética.\n',{mode:0o600,flag:'wx'});
  const ownerPassword = randomBytes(24).toString('base64url');
  const secret = randomBytes(32).toString('base64url');
  const timestamp = new Date().toISOString();
  const contacts = [];
  const auth = createAuth({ directory, ownerEmail, port:backendPort });
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    await auth.setup({ token,email:ownerEmail,password:ownerPassword }, { headers:{}, socket:{ remoteAddress:'127.0.0.1' } });
  } finally { auth.close(); }

  const inbox = join(directory, 'inbox.sqlite');
  const legacy = openCrm(inbox, { externalAutomations:true });
  try {
    for (const [index,name] of ['Empresa Aurora','Estúdio Maré','Oficina do Horizonte'].entries()) {
      const lead = legacy.captureLead({ name,channel:'demo',address:'contato-demo-'+(index+1) });
      contacts.push({ id:lead.id,channel:lead.channel,name:lead.name,address:lead.address,email:lead.email });
    }
    for (let index=1;index<=50;index++) {
      legacy.addQuickReply('Modelo sintético '+String(index).padStart(2,'0'),'Resposta sintética do PostgreSQL número '+index+'.');
    }
    legacy.addQuickReply('Documento sintético da biblioteca','Material preservado após a migração.',{
      bytes:Buffer.from('id;nome\n1;sintetico\n'),name:'Modelo de documento.csv',kind:'document',mime:'text/csv'
    });
  } finally { legacy.close(); }

  const pool = previewPool();
  const keyProvider = previewKeyProvider(secret);
  try {
    const inboxRepository = createContactMessageRepository({pool,keyProvider});
    for (const contact of contacts) {
      await inboxRepository.createContactWithMessage('default',{contact,message:{ id:contact.id,direction:'in',
        body:'Olá! Gostaria de saber mais sobre o atendimento comercial.',externalId:randomUUID(),createdAt:timestamp }});
    }
    const catalogs = createPipelineCatalogRepository({pool,keyProvider});
    const plan = createHash('sha256').update('follow-leadz-local-postgres-preview/catalog-v2').digest('hex');
    await catalogs.applyCatalogImport('default',plan,{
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
    const inventory = await inventoryLegacyCopy(directory);
    await importLegacyMemberships(pool,await reconcileLegacyIdentity(directory,inventory),'default');
    const replies = await importLegacySavedReplies({pool,keyProvider},directory,inventory,'default');
    if (replies.archived!==51 || replies.pending.length) throw new Error('A biblioteca sintética não foi carregada.');
    await reconcileMedia(pool, keyProvider, inbox);
  } finally { await pool.end(); }

  writeFileSync(writerConfig,JSON.stringify({host,port:5432,database,password,secret,keyId,objectDirectory}),
    {mode:0o600,flag:'wx'});
  for (const operation of ['--import-demo-auth-identity','--import-demo-inbox-authority','--import-demo-schedules']) {
    const result=spawnSync(process.execPath,['server.js',operation],{env,stdio:['ignore','ignore','inherit']});
    if (result.status!==0) throw new Error('Falha ao preparar a prévia em '+operation+'.');
  }
  renameSync(join(directory,'auth.sqlite'),join(directory,'auth.sqlite.source'));
  renameSync(inbox,inbox+'.source');
  writeFileSync(objectReady, 'Inventário de mídia conciliado.\n', {mode:0o600,flag:'wx'});
  writeFileSync(initializing, ['Prévia sintética PostgreSQL','http://'+localHost+'/login',ownerEmail,ownerPassword,''].join('\n'),
    {mode:0o600});
  renameSync(initializing,login);
}

const child=spawn(process.execPath,['server.js'],{env,stdio:['ignore','inherit','inherit']});
child.once('exit',code=>process.exit(code??1));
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
