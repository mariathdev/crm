import { mountMfaPrompt, workspaceLoginUrl } from './auth-webauthn.js';

const byId = id => document.getElementById(id);
const pathMatch = location.pathname.match(/^\/invite\/(default|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i);
const workspaceId = pathMatch?.[1] ?? '';
let invitationToken = new URLSearchParams(location.hash.slice(1)).get('token') ?? '';
// The one-time secret stays in this page's memory, never in history or storage.
if (location.hash || location.search) history.replaceState(null, '', location.pathname);
let invitation = null;
let existingUser = false;
let authenticatedAsRecipient = false;
let submitting = false;
let inspectionVersion = 0;

class InvitationError extends Error {
  constructor(status, code) {
    super('Invitation request failed');
    this.status = status;
    this.code = code;
  }
}

async function request(path, data) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch('/api/invitations/' + path, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: controller.signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(data)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new InvitationError(response.status, result.code || result.errorCode || '');
    return result;
  } finally {
    clearTimeout(timeout);
  }
}

function clearPasswords() {
  byId('invite-password').value = '';
  byId('invite-password-confirm').value = '';
  updatePasswordFeedback();
}

function formError(message) {
  byId('form-message').textContent = message || '';
  byId('form-message').hidden = !message;
}

function unavailableMessage(code) {
  switch (code) {
    case 'invitation_expired': return 'Este convite expirou. Peça ao administrador da empresa para enviar um novo convite ao seu e-mail.';
    case 'invitation_revoked': return 'Este convite foi cancelado. Fale com o administrador da empresa para conferir seu acesso.';
    case 'invitation_used':
    case 'invitation_already_used': return 'Este convite já foi utilizado. Se você já criou seu acesso, entre com seu e-mail e sua senha.';
    case 'already_member': return 'Seu e-mail já faz parte desta equipe. Entre com seu e-mail e a senha da sua conta.';
    case 'invitation_no_permissions': return 'Peça ao administrador um novo convite com as permissões para acessar o CRM.';
    case 'invitation_invalid': return 'Este link de convite não é válido. Abra o link completo recebido por e-mail ou peça um novo convite ao administrador.';
    default: return 'Este convite expirou, foi cancelado ou já foi utilizado. Se você ainda não tem acesso, peça um novo convite ao administrador da empresa.';
  }
}

function showStatus(title, message, { retry = false, focus = false, discard = false } = {}) {
  byId('invite-loading').hidden = true;
  byId('invite-content').hidden = true;
  byId('invite-status').hidden = false;
  byId('status-title').textContent = title;
  byId('status-message').textContent = message;
  byId('retry-invite').hidden = !retry;
  if (discard) {
    invitationToken = '';
    invitation = null;
    byId('invite-name').value = '';
    byId('invite-email').value = '';
    clearPasswords();
  }
  if (focus) byId('status-title').focus();
}

function setText(id, value) {
  const target = byId(id);
  const text = typeof value === 'string' ? value : '';
  if (target.textContent !== text) target.textContent = text;
}

function updatePasswordFeedback() {
  const lengthHint = byId('password-length');
  const matchHint = byId('password-match');
  const password = byId('invite-password');
  const confirmation = byId('invite-password-confirm');
  lengthHint.hidden = matchHint.hidden = existingUser;
  if (existingUser) {
    password.removeAttribute('aria-invalid');
    confirmation.removeAttribute('aria-invalid');
    return;
  }
  const length = password.value.length;
  const longEnough = length >= 12 && length <= 256;
  const match = confirmation.value && password.value === confirmation.value;
  lengthHint.dataset.state = length === 0 ? 'empty' : longEnough ? 'valid' : 'invalid';
  matchHint.dataset.state = !confirmation.value ? 'empty' : match ? 'valid' : 'invalid';
  setText('password-length', length === 0 ? 'Pelo menos 12 caracteres.'
    : longEnough ? 'O tamanho da senha está adequado.'
      : length < 12 ? `Faltam ${12 - length} para atingir 12 caracteres.` : 'Use até 256 caracteres.');
  setText('password-match', !confirmation.value ? 'Digite a mesma senha.'
    : match ? 'As senhas coincidem.' : 'As senhas ainda não coincidem.');
  password.setAttribute('aria-invalid', String(length > 0 && !longEnough));
  confirmation.setAttribute('aria-invalid', String(Boolean(confirmation.value && !match)));
}

