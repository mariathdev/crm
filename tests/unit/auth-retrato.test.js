// Teste de caracterização de src/auth/index.js.
// Percorre a API de createAuth e as rotas /api/auth, /api/accounts e /api/team com relógio e aleatoriedade
// controlados, e compara retornos, cookies, erros e o conteúdo final das tabelas com um retrato gravado
// a partir do código original. O caminho de chaves de acesso (WebAuthn) depende de um autenticador real
// e continua coberto pelos testes de MFA e pelos roteiros de navegador, não por este retrato.
// Para regravar de propósito: CRM_RETRATO_GRAVAR=1 node --test tests/unit/auth-retrato.test.js
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createAuth } from '../../src/auth/index.js';

const FIXTURE = new URL('../fixtures/auth-retrato.json', import.meta.url);
const T0 = Date.UTC(2030, 0, 1);
const realYear = new Date().getUTCFullYear();
const ownerEmail = 'dono@example.test';
const password = 'Senha longa e privada 2030!';

function mask(text) {
  return text.replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z?/g, found => (found.startsWith(String(realYear)) ? '<relogio-real>' : found));
}
const plain = (key, value) => (ArrayBuffer.isView(value) ? { bytes: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex') } : typeof value === 'bigint' ? Number(value) : value);

function dumpTables(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  const dump = { schema: db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all() };
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    dump[name] = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all();
  }
  db.close();
  return dump;
}

async function script() {
  const log = [];
  let now = T0;
  const clock = () => now;
  const advance = ms => { now += ms; };
  const rec = (label, action) => {
    let value;
    try { value = action(); } catch (error) { value = { lancou: { name: error.name, message: error.message, status: error.status, code: error.code } }; }
    log.push([label, value]);
    return value;
  };
  const recAsync = async (label, action) => {
    let value;
    try { value = await action(); } catch (error) { value = { lancou: { name: error.name, message: error.message, status: error.status, code: error.code } }; }
    log.push([label, value]);
    return value;
  };
  const req = (cookie, extra = {}) => ({ headers: { ...(cookie ? { cookie } : {}), ...(extra.headers ?? {}) }, socket: { remoteAddress: extra.ip ?? '10.0.0.1' } });
  const cookieOf = result => [...(result?.cookies ?? (result?.cookie ? [result.cookie] : []))].map(value => value.split(';')[0]).filter(value => !/=$/.test(value)).join('; ');
  const folder = mkdtempSync(join(tmpdir(), 'auth-retrato-'));
  const options = { directory: folder, ownerEmail, clock, maxAttempts: 3, sessionTtl: 4 * 3600 * 1000 };
  let auth = createAuth(options);
  try {
    rec('status.inicial', () => auth.status());
    const setupUrl = auth.bootstrapUrl;
    const setupToken = new URLSearchParams(new URL(setupUrl).hash.slice(1)).get('setup');
    rec('bootstrapUrl.consumido', () => auth.bootstrapUrl);
    rec('readSession.sem-cookie', () => auth.readSession(req()));
    rec('setup.token-ruim', () => auth.setup({ email: ownerEmail, token: 'x', password }, req()));
    rec('setup.email-ruim', () => auth.setup({ email: 'outro@example.test', token: setupToken, password }, req()));
    rec('setup.senha-curta', () => auth.setup({ email: ownerEmail, token: setupToken, password: 'curta' }, req()));
    const dono = rec('setup.ok', () => auth.setup({ email: ' DONO@example.test ', token: setupToken, password }, req()));
    rec('setup.repetido', () => auth.setup({ email: ownerEmail, token: setupToken, password }, req()));
    rec('status.pronto', () => auth.status());
    const donoReq = req(cookieOf(dono));
    rec('readSession.dono', () => auth.readSession(donoReq));
    rec('requireWorkspace.ok', () => auth.requireWorkspace(donoReq));
    rec('requireWorkspace.usuario-trocou', () => auth.requireWorkspace(req(cookieOf(dono), { headers: { 'x-user-id': 'outro' } })));
    rec('requireWorkspace.conta-trocou', () => auth.requireWorkspace(req(cookieOf(dono), { headers: { 'x-workspace-id': 'zzz' } })));
    rec('requirePermission.sem', () => auth.requirePermission(donoReq, 'permissao.inexistente'));
    rec('requireWorkspace.sem-sessao', () => auth.requireWorkspace(req()));
    rec('sessionBinding', () => [auth.sessionBinding(donoReq) === null, auth.sessionBinding(req())]);

    // --- login e limites de tentativas
    for (const [index, senha] of ['errada-1', 'errada-2', 'errada-3', 'errada-4'].entries()) {
      rec('login.falha.' + index, () => auth.login({ email: ownerEmail, password: senha }, req(null, { ip: '10.0.0.2' })));
    }
    rec('login.bloqueado', () => auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.0.2' })));
    rec('login.outro-ip', () => { const r = auth.login({ email: ownerEmail, password: 'errada' }, req(null, { ip: '10.0.0.3' })); return r; });
    rec('login.tipo-ruim', () => auth.login({ email: ownerEmail, password: 123 }, req(null, { ip: '10.0.0.4' })));
    rec('login.email-inexistente', () => auth.login({ email: 'ninguem@example.test', password }, req(null, { ip: '10.0.0.5' })));
    advance(16 * 60 * 1000);
    const login1 = rec('login.ok-apos-janela', () => auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.0.2' })));
    rec('login.conta-ruim', () => auth.login({ email: ownerEmail, password, workspaceId: 'nao-existe' }, req()));
    const loginReq = req(cookieOf(login1), { ip: '10.0.0.2' });
    rec('connected', () => auth.connected(loginReq));
    rec('accounts', () => auth.accounts(loginReq));

    // --- contas de trabalho
    const ws = rec('createWorkspace', () => auth.createWorkspace({ name: '  Filial Norte ' }, donoReq));
    rec('createWorkspace.nome-vazio', () => auth.createWorkspace({ name: ' ' }, donoReq));
    rec('listWorkspaces', () => auth.listWorkspaces('owner'));
    rec('getWorkspace', () => [auth.getWorkspace('default'), auth.getWorkspace('nope')]);
    rec('workspaceDirectory', () => [auth.workspaceDirectory('default') === folder, auth.workspaceDirectory(ws.workspace.id).replace(folder, '<dir>').replaceAll('\\', '/')]);
    rec('workspaceDirectory.erros', () => [(() => { try { auth.workspaceDirectory('nope'); } catch (e) { return e.message; } })()]);
    rec('allWorkspaces', () => auth.allWorkspaces());
    rec('switchWorkspace.id-ruim', () => auth.switchWorkspace('xx', donoReq));
    const trocado = rec('switchWorkspace.ok', () => auth.switchWorkspace(ws.workspace.id, donoReq));
    const filialReq = req(cookieOf(trocado));
    rec('switchWorkspace.sessao-antiga-invalida', () => auth.readSession(donoReq));
    rec('readSession.filial', () => auth.readSession(filialReq));
    rec('isMember', () => [auth.isMember(ws.workspace.id, 'owner'), auth.isMember('default', 'ninguem')]);
    rec('isPlatformAdmin', () => [auth.isPlatformAdmin('owner'), auth.isPlatformAdmin('x')]);
    rec('workspaceUser', () => auth.workspaceUser('default', 'owner'));
    const volta = rec('switchWorkspace.volta', () => auth.switchWorkspace('default', filialReq));
    const donoReq2 = req(cookieOf(volta));

    // --- convites
    const grant = { jobRole: 'atendente', permissions: ['inbox.view'] };
    rec('convite.sem-permissoes', () => auth.createInvitation({ name: 'Ana', email: 'ana@example.test' }, donoReq2));
    rec('convite.email-ruim', () => auth.createInvitation({ name: 'Ana', email: 'ruim', ...grant }, donoReq2));
    rec('convite.funcao-ruim', () => auth.createInvitation({ name: 'Ana', email: 'ana@example.test', jobRole: 'rei', permissions: [] }, donoReq2));
    rec('convite.permissao-ruim', () => auth.createInvitation({ name: 'Ana', email: 'ana@example.test', jobRole: 'atendente', permissions: ['x.y'] }, donoReq2));
    rec('convite.url-ruim', () => auth.createInvitation({ name: 'Ana', email: 'ana@example.test', ...grant }, donoReq2, { publicBaseUrl: 'ftp://x' }));
    const convite = rec('convite.ok', () => auth.createInvitation({ name: ' Ana Souza ', email: 'ANA@example.test', ...grant }, donoReq2, { publicBaseUrl: 'https://crm.example.test' }));
    rec('convite.duplicado', () => auth.createInvitation({ name: 'Ana', email: 'ana@example.test', ...grant }, donoReq2));
    rec('convite.sem-sessao', () => auth.createInvitation({ name: 'Bia', email: 'bia@example.test', ...grant }, req()));
    rec('invitations', () => auth.invitations(donoReq2));
    rec('delivery.estado-ruim', () => auth.markInvitationDelivery(convite.invitation.id, { status: 'x' }));
    rec('delivery.sem-versao', () => auth.markInvitationDelivery(convite.invitation.id, { status: 'sent' }));
    rec('delivery.desatualizada', () => auth.markInvitationDelivery(convite.invitation.id, { status: 'sent', deliveryVersion: 'ab' }));
    rec('delivery.falha', () => auth.markInvitationDelivery(convite.invitation.id, { status: 'failed', error: 'x'.repeat(400), deliveryVersion: convite.deliveryVersion }));
    rec('delivery.enviado', () => auth.markInvitationDelivery(convite.invitation.id, { status: 'sent', messageId: '<id@x>', sentAt: T0 + 5, deliveryVersion: convite.deliveryVersion }));
    rec('delivery.convite-inexistente', () => auth.markInvitationDelivery('nope', { status: 'sent', deliveryVersion: 'ab' }));
    const reenviado = rec('convite.reenvia', () => auth.resendInvitation(convite.invitation.id, donoReq2, { publicBaseUrl: 'https://crm.example.test/' }));
    rec('convite.reenvia.inexistente', () => auth.resendInvitation('nope', donoReq2));
    const tokenConvite = reenviado.token;
    const wsDefault = 'default';
    rec('inspect.token-antigo', () => auth.inspectInvitation({ token: convite.token, workspaceId: wsDefault }, req(null, { ip: '10.0.1.1' })));
    rec('inspect.sem-token', () => auth.inspectInvitation({}, req(null, { ip: '10.0.1.1' })));
    rec('inspect.ok', () => auth.inspectInvitation({ token: tokenConvite, workspaceId: wsDefault }, req()));
    rec('accept.senha-11', () => auth.acceptInvitation({ token: tokenConvite, workspaceId: wsDefault, password: 'abcdefghijk' }, req()));
    rec('accept.senha-12', () => auth.acceptInvitation({ token: 'x'.repeat(43), workspaceId: wsDefault, password: 'abcdefghijkl' }, req()));
    rec('accept.senha-curta', () => auth.acceptInvitation({ token: tokenConvite, workspaceId: wsDefault, password: 'x' }, req()));
    rec('accept.nome-ruim', () => auth.acceptInvitation({ token: tokenConvite, workspaceId: wsDefault, password: password + 'a', name: '' }, req()));
    const aceito = rec('accept.ok', () => auth.acceptInvitation({ token: tokenConvite, workspaceId: wsDefault, password: 'Senha da Ana 2030!!' }, req()));
    rec('accept.repetido', () => auth.acceptInvitation({ token: tokenConvite, workspaceId: wsDefault, password: 'Senha da Ana 2030!!' }, req()));
    rec('convite.revoga.aceito', () => auth.revokeInvitation(convite.invitation.id, donoReq2));
    const anaReq = req(cookieOf(aceito));
    rec('ana.sessao', () => auth.readSession(anaReq));
    rec('ana.nao-gerencia-convites', () => auth.invitations(anaReq));

    const convite2 = rec('convite2.ok', () => auth.createInvitation({ name: 'Caio', email: 'caio@example.test', jobRole: 'gerente', permissions: ['inbox.view', 'team.view'] }, donoReq2));
    rec('convite2.revoga', () => auth.revokeInvitation(convite2.invitation.id, donoReq2));
    rec('convite2.revoga.inexistente', () => auth.revokeInvitation('nope', donoReq2));
    rec('convite2.reenvia.revogado', () => auth.resendInvitation(convite2.invitation.id, donoReq2));
    // Convite para pessoa que já existe, em outra conta de trabalho.
    const convite3 = rec('convite3.ok', () => auth.createInvitation({ name: 'Ana Souza', email: 'ana@example.test', ...grant }, filialReq2()));
    function filialReq2() { return req(cookieOf(auth.switchWorkspace(ws.workspace.id, donoReq2))); }
    rec('accept.existente.sem-senha', () => auth.acceptInvitation({ token: convite3.token, workspaceId: ws.workspace.id }, req(null, { ip: '10.0.1.9' })));
    rec('inspect.existente', () => auth.inspectInvitation({ token: convite3.token, workspaceId: ws.workspace.id }, req()));
    rec('accept.existente.ok', () => auth.acceptInvitation({ token: convite3.token, workspaceId: ws.workspace.id, password: 'Senha da Ana 2030!!' }, req()));

    // --- equipe
    const donoAgora = req(cookieOf(auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.2.1' }))));
    const equipe = rec('team', () => auth.team('default'));
    const anaId = equipe.find(member => member.email === 'ana@example.test')?.id;
    rec('updateTeamMember.renomeia', () => auth.updateTeamMember(anaId, { name: 'Ana S.' }, donoAgora));
    rec('updateTeamMember.permissoes', () => auth.updateTeamMember(anaId, { permissions: ['inbox.view', 'team.view'] }, donoAgora));
    rec('updateTeamMember.campo-extra', () => auth.updateTeamMember(anaId, { email: 'x@y.z' }, donoAgora));
    rec('updateTeamMember.ativo-ruim', () => auth.updateTeamMember(anaId, { active: 'sim' }, donoAgora));
    rec('updateTeamMember.inexistente', () => auth.updateTeamMember('nope', { name: 'x' }, donoAgora));
    rec('updateTeamMember.dono-protegido', () => auth.updateTeamMember('owner', { active: false }, donoAgora));
    rec('updateTeamMember.ultimo-gestor', () => auth.updateTeamMember('owner', { permissions: ['inbox.view'] }, donoAgora));
    rec('updateTeamMember.sem-permissao', () => auth.updateTeamMember(anaId, { name: 'x' }, anaReq));
    rec('createTeamMember.senha-ruim', () => auth.createTeamMember({ name: 'Davi', email: 'davi@example.test', password: 'x' }, donoAgora));
    const davi = rec('createTeamMember.ok', () => auth.createTeamMember({ name: 'Davi', email: 'davi@example.test', password: 'Senha do Davi 2030!', jobRole: 'atendente' }, donoAgora));
    rec('createTeamMember.existente', () => auth.createTeamMember({ name: 'Davi', email: 'davi@example.test', password: 'Senha do Davi 2030!' }, donoAgora));
    rec('createTeamMember.identidade-ruim', () => auth.createTeamMember(null, donoAgora));
    rec('updateTeamMember.desativa', () => auth.updateTeamMember(davi.member.id, { active: false }, donoAgora));
    rec('login.desativado', () => auth.login({ email: 'davi@example.test', password: 'Senha do Davi 2030!' }, req(null, { ip: '10.0.2.2' })));
    rec('updateTeamMember.reativa', () => auth.updateTeamMember(davi.member.id, { active: true }, donoAgora));

    // --- várias identidades no mesmo navegador
    const daviLogin = rec('login.davi', () => auth.login({ email: 'davi@example.test', password: 'Senha do Davi 2030!' }, req(null, { ip: '10.0.2.3' })));
    const juntos = req(cookieOf(daviLogin));
    rec('connect.dono', () => auth.connectIdentity({ email: ownerEmail, password }, juntos));
    rec('connect.senha-ruim', () => auth.connectIdentity({ email: ownerEmail, password: 'errada' }, juntos));
    const bundleCookie = cookieOf(daviLogin) ;
    rec('connected.davi', () => auth.connected(juntos));
    rec('switchIdentity.id-ruim', () => auth.switchIdentity('x', juntos));
    rec('switchIdentity.sem-bundle', () => auth.switchIdentity('owner', req()));
    rec('switchIdentity.desconhecida', () => auth.switchIdentity('owner', juntos));

    // --- rotas HTTP
    const route = async (method, path, body, cookie, extra = {}) => {
      const request = req(cookie, extra);
      const headers = {};
      const out = { status: undefined, body: undefined };
      const response = { setHeader: (name, value) => { headers[name] = value; }, writeHead() {}, end() {} };
      const handled = await auth.handleRoute({
        path, method, request, response,
        readJson: async () => { if (body === 'invalido') { throw Object.assign(new Error('JSON inválido.'), { status: 400 }); } return body ?? {}; },
        json: (res, status, payload) => { out.status = status; out.body = payload; }
      });
      return { handled, status: out.status, body: out.body, headers };
    };
    let routeLogins = 0;
    const freshCookie = () => cookieOf(auth.login({ email: ownerEmail, password }, req(null, { ip: '10.1.0.' + (++routeLogins) })));
    const cD = freshCookie();
    for (const [method, path, body] of [
      ['GET', '/api/permissions'], ['GET', '/api/auth/status'], ['GET', '/api/auth/me'], ['GET', '/api/auth/connected'],
      ['GET', '/api/auth/mfa/credentials'], ['POST', '/api/auth/mfa/register', {}], ['POST', '/api/auth/mfa/revoke', {}], ['POST', '/api/auth/mfa/finish', {}],
      ['GET', '/api/accounts'], ['POST', '/api/accounts', { name: 'Filial Sul' }], ['POST', '/api/accounts', { name: '' }],
      ['POST', '/api/accounts/switch', { workspaceId: 'default' }], ['POST', '/api/accounts/switch', { workspaceId: 'x' }],
      ['GET', '/api/team/directory'], ['GET', '/api/team'], ['POST', '/api/team', {}], ['PATCH', '/api/team/owner', { name: 'Dono' }],
      ['PATCH', '/api/team/' + encodeURIComponent('nao existe'), { name: 'x' }],
      ['DELETE', '/api/team/owner'], ['GET', '/api/auth/desconhecida'], ['GET', '/api/outra'], ['GET', '/api/team/invitations'], ['GET', '/api/team/invitations/x'],
      ['POST', '/api/auth/switch-user', { userId: 'owner' }], ['POST', '/api/auth/switch-user', { userId: 5 }],
      ['POST', '/api/auth/connect', { email: ownerEmail, password: 'errada' }]
    ]) {
      await recAsync(`rota.${method} ${path}`, () => route(method, path, body, freshCookie()));
    }
    for (const [label, method, path, body, cookie] of [
      ['rota.sem-sessao.me', 'GET', '/api/auth/me', undefined, undefined],
      ['rota.sem-sessao.permissions', 'GET', '/api/permissions', undefined, undefined],
      ['rota.login.ruim', 'POST', '/api/auth/login', { email: ownerEmail, password: 'errada' }, undefined],
      ['rota.login.ok', 'POST', '/api/auth/login', { email: ownerEmail, password }, undefined],
      ['rota.setup.repetido', 'POST', '/api/auth/setup', { email: ownerEmail, token: 'x', password }, undefined]
    ]) {
      await recAsync(label, () => route(method, path, body, cookie, { ip: '10.0.4.1' }));
    }
    for (let i = 0; i < 4; i++) await recAsync('rota.login.limite.' + i, () => route('POST', '/api/auth/login', { email: 'x@example.test', password: 'errada' }, undefined, { ip: '10.0.5.1' }));
    await recAsync('rota.logout', () => route('POST', '/api/auth/logout', {}, cD));
    await recAsync('rota.logout.sem-sessao', () => route('POST', '/api/auth/logout', {}, undefined));
    await recAsync('rota.logout-all', () => route('POST', '/api/auth/logout-all', {}, cD));
    await recAsync('rota.me.depois-logout', () => route('GET', '/api/auth/me', undefined, cD));
    await recAsync('rota.json-invalido', () => route('POST', '/api/auth/login', 'invalido', undefined));

    // --- logout e expiração
    const l1 = auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.6.1' }));
    rec('logout', () => auth.logout(req(cookieOf(l1))));
    const l2 = auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.6.2' }));
    rec('logoutAll', () => auth.logoutAll(req(cookieOf(l2))));
    rec('logoutAll.sem-bundle', () => auth.logoutAll(req()));
    const l3 = auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.6.3' }));
    const conviteBorda = auth.createInvitation({ name: 'Edu', email: 'edu@example.test', ...grant }, req(cookieOf(auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.6.9' })))));
    advance(4 * 3600 * 1000);
    rec('sessao.expirada', () => auth.readSession(req(cookieOf(l3))));
    rec('connected.expirada', () => auth.connected(req(cookieOf(l3))));
    advance(44 * 3600 * 1000);
    rec('convite.expira-na-borda', () => auth.inspectInvitation({ token: conviteBorda.token, workspaceId: 'default' }, req(null, { ip: '10.0.6.8' })));
    rec('setup.senha-11', () => auth.createTeamMember({ name: 'X', email: 'x@example.test', password: 'abcdefghijk' }, req()));

    // --- recuperação e reabertura
    auth.close();
    rec('recuperacao.arquivo-ausente', () => createAuth({ directory: join(folder, 'vazio'), recovery: true }));
    auth = createAuth({ ...options, recovery: true });
    rec('recuperacao.prepara', () => auth.prepareRecovery());
    rec('recuperacao.bootstrap', () => typeof auth.bootstrapUrl);
    auth.close();
    auth = createAuth(options);
    rec('status.apos-recuperacao', () => auth.status());
    const novoToken = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    rec('setup.novo-token', () => auth.setup({ email: ownerEmail, token: novoToken, password: password + '2' }, req()));
    rec('login.senha-nova', () => auth.login({ email: ownerEmail, password: password + '2' }, req(null, { ip: '10.0.7.1' })));
    rec('login.senha-antiga', () => auth.login({ email: ownerEmail, password }, req(null, { ip: '10.0.7.2' })));
    auth.close();
    rec('abertura.dono-diferente', () => { const a = createAuth({ ...options, ownerEmail: 'outro@example.test' }); a.close(); return 'abriu'; });
    for (const bad of [undefined, '   ', 'sem-dominio', 'a'.repeat(250) + '@example.test']) {
      rec('abertura.nova-instalacao.' + String(bad).slice(0, 8), () => createAuth({ directory: join(folder, 'nova-' + String(bad).length), ownerEmail: bad }));
    }
    rec('abertura.sem-diretorio', () => createAuth({}));
    rec('abertura.mfa-sem-https', () => createAuth({ ...options, requirePrivilegedMfa: true, publicOrigin: 'http://localhost' }));
  } finally {
    try { auth.close(); } catch { /* já fechado */ }
  }
  const tables = dumpTables(join(folder, 'auth.sqlite'));
  rmSync(folder, { recursive: true, force: true });
  return { log, tables };
}

test('retrato do auth: API, rotas e tabelas finais permanecem idênticas', async () => {
  let sequence = 0;
  let uuids = 0;
  const original = { randomBytes: crypto.randomBytes, randomUUID: crypto.randomUUID };
  crypto.randomBytes = size => crypto.createHash('sha256').update(`semente-${++sequence}`).digest().subarray(0, size);
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++uuids).padStart(12, '0')}`;
  syncBuiltinESMExports();
  let result;
  try { result = await script(); } finally {
    crypto.randomBytes = original.randomBytes;
    crypto.randomUUID = original.randomUUID;
    syncBuiltinESMExports();
  }
  const text = mask(JSON.stringify(result, plain, 1).replaceAll(/[A-Za-z]:\\\\[^"]*?auth-retrato-[^"\\]*/g, '<dir>'));
  if (process.env.CRM_RETRATO_GRAVAR === '1') { writeFileSync(FIXTURE, text + '\n'); return; }
  const atual = JSON.parse(text);
  const gravado = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  assert.deepEqual(atual.log.map(item => item[0]), gravado.log.map(item => item[0]));
  for (const [index, [label, value]] of atual.log.entries()) assert.deepEqual(value, gravado.log[index][1], `passo ${label}`);
  assert.deepEqual(Object.keys(atual.tables), Object.keys(gravado.tables));
  for (const table of Object.keys(gravado.tables)) assert.deepEqual(atual.tables[table], gravado.tables[table], `tabela ${table}`);
});
