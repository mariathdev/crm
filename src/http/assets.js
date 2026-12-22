// Arquivos de web/ servidos por URL. As URLs são públicas e não devem mudar.
export const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/login': ['login.html', 'text/html; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/auth-webauthn.js': ['auth-webauthn.js', 'text/javascript; charset=utf-8'],
  '/login.css': ['login.css', 'text/css; charset=utf-8'],
  '/accounts.js': ['accounts.js', 'text/javascript; charset=utf-8'],
  '/accounts.css': ['accounts.css', 'text/css; charset=utf-8'],
  '/dashboard.js': ['dashboard.js', 'text/javascript; charset=utf-8'],
  '/dashboard-distributions.js':['dashboard-distributions.js','text/javascript; charset=utf-8'],
  '/dashboard.css': ['dashboard.css', 'text/css; charset=utf-8'],
  '/pipelines.js':['pipelines.js','text/javascript; charset=utf-8'],
  '/pipelines.css':['pipelines.css','text/css; charset=utf-8'],
  '/email.js':['email.js','text/javascript; charset=utf-8'],
  '/email.css':['email.css','text/css; charset=utf-8'],
  '/operations.js':['operations.js','text/javascript; charset=utf-8'],
  '/operations.css':['operations.css','text/css; charset=utf-8'],
  '/ads-conversions.js':['ads-conversions.js','text/javascript; charset=utf-8'],
  '/ads-conversions.css':['ads-conversions.css','text/css; charset=utf-8'],
  '/integration-connect.js':['integration-connect.js','text/javascript; charset=utf-8'],
  '/integration-connect.css':['integration-connect.css','text/css; charset=utf-8'],
  '/calendar-ai-actions.js':['calendar-ai-actions.js','text/javascript; charset=utf-8'],
  '/calendar-ai-actions.css':['calendar-ai-actions.css','text/css; charset=utf-8'],
  '/oauth-complete':['oauth-complete.html','text/html; charset=utf-8'],
  '/oauth-complete.js':['oauth-complete.js','text/javascript; charset=utf-8'],
  '/oauth-complete.css':['oauth-complete.css','text/css; charset=utf-8'],
  '/brand-system.css':['bundle:brand-system.css','text/css; charset=utf-8'],
  '/meeting-capture.js':['meeting-capture.js','text/javascript; charset=utf-8'],
  '/meeting-capture.css':['meeting-capture.css','text/css; charset=utf-8'],
  '/session.js': ['session.js', 'text/javascript; charset=utf-8'],
  '/access.js': ['access.js', 'text/javascript; charset=utf-8'],
  '/access.css': ['access.css', 'text/css; charset=utf-8'],
  '/team.js': ['team.js', 'text/javascript; charset=utf-8'],
  '/team.css': ['team.css', 'text/css; charset=utf-8'],
  '/invite.js': ['invite.js', 'text/javascript; charset=utf-8'],
  '/invite.css': ['invite.css', 'text/css; charset=utf-8'],
  '/contact-tools.js':['contact-tools.js','text/javascript; charset=utf-8'],
  '/csv.js':['csv.js','text/javascript; charset=utf-8'],
  '/agents.js': ['agents.js', 'text/javascript; charset=utf-8'],
  '/agents.css': ['agents.css', 'text/css; charset=utf-8'],
  '/workflows.js': ['workflows.js', 'text/javascript; charset=utf-8'],
  '/workflow-local-plan.js': ['workflow-local-plan.js', 'text/javascript; charset=utf-8'],
  '/workflow-graph.js': ['workflow-graph.js', 'text/javascript; charset=utf-8'],
  '/workflows.css': ['workflows.css', 'text/css; charset=utf-8'],
  '/brand/crm-logo.svg': ['brand/crm-logo.svg', 'image/svg+xml'],
  '/brand/conversa-grande.webp': ['brand/conversa-grande.webp', 'image/webp'],
  '/brand/conversa-compacta.webp': ['brand/conversa-compacta.webp', 'image/webp'],
  '/brand/login-simbolo.svg': ['brand/login-simbolo.svg', 'image/svg+xml'],
  '/brand/noto-sans-latin-variable.woff2': ['brand/noto-sans-latin-variable.woff2', 'font/woff2'],
  '/brand/crm-logo-dark.svg': ['brand/crm-logo-dark.svg', 'image/svg+xml'],
  '/brand/crm-mark.svg': ['brand/crm-mark.svg', 'image/svg+xml'],
  '/brand/crm-favicon.ico':['brand/crm-favicon.ico','image/x-icon'],
  '/brand/crm-icon-180.png':['brand/crm-icon-180.png','image/png'],
  '/brand/crm-icon-192.png':['brand/crm-icon-192.png','image/png'],
  '/brand/favicon-16x16.png':['brand/favicon-16x16.png','image/png'],
  '/brand/favicon-32x32.png':['brand/favicon-32x32.png','image/png'],
  '/brand/favicon-48x48.png':['brand/favicon-48x48.png','image/png'],
  '/brand/apple-touch-icon.png':['brand/apple-touch-icon.png','image/png'],
  '/brand/icon-192.png':['brand/icon-192.png','image/png'],
  '/brand/icon-512.png':['brand/icon-512.png','image/png'],
  '/brand/icon-maskable-192.png':['brand/icon-maskable-192.png','image/png'],
  '/brand/icon-maskable-512.png':['brand/icon-maskable-512.png','image/png'],
  '/brand/manifest.webmanifest':['brand/manifest.webmanifest','application/manifest+json; charset=utf-8'],
  '/brand/noto-sans-regular.woff2':['brand/noto-sans-regular.woff2','font/woff2'],
  '/brand/noto-sans-bold.woff2':['brand/noto-sans-bold.woff2','font/woff2'],
  '/brand/noto-sans-regular.woff':['brand/noto-sans-regular.woff','font/woff'],
  '/brand/noto-sans-bold.woff':['brand/noto-sans-bold.woff','font/woff'],
  '/automations.js': ['automations.js', 'text/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app-support.js': ['app-support.js', 'text/javascript; charset=utf-8'],
  '/app-state.js': ['app-state.js', 'text/javascript; charset=utf-8'],
  '/app-dom.js': ['app-dom.js', 'text/javascript; charset=utf-8'],
  '/app-channel.js': ['app-channel.js', 'text/javascript; charset=utf-8'],
  '/app-saved.js': ['app-saved.js', 'text/javascript; charset=utf-8'],
  '/app-attachments.js': ['app-attachments.js', 'text/javascript; charset=utf-8'],
  '/app-flows.js': ['app-flows.js', 'text/javascript; charset=utf-8'],
  '/app-schedules.js': ['app-schedules.js', 'text/javascript; charset=utf-8'],
  '/app-lead-context.js': ['app-lead-context.js', 'text/javascript; charset=utf-8'],
  '/app-board.js': ['app-board.js', 'text/javascript; charset=utf-8'],
  '/app-chat.js': ['app-chat.js', 'text/javascript; charset=utf-8'],
  '/app-composer.js': ['app-composer.js', 'text/javascript; charset=utf-8'],
  '/app-send.js': ['app-send.js', 'text/javascript; charset=utf-8'],
  '/app-view.js': ['app-view.js', 'text/javascript; charset=utf-8'],
  '/lazy.js': ['lazy.js', 'text/javascript; charset=utf-8'],
  '/design.js': ['design.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/brand/poppins-regular.woff2': ['brand/poppins-regular.woff2', 'font/woff2'],
  '/brand/poppins-semibold.woff2': ['brand/poppins-semibold.woff2', 'font/woff2'],
  '/automations.css': ['automations.css', 'text/css; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.css': ['bundle:app.css', 'text/css; charset=utf-8']
};

// Pacotes: um único arquivo no lugar de várias folhas, na mesma ordem do HTML original, para preservar a cascata.
// Cada folha continua disponível na sua própria URL.
export const bundles = {
  // Só o que a primeira tela precisa. As folhas das telas grandes (dashboard, e-mail, agentes, workflows, anúncios e
  // integrações) ficam fora e chegam com o módulo de cada tela (web/lazy.js), antes de brand-system.css.
  // Os valores do padrão Follow Leadz (tokens.css) viajam dentro de brand-system.css: uma requisição só, sem mudar o HTML.
  'brand-system.css': ['tokens.css', 'brand-system.css'],
  'app.css': ['style.css', 'automations.css', 'accounts.css', 'team.css', 'access.css', 'pipelines.css', 'operations.css', 'meeting-capture.css', 'calendar-ai-actions.css']
};

// Entrega: compressão negociada, validação por ETag e política de cache por tipo de arquivo.
// Os arquivos são estáticos e não refletem dados de clientes, então comprimir não expõe segredos.
// Arquivos autenticados usam "private, no-cache": o navegador sempre revalida e a sessão é checada
// antes de cada resposta, inclusive depois de sair da conta. Só a marca pública fica em cache por um dia.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { promisify } from 'node:util';

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const root = new URL('../../web/', import.meta.url);
const cache = new Map();
const compressible = type => /^(text\/|image\/svg\+xml|image\/x-icon|application\/manifest\+json)/.test(type);

async function sourceOf(file) {
  const members = file.startsWith('bundle:') ? bundles[file.slice(7)] : [file];
  const stats = await Promise.all(members.map(member => stat(new URL(member, root))));
  return { members, stamp: stats.map(item => `${item.mtimeMs}:${item.size}`).join(',') };
}

async function prepared(file, type) {
  const { members, stamp } = await sourceOf(file);
  const key = `${file}|${stamp}`;
  let entry = cache.get(key);
  if (!entry) {
    entry = (async () => {
      const body = members.length === 1 ? await readFile(new URL(members[0], root)) : Buffer.concat(await Promise.all(members.map(async member => Buffer.concat([await readFile(new URL(member, root)), Buffer.from('\n')]))));
      const variants = { identity: body };
      if (compressible(type) && body.length >= 1024) {
        variants.br = await brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } });
        variants.gzip = await gzipAsync(body, { level: 9 });
      }
      return { variants, etag: '"' + createHash('sha256').update(body).digest('base64url').slice(0, 27) + '"' };
    })();
    for (const stale of cache.keys()) if (stale.startsWith(file + '|')) cache.delete(stale);
    cache.set(key, entry);
    entry.catch(() => cache.delete(key));
  }
  return entry;
}