function acceptanceError(error) {
  if (error.code === 'mfa_origin_required' || error.status === 403) {
    return 'Abra o link recebido por e-mail diretamente no endereço oficial do CRM.';
  }
  if (error.status === 401) return 'A senha atual não confere. Confira a senha da sua conta.';
  if (error.status === 429) return 'Foram feitas muitas tentativas. Aguarde alguns minutos antes de tentar novamente.';
  if (error.code === 'invalid_invitation_name') return 'Confira seu nome. Use de 2 a 80 caracteres.';
  if (error.code === 'invalid_invitation_password') return 'Escolha uma senha de 12 a 256 caracteres.';
  if (error.status === 400 || error.status === 422) {
    return 'Confira o nome e a senha. Use de 2 a 80 caracteres no nome e de 12 a 256 na nova senha.';
  }
  if (error.status === 409) return 'Seu acesso mudou durante a tentativa. Abra o convite novamente para conferir o estado.';
  return 'O CRM não confirmou o aceite. Se você acabou de definir sua senha, tente entrar com ela. Se a conta não estiver ativa, abra o convite novamente.';
}

function renderInvitation(result) {
  invitation = result.invitation;
  existingUser = result.existingUser === true;
  authenticatedAsRecipient = existingUser && result.authenticatedAsRecipient === true;
  const workspaceName = invitation.workspaceName || result.workspace?.name || 'Sua empresa';
  setText('workspace-name', workspaceName);
  setText('workspace-avatar', workspaceName.trim().slice(0, 1).toLocaleUpperCase('pt-BR'));
  setText('invitation-role', invitation.roleLabel || invitation.jobRole || 'Integrante da equipe');
  const inviterName = invitation.inviterName || invitation.invitedByName || '';
  byId('inviter-name').hidden = !inviterName;
  setText('inviter-name', inviterName ? 'Convite de ' + inviterName : '');
  byId('invite-name').value = invitation.name || '';
  byId('invite-name').readOnly = false;
  byId('invite-email').value = invitation.email;
  const labels = [...new Set((Array.isArray(invitation.permissionLabels) ? invitation.permissionLabels : []).filter(label => typeof label === 'string' && label.trim()))];
  byId('permission-list').replaceChildren(...labels.map(label => {
    const li = document.createElement('li');
    li.textContent = label;
    return li;
  }));
  setText('permission-count', String(labels.length));
  setText('permission-note', labels.length ? 'Os acessos são definidos pelo administrador da empresa.' : 'Nenhuma permissão foi liberada neste convite. O administrador poderá ajustar seus acessos.');
  byId('permission-details').open = false;
  byId('identity-note').hidden = !existingUser;
  setText('identity-note-text', authenticatedAsRecipient
    ? 'Você já está conectado com o e-mail deste convite. Confirme abaixo para entrar nesta empresa com sua conta atual.'
    : 'Você já tem uma conta com este e-mail. Use sua senha atual para aceitar o convite. O nome informado será usado nesta empresa; sua senha continua a mesma.');
  byId('password-section').hidden = authenticatedAsRecipient;
  byId('invite-password').required = !authenticatedAsRecipient;
  byId('invite-password').minLength = existingUser ? 1 : 12;
  byId('invite-password').autocomplete = existingUser ? 'current-password' : 'new-password';
  byId('invite-password').placeholder = existingUser ? 'Sua senha atual de acesso' : 'Pelo menos 12 caracteres';
  byId('invite-password').setAttribute('aria-describedby', existingUser ? 'password-help' : 'password-length');
  setText('password-label', existingUser ? 'Sua senha atual' : 'Crie sua senha');
  byId('password-help').hidden = !existingUser;
  setText('password-help', existingUser ? 'Use a mesma senha que você já utiliza para entrar no Follow Leadz CRM.' : '');
  byId('confirm-password-row').hidden = existingUser;
  byId('invite-password-confirm').required = !existingUser;
  setText('submit-label', authenticatedAsRecipient ? 'Aceitar convite e entrar' : existingUser ? 'Entrar e aceitar convite' : 'Criar meu acesso e entrar');
  setText('invite-description', existingUser ? 'Sua conta pode fazer parte de mais uma equipe. Confira seus acessos.' : 'Confira os detalhes e crie uma senha só sua para começar.');
  const expiresAt = new Date(invitation.expiresAt || NaN);
  setText('invite-expiration', Number.isFinite(expiresAt.getTime())
    ? 'Convite válido até ' + new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'America/Sao_Paulo' }).format(expiresAt) + ' (horário de Brasília).'
    : '');
  updatePasswordFeedback();
  byId('invite-content').hidden = false;
  byId('invite-status').hidden = true;
}

