// Caracterização das rotas HTTP: sobe o servidor isolado (modo SQLite de caracterização),
// chama cada rota conhecida com e sem sessão e compara com o retrato gravado.
// Uso: node tests/smoke/rotas.mjs [--gravar]
// Os dados são sintéticos e ficam em uma pasta temporária descartada ao final.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { setTimeout as esperar } from 'node:timers/promises';

const raiz = fileURLToPath(new URL('../../', import.meta.url));
const retrato = fileURLToPath(new URL('../fixtures/rotas-retrato.json', import.meta.url));
const gravar = process.argv.includes('--gravar');
const dono = 'proprietario@example.test';
const senha = 'Senha-Sintetica-Rotas-9137!';

const semente = `
import { createAuth } from './src/auth/index.js';
import { openCrm } from './src/crm.js';
import { join } from 'node:path';
let bruto = ''; for await (const parte of process.stdin) bruto += parte;
const entrada = JSON.parse(bruto);
const auth = createAuth({ directory: entrada.directory, ownerEmail: entrada.owner });
const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const setup = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
const sessao = auth.setup({ email: entrada.owner, password: entrada.password, token: setup }, req);
const autorizado = { headers: { cookie: sessao.cookies.map(v => v.split(';')[0]).join('; ') }, socket: req.socket };
auth.createTeamMember({ name: 'Leitor QA', email: 'leitor@example.test', jobRole: 'sdr', password: entrada.password,
  permissions: ['leads.view', 'dashboard.view'] }, autorizado);
const crm = openCrm(join(entrada.directory, 'inbox.sqlite'), { externalAutomations: true });
for (let i = 0; i < 3; i++) crm.captureLead({ channel: 'whatsapp', address: '55119000000' + i + '@s.whatsapp.net',
  name: 'Lead QA ' + i, email: 'lead' + i + '@example.test', traffic: { utm_source: 'Google' } });
console.log('{}');
`;

