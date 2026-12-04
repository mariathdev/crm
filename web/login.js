import { mountMfaPrompt, workspaceLoginUrl } from './auth-webauthn.js';

const byId = id => document.getElementById(id);
const targetWorkspace = new URLSearchParams(location.search).get('workspace');
const returnToLogin = workspaceLoginUrl(targetWorkspace);
function accessLink() {
  const params = new URLSearchParams(location.hash.slice(1));
  const recovery = params.get('recovery');
  return { token: recovery || params.get('setup') || '', recovery: Boolean(recovery) };
}
let link = accessLink();
if (location.hash) history.replaceState(null, '', returnToLogin);
let setupMode = false;
let submitting = false;
window.addEventListener('hashchange', () => {
  const incoming = accessLink();
  if (!incoming.token) return;
  history.replaceState(null, '', returnToLogin);
  if (submitting) return;
  link = incoming;
  byId('connected-identities').hidden = true;
  loadStatus();
});

function showError(id, message) {
  byId(id).textContent = message ?? '';
  byId(id).hidden = !message;
}
async function api(path, data) {
  const response = await fetch('/api/auth/' + path, {
    credentials: 'same-origin', cache: 'no-store',
    ...(data && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
  }).catch(() => {
    throw new Error('Não foi possível conectar ao CRM. Confira sua conexão e tente novamente.');
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || 'Não foi possível concluir o acesso. Tente novamente.'), { code: result.code });
  return result;
}
async function loadStatus({ restoreFocus = false } = {}) {
  byId('access-loading').hidden = false;
  byId('access-form').hidden = true;
  byId('first-access-note').hidden = true;
  byId('recovery-help').hidden = true;
  byId('retry-status').hidden = true;
  showError('access-error');
  try {
    const status = await api('status');
    const initialized = status.initialized;
    setupMode = Boolean(link.token) && initialized === link.recovery;
    byId('access-title').textContent = setupMode ? (link.recovery ? 'Recupere seu acesso.' : 'Seu primeiro acesso.')
      : !initialized ? 'Vamos começar?' : 'Bem-vindo de volta.';
    byId('access-description').textContent = setupMode
      ? link.recovery ? 'Informe seu e-mail e defina uma nova senha. Se sua conta tiver uma chave de acesso cadastrada, confirme com ela.'
        : 'Informe o e-mail definido pelo responsável pela instalação e crie sua senha.'
      : !initialized ? 'Defina o acesso do responsável por esta instalação.'
        : returnToLogin === '/login' ? '' : 'Entre para acessar a conta de trabalho selecionada.';
    byId('access-description').hidden = !byId('access-description').textContent;
    byId('confirm-password-row').hidden = !setupMode;
    byId('confirm-password').required = setupMode;
    byId('toggle-password').setAttribute('aria-controls', setupMode ? 'access-password confirm-password' : 'access-password');
    byId('password-help').hidden = !setupMode;
    byId('password-label').textContent = setupMode ? 'Crie sua senha' : 'Senha';
    byId('access-password').autocomplete = setupMode ? 'new-password' : 'current-password';
    byId('access-password').minLength = setupMode ? 12 : 1;
    if (setupMode) byId('access-password').setAttribute('aria-describedby', 'password-help');
    else byId('access-password').removeAttribute('aria-describedby');
    byId('submit-label').textContent = setupMode ? 'Criar senha e entrar' : 'Entrar no CRM';
    byId('access-form').hidden = !initialized && !setupMode;
    byId('first-access-note').hidden = initialized || setupMode;
    byId('recovery-help').hidden = !initialized || setupMode;
    byId('email-recovery-form').hidden = status.emailRecoveryAvailable !== true;
    byId('operator-recovery-help').hidden = status.emailRecoveryAvailable === true;
    if (!setupMode) link = { token: '', recovery: false };
    const desktopKeyboard = matchMedia('(min-width: 751px) and (min-height: 501px) and (pointer: fine)').matches;
    if (!byId('access-form').hidden && (setupMode || restoreFocus || desktopKeyboard)) {
      const email = byId('access-email');
      (setupMode || !email.value ? email : byId('access-password')).focus({ preventScroll: true });
    }
  } catch (error) {
    showError('access-error', error.message || 'Não foi possível conectar ao CRM. Confira se o servidor continua aberto.');
    byId('retry-status').hidden = false;
  } finally {
    byId('access-loading').hidden = true;
  }
}
byId('retry-status').onclick = () => loadStatus({ restoreFocus: true });
byId('recovery-help').addEventListener('toggle', () => {
  const email = byId('access-email');
  const recovery = byId('recovery-email');
  if (byId('recovery-help').open && !byId('email-recovery-form').hidden && !recovery.value && email.validity.valid) {
    recovery.value = email.value;
  }
});
byId('email-recovery-form').onsubmit = async event => {
  event.preventDefault();
  const button = byId('email-recovery-submit');
  if (button.disabled) return;
  button.disabled = true;
  const label = button.textContent;
  button.textContent = 'Solicitando…';
  showError('email-recovery-result');
  try {
    await api('recovery/request', { email: byId('recovery-email').value });
    showError('email-recovery-result', 'Se o e-mail estiver habilitado para recuperação, você receberá um link para continuar.');
  } catch (error) {
    showError('email-recovery-result', error.message);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
};
byId('toggle-password').onclick = event => {
  const shown = byId('access-password').type === 'text';
  byId('access-password').type = shown ? 'password' : 'text';
  byId('confirm-password').type = shown ? 'password' : 'text';
  event.currentTarget.setAttribute('aria-pressed', String(!shown));
};
byId('access-form').addEventListener('input', () => {
  byId('confirm-password').removeAttribute('aria-invalid');
  byId('confirm-password').removeAttribute('aria-describedby');
  showError('access-message');
});
byId('access-form').onsubmit = async event => {
  event.preventDefault();
  if (submitting) return;
  showError('access-message');
  byId('other-workspace').hidden = true;
  const password = byId('access-password').value;
  if (setupMode && password !== byId('confirm-password').value) {
    showError('access-message', 'As senhas não coincidem. Confira os dois campos.');
    byId('confirm-password').setAttribute('aria-invalid', 'true');
    byId('confirm-password').setAttribute('aria-describedby', 'access-message');
    byId('confirm-password').focus();
    return;
  }
  submitting = true;
  byId('access-submit').disabled = true;
  const label = byId('submit-label').textContent;
  byId('submit-label').textContent = setupMode ? 'Preparando seu acesso…' : 'Entrando…';
  try {
    const result = await api(setupMode ? 'setup' : 'login', {
      email: byId('access-email').value, password,
      ...(!setupMode && returnToLogin !== '/login' && { workspaceId: targetWorkspace }),
      ...(setupMode && { token: link.token })
    });
    link = { token: '', recovery: false };
    byId('access-password').value = '';
    byId('confirm-password').value = '';
    if (result.recovered && !result.mfa) {
      await loadStatus({ restoreFocus: true });
      showError('access-message', 'Senha redefinida. Entre com a nova senha.');
      byId('access-submit').disabled = false;
      submitting = false;
      return;
    }
    if (result.mfa) {
      byId('access-form').hidden = true;
      byId('connected-identities').hidden = true;
      byId('recovery-help').hidden = true;
      byId('access-description').hidden = false;
      byId('access-title').textContent = 'Confirme seu acesso';
      byId('access-description').textContent = result.mfa.type === 'totp'
        ? 'Sua conta exige o código do autenticador.' : 'Sua conta exige uma chave de acesso.';
      const prompt = mountMfaPrompt(byId('access-form').parentElement, result.mfa, {
        submitClass: 'login-primary', alertClass: 'login-error', cancelClass: 'login-secondary', before: byId('access-form'),
        onComplete: () => location.replace('/'), onCancel: () => location.replace(returnToLogin)
      });
      prompt.classList.add('login-mfa');
      return;
    }
    location.replace('/');
  } catch (error) {
    showError('access-message', error.message);
    byId('other-workspace').hidden = error.code !== 'workspace_unavailable';
    byId('submit-label').textContent = label;
    byId('access-submit').disabled = false;
    submitting = false;
  }
};
loadStatus();

async function showConnectedIdentities(){
 if(returnToLogin!=='/login'||link.token)return;
 const section=byId('connected-identities');
 try{
  const result=await api('connected');
  if(submitting||link.token||result.canSwitch===false)return;
  const accounts=result.accounts||[];if(!accounts.length){section.hidden=true;return;}
  section.replaceChildren();const title=document.createElement('p');title.textContent='Continuar com uma conta conectada';section.append(title);
  for(const user of accounts){const button=document.createElement('button');button.type='button';const name=document.createElement('strong'),email=document.createElement('small');name.textContent=user.name||user.email;email.textContent=user.email+(user.workspaceName?' · '+user.workspaceName:'');button.append(name,email);button.onclick=async()=>{
   button.disabled=true;try{await api('switch-user',{userId:user.id});location.replace('/');}catch(error){showError('access-message',error.message);button.disabled=false;}
  };section.append(button);}
  section.hidden=false;
 }catch{section.hidden=true;}
}
showConnectedIdentities();
