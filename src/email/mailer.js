import nodemailer from 'nodemailer';
import SMTPConnection from 'nodemailer/lib/smtp-connection/index.js';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { isPublicAddress } from '../workflow/index.js';

export class MailerError extends Error {
  constructor(status, message, code = 'mail_error') { super(message); this.status = status; this.code = code; }
}
const fail = (status, message, code) => { throw new MailerError(status, message, code); };
const controls = /[\x00-\x1f\x7f]/;
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

function label(value, maximum, field, fallback = '') {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > maximum || controls.test(value)) fail(400, `${field}: informe um texto válido de até ${maximum} caracteres.`, 'invalid_mail_settings');
  return value.trim();
}
function email(value, field = 'E-mail') {
  const result = label(value, 254, field).toLowerCase();
  const [local, domain, extra] = result.split('@');
  if (!local || local.length > 64 || !domain || extra !== undefined || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..') || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain)) {
    fail(400, `${field}: informe um único endereço de e-mail válido.`, 'invalid_mail_address');
  }
  return result;
}
function baseUrl(value) {
  const raw = label(value, 300, 'Endereço público');
  let url;
  try { url = new URL(raw); } catch { fail(400, 'Informe o endereço HTTPS público do CRM.', 'invalid_public_url'); }
  const localOnly = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname) || (url.protocol !== 'https:' && !(localOnly && url.protocol === 'http:'))) fail(400, 'Use a origem HTTPS do CRM, sem caminho, usuário ou parâmetros. HTTP é permitido apenas em localhost para testes.', 'invalid_public_url');
  return { publicBaseUrl: url.origin, localOnly };
}
function normalize(input, previous) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail(400, 'Informe as configurações de envio de e-mail.', 'invalid_mail_settings');
  const host = label(input.host, 253, 'Servidor SMTP', previous?.host).toLowerCase();
  const strippedHost = host.replace(/^\[|\]$/g, '');
  if (!host || (!isIP(strippedHost) && !/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(host))) fail(400, 'Informe o nome ou IP do servidor SMTP, sem protocolo ou caminho.', 'invalid_mail_settings');
  const port = input.port === undefined ? previous?.port : Number(input.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(400, 'Informe uma porta SMTP entre 1 e 65535.', 'invalid_mail_settings');
  const secure = input.secure === undefined ? previous?.secure : input.secure;
  if (typeof secure !== 'boolean') fail(400, 'Selecione TLS direto ou STARTTLS para o servidor SMTP.', 'invalid_mail_settings');
  const fromName = label(input.fromName, 120, 'Nome do remetente', previous?.fromName || 'Follow Leadz CRM');
  const fromEmail = email(input.fromEmail ?? previous?.fromEmail, 'E-mail do remetente');
  const publicUrl = baseUrl(input.publicBaseUrl ?? previous?.publicBaseUrl);
  let username = previous?.credentials.username || '', password = previous?.credentials.password || '';
  if (input.clearAuthentication === true) { username = ''; password = ''; }
  else {
    const suppliedUsername = input.username === undefined ? '' : label(input.username, 320, 'Usuário SMTP');
    if (input.password !== undefined && (typeof input.password !== 'string' || input.password.length > 4096 || /[\r\n\x00]/.test(input.password))) fail(400, 'Informe uma senha SMTP válida.', 'invalid_mail_settings');
    if (suppliedUsername) {
      if (suppliedUsername !== username && !input.password) fail(400, 'Informe a senha para o novo usuário SMTP.', 'smtp_password_required');
      username = suppliedUsername;
    }
    if (input.password) password = input.password;
    if (password && !username) fail(400, 'Informe o usuário SMTP para esta senha.', 'invalid_mail_settings');
    if (username && !password) fail(400, 'Informe a senha SMTP.', 'smtp_password_required');
  }
  return { host: strippedHost, port, secure, fromName, fromEmail, ...publicUrl, credentials: { username, password }, verified: false, verifiedAt: null, lastError: null };
}
function safeFailure(error) {
  // Provider responses can echo credentials. Only fixed, locally authored messages leave this module.
  if (error instanceof MailerError) return error;
  const code = String(error?.code || '');
  if (code === 'EAUTH') return new MailerError(400, 'O servidor SMTP recusou o usuário ou a senha. Confira as credenciais.', 'smtp_authentication');
  if (/CERT|TLS|SSL/.test(code)) return new MailerError(502, 'Não foi possível validar a conexão segura com o servidor SMTP.', 'smtp_tls');
  if (['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'EDNS', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND'].includes(code)) return new MailerError(502, 'Não foi possível conectar ao servidor SMTP. Confira servidor, porta e TLS.', 'smtp_connection');
  if (['EENVELOPE', 'EMESSAGE'].includes(code)) {
    const failure = new MailerError(502, 'O servidor SMTP recusou o remetente ou o destinatário. Confira os endereços e as permissões de envio.', 'smtp_recipient');
    if (Number.isInteger(error.responseCode) && error.responseCode >= 400 && error.responseCode <= 599) failure.smtpRejected = true;
    return failure;
  }
  return new MailerError(502, 'O servidor SMTP não confirmou o envio. Verifique a configuração e tente novamente.', 'smtp_failed');
}
function maskedUsername(username) {
  if (!username) return '';
  const index = username.indexOf('@');
  return index > 0 ? `${username[0]}***@${username.slice(index + 1)}` : `${username[0]}***`;
}
function shell(content, preheader) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;background:#F3F6FC;color:#1A2744;font-family:Arial,Helvetica,sans-serif"><div style="display:none;max-height:0;overflow:hidden">${escapeHtml(preheader)}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:40px 16px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;border:1px solid #DFE7F5;border-radius:20px;background:#fff;overflow:hidden"><tr><td style="padding:30px 36px;background:#0C1738;color:#fff"><table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="width:48px;height:48px;border-radius:12px;background:#3478F6;text-align:center;font-size:29px;font-weight:700;color:#fff">↗</td><td style="padding-left:15px"><div style="font-size:21px;font-weight:700;letter-spacing:-0.4px">Follow Leadz <span style="color:#91B8FF">CRM</span></div><div style="font-size:10px;letter-spacing:2px;color:#91B8FF;margin-top:5px">CONEXÕES QUE CONVERTEM</div></td></tr></table></td></tr><tr><td style="padding:32px 36px;line-height:1.65;font-size:15px">${content}</td></tr><tr><td style="padding:22px 36px;background:#F7F9FD;border-top:1px solid #E5ECF8;font-size:12px;line-height:1.6;color:#66748D">Follow Leadz CRM · Relacionamentos que geram crescimento.<br>Esta é uma mensagem automática. Não compartilhe links de acesso.</td></tr></table></td></tr></table></body></html>`;
}