const livre = () => new Promise((ok) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

function descobrirRotas() {
  const achados = new Set();
  const varrer = (dir) => {
    for (const nome of readdirSync(dir)) {
      const p = join(dir, nome);
      if (statSync(p).isDirectory()) varrer(p);
      else if (/\.(js|mjs)$/.test(nome)) {
        for (const m of readFileSync(p, 'utf8').matchAll(/['"`](\/(?:api\/[A-Za-z0-9/_.-]*[A-Za-z0-9_.]|health\/postgres|login|invite\/default))['"`]/g)) achados.add(m[1]);
      }
    }
  };
  varrer(join(raiz, 'src'));
  return [...achados].sort();
}

// Forma estável de uma resposta JSON: chaves e tipos, sem valores variáveis.
function forma(valor, profundidade = 0, chave = '') {
  if (valor === null) return 'null';
  if (typeof valor === 'string' && ['status', 'code', 'error', 'erro'].includes(chave)) return 'texto:' + valor;
  if (Array.isArray(valor)) return profundidade > 4 ? ['...'] : valor.length ? [forma(valor[0], profundidade + 1, chave)] : [];
  if (typeof valor === 'object') {
    if (profundidade > 4) return '{...}';
    return Object.fromEntries(Object.keys(valor).sort().map((k) => [k, forma(valor[k], profundidade + 1, k)]));
  }
  return typeof valor;
}

async function chamar(base, cookie, metodo, caminho, corpo) {
  const cabecalhos = { Accept: 'application/json' };
  if (cookie) cabecalhos.Cookie = cookie;
  if (metodo !== 'GET') cabecalhos.Origin = base;
  if (corpo !== undefined) cabecalhos['Content-Type'] = 'application/json';
  try {
    const r = await fetch(base + caminho, { method: metodo, headers: cabecalhos, redirect: 'manual',
      body: corpo === undefined ? undefined : JSON.stringify(corpo), signal: AbortSignal.timeout(caminho === '/api/events' ? 1500 : 8000) });
    const tipo = (r.headers.get('content-type') || '').split(';')[0];
    if (tipo === 'text/event-stream') {
      const leitor = r.body.getReader();
      try {
        const inicio = await leitor.read();
        return { status: r.status, tipo, inicio: new TextDecoder().decode(inicio.value).trim() };
      } finally {
        await leitor.cancel();
      }
    }
    const texto = await r.text();
    let corpoForma = null;
    if (tipo === 'application/json') { try { corpoForma = forma(JSON.parse(texto)); } catch { corpoForma = 'json-invalido'; } }
    const seguranca = ['content-security-policy', 'x-content-type-options', 'cache-control'].map((n) => r.headers.get(n) ? n : '').filter(Boolean);
    let msg;
    if (r.status >= 400 && tipo === 'application/json') { try { const j = JSON.parse(texto); msg = j.error ?? j.message; } catch { /* sem mensagem */ } }
    return { status: r.status, tipo, corpo: corpoForma, cabecalhos: seguranca, ...(msg ? { msg } : {}) };
  } catch (e) { return { erro: e.name }; }
}

async function verificarLimiteSse(base) {
  const login = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: dono, password: senha }),
    signal: AbortSignal.timeout(8000),
  });
  assert.equal(login.status, 200, 'Login da sessão dedicada ao SSE');
  const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  assert.ok(cookie, 'Cookie da sessão dedicada ao SSE');
  await login.arrayBuffer();

  const conexoes = new Set();
  async function abrir() {
    const controle = new AbortController();
    const prazo = setTimeout(() => controle.abort(), 8000);
    conexoes.add(controle);
    try {
      const resposta = await fetch(base + '/api/events', {
        headers: { Cookie: cookie }, signal: controle.signal,
      });
      if (resposta.status === 200) {
        assert.match(resposta.headers.get('content-type'), /^text\/event-stream/);
      } else {
        await resposta.arrayBuffer();
        conexoes.delete(controle);
      }
      return { status: resposta.status, controle };
    } finally {
      clearTimeout(prazo);
    }
  }

  try {
    const abertas = [];
    for (let i = 0; i < 8; i++) {
      const conexao = await abrir();
      assert.equal(conexao.status, 200, `Conexão SSE ${i + 1}`);
      abertas.push(conexao);
    }
    assert.equal((await abrir()).status, 429, 'A nona conexão SSE deve ser recusada');
    abertas[0].controle.abort();
    conexoes.delete(abertas[0].controle);

    const limite = performance.now() + 5000;
    do {
      const { status } = await abrir();
      if (status === 200) return;
      assert.equal(status, 429, 'Aguardando o servidor liberar a vaga SSE');
      await esperar(25);
    } while (performance.now() < limite);
    assert.fail('Encerrar uma conexão SSE deve liberar uma vaga');
  } finally {
    for (const controle of conexoes) controle.abort();
  }
}

