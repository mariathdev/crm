import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [command = 'up', option, ...extra] = process.argv.slice(2);
if (!['up','down','status','restart-app'].includes(command)) throw new Error('Use up, down, status ou restart-app.');
const openBrowser = option === '--open' && command === 'up' && process.platform === 'win32';
if (extra.length || (option !== undefined && !openBrowser)) throw new Error('Use --open somente com up no Windows.');
const port = Number(process.env.CRM_PREVIEW_PORT ?? 4211);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Informe uma porta de prévia válida.');

function localDockerEndpoint() {
  const configured = process.env.DOCKER_CONTEXT ? null : process.env.DOCKER_HOST;
  const inspected = configured ? null : spawnSync('docker', [
    'context', 'inspect', '--format', '{{ (index .Endpoints "docker").Host }}'
  ], { encoding:'utf8', stdio:['ignore','pipe','inherit'] });
  const endpoint = configured ?? inspected?.stdout?.trim();
  if ((inspected && inspected.status !== 0) ||
      !(process.platform === 'win32' ? /^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/i : /^unix:\/\/\/[\w./-]+$/).test(endpoint ?? '')) {
    throw new Error('Selecione um contexto Docker com socket local para iniciar a prévia.');
  }
  return endpoint;
}

const endpoint = localDockerEndpoint();
const localState=process.env.LOCALAPPDATA??process.env.XDG_STATE_HOME??join(homedir(),'.local','state');
const directory=join(localState,'FollowLeadz','ComposePostgreSQLPreview',String(port));
const configuration=join(directory,'config.json');
const login=join(directory,'login.txt');
const compose=fileURLToPath(new URL('./local-postgres.compose.yaml',import.meta.url));

if (command!=='up'&&!existsSync(configuration)) process.exit(0);
mkdirSync(directory,{recursive:true,mode:0o700});
const state = lstatSync(directory);
if (!state.isDirectory() || (process.platform !== 'win32' && (state.uid !== process.getuid() || (state.mode & 0o077)))) {
  throw new Error('O diretório de estado da prévia deve ser privado.');
}
if (!existsSync(configuration)) {
  writeFileSync(configuration,JSON.stringify({port,admin:randomBytes(32).toString('hex'),app:randomBytes(32).toString('hex')}),
    {mode:0o600,flag:'wx'});
}
const entry=lstatSync(configuration);
if (!entry.isFile()||entry.nlink!==1||(process.platform!=='win32'&&(entry.uid!==process.getuid()||(entry.mode&0o077)))) {
  throw new Error('A configuração da prévia precisa ser um arquivo privado.');
}
const settings=JSON.parse(readFileSync(configuration,'utf8'));
if (![settings.admin,settings.app].every(value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value))
  || settings.port!==port) {
  throw new Error('A configuração local da prévia é inválida.');
}
const env={...process.env,CRM_PREVIEW_POSTGRES_PASSWORD:settings.admin,CRM_PREVIEW_APP_PASSWORD:settings.app,
  CRM_PREVIEW_PORT:String(settings.port)};
delete env.DOCKER_CONTEXT;
delete env.DOCKER_HOST;
delete env.DOCKER_TLS_VERIFY;
delete env.DOCKER_CERT_PATH;

function docker(args, capture=false) {
  const result=spawnSync('docker',['--host',endpoint,'compose','--project-name',`follow-leadz-local-postgres-${port}`,'--file',compose,...args],{
    env,encoding:'utf8',stdio:capture?['ignore','pipe','inherit']:'inherit'
  });
  if (result.error||result.status!==0) throw new Error('A operação do Docker Compose falhou.',{cause:result.error});
  return result.stdout;
}

if (command==='down') docker(['down']);
else if (command==='status') docker(['ps']);
else {
  if (command==='restart-app') docker(['stop','app']);
  docker(['up','-d','--build','--wait','--wait-timeout','150']);
  const credentials=docker(['exec','-T','app','cat','/var/lib/follow-leadz/preview-login.txt'],true);
  const lines=credentials?.trimEnd().split(/\r?\n/)??[];
  const address=`http://127.0.0.1:${settings.port}/login`;
  if (lines.length!==4||lines[1]!==address||!lines[2].endsWith('.test')||!/^[A-Za-z0-9_-]{32}$/.test(lines[3])) {
    throw new Error('A prévia não produziu um acesso sintético válido.');
  }
  const readiness=await fetch(`http://127.0.0.1:${settings.port}/health/postgres`,{signal:AbortSignal.timeout(5000),redirect:'error'});
  if(readiness.status!==204)throw new Error('A publicação local não alcançou o PostgreSQL.');
  const temporary=join(directory,`login-${randomUUID()}.tmp`);
  writeFileSync(temporary,credentials,{mode:0o600,flag:'wx'});
  renameSync(temporary,login);
  console.log(address);
  console.log('Acesso sintético em '+login);
  if (openBrowser) {
    const explorer = join(process.env.SystemRoot ?? 'C:\\Windows', 'explorer.exe');
    const browser = spawn(explorer,[address],{detached:true,stdio:'ignore',windowsHide:true});
    browser.once('error', () => console.error('Abra o endereço informado no navegador.'));
    browser.unref();
  }
}