function createSmtpTransport({ localTestPort, resolver, transportFactory }) {
  async function pinnedHost({ host, port }) {
    if (host === '127.0.0.1' && port === localTestPort) return host;
    let timeout;
    let addresses;
    try {
      addresses = isIP(host) ? [{ address: host }] : await Promise.race([
        resolver(host, { all: true, verbatim: true }),
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new MailerError(502, 'A consulta DNS do servidor SMTP excedeu o prazo.', 'smtp_connection')), 10000);
        })
      ]);
    } finally { clearTimeout(timeout); }
    if (!addresses.length || addresses.some(record => !isPublicAddress(record.address))) {
      fail(400, 'O servidor SMTP precisa resolver para um endereço público permitido.', 'invalid_mail_host');
    }
    return addresses[0].address;
  }
  async function withTransport(settings, operation) {
    let transport;
    try {
      const host = await pinnedHost(settings);
      const tls = { rejectUnauthorized: true, minVersion: 'TLSv1.2' };
      if (!isIP(settings.host)) tls.servername = settings.host;
      transport = await transportFactory({ host, port: settings.port, secure: settings.secure, requireTLS: !settings.secure, auth: settings.credentials.username ? { user: settings.credentials.username, pass: settings.credentials.password } : undefined, tls, connectionTimeout: 10000, greetingTimeout: 15000, socketTimeout: 20000, logger: false, debug: false, disableFileAccess: true, disableUrlAccess: true });
      return await operation(transport);
    } catch (error) { throw safeFailure(error); }
    finally { try { transport?.close?.(); } catch {} }
  }
  async function send(settings, to, subject, text, html, messageId, attachments) {
    return withTransport(settings, async transport => {
      const result = await transport.sendMail({ from: { name: settings.fromName, address: settings.fromEmail }, to: { address: to }, subject: `[CRM] ${subject}`, text, html, messageId, attachments, disableFileAccess: true, disableUrlAccess: true });
      const recipientMatches = entry => String(typeof entry === 'string' ? entry : entry?.address || '').trim().toLowerCase() === to;
      if (!Array.isArray(result?.accepted) || !result.accepted.some(recipientMatches) || result.rejected?.some(recipientMatches)) fail(502, 'O servidor SMTP não aceitou o destinatário. O convite não foi confirmado como enviado.', 'smtp_not_accepted');
      const acceptedId = typeof result.messageId === 'string' && !controls.test(result.messageId) ? result.messageId.slice(0, 250) : null;
      return { status: 'accepted', accepted: true, sentAt: new Date().toISOString(), messageId: acceptedId };
    });
  }
  return { withTransport, send, pinnedHost };
}