const pasta = mkdtempSync(join(tmpdir(), 'crm-rotas-'));
let servidor;
try {
  const dados = join(pasta, 'dados');
  const semeado = spawnSync(process.execPath, ['--input-type=module', '-e', semente], { cwd: raiz, encoding: 'utf8',
    input: JSON.stringify({ directory: dados, owner: dono, password: senha }) });
  if (semeado.status) throw new Error('Falha ao semear: ' + semeado.stderr);
  const porta = await livre();
  const base = `http://127.0.0.1:${porta}`;
  servidor = spawn(process.execPath, [process.env.CRM_ENTRADA || 'src/server.js'], { cwd: raiz, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DATA_DIR: dados, PORT: String(porta), WHATSAPP_ENABLED: '0', CRM_LEGACY_SQLITE_CHARACTERIZATION: '1' } });
  let saida = ''; servidor.stdout.on('data', (d) => { saida += d; }); servidor.stderr.on('data', (d) => { saida += d; });
  let ligado = false;
  for (let i = 0; i < 150 && !ligado; i++) {
    if (servidor.exitCode !== null) throw new Error('Servidor encerrou: ' + saida.slice(-600));
    try { ligado = (await fetch(base + '/api/auth/status')).status === 200; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  if (!ligado) throw new Error('Servidor não subiu: ' + saida.slice(-600));

  const login = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: dono, password: senha }) });
  const cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  if (login.status !== 200 || !cookie) throw new Error('Login do proprietário falhou: ' + login.status);
  const leitorRes = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'leitor@example.test', password: senha }) });
  const cookieLeitor = leitorRes.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

  const rotas = descobrirRotas().filter((r) => !/(logout|logout-all|switch|rotate|connect$|send-test|mail\/test)/.test(r));
  const estaticos = ['/', '/login', '/app.js', '/style.css', '/login.js', '/index.html', '/inexistente-xyz', '/health/postgres'];
  const resultado = {};
  const registrar = async (chave, ...args) => { resultado[chave] = await chamar(base, ...args); };
  for (const r of estaticos) { await registrar('anon GET ' + r, null, 'GET', r); await registrar('dono GET ' + r, cookie, 'GET', r); }
  for (const r of rotas) {
    if (r.endsWith('/')) continue;
    await registrar('anon GET ' + r, null, 'GET', r);
    await registrar('dono GET ' + r, cookie, 'GET', r);
    await registrar('leitor GET ' + r, cookieLeitor, 'GET', r);
    await registrar('dono POST ' + r, cookie, 'POST', r, {});
    await registrar('dono PUT ' + r, cookie, 'PUT', r, {});
    await registrar('dono DELETE ' + r, cookie, 'DELETE', r);
  }
  await registrar('dono GET /api/leads/1', cookie, 'GET', '/api/leads/1');
  await registrar('leitor GET /api/leads/1', cookieLeitor, 'GET', '/api/leads/1');
  await registrar('dono GET /api/leads/999999', cookie, 'GET', '/api/leads/999999');
  await registrar('dono POST /api/leads/1/messages vazio', cookie, 'POST', '/api/leads/1/messages', {});
  await registrar('anon POST /api/invitations/inspect vazio', null, 'POST', '/api/invitations/inspect', {});
  await registrar('anon POST /api/invitations/accept vazio', null, 'POST', '/api/invitations/accept', {});
  await registrar('anon GET /invite/default', null, 'GET', '/invite/default');
  await registrar('anon GET /oauth/callback/default/google', null, 'GET', '/oauth/callback/default/google?state=x&code=y');
  await registrar('anon GET /oauth/callback/google sem workspace', null, 'GET', '/oauth/callback/google?state=x&code=y');
  await registrar('anon GET /oauth/callback/google workspace', null, 'GET', '/oauth/callback/google?state=default.abc&code=y');
  await registrar('anon GET /oauth/callback/outro', null, 'GET', '/oauth/callback/outro');
  await registrar('anon POST /meeting-events token errado', null, 'POST', '/meeting-events/default/token-errado', {});
  await registrar('anon POST /meeting-events workspace inexistente', null, 'POST', '/meeting-events/00000000-0000-0000-0000-000000000000/x', {});
  await registrar('anon POST /capture token errado', null, 'POST', '/capture/default/token-errado', {});
  await registrar('anon OPTIONS /capture token errado', null, 'OPTIONS', '/capture/default/token-errado');
  await registrar('anon POST /webhooks default', null, 'POST', '/webhooks/00000000-0000-0000-0000-000000000000', {});
  await registrar('anon POST /webhooks workspace inexistente', null, 'POST', '/webhooks/00000000-0000-0000-0000-000000000001/00000000-0000-0000-0000-000000000000/abc', {});
  const linha = { channel: 'whatsapp', address: '5511988887777@s.whatsapp.net', name: 'Contato Importado QA', email: 'importado@example.test' };
  await registrar('dono POST /api/contact-tools novo', cookie, 'POST', '/api/contact-tools', { rows: [linha] });
  await registrar('dono POST /api/contact-tools repetido', cookie, 'POST', '/api/contact-tools', { rows: [linha] });
  await registrar('dono POST /api/contact-tools invalido', cookie, 'POST', '/api/contact-tools', { rows: [{ channel: 'whatsapp' }, linha] });
  await registrar('dono POST /api/contact-tools sem rows', cookie, 'POST', '/api/contact-tools', { rows: [] });
  await registrar('leitor POST /api/contact-tools', cookieLeitor, 'POST', '/api/contact-tools', { rows: [linha] });
  await registrar('dono GET /api/contact-tools exportacao', cookie, 'GET', '/api/contact-tools');
  await registrar('dono GET /api/contact-tools leadId=1', cookie, 'GET', '/api/contact-tools?leadId=1');
  await registrar('dono GET /api/contact-tools leadId invalido', cookie, 'GET', '/api/contact-tools?leadId=abc');
  await registrar('leitor GET /api/contact-tools', cookieLeitor, 'GET', '/api/contact-tools');
  await registrar('dono GET /api/whatsapp-ad-ranking', cookie, 'GET', '/api/whatsapp-ad-ranking');
  await registrar('leitor GET /api/whatsapp-ad-ranking', cookieLeitor, 'GET', '/api/whatsapp-ad-ranking');
  const pdf = '/api/dashboard/export.pdf?pipelineId=default&timezone=America%2FSao_Paulo';
  for (const [quem, c] of [['dono', cookie], ['leitor', cookieLeitor]]) {
    await registrar(quem + ' GET dashboard filtrado', c, 'GET', '/api/dashboard?pipelineId=default&timezone=America%2FSao_Paulo');
    await registrar(quem + ' GET dashboard csv', c, 'GET', '/api/dashboard/export?pipelineId=default');
    await registrar(quem + ' GET dashboard pdf', c, 'GET', pdf);
  }
  await registrar('dono POST quick-replies valido', cookie, 'POST', '/api/quick-replies', { title: 'Saudacao QA', body: 'Ola, tudo bem?' });
  await registrar('dono POST quick-replies sem titulo', cookie, 'POST', '/api/quick-replies', { body: 'x' });
  await registrar('dono GET quick-replies', cookie, 'GET', '/api/quick-replies');
  await registrar('dono DELETE quick-replies/1', cookie, 'DELETE', '/api/quick-replies/1');
  await registrar('dono GET media/1', cookie, 'GET', '/api/media/1');
  await registrar('dono GET audio/1', cookie, 'GET', '/api/audio/1');
  await registrar('dono POST campaigns invalida', cookie, 'POST', '/api/campaigns', { name: 'QA', leadIds: [] });
  await registrar('dono GET campaigns', cookie, 'GET', '/api/campaigns');
  await registrar('dono DELETE campaigns/1', cookie, 'DELETE', '/api/campaigns/1');
  await registrar('dono POST flows invalido', cookie, 'POST', '/api/flows', { name: 'QA' });
  await registrar('dono DELETE flows/1', cookie, 'DELETE', '/api/flows/1');
  await registrar('dono POST leads/1/flows', cookie, 'POST', '/api/leads/1/flows', { flowId: 1 });
  await registrar('dono PUT pipeline invalido', cookie, 'PUT', '/api/pipeline', { stages: [] });
  await registrar('leitor PUT pipeline', cookieLeitor, 'PUT', '/api/pipeline', { stages: [] });
  await registrar('dono POST automation', cookie, 'POST', '/api/automation', { enabled: false });
  await registrar('dono PUT automation', cookie, 'PUT', '/api/automation', { enabled: false });
  await registrar('dono POST ai/actions invalida', cookie, 'POST', '/api/ai/actions', { name: 'QA' });
  await registrar('dono GET ai/agents', cookie, 'GET', '/api/ai/agents');
  await registrar('dono GET ai/inexistente', cookie, 'GET', '/api/ai/inexistente');
  await registrar('dono GET workflows/abc', cookie, 'GET', '/api/workflows/abc');
  await registrar('dono POST workflows/abc/run', cookie, 'POST', '/api/workflows/abc/run', {});
  await registrar('dono GET workflows/abc/logs', cookie, 'GET', '/api/workflows/abc/logs');
  await registrar('dono POST workflow-assets invalido', cookie, 'POST', '/api/workflow-assets', {});
  await registrar('dono POST mail/settings invalido', cookie, 'PUT', '/api/mail/settings', { host: 'x' });
  await registrar('dono POST team/invitations invalido', cookie, 'POST', '/api/team/invitations', { email: 'novo@example.test', name: 'Novo QA' });
  await registrar('dono DELETE team/invitations/uuid', cookie, 'DELETE', '/api/team/invitations/00000000-0000-0000-0000-000000000000');
  await registrar('dono POST team/invitations/uuid/resend', cookie, 'POST', '/api/team/invitations/00000000-0000-0000-0000-000000000000/resend', {});
  await registrar('dono GET channels', cookie, 'GET', '/api/channels');
  await registrar('dono GET channels/abc', cookie, 'GET', '/api/channels/abc');
  await registrar('dono POST channels/abc/connect', cookie, 'POST', '/api/channels/abc/connect', {});
  await registrar('dono POST channels criar', cookie, 'POST', '/api/channels', { name: 'Canal QA' });
  await registrar('dono POST demo/inbound', cookie, 'POST', '/api/demo/inbound', { name: 'Demo QA', body: 'oi' });
  const futuro = new Date(Date.now() + 86400000).toISOString();
  const chaveEnvio = '11111111-2222-4333-8444-555555555555';
  await registrar('dono GET leads/1 before', cookie, 'GET', '/api/leads/1?before=9999999');
  await registrar('dono GET leads/1 before invalido', cookie, 'GET', '/api/leads/1?before=x');
  await registrar('dono GET leads/1 metrics', cookie, 'GET', '/api/leads/1/metrics');
  await registrar('leitor GET leads/1 metrics', cookieLeitor, 'GET', '/api/leads/1/metrics');
  await registrar('dono PATCH leads/1 dois campos', cookie, 'PATCH', '/api/leads/1', { stage: 'x', profile: {} });
  await registrar('dono PATCH leads/1 vazio', cookie, 'PATCH', '/api/leads/1', {});
  await registrar('dono PATCH leads/1 stage', cookie, 'PATCH', '/api/leads/1', { stage: 'qualificado' });
  await registrar('dono PATCH leads/1 etiqueta add', cookie, 'PATCH', '/api/leads/1', { label: { action: 'add', value: 'vip' } });
  await registrar('dono PATCH leads/1 etiqueta remove', cookie, 'PATCH', '/api/leads/1', { label: { action: 'remove', value: 'vip' } });
  await registrar('dono PATCH leads/1 etiqueta invalida', cookie, 'PATCH', '/api/leads/1', { label: { action: 'x', value: 'vip' } });
  await registrar('dono PATCH leads/1 profile', cookie, 'PATCH', '/api/leads/1', { profile: { name: 'Lead QA Editado' } });
  await registrar('dono PATCH leads/1 pipeline invalido', cookie, 'PATCH', '/api/leads/1', { pipeline: 'x' });
  await registrar('dono PATCH leads/999 inexistente', cookie, 'PATCH', '/api/leads/999999', { stage: 'x' });
  await registrar('leitor PATCH leads/1', cookieLeitor, 'PATCH', '/api/leads/1', { stage: 'x' });
  await registrar('dono GET leads/1 depois', cookie, 'GET', '/api/leads/1');
  await registrar('dono POST leads/1 mensagem sem chave', cookie, 'POST', '/api/leads/1', { body: 'Ola' });
  await registrar('dono POST leads/1 mensagem', cookie, 'POST', '/api/leads/1', { body: 'Ola QA', idempotencyKey: chaveEnvio });
  await registrar('leitor POST leads/1 mensagem', cookieLeitor, 'POST', '/api/leads/1', { body: 'Ola' });
  await registrar('dono GET leads/1 scheduled', cookie, 'GET', '/api/leads/1/scheduled');
  await registrar('dono POST leads/1 scheduled passado', cookie, 'POST', '/api/leads/1/scheduled', { body: 'Depois', dueAt: '2020-01-01T00:00:00.000Z' });
  await registrar('dono POST leads/1 scheduled futuro', cookie, 'POST', '/api/leads/1/scheduled', { body: 'Depois', dueAt: futuro });
  await registrar('dono POST leads/1 scheduled sem data', cookie, 'POST', '/api/leads/1/scheduled', { body: 'Depois' });
  await registrar('dono DELETE leads/1 scheduled/1', cookie, 'DELETE', '/api/leads/1/scheduled/1');
  await registrar('dono DELETE leads/1 scheduled uuid', cookie, 'DELETE', '/api/leads/1/scheduled/00000000-0000-4000-8000-000000000000');
  await registrar('dono DELETE leads/1', cookie, 'DELETE', '/api/leads/1');
  await registrar('dono GET leads/abc', cookie, 'GET', '/api/leads/abc');
  await registrar('dono GET events', cookie, 'GET', '/api/events');
  await registrar('anon GET events', null, 'GET', '/api/events');
  await registrar('leitor GET events', cookieLeitor, 'GET', '/api/events');
  await verificarLimiteSse(base);
  console.log('ok: SSE aceita oito conexões, recusa a nona e libera a vaga ao fechar');
  for (const [quem, c] of [['dono', cookie], ['leitor', cookieLeitor]]) {
    await registrar(quem + ' GET board', c, 'GET', '/api/board');
    await registrar(quem + ' GET board funil', c, 'GET', '/api/board?pipelineId=default');
    await registrar(quem + ' GET board funil inexistente', c, 'GET', '/api/board?pipelineId=nao-existe');
    await registrar(quem + ' GET board arquivados', c, 'GET', '/api/board?includeArchived=1');
  }
  await registrar('dono GET ai-providers', cookie, 'GET', '/api/ai-providers');
  await registrar('anon GET /capture/default/x', null, 'GET', '/capture/default/x');
  await registrar('anon POST /webhooks/x', null, 'POST', '/webhooks/00000000-0000-0000-0000-000000000000/abc', {});

  const chaves = Object.keys(resultado);
  if (gravar) {
    writeFileSync(retrato, JSON.stringify(resultado, null, 1) + '\n');
    console.log('retrato gravado com', chaves.length, 'chamadas');
  } else {
    const esperado = JSON.parse(readFileSync(retrato, 'utf8'));
    const diffs = [];
    for (const k of new Set([...Object.keys(esperado), ...chaves])) {
      if (JSON.stringify(esperado[k]) !== JSON.stringify(resultado[k])) diffs.push(k + '\n   antes: ' + JSON.stringify(esperado[k]) + '\n   agora: ' + JSON.stringify(resultado[k]));
    }
    if (diffs.length) { console.log('DIVERGENCIAS (' + diffs.length + ' de ' + chaves.length + '):\n' + diffs.slice(0, 20).join('\n')); process.exitCode = 1; }
    else console.log('ok: ' + chaves.length + ' chamadas idênticas ao retrato');
  }
} finally {
  if (servidor && servidor.exitCode === null) { servidor.kill(); await new Promise((r) => setTimeout(r, 300)); }
  rmSync(pasta, { recursive: true, force: true });
}
