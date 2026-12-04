import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createMailer, createVpsAccountRelay, MailerError } from '../../src/email/mailer.js';
import { assertPrivateStorageFiles, temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = 'smtp-fixture-secret-not-real';
const settings = { host: 'smtp.example.com', port: 587, secure: false, username: 'smtp-user@example.com', password, fromName: 'Follow Leadz CRM', fromEmail: 'convites@example.com', publicBaseUrl: 'https://crm.example.com' };
const publicAddress = { address: '93.184.216.34', family: 4 };
const fixtureResolver = async () => [publicAddress];
function setup(t, overrides = {}, fixtureOptions) {
  const { directory, resources } = temporaryDirectory(t, 'leadz-mailer-', fixtureOptions);
  const calls = [], mails = [];
  let verifyError, sendError, response, verifyResult = true;
  const transportFactory = options => {
    calls.push(options);
    return {
      verify: async () => { if (verifyError) throw verifyError; return verifyResult; },
      sendMail: async mail => { mails.push(mail); if (sendError) throw sendError; return response ?? { accepted: [mail.to.address], rejected: [], messageId: '<fixture-id@example.com>' }; },
      close() {}
    };
  };
  const mailer = createMailer({ directory, workspaceId: 'workspace-fixture', resolver: fixtureResolver, transportFactory, ...overrides });
  resources.defer(() => mailer.close());
  return { directory, resources, mailer, transportFactory, calls, mails, setVerifyError(value) { verifyError = value; }, setSendError(value) { sendError = value; }, setResponse(value) { response = value; }, setVerifyResult(value) { verifyResult = value; } };
}
function invitation(overrides = {}) {
  return { to: 'pessoa@example.com', name: 'Maria', workspaceName: 'Minha empresa', inviterName: 'Flávio', roleLabel: 'SDR', permissionsSummary: ['Ver leads atribuídos', 'Responder conversas'], url: 'https://crm.example.com/invite/workspace-fixture#token=fixture-one-time-token', expiresAt: new Date(Date.now() + 86400000).toISOString(), ...overrides };
}

test('sem configuração não anuncia conexão ou envio, nem abre transporte', async t => {
  const { mailer, calls } = setup(t);
  assert.equal(mailer.status().configured, false);
  await assert.rejects(mailer.test(), error => error instanceof MailerError && error.status === 409 && error.code === 'mail_not_configured');
  await assert.rejects(mailer.sendInvitation(invitation()), error => error.code === 'mail_not_configured');
  await assert.rejects(mailer.sendTest('pessoa@example.com'), error => error.code === 'mail_not_configured');
  assert.equal(calls.length, 0);
});

test('configuração exige verificação SMTP antes de persistir e cifra as credenciais', async t => {
  const { mailer, directory, resources, calls, mails, transportFactory } = setup(t, {}, { privateStorage: true });
  const result = await mailer.configure(settings);
  assert.equal(result.configured, true); assert.equal(result.verified, true); assert.ok(result.verifiedAt);
  assert.equal(result.usernameMasked, 's***@example.com');
  assert.equal(result.passwordConfigured, true);
  assert.equal(result.sender, 'Follow Leadz CRM <convites@example.com>');
  assert.ok(!JSON.stringify(result).includes(password));
  assert.ok(!JSON.stringify(result).includes(settings.username));
  const stored = readFileSync(join(directory, 'mailer-settings.json'), 'utf8');
  assert.ok(!stored.includes(password)); assert.ok(!stored.includes(settings.username));
  assertPrivateStorageFiles(directory, 'mail-vault.key', 'mailer-settings.json');
  assert.equal(calls[0].requireTLS, true); assert.equal(calls[0].secure, false);
  assert.equal(calls[0].tls.rejectUnauthorized, true); assert.equal(calls[0].tls.minVersion, 'TLSv1.2');
  assert.equal(calls[0].connectionTimeout, 10000); assert.equal(calls[0].greetingTimeout, 15000); assert.equal(calls[0].socketTimeout, 20000);
  assert.equal(calls[0].disableFileAccess, true); assert.equal(calls[0].disableUrlAccess, true);
  const restored = createMailer({ directory, workspaceId: 'workspace-fixture', transportFactory, resolver: fixtureResolver });
  resources.defer(() => restored.close());
  assert.deepEqual(restored.status(), result);
  await restored.sendTest('pessoa@example.com');
  assert.equal(calls.at(-1).auth.pass, password);
  assert.equal(mails.at(-1).subject, '[CRM] Teste de envio · Follow Leadz CRM');
});

test('falha ao substituir SMTP preserva configuração válida e não revela resposta do provedor', async t => {
  const { mailer, directory, setVerifyError } = setup(t);
  await mailer.configure(settings);
  const before = readFileSync(join(directory, 'mailer-settings.json'), 'utf8');
  setVerifyError(Object.assign(new Error(`AUTH ${password} smtp-user@example.com sensitive-provider-response`), { code: 'EAUTH' }));
  await assert.rejects(mailer.configure({ ...settings, password: 'new-rejected-fixture-secret', host: 'other.example.com' }), error => error.code === 'smtp_authentication' && !error.message.includes(password) && !error.message.includes('sensitive-provider-response'));
  assert.equal(mailer.status().host, settings.host); assert.equal(mailer.status().verified, true);
  assert.equal(readFileSync(join(directory, 'mailer-settings.json'), 'utf8'), before);
});

test('teste de conexão registra falha segura, recupera e nunca envia mensagem', async t => {
  const { mailer, mails, setVerifyError } = setup(t);
  await mailer.configure(settings);
  setVerifyError(Object.assign(new Error(password), { code: 'ETIMEDOUT' }));
  await assert.rejects(mailer.test(), error => error.code === 'smtp_connection');
  assert.equal(mailer.status().verified, false); assert.ok(mailer.status().lastError); assert.ok(!JSON.stringify(mailer.status()).includes(password));
  setVerifyError(undefined);
  assert.equal((await mailer.test()).verified, true);
  assert.equal(mailer.status().lastError, null); assert.equal(mails.length, 0);
});

test('SMTP fixa o IP autorizado, valida TLS pelo nome e reavalia DNS em cada envio', async t => {
  let addresses = [publicAddress];
  const { mailer, calls, mails } = setup(t, { resolver: async (host, options) => {
    assert.equal(host, settings.host);
    assert.equal(options.all, true);
    return addresses;
  } });
  await mailer.configure(settings);
  assert.equal(calls[0].host, publicAddress.address);
  assert.equal(calls[0].tls.servername, settings.host);
  addresses = [publicAddress, { address: '10.20.30.40', family: 4 }];
  await assert.rejects(mailer.test(), { code: 'invalid_mail_host' });
  await assert.rejects(mailer.sendTest('pessoa@example.com'), { code: 'invalid_mail_host' });
  await assert.rejects(mailer.sendInvitation(invitation()), { code: 'invalid_mail_host' });
  assert.equal(calls.length, 1);
  assert.equal(mails.length, 0);
});

test('SMTP limita a exceção de teste a um endereço e porta exatos', async t => {
  const { mailer, calls } = setup(t, { localTestPort: 2526 });
  for (const patch of [{ host: '127.0.0.1', port: 2527 }, { host: '::1', port: 2526 }, { host: '10.20.30.40', port: 2526 }]) {
    await assert.rejects(mailer.configure({ ...settings, ...patch }), { code: 'invalid_mail_host' });
  }
  assert.equal(calls.length, 0);
  await mailer.configure({ ...settings, host: '127.0.0.1', port: 2526 });
  assert.equal(calls[0].host, '127.0.0.1');
  assert.equal(calls[0].port, 2526);
});

test('configuração parcial preserva senha e usuário; troca de usuário exige nova senha', async t => {
  const { mailer, calls } = setup(t);
  await mailer.configure(settings);
  await mailer.configure({ fromName: 'Equipe', username: '', password: '', secure: true, port: 465 });
  assert.equal(calls.at(-1).auth.user, settings.username); assert.equal(calls.at(-1).auth.pass, password);
  assert.equal(calls.at(-1).secure, true); assert.equal(calls.at(-1).requireTLS, false);
  await assert.rejects(mailer.configure({ username: 'other@example.com' }), error => error.code === 'smtp_password_required');
  await mailer.configure({ clearAuthentication: true });
  assert.equal(mailer.status().passwordConfigured, false); assert.equal(calls.at(-1).auth, undefined);
});

test('convite inclui conteúdo escapado, escopo de acesso, validade e link de uso único', async t => {
  const { mailer, mails } = setup(t);
  await mailer.configure(settings);
  const sent = await mailer.sendInvitation(invitation({ name: 'Maria <img src=x>', workspaceName: 'Empresa & Filhos', inviterName: 'Gestor <script>', roleLabel: 'SDR & Vendas', permissionsSummary: ['Responder <conversas>', 'Ver "leads"'] }));
  assert.equal(sent.status, 'accepted'); assert.equal(sent.accepted, true); assert.ok(sent.sentAt); assert.equal(sent.messageId, '<fixture-id@example.com>');
  assert.equal(mails.length, 1);
  const message = mails[0];
  assert.equal(message.subject, '[CRM] Seu convite para Empresa & Filhos · Follow Leadz CRM');
  assert.equal(message.to.address, 'pessoa@example.com'); assert.equal(message.from.address, settings.fromEmail);
  assert.ok(message.html.includes('Maria &lt;img src=x&gt;')); assert.ok(!message.html.includes('<script>'));
  assert.ok(message.html.includes('Empresa &amp; Filhos')); assert.ok(message.html.includes('Responder &lt;conversas&gt;'));
  assert.ok(message.html.includes('horário de Brasília')); assert.ok(message.html.includes('criar senha'));
  assert.ok(message.html.includes('#token=fixture-one-time-token'));
  const [logo] = message.attachments;
  assert.equal(logo.cid, 'followleadz-crm-invitation@followleadz.com.br');
  assert.equal(logo.contentDisposition, 'inline');
  assert.equal(logo.contentType, 'image/png');
  assert.deepEqual(logo.content, readFileSync(new URL('../../web/brand/crm-logo-preview.png', import.meta.url)));
  assert.ok(message.html.includes(`src="cid:${logo.cid}"`));
  assert.ok(!message.html.includes('↗'));
  assert.ok(message.text.includes('Maria <img src=x>')); assert.ok(message.text.includes('Ver "leads"')); assert.ok(message.text.includes('uso único'));
  assert.ok(!message.text.includes(password)); assert.ok(!JSON.stringify(sent).includes('fixture-one-time-token'));
});

test('aceitação do destinatário é exigida e falhas SMTP não expõem credenciais', async t => {
  const { mailer, setResponse, setSendError } = setup(t);
  await mailer.configure(settings);
  for (const result of [{ accepted: [], rejected: ['pessoa@example.com'] }, { accepted: ['other@example.com'], rejected: [] }, { accepted: ['pessoa@example.com'], rejected: ['pessoa@example.com'] }, {}]) {
    setResponse(result);
    await assert.rejects(mailer.sendInvitation(invitation()), error => error.status === 502 && error.code === 'smtp_not_accepted');
  }
  setSendError(Object.assign(new Error(`provider echoes ${password}`), { code: 'EENVELOPE', response: `smtp-user@example.com ${password}` }));
  await assert.rejects(mailer.sendTest('pessoa@example.com'), error => error.code === 'smtp_recipient' && !JSON.stringify(error).includes(password) && !error.message.includes(password));
});

test('SMTP pode ser testado localmente mas convites exigem origem HTTPS acessível', async t => {
  const { mailer, mails } = setup(t);
  await mailer.configure({ ...settings, publicBaseUrl: 'http://localhost:3080' });
  assert.equal(mailer.status().localOnly, true);
  await mailer.sendTest('pessoa@example.com');
  await assert.rejects(mailer.sendInvitation(invitation({ url: 'http://localhost:3080/invite/workspace-fixture#token=local-token' })), error => error.status === 409 && error.code === 'public_url_required');
  assert.equal(mails.length, 1);
  await mailer.configure(settings);
  for (const url of ['https://evil.example.com/invite/workspace-fixture#token=abc', 'https://crm.example.com/invite/other-workspace#token=abc', 'https://crm.example.com/invite/workspace-fixture?token=abc', 'https://crm.example.com/invite/workspace-fixture#other=abc']) {
    await assert.rejects(mailer.sendInvitation(invitation({ url })), error => error.code === 'invalid_invitation_url');
  }
  await assert.rejects(mailer.sendInvitation(invitation({ expiresAt: '2020-01-01' })), error => error.code === 'invitation_expired');
  assert.equal(mails.length, 1);
});

test('rejeita injeção de cabeçalho, listas de destinatários e URL pública insegura antes do transporte', async t => {
  const { mailer, calls } = setup(t);
  for (const patch of [{ host: 'smtp.example.com\r\nBcc: a@b.com' }, { host: 'smtp://example.com' }, { fromName: 'Equipe\r\nBcc: a@b.com' }, { fromEmail: 'a@example.com,b@example.com' }, { publicBaseUrl: 'http://crm.example.com' }, { publicBaseUrl: 'https://user:password@crm.example.com' }, { publicBaseUrl: 'https://crm.example.com/path' }, { port: 70000 }]) {
    await assert.rejects(mailer.configure({ ...settings, ...patch }), error => error instanceof MailerError && error.status === 400);
  }
  assert.equal(calls.length, 0);
  await mailer.configure(settings);
  const count = calls.length;
  for (const to of ['pessoa@example.com\r\nBcc: other@example.com', 'one@example.com,two@example.com', 'invalid']) await assert.rejects(mailer.sendTest(to), error => error.code === 'invalid_mail_address' || error.code === 'invalid_mail_settings');
  assert.equal(calls.length, count);
});

test('um retorno vazio do teste não é tratado como conexão validada', async t => {
  const { mailer, setVerifyResult } = setup(t);
  setVerifyResult(undefined);
  await assert.rejects(mailer.configure(settings), error => error.code === 'smtp_not_verified');
  assert.equal(mailer.status().configured, false);
});

test('credenciais não atravessam empresas; remoção de configuração impede novos envios', async t => {
  const first = setup(t), second = setup(t);
  await first.mailer.configure(settings);
  assert.equal(second.mailer.status().configured, false);
  await assert.rejects(second.mailer.sendTest('pessoa@example.com'), error => error.status === 409);
  const stored = readFileSync(join(first.directory, 'mailer-settings.json'));
  writeFileSync(join(second.directory, 'mailer-settings.json'), stored);
  writeFileSync(join(second.directory, 'mail-vault.key'), readFileSync(join(first.directory, 'mail-vault.key')));
  assert.throws(() => createMailer({ directory: second.directory, workspaceId: 'another-workspace', transportFactory: second.transportFactory }), error => error.code === 'mail_storage');
  assert.equal((await first.mailer.clear()).configured, false);
  await assert.rejects(first.mailer.sendInvitation(invitation()), error => error.status === 409);
});

test('cofre ausente ou corrompido falha fechado sem revelar conteúdo', async t => {
  const { mailer, directory, transportFactory } = setup(t);
  await mailer.configure(settings);
  unlinkSync(join(directory, 'mail-vault.key'));
  assert.throws(() => createMailer({ directory, workspaceId: 'workspace-fixture', transportFactory }), error => error.code === 'mail_storage' && !error.message.includes(password));
  writeFileSync(join(directory, 'mail-vault.key'), Buffer.alloc(32));
  assert.throws(() => createMailer({ directory, workspaceId: 'workspace-fixture', transportFactory }), error => error.code === 'mail_storage');
});

test('relay da VPS aceita apenas a origem canônica e a lista privada de destinatários', async () => {
  const config = { password: 'senha-ficticia-de-teste', recipients: ['pessoa@example.com'] };
  assert.throws(() => createVpsAccountRelay({ origin: 'https://other.example.com', config }));
  const relay = createVpsAccountRelay({ origin: 'https://crm.followleadz.com.br', config });
  assert.equal(relay.allowsRecipient('pessoa@example.com'), true);
  assert.equal(relay.allowsRecipient('fora@example.com'), false);
  await assert.rejects(relay.invitation({ email: 'fora@example.com' }), { code: 'invalid_mail_address' });
  await assert.rejects(relay.recovery({ email: 'fora@example.com' }), { code: 'invalid_mail_address' });
  await assert.rejects(relay.passwordChange({ email: 'fora@example.com' }), { code: 'invalid_mail_address' });
});