function invitationMessage(settings, workspaceId, { to, name, workspaceName, inviterName, roleLabel, permissionsSummary, url, expiresAt }) {
  const recipient = email(to, 'Destinatário');
  if (settings.localOnly) fail(409, 'Configure um endereço público HTTPS do CRM antes de enviar convites. Links de localhost funcionam apenas neste computador.', 'public_url_required');
  let inviteUrl;
  try { inviteUrl = new URL(url); } catch { fail(400, 'O link de convite não é válido.', 'invalid_invitation_url'); }
  if (inviteUrl.origin !== settings.publicBaseUrl || inviteUrl.protocol !== 'https:' || inviteUrl.username || inviteUrl.password || inviteUrl.search || !inviteUrl.pathname.startsWith('/invite/') || !/^#token=[^\s]+$/.test(inviteUrl.hash) || (workspaceId && inviteUrl.pathname !== `/invite/${encodeURIComponent(workspaceId)}`)) fail(400, 'O link de convite deve usar o endereço público configurado para esta empresa.', 'invalid_invitation_url');
  const person = label(name, 160, 'Nome'), company = label(workspaceName, 160, 'Empresa'), inviter = label(inviterName, 160, 'Quem convidou'), role = label(roleLabel, 160, 'Função');
  const expiry = new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime()) || expiry.getTime() <= Date.now()) fail(400, 'O convite está expirado. Gere um novo convite.', 'invitation_expired');
  const expiryLabel = expiry.toLocaleString('pt-BR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }) + ' (horário de Brasília)';
  const summaries = Array.isArray(permissionsSummary) ? permissionsSummary.slice(0, 80).map(item => label(item, 180, 'Permissão')) : permissionsSummary ? [label(permissionsSummary, 1500, 'Permissões')] : [];
  const permissionText = summaries.length ? `\nPermissões concedidas:\n${summaries.map(item => `• ${item}`).join('\n')}\n` : '';
  const text = `Olá, ${person || 'você'}!\n\n${inviter || 'A administração'} convidou você para ${company || 'uma equipe'} no Follow Leadz CRM.\nFunção: ${role || 'Integrante da equipe'}.\n${permissionText}\nCrie sua senha e aceite o convite neste link pessoal:\n${inviteUrl.href}\n\nO convite expira em ${expiryLabel}. O link é de uso único. Não o compartilhe.\n\nSe você não esperava este convite, ignore esta mensagem. Sua conta só será ativada quando você aceitar.\n\nFollow Leadz CRM`;
  const address = escapeHtml(inviteUrl.href);
  const permissions = summaries.length
    ? `<ul style="padding-left:22px;margin:8px 0 0">${summaries.map(item => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
    : '';
  const content = `<p style="margin:0 0 14px;overflow-wrap:anywhere;word-break:break-word">Olá, <strong>${escapeHtml(person || 'você')}</strong>.</p>
          <p style="margin:0 0 18px;overflow-wrap:anywhere;word-break:break-word">${escapeHtml(inviter || 'A administração')} convidou você para acessar o CRM de <strong>${escapeHtml(company || 'uma equipe')}</strong>. Defina sua senha para ativar a conta.</p>
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 22px">
            <tr><td bgcolor="#eff3fc" style="padding:12px 16px;border:1px solid #d6ddea;border-radius:6px;font-size:14px;overflow-wrap:anywhere">
              Função na equipe <strong>${escapeHtml(role || 'Integrante da equipe')}</strong>
              ${permissions}
            </td></tr>
          </table>
          <table role="presentation" cellspacing="0" cellpadding="0">
            <tr><td bgcolor="#214ee0" style="border-radius:6px">
              <a href="${address}" style="display:inline-block;border:12px solid #214ee0;padding:0 8px;color:#ffffff;font-weight:bold;text-decoration:none">Aceitar convite e criar senha</a>
            </td></tr>
          </table>
          <p style="margin:18px 0 0;font-size:14px">Convite de uso único, válido até <strong>${escapeHtml(expiryLabel)}</strong>.</p>
          <p style="margin:10px 0 0;font-size:14px">Se o botão não abrir, acesse o <a href="${address}" style="color:#2046ae;text-decoration:underline">link do convite</a>.</p>`;
  return {
    recipient,
    subject: `Seu convite para ${company || 'a equipe'} · Follow Leadz CRM`,
    ...accountSecurityMessage({
      title: 'Seu convite para o CRM',
      preheader: `Aceite o convite de ${company || 'uma equipe'} e crie sua senha.`,
      text,
      content,
      notice: 'Se você não esperava este convite, ignore esta mensagem. Não compartilhe seu link.',
      cid: 'followleadz-crm-invitation@followleadz.com.br',
    }),
  };
}

function accountSecurityMessage({ title, preheader, text, content, notice, cid = 'followleadz-crm-recovery@followleadz.com.br' }) {
  const html = `<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body bgcolor="#eff3fc" style="margin:0;background-color:#eff3fc;color:#0c1738;font-family:Arial,Helvetica,sans-serif">
  <div style="display:none;max-height:0;overflow:hidden" aria-hidden="true">${escapeHtml(preheader)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
    <tr><td align="center" style="padding:24px 12px">
      <table role="presentation" width="600" cellspacing="0" cellpadding="0" bgcolor="#ffffff" style="width:100%;max-width:600px;background-color:#ffffff;border:1px solid #d6ddea">
        <tr><td style="padding:24px 28px">
          <img src="cid:${cid}" width="192" height="44" alt="Follow Leadz CRM" style="display:block;border:0;color:#0c1738;font-size:17px;font-weight:bold">
        </td></tr>
        <tr><td bgcolor="#325ad0" height="4" style="height:4px;line-height:4px;font-size:0">&nbsp;</td></tr>
        <tr><td style="padding:28px;color:#0c1738;font-size:16px;line-height:1.55">
          <h1 style="margin:0 0 12px;font-size:27px;line-height:1.2">${title}</h1>
          ${content}
        </td></tr>
        <tr><td bgcolor="#eff3fc" style="padding:18px 28px;color:#374765;font-size:14px;line-height:1.5">
          ${notice}<br>Esta é uma mensagem automática.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  return {
    text, html, attachments: [{
      filename: 'follow-leadz-crm.png', content: readFileSync(new URL('../../web/brand/crm-logo-preview.png', import.meta.url)),
      contentType: 'image/png', contentDisposition: 'inline', cid,
    }],
  };
}

function recoveryMessage(link, expiresAt) {
  const expires = new Intl.DateTimeFormat('pt-BR', {
    dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo',
  }).format(expiresAt);
  const title = 'Redefina sua senha';
  const instruction = 'Defina uma nova senha. Se sua conta tiver uma chave de acesso cadastrada, confirme a alteração com ela.';
  const expiry = 'O link é de uso único e expira em ' + expires + ' (horário de Brasília).';
  const notice = 'Se você não solicitou a recuperação, ignore este e-mail. Não compartilhe o link.';
  const address = escapeHtml(link);
  const text = ['Follow Leadz CRM', title, instruction, link, expiry, notice, 'Esta é uma mensagem automática.'].join('\n\n');
  const content = `<p style="margin:0 0 20px">${instruction}</p>
          <table role="presentation" cellspacing="0" cellpadding="0">
            <tr><td bgcolor="#214ee0" style="border-radius:6px">
              <a href="${address}" style="display:inline-block;border:12px solid #214ee0;padding:0 8px;color:#ffffff;font-weight:bold;text-decoration:none">Redefinir senha</a>
            </td></tr>
          </table>
          <p style="margin:18px 0 0;font-size:14px">${expiry}</p>
          <p style="margin:10px 0 0;font-size:14px">Se o botão não abrir, use o <a href="${address}" style="color:#2046ae;text-decoration:underline">link de recuperação</a>.</p>`;
  return accountSecurityMessage({ title, preheader: instruction, text, content, notice });
}

async function sendAuthorizedAccountMail(settings, { recipient, subject, text, html, attachments }, authorize, host = settings.host) {
  const formatter = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  const { message } = await formatter.sendMail({
    from: { name: settings.fromName, address: settings.fromEmail }, to: { address: recipient },
    subject: '[CRM] ' + subject, text, html, attachments,
    disableFileAccess: true, disableUrlAccess: true,
  });
  const unconfirmed = () => new MailerError(502, 'O servidor não confirmou o envio do e-mail.', 'password_change_smtp');
  return new Promise((resolve, reject) => {
    const connection = new SMTPConnection({
      host, port: settings.port, secure: false, requireTLS: true,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2', ...(!isIP(settings.host) && { servername: settings.host }) },
      connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 10000, logger: false, debug: false,
    });
    let settled = false;
    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      connection.close();
      if (error) reject(safeFailure(error));
      else resolve(result);
    }
    const deadline = setTimeout(() => finish(unconfirmed()), 16000);
    connection.on('error', finish);
    connection.once('end', () => finish(unconfirmed()));
    connection.connect(() => {
      void (async () => {
        if (!connection.secure) throw unconfirmed();
        if (settings.credentials.username) await new Promise((resolve, reject) => {
          connection.login({ user: settings.credentials.username, pass: settings.credentials.password }, error => {
            if (error) reject(error);
            else resolve();
          });
        });
        const approved = await authorize();
        if (settled) return;
        if (!approved) { finish(null, { accepted: false }); return; }
        connection.send({ from: settings.fromEmail, to: [recipient], size: message.length }, message, (error, receipt) => {
          if (error) { finish(error); return; }
          if (receipt?.rejected?.includes(recipient)) {
            const refusal = new MailerError(502, 'O servidor SMTP recusou o destinatário.', 'smtp_not_accepted');
            refusal.smtpRejected = true;
            finish(refusal);
            return;
          }
          if (!receipt?.accepted?.includes(recipient)) { finish(unconfirmed()); return; }
          finish(null, { accepted: true });
        });
      })().catch(finish);
    });
  });
}