function chosenEncoding(header, variants) {
  const accepted = new Map(String(header ?? '').split(',').map(part => {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map(item => item.trim()).find(item => item.startsWith('q='));
    return [name, q ? Number(q.slice(2)) : 1];
  }));
  for (const name of ['br', 'gzip']) if (variants[name] && (accepted.get(name) ?? 0) > 0) return name;
  return 'identity';
}

export async function sendAsset(request, response, file, type, { shared = false } = {}) {
  const { variants, etag } = await prepared(file, type);
  const encoding = chosenEncoding(request.headers?.['accept-encoding'], variants);
  const headers = {
    'Content-Type': type,
    'Cache-Control': shared ? 'public, max-age=86400, must-revalidate' : 'private, no-cache',
    ETag: etag,
    Vary: 'Accept-Encoding'
  };
  if (String(request.headers?.['if-none-match'] ?? '').split(',').some(value => value.trim().replace(/^W\//, '') === etag)) {
    response.writeHead(304, headers);
    return response.end();
  }
  const body = variants[encoding];
  if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
  headers['Content-Length'] = body.length;
  response.writeHead(200, headers);
  return response.end(body);
}

// Pré-aquecimento: calcula na partida as variantes comprimidas e o ETag de cada arquivo, para que a primeira
// visita depois de um deploy não pague a compressão (brotli 11 do pacote de CSS levava ~700 ms). Começa pelo que
// a primeira tela pede, usa poucas tarefas em paralelo para não disputar o pool de threads com o login e nunca
// falha o servidor: um arquivo com erro só continua sendo preparado na primeira requisição.
export async function warmAssets({ concurrency = 2 } = {}) {
  const started = performance.now();
  const rank = ([path, [file, type]]) => (file.startsWith('bundle:') ? 0 : /^text\/(css|javascript)/.test(type) ? 1 : compressible(type) ? 2 : 3);
  const queue = Object.entries(assets).sort((a, b) => rank(a) - rank(b));
  let prepared_ = 0;
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try { await prepared(next[1][0], next[1][1]); prepared_++; } catch { /* a primeira requisição tenta de novo */ }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { files: prepared_, total: Object.keys(assets).length, ms: Math.round(performance.now() - started) };
}