async function inspectInvitation() {
  const version = ++inspectionVersion;
  byId('invite-loading').hidden = false;
  byId('invite-content').hidden = true;
  byId('invite-status').hidden = true;
  formError('');
  clearPasswords();
  if (!workspaceId || !invitationToken || invitationToken.length > 1024) {
    showStatus('Abra seu link de convite', 'Para preparar seu acesso, abra o link completo que recebeu por e-mail. Se ele não estiver disponível, peça um novo convite ao administrador da empresa.', { discard: true });
    return;
  }
  try {
    const result = await request('inspect', { workspaceId, token: invitationToken });
    if (version !== inspectionVersion) return;
    if (!result.invitation || typeof result.invitation.email !== 'string' || !result.invitation.email || result.invitation.workspaceId !== workspaceId) {
      throw new InvitationError(410, 'invitation_invalid');
    }
    renderInvitation(result);
  } catch (error) {
    if (version !== inspectionVersion) return;
    if ([400, 404, 410].includes(error.status) || error.code === 'invitation_no_permissions') {
      showStatus('Convite indisponível', unavailableMessage(error.code), { discard: true });
    } else {
      showStatus('Não conseguimos conferir o convite', error.status === 429
        ? 'Foram feitas muitas tentativas. Aguarde alguns minutos e tente abrir o convite novamente.'
        : 'A conexão com o CRM não respondeu. Confira sua conexão e tente novamente; seu convite ainda não foi aceito.', { retry: true });
    }
  } finally {
    if (version === inspectionVersion) byId('invite-loading').hidden = true;
  }
}

byId('retry-invite').addEventListener('click', inspectInvitation);
byId('invite-form').addEventListener('input', () => {
  updatePasswordFeedback();
  formError('');
});
byId('toggle-password').addEventListener('click', event => {
  const shown = byId('invite-password').type === 'text';
  byId('invite-password').type = shown ? 'password' : 'text';
  byId('invite-password-confirm').type = shown ? 'password' : 'text';
  event.currentTarget.textContent = shown ? 'Mostrar' : 'Ocultar';
  event.currentTarget.setAttribute('aria-label', shown ? 'Mostrar senha' : 'Ocultar senha');
  event.currentTarget.setAttribute('aria-pressed', String(!shown));
});

byId('invite-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (submitting || !invitation || !invitationToken) return;
  formError('');
  const name = byId('invite-name').value.trim();
  const password = byId('invite-password').value;
  if (name.length < 2 || name.length > 80) {
    formError('Informe seu nome com 2 a 80 caracteres.');
    byId('invite-name').focus();
    return;
  }
  if (!existingUser && (password.length < 12 || password.length > 256)) {
    formError('Crie uma senha com 12 a 256 caracteres.');
    byId('invite-password').focus();
    return;
  }
  if (!existingUser && password !== byId('invite-password-confirm').value) {
    formError('As senhas não coincidem. Confira os dois campos.');
    byId('invite-password-confirm').focus();
    return;
  }
  if (existingUser && !authenticatedAsRecipient && !password) {
    formError('Digite sua senha atual para confirmar seu acesso.');
    byId('invite-password').focus();
    return;
  }
  submitting = true;
  byId('invite-submit').disabled = true;
  const previousLabel = byId('submit-label').textContent;
  setText('submit-label', 'Preparando seu acesso…');
  byId('invite-form').setAttribute('aria-busy', 'true');
  try {
    const result = await request('accept', { workspaceId, token: invitationToken, name, ...(!authenticatedAsRecipient && { password }) });
    if (!result.mfa && !result.user?.id) throw new InvitationError(502, 'invitation_response_invalid');
    invitationToken = '';
    clearPasswords();
    if (result.mfa) {
      byId('invite-content').hidden = true;
      setText('invite-title', 'Confirme seu acesso');
      setText('invite-description', 'O convite foi aceito. Confirme sua chave de acesso para entrar na empresa.');
      mountMfaPrompt(byId('invite-content').parentElement, result.mfa, {
        submitClass: 'primary-button', alertClass: 'form-message', cancelClass: 'secondary-button', before: byId('invite-content'),
        onComplete: () => location.replace('/'), onCancel: () => location.replace(workspaceLoginUrl(workspaceId))
      });
      return;
    }
    location.replace('/');
  } catch (error) {
    clearPasswords();
    if ([404, 410].includes(error.status) || ['invitation_no_permissions', 'already_member'].includes(error.code)) {
      showStatus('Convite indisponível', unavailableMessage(error.code), { discard: true, focus: true });
    } else {
      formError(acceptanceError(error));
      if (!authenticatedAsRecipient) byId('invite-password').focus();
    }
    submitting = false;
    byId('invite-submit').disabled = false;
    setText('submit-label', previousLabel);
    byId('invite-form').removeAttribute('aria-busy');
  }
});

window.addEventListener('hashchange', () => {
  const incomingToken = new URLSearchParams(location.hash.slice(1)).get('token') ?? '';
  history.replaceState(null, '', location.pathname);
  if (submitting || !incomingToken) return;
  invitationToken = incomingToken;
  inspectInvitation();
});
window.addEventListener('pagehide', () => {
  invitationToken = '';
  clearPasswords();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) inspectInvitation();
});

inspectInvitation();