function makeRecoveryMail(origin, recipient, token, expiresAt) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
    fail(400, 'O link de recuperação expirou.', 'recovery_expired');
  }
  const link = new URL('/login#recovery=' + token, origin).href;
  return { recipient, subject: 'Recuperação de conta · Follow Leadz CRM', ...recoveryMessage(link, expiresAt) };
}

function makePasswordChangeMail(recipient, code, expiresAt) {
  if (!/^[A-Za-z0-9_-]{24}$/.test(code) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
    fail(400, 'O código de confirmação expirou.', 'password_change_code_invalid');
  }
  const title = 'Confirme a troca de senha';
  const note = 'Copie o código para o CRM. Ele vale por 15 minutos e só pode ser usado na sessão que solicitou a troca.';
  const fallback = 'Se você não solicitou a troca, ignore esta mensagem.';
  const text = ['Follow Leadz CRM', title, note, code, fallback].join('\n\n');
  const content = '<p>' + note + '</p><p><strong>Código de confirmação</strong><br><code>'
    + escapeHtml(code) + '</code></p>';
  const { html, attachments } = accountSecurityMessage({ title, preheader: note, text, content, notice: fallback });
  return { recipient, subject: 'Confirme sua troca de senha · Follow Leadz CRM', text, html, attachments };
}

