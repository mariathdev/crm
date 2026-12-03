// Entrega dos arquivos de web/: compressão negociada, ETag, 304 e política de cache.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { assets, sendAsset, warmAssets } from '../../src/http/assets.js';

async function fetchAsset(path, headers = {}, options) {
  const [file, type] = assets[path];
  let status; let sent; let body;
  const response = { writeHead: (code, value) => { status = code; sent = value; }, end: chunk => { body = chunk; } };
  await sendAsset({ headers }, response, file, type, options);
  return { status, headers: sent, body };
}

test('todo arquivo mapeado existe e é entregue sem compressão quando o navegador não aceita', async () => {
  for (const [path, [file]] of Object.entries(assets)) {
    const result = await fetchAsset(path);
    assert.equal(result.status, 200, path);
    assert.equal(result.headers['Content-Encoding'], undefined, path);
    if (!file.startsWith('bundle:')) assert.deepEqual(result.body, readFileSync(new URL('../../web/' + file, import.meta.url)), path);
  }
});

test('brotli e gzip entregam exatamente o mesmo conteúdo e menos bytes', async () => {
  const original = readFileSync(new URL('../../web/app.js', import.meta.url));
  const br = await fetchAsset('/app.js', { 'accept-encoding': 'gzip, br' });
  assert.equal(br.headers['Content-Encoding'], 'br');
  assert.deepEqual(brotliDecompressSync(br.body), original);
  assert.ok(br.body.length < original.length / 3);
  assert.equal(br.headers['Content-Length'], br.body.length);
  const gz = await fetchAsset('/app.js', { 'accept-encoding': 'gzip' });
  assert.equal(gz.headers['Content-Encoding'], 'gzip');
  assert.deepEqual(gunzipSync(gz.body), original);
  const refused = await fetchAsset('/app.js', { 'accept-encoding': 'br;q=0, gzip;q=0' });
  assert.equal(refused.headers['Content-Encoding'], undefined);
  assert.equal(br.headers.Vary, 'Accept-Encoding');
});

test('fontes e imagens binárias não são recomprimidas', async () => {
  const font = await fetchAsset('/brand/poppins-regular.woff2', { 'accept-encoding': 'br, gzip' });
  assert.equal(font.headers['Content-Encoding'], undefined);
  const png = await fetchAsset('/brand/crm-icon-192.png', { 'accept-encoding': 'br, gzip' });
  assert.equal(png.headers['Content-Encoding'], undefined);
});

test('ETag válido responde 304 sem corpo, e um ETag antigo recebe o arquivo', async () => {
  const first = await fetchAsset('/style.css', { 'accept-encoding': 'br' });
  const etag = first.headers.ETag;
  assert.match(etag, /^"[A-Za-z0-9_-]{27}"$/);
  const same = await fetchAsset('/style.css', { 'accept-encoding': 'br', 'if-none-match': etag });
  assert.equal(same.status, 304);
  assert.equal(same.body, undefined);
  assert.equal(same.headers.ETag, etag);
  const weak = await fetchAsset('/style.css', { 'if-none-match': 'W/' + etag });
  assert.equal(weak.status, 304);
  const stale = await fetchAsset('/style.css', { 'if-none-match': '"antigo"' });
  assert.equal(stale.status, 200);
});

test('arquivos autenticados sempre revalidam e só a marca pública fica em cache', async () => {
  assert.equal((await fetchAsset('/app.js')).headers['Cache-Control'], 'private, no-cache');
  assert.equal((await fetchAsset('/')).headers['Cache-Control'], 'private, no-cache');
  assert.equal((await fetchAsset('/brand/crm-logo.svg', {}, { shared: true })).headers['Cache-Control'], 'public, max-age=86400, must-revalidate');
});

