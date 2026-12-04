const workspacePattern = /^(default|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

export function workspaceLoginUrl(workspaceId) {
  return workspacePattern.test(workspaceId ?? '') ? `/login?workspace=${encodeURIComponent(workspaceId)}` : '/login';
}

async function verify(challenge, code) {
  const data = { id: challenge.id };
  if (challenge.type === 'totp') {
    data.code = code;
  } else {
    const PublicKey = window.PublicKeyCredential;
    const registering = challenge.type === 'register';
    const parse = registering ? PublicKey?.parseCreationOptionsFromJSON : PublicKey?.parseRequestOptionsFromJSON;
    if (!parse || !navigator.credentials) {
      throw new Error('Abra o endereço HTTPS oficial do CRM em um navegador atualizado para usar uma chave de acesso.');
    }
    const options = { publicKey: parse.call(PublicKey, challenge.publicKey) };
    const credential = registering ? await navigator.credentials.create(options) : await navigator.credentials.get(options);
    if (!credential) throw new Error('Confirme a chave de acesso no seu dispositivo.');
    data.credential = credential.toJSON();
  }
  const response = await fetch('/api/auth/mfa/finish', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(body.error || 'Não foi possível concluir a verificação.'), { rejected: true });
  return body;
}

export function mountMfaPrompt(container, challenge, {
  onComplete, onCancel, submitClass = '', alertClass = '', cancelClass = '', before = null
}) {
  const registering = challenge.type === 'register';
  const usingTotp = challenge.type === 'totp';
  const panel = document.createElement('div');
  const prompt = document.createElement('p');
  prompt.textContent = usingTotp ? 'Abra o aplicativo autenticador e digite o código de seis dígitos do CRM.' : registering
    ? 'Cadastre uma chave de acesso e confirme com o PIN ou a biometria do dispositivo.'
    : 'Confirme sua chave de acesso com o PIN ou a biometria do dispositivo.';
  const submit = document.createElement('button');
  submit.type = 'button';
  submit.className = submitClass;
  submit.textContent = usingTotp ? 'Confirmar código' : registering ? 'Cadastrar chave de acesso' : 'Confirmar chave de acesso';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = cancelClass;
  cancel.textContent = 'Voltar';
  const alert = document.createElement('p');
  alert.className = alertClass;
  alert.setAttribute('role', 'alert');
  alert.hidden = true;
  let code;
  panel.append(prompt);
  if (usingTotp) {
    const field = document.createElement('div');
    field.className = 'login-field';
    const label = document.createElement('label');
    label.textContent = 'Código do autenticador';
    code = document.createElement('input');
    code.id = 'mfa-code-' + challenge.id;
    code.inputMode = 'numeric';
    code.autocomplete = 'one-time-code';
    code.maxLength = 6;
    code.pattern = '[0-9]{6}';
    code.required = true;
    label.htmlFor = code.id;
    code.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      submit.click();
    });
    field.append(label, code);
    panel.append(field);
  }
  cancel.addEventListener('click', onCancel);
  submit.addEventListener('click', async () => {
    if (code && !code.reportValidity()) return;
    submit.disabled = true;
    cancel.disabled = true;
    alert.hidden = true;
    panel.setAttribute('aria-busy', 'true');
    try {
      await onComplete(await verify(challenge, code?.value));
    } catch (error) {
      const cancelled = error.name === 'NotAllowedError' || error.name === 'AbortError';
      alert.textContent = cancelled ? 'O dispositivo não confirmou a chave. Tente novamente ou volte para entrar de novo.' : error.message;
      alert.hidden = false;
      submit.disabled = Boolean(error.rejected);
      cancel.disabled = false;
      if (error.rejected) cancel.focus();
    } finally {
      if (code) code.value = '';
      panel.removeAttribute('aria-busy');
    }
  });
  panel.append(alert, submit, cancel);
  container.insertBefore(panel, before);
  (code ?? submit).focus();
  return panel;
}