export function createVpsAccountRelay({ origin, config }) {
  if (origin !== 'https://crm.followleadz.com.br' || !Array.isArray(config?.recipients)
    || config.recipients.length < 1 || config.recipients.length > 20 || typeof config.password !== 'string' || !config.password) {
    throw new Error('Confira a configuração privada do SMTP de contas da VPS.');
  }
  const recipients = new Set(config.recipients.map(address => email(address)));
  if ([...recipients].some(address => address.endsWith('.test'))) throw new Error('Use destinatários reais no SMTP de contas da VPS.');
  const address = 'noreply@followleadz.com.br';
  const settings = normalize({ host: 'mail.followleadz.com.br', port: 587, secure: false, fromEmail: address,
    username: address, password: config.password, publicBaseUrl: origin }, null);
  const { pinnedHost } = createSmtpTransport({ resolver: lookup, transportFactory: options => nodemailer.createTransport(options) });
  const allowsRecipient = address => recipients.has(address);
  function requireRecipient(value) {
    const recipient = email(value, 'Destinatário');
    if (!allowsRecipient(recipient)) fail(400, 'Este destinatário de contas não está autorizado.', 'invalid_mail_address');
    return recipient;
  }
  return Object.freeze({
    allowsRecipient,
    async invitation(invite) {
      const to = requireRecipient(invite.email);
      const url = new URL('/invite/' + encodeURIComponent(invite.workspaceId) + '#token=' + invite.token, origin).href;
      const prepared = invitationMessage(settings, invite.workspaceId, {
        ...invite, to, url, inviterName: invite.invitedByName, permissionsSummary: invite.permissionLabels,
      });
      return sendAuthorizedAccountMail(settings, prepared, invite.authorize, await pinnedHost(settings));
    },
    async passwordChange({ email: address, code, expiresAt, authorize }) {
      const message = makePasswordChangeMail(requireRecipient(address), code, expiresAt);
      return sendAuthorizedAccountMail(settings, message, authorize, await pinnedHost(settings));
    },
    async recovery({ email: address, token, expiresAt, authorize }) {
      const message = makeRecoveryMail(origin, requireRecipient(address), token, expiresAt);
      return sendAuthorizedAccountMail(settings, message, authorize, await pinnedHost(settings));
    },
  });
}