test('o pacote de CSS é a concatenação, na mesma ordem, das folhas da primeira tela', async () => {
  const { bundles } = await import('../../src/http/assets.js');
  const expected = Buffer.concat(bundles['app.css'].map(name => Buffer.concat([readFileSync(new URL('../../web/' + name, import.meta.url)), Buffer.from('\n')])));
  const bundle = await fetchAsset('/app.css');
  assert.equal(bundle.status, 200);
  assert.equal(bundle.headers['Content-Type'], 'text/css; charset=utf-8');
  assert.deepEqual(bundle.body, expected);
  assert.deepEqual(brotliDecompressSync((await fetchAsset('/app.css', { 'accept-encoding': 'br' })).body), expected);
  for (const name of bundles['app.css']) assert.ok(assets['/' + name], name + ' continua com URL própria');
});

test('o HTML do app carrega o pacote e a marca, e as folhas das telas grandes chegam com o módulo', async () => {
  const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
  const links = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)"[^>]*>/g)].map(match => match[1]);
  assert.deepEqual(links, ['/app.css', '/brand-system.css']);
  // A marca precisa ser a última da cascata: as folhas carregadas depois entram antes dela.
  assert.match(html, /<link rel="stylesheet" href="\/brand-system.css" id="brand-css">/);
  const { bundles } = await import('../../src/http/assets.js');
  const lazy = readFileSync(new URL('../../web/lazy.js', import.meta.url), 'utf8');
  const sheets = [...lazy.slice(lazy.indexOf('const sheets')).matchAll(/'(\/[\w-]+\.css)'/g)].map(match => match[1]);
  assert.equal(sheets.length, 6);
  for (const sheet of sheets) {
    assert.ok(assets[sheet], sheet + ' tem URL');
    assert.ok(!bundles['app.css'].includes(sheet.slice(1)), sheet + ' não pode estar no pacote inicial e no módulo');
  }
  // Nenhuma folha do app se perde: pacote + marca + folhas sob demanda cobrem o conjunto original.
  const original = ['style', 'automations', 'agents', 'accounts', 'dashboard', 'workflows', 'team', 'access', 'pipelines', 'email', 'operations', 'meeting-capture', 'ads-conversions', 'integration-connect', 'calendar-ai-actions', 'brand-system'];
  const covered = new Set([...bundles['app.css'], ...sheets.map(sheet => sheet.slice(1)), 'brand-system.css'].map(name => name.replace(/\.css$/, '')));
  assert.deepEqual([...covered].sort(), [...original].sort());
});

test('o manifesto PWA aponta só para ícones servidos e as páginas o declaram', async () => {
  const manifest = JSON.parse((await fetchAsset('/brand/manifest.webmanifest')).body.toString('utf8'));
  assert.equal(manifest.lang, 'pt-BR');
  assert.equal(manifest.theme_color, '#0C1738');
  assert.ok(manifest.icons.some(icon => icon.purpose === 'maskable'));
  for (const icon of manifest.icons) assert.ok(Object.hasOwn(assets, icon.src), icon.src);
  assert.equal((await fetchAsset('/brand/manifest.webmanifest')).headers['Content-Type'], 'application/manifest+json; charset=utf-8');
  for (const page of ['index', 'login', 'invite']) {
    const html = readFileSync(new URL(`../../web/${page}.html`, import.meta.url), 'utf8');
    assert.match(html, /rel="manifest" href="\/brand\/manifest\.webmanifest"/, page);
    for (const [, href] of html.matchAll(/<link rel="(?:icon|apple-touch-icon)" href="([^"]+)"/g)) assert.ok(Object.hasOwn(assets, href), `${page} ${href}`);
  }
});

test('o pré-aquecimento prepara todos os arquivos e a entrega depois dele é idêntica', async () => {
  const before = await fetchAsset('/app.css', { 'accept-encoding': 'br' });
  const warmed = await warmAssets({ concurrency: 3 });
  assert.equal(warmed.files, Object.keys(assets).length);
  assert.equal(warmed.total, warmed.files);
  const after = await fetchAsset('/app.css', { 'accept-encoding': 'br' });
  assert.equal(after.headers.ETag, before.headers.ETag);
  assert.deepEqual(brotliDecompressSync(after.body), brotliDecompressSync(before.body));
  const again = await warmAssets();
  assert.equal(again.files, warmed.files);
});
