// Auxiliares da interface sem estado compartilhado: acesso à API, criação de elementos, rótulos e gravação de voz.
export const byId = id => document.getElementById(id);

export const maxAttachments = 20;

export async function permittedRead(...capabilities) { const user=await window.crmSessionReady;return capabilities.some(capability=>user?.permissions?.includes(capability)); }

export async function api(path, method = 'GET', data, headers = {}) {
  const response = await fetch('/api' + path, {
    method,
    headers: { ...(data && { 'Content-Type': 'application/json' }), ...headers },
    ...(data && { body: JSON.stringify(data) })
  });
  const result = await response.json().catch(error => {
    if (error instanceof SyntaxError && response.status >= 400 && response.status < 500) {
      throw new Error(`A solicitação foi recusada (HTTP ${response.status}).`, { cause: error });
    }
    throw error;
  });
  if (!response.ok) throw new Error(result.error);
  return result;
}

export function make(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function report(container, error) {
  const message = container?.querySelector('.error') ?? byId('notice');
  message.textContent = error?.message ?? '';
  message.hidden = !error;
}

export function labelKey(value) {
  return value.normalize('NFC').toLocaleLowerCase('pt-BR');
}

export function option(value, label) {
  const element = make('option', label);
  element.value = value;
  return element;
}

export const channelLabels = {
  demo: ['Desabilitado', 'O canal está desabilitado no ambiente local.'],
  offline: ['Desconectado', 'Clique em Gerar QR do WhatsApp para iniciar.'],
  connecting: ['Conectando', 'Aguardando o WhatsApp Web…'],
  pairing: ['Aguardando leitura', 'Escaneie o QR com a câmera aberta pelo WhatsApp.'],
  reconnecting: ['Reconectando', 'Restabelecendo a sessão com o WhatsApp Web…'],
  online: ['Conectado', 'Aparelho vinculado. Acompanhe a sincronização na caixa de entrada.']
};

export function stageRow(id, name) {
  const row = make('div', undefined, 'stage-row');
  row.dataset.id = id ?? '';
  const input = make('input');
  input.value = name;
  input.required = true;
  input.maxLength = 48;
  input.setAttribute('aria-label', 'Nome da etapa');
  row.append(input);
  for (const [direction, label] of [['↑', 'Subir etapa'], ['↓', 'Descer etapa']]) {
    const button = make('button', direction);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.onclick = () => {
      const neighbor = direction === '↑' ? row.previousElementSibling : row.nextElementSibling;
      if (neighbor) {
        if (direction === '↑') neighbor.before(row);
        else neighbor.after(row);
        button.focus();
      }
    };
    row.append(button);
  }
  if (!id) {
    const remove = make('button', '×');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remover etapa ainda não salva');
    remove.onclick = () => row.remove();
    row.append(remove);
    row.classList.add('new-stage-row');
  }
  return row;
}

export const mediaLabels = { audio: 'Áudio', image: 'Foto', video: 'Vídeo', document: 'Arquivo', media: 'Foto ou vídeo' };

export const acceptedFiles = { audio: 'audio/*,.ogg,.opus,.webm,.m4a', media: '.jpg,.jpeg,.png,.mp4', document: '' };

export function mediaPlayer(attachment, url) {
  if (attachment.kind === 'document') {
    const link = make('a', 'Baixar ' + attachment.name);
    link.href = url;
    link.download = attachment.name;
    return link;
  }
  const tag = { image: 'img', video: 'video', audio: 'audio' }[attachment.kind];
  const player = make(tag);
  player.src = url;
  if (tag === 'img') { player.alt = attachment.name; player.loading = 'lazy'; }
  else { player.controls = true; player.preload = 'none'; }
  return player;
}

export async function serializeDraft({ body, attachment }) {
  if (!attachment) return { body };
  if (!attachment.file) return { body, quickId: attachment.id };
  const { file, mode } = attachment;
  return { body, upload: { data: await fileBase64(file, mode === 'audio' ? 8 : 24), name: attachment.attachment.name, mime: file.type, mode } };
}

export function savedReplyMediaKind({ kind, name, mime }) {
  if (kind === 'audio') return 'audio';
  if (kind === 'image' && (mime === 'image/jpeg' || mime === 'image/png')) return 'image';
  if (kind === 'video' && mime === 'video/mp4' && /\.mp4$/i.test(name)) return 'video';
  return 'document';
}

export async function captureVoice(isActive, onStop, onError) {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    throw new Error('Gravação indisponível neste navegador. Você pode anexar um arquivo.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  let timer;
  const release = () => { clearTimeout(timer); stream.getTracks().forEach(track => track.stop()); };
  if (!isActive()) { release(); return; }
  try {
    const active = new MediaRecorder(stream);
    const chunks = [];
    let failed = false;
    active.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    active.onstop = () => {
      release();
      onStop(!failed && isActive() && chunks.length ? new Blob(chunks, { type: active.mimeType }) : undefined);
    };
    active.onerror = () => { failed = true; onError(new Error('Não foi possível gravar.')); };
    active.start();
    timer = setTimeout(() => { if (active.state === 'recording') active.stop(); }, 299000);
    return active;
  } catch (error) { release(); throw error; }
}

export async function fileBase64(file, limit = 8) {
  if (!file?.size || file.size > limit * 1024 * 1024) throw new Error('Selecione um arquivo de até ' + limit + ' MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reader.onabort = () => reject(new Error('Não foi possível ler o arquivo.'));
    reader.readAsDataURL(file);
  });
}

export const scheduleLabels = {
  waiting: 'Aguardando o passo anterior', blocked: 'Roteiro interrompido por falta de confirmação',
  pending: 'Aguardando envio', sending: 'Enviando', sent: 'Enviada',
  cancelled: 'Cancelada', uncertain: 'Envio sem confirmação. Confira a conversa antes de reenviar.',
  paused: 'Pausada após o restauro. Confira a conversa antes de reagendar.'
};

export const blockedScheduleLabels = {
  actor_missing: 'Agendamento antigo sem responsável identificado. Revise a mensagem antes de reagendar.',
  membership_inactive: 'O responsável perdeu o acesso à empresa. Revise a mensagem antes de reagendar.',
  reply_denied: 'O responsável perdeu a permissão de responder. Revise a mensagem antes de reagendar.',
  lead_out_of_scope: 'A conversa saiu do escopo do responsável. Revise a mensagem antes de reagendar.'
};

export const secondsLabel=value=>{if(value===null||value===undefined||!Number.isFinite(Number(value)))return 'Sem dados';const seconds=Math.round(Number(value));return seconds<60?seconds+' s':seconds<3600?Math.round(seconds/60)+' min':(seconds/3600).toLocaleString('pt-BR',{maximumFractionDigits:1})+' h';};