export function createSyntheticAuthRelay({ port, origin }) {
  const url = URL.parse(origin ?? '');
  if (!url?.hostname.endsWith('.test') || url.protocol !== 'https:' || origin !== url.origin
    || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error('O relay sintético exige uma origem HTTPS .test e uma porta local válida.');
  }
  const { send } = createSmtpTransport({ localTestPort: port, resolver: lookup, transportFactory: options => nodemailer.createTransport(options) });
  const settings = normalize({ host: '127.0.0.1', port, secure: false, fromEmail: 'noreply@crm.example.test', publicBaseUrl: origin }, null);
  function syntheticAddress(value) {
    const address = email(value, 'Destinatário');
    if (!address.endsWith('.test')) fail(400, 'O relay aceita apenas destinatários sintéticos.', 'invalid_mail_address');
    return address;
  }
  return {
    outbound({ fromAddress, to, subject, text, messageId }) {
      return send({ ...settings, fromEmail: syntheticAddress(fromAddress) }, syntheticAddress(to),
        subject, text, undefined, messageId);
    },
    async invitation(invite) {
      const address = syntheticAddress(invite.email);
      const link = new URL(`/invite/${encodeURIComponent(invite.workspaceId)}#token=${invite.token}`, origin);
      const { recipient, subject, text, html, attachments } = invitationMessage(settings, invite.workspaceId, {
        ...invite, to: address, url: link.href, inviterName: invite.invitedByName, permissionsSummary: invite.permissionLabels
      });
      return send(settings, recipient, subject, text, html, undefined, attachments);
    },
    async passwordChange({ email: address, code, expiresAt, authorize }) {
      return sendAuthorizedAccountMail(settings, makePasswordChangeMail(syntheticAddress(address), code, expiresAt), authorize);
    },
    async recovery({ email: address, token, expiresAt, authorize }) {
      const message = makeRecoveryMail(origin, syntheticAddress(address), token, expiresAt);
      return sendAuthorizedAccountMail(settings, message, authorize);
    }
  };
}

/** SMTP acceptance is reported explicitly; acceptance never guarantees delivery to an inbox. */
export function createMailer({ directory, workspaceId, localTestPort, resolver = lookup,
  transportFactory = options => nodemailer.createTransport(options) }) {
  if (!directory || typeof directory !== 'string') throw new TypeError('A mailer directory is required.');
  if (typeof transportFactory !== 'function') throw new TypeError('A transport factory is required.');
  const { withTransport, send } = createSmtpTransport({ localTestPort, resolver, transportFactory });
  const settingsFile = join(directory, 'mailer-settings.json');
  const keyFile = join(directory, 'mail-vault.key');
  let current = null, closed = false, queue = Promise.resolve();
  const storageError = () => new MailerError(500, 'Não foi possível ler ou salvar a configuração protegida de e-mail. Verifique o armazenamento do servidor.', 'mail_storage');
  function key(create = false) {
    try {
      if (!existsSync(keyFile)) {
        if (!create) throw storageError();
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const fd = openSync(keyFile, 'wx', 0o600);
        try { writeFileSync(fd, randomBytes(32)); } finally { closeSync(fd); }
      }
      const value = readFileSync(keyFile);
      if (value.length !== 32) throw storageError();
      chmodSync(keyFile, 0o600);
      return value;
    } catch { throw storageError(); }
  }
  function write(value) {
    const temporary = `${settingsFile}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key(true), iv);
      cipher.setAAD(Buffer.from(`follow-leadz-mail:${workspaceId || ''}`));
      const encrypted = Buffer.concat([cipher.update(JSON.stringify(value.credentials), 'utf8'), cipher.final()]);
      const { credentials, ...publicSettings } = value;
      writeFileSync(temporary, JSON.stringify({ version: 1, ...publicSettings, vault: { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: encrypted.toString('base64') } }), { mode: 0o600 });
      renameSync(temporary, settingsFile);
      chmodSync(settingsFile, 0o600);
    } catch { try { unlinkSync(temporary); } catch {} throw storageError(); }
  }
  if (existsSync(settingsFile)) {
    try {
      const stored = JSON.parse(readFileSync(settingsFile, 'utf8'));
      if (stored.version !== 1 || !stored.vault) throw storageError();
      const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(stored.vault.iv, 'base64'));
      decipher.setAAD(Buffer.from(`follow-leadz-mail:${workspaceId || ''}`));
      decipher.setAuthTag(Buffer.from(stored.vault.tag, 'base64'));
      const credentials = JSON.parse(Buffer.concat([decipher.update(Buffer.from(stored.vault.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
      current = { ...normalize({ ...stored, ...credentials }, null), verified: stored.verified === true, verifiedAt: stored.verifiedAt || null, lastError: stored.lastError || null };
    } catch { throw storageError(); }
  }
  function status() {
    if (!current) return { configured: false, verified: false, verifiedAt: null, lastError: null, host: '', port: 587, secure: false, fromName: 'Follow Leadz CRM', fromEmail: '', sender: '', usernameMasked: '', passwordConfigured: false, publicBaseUrl: '', localOnly: false };
    const { host, port, secure, fromName, fromEmail, verified, verifiedAt, lastError, publicBaseUrl, localOnly, credentials } = current;
    return { configured: true, verified, verifiedAt, lastError, host, port, secure, fromName, fromEmail, sender: fromName ? `${fromName} <${fromEmail}>` : fromEmail, usernameMasked: maskedUsername(credentials.username), passwordConfigured: Boolean(credentials.password), publicBaseUrl, localOnly };
  }
  function serial(operation) {
    const pending = queue.then(() => { if (closed) fail(503, 'O serviço de e-mail está encerrado.', 'mailer_closed'); return operation(); });
    queue = pending.catch(() => {});
    return pending;
  }
  function configured() {
    if (!current) fail(409, 'Configure o envio de e-mail antes de enviar convites.', 'mail_not_configured');
    return current;
  }

  return {
    status,
    configure(input) { return serial(async () => {
      const candidate = normalize(input, current);
      await withTransport(candidate, async transport => { if (await transport.verify() !== true) fail(502, 'O servidor SMTP não confirmou a conexão.', 'smtp_not_verified'); });
      candidate.verified = true; candidate.verifiedAt = new Date().toISOString();
      write(candidate); current = candidate;
      return status();
    }); },
    test() { return serial(async () => {
      const settings = configured();
      try {
        await withTransport(settings, async transport => { if (await transport.verify() !== true) fail(502, 'O servidor SMTP não confirmou a conexão.', 'smtp_not_verified'); });
        const updated = { ...settings, verified: true, verifiedAt: new Date().toISOString(), lastError: null };
        write(updated); current = updated;
        return status();
      } catch (error) {
        const failure = safeFailure(error);
        const updated = { ...settings, verified: false, lastError: failure.message };
        try { write(updated); current = updated; } catch {}
        throw failure;
      }
    }); },
    sendTest(to) { return serial(async () => {
      const settings = configured(), recipient = email(to, 'Destinatário');
      return send(settings, recipient, 'Teste de envio · Follow Leadz CRM', 'Sua configuração de e-mail do Follow Leadz CRM está funcionando.\n\nO servidor SMTP aceitou esta mensagem de teste. A entrega na caixa de entrada depende do provedor e dos filtros do destinatário.', shell('<h1 style="font-size:24px;line-height:1.3;margin:0 0 20px">Conexão de e-mail confirmada</h1><p>Seu servidor SMTP aceitou esta mensagem de teste do <strong>Follow Leadz CRM</strong>.</p><p style="color:#66748D">A entrega na caixa de entrada depende do provedor e dos filtros do destinatário.</p>', 'Teste da configuração de e-mail do Follow Leadz CRM.'));
    }); },
    sendInvitation(input) { return serial(async () => {
      const settings = configured();
      const { recipient, subject, text, html, attachments } = invitationMessage(settings, workspaceId, input);
      return send(settings, recipient, subject, text, html, undefined, attachments);
    }); },
    clear() { return serial(() => { try { if (existsSync(settingsFile)) unlinkSync(settingsFile); } catch { throw storageError(); } current = null; return status(); }); },
    close() { closed = true; }
  };
}
