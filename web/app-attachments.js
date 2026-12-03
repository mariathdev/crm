import { byId, make, mediaLabels, mediaPlayer, maxAttachments, report, captureVoice, acceptedFiles } from './app-support.js';
import { state } from './app-state.js';
import { draftPreviewUrls, conversation } from './app-dom.js';
// Continua em app.js; usada só em execução (ciclo seguro).
import { updateSend, acceptsReplyMedia } from './app-chat.js';

// Anexos do rascunho de resposta e gravação de voz: pré-visualização, limites e controle do gravador.
export function setAttachmentDraft(items = []) {
  state.selectedAttachments = items;
  const count = items.length;
  const voiceOnly = count > 0 && items.every(item => item.attachment.kind === 'audio');
  byId('audio-draft').hidden = !count;
  byId('batch-help').hidden = count < 2;
  byId('reply-text').hidden = voiceOnly;
  byId('reply-text').firstChild.textContent = count && !voiceOnly ? 'Legenda' : 'Resposta';
  byId('audio-title').textContent = count === 1 ? '1 anexo pronto para enviar' : `${count} anexos prontos para enviar`;
  for (const url of draftPreviewUrls.splice(0)) URL.revokeObjectURL(url);
  byId('attachment-preview').replaceChildren(...items.map((item, index) => {
    const { attachment, file } = item;
    const row = make('li', undefined, 'attachment-item');
    row.append(make('strong', attachment.name + ' · ' + mediaLabels[attachment.kind]));
    if (!file) row.append(mediaPlayer(attachment, '/api/media/' + item.audio_id));
    else if (attachment.kind !== 'document') {
      const url = URL.createObjectURL(file);
      draftPreviewUrls.push(url);
      row.append(mediaPlayer(attachment, url));
    }
    const remove = make('button', 'Remover');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remover ' + attachment.name);
    remove.onclick = () => setAttachmentDraft(items.filter((_, position) => position !== index));
    row.append(remove);
    return row;
  }));
  updateSend();
}

export function addChatFiles(files, mode) {
  if (!files.length || state.sending) return;
  if (state.selectedAttachments.length + files.length > maxAttachments) {
    return report(conversation, new Error(`Selecione até ${maxAttachments} anexos por envio.`));
  }
  const maxMB = mode === 'audio' ? 8 : 24;
  const invalid = files.find(file => !file.size || file.size > maxMB * 1024 * 1024);
  if (invalid) return report(conversation, new Error(`“${invalid.name}” precisa ter conteúdo e até ${maxMB} MB.`));
  if (mode === 'media' && files.some(file => !/\.(jpe?g|png|mp4)$/i.test(file.name))) {
    return report(conversation, new Error('Use JPG, PNG ou MP4. Para outros formatos, escolha Arquivo.'));
  }
  const additions = files.map(file => {
    const name = file.name || 'Gravação.ogg';
    const kind = mode === 'media' ? (/\.mp4$/i.test(name) ? 'video' : 'image') : mode;
    return { file, mode, attachment: { kind, name } };
  });
  report(conversation);
  byId('send-progress').textContent = '';
  setAttachmentDraft([...state.selectedAttachments, ...additions]);
}

export function stopRecording() {
  if (state.recorder?.state === 'recording') state.recorder.stop();
}

export function resetRecording() {
  state.recording = undefined;
  if (state.recordedUrl) URL.revokeObjectURL(state.recordedUrl);
  state.recordedUrl = undefined;
  byId('record-preview').removeAttribute('src');
  byId('record-preview').hidden = true;
  byId('record-status').textContent = '';
}

export function stopChatRecording() {
  if (state.chatRecorder?.state === 'recording') state.chatRecorder.stop();
}

// Gravação de áudio direto na conversa.
export function bindChatRecording() {
  byId('chat-record').onclick = async () => {
    if (state.chatRecorder?.state === 'recording') return stopChatRecording();
    if (!acceptsReplyMedia()) return;
    const id = state.selectedId;
    if (!id) return;
    const button = byId('chat-record');
    button.disabled = true;
    button.dataset.requesting = 'true';
    const status = byId('chat-record-status');
    const done = clip => {
      state.chatRecorder = undefined;
      button.disabled = false;
      button.textContent = 'Gravar áudio';
      status.textContent = '';
      delete button.dataset.requesting;
      if (clip) addChatFiles([clip], 'audio');
      updateSend();
    };
    try {
      state.chatRecorder = await captureVoice(() => state.selectedId === id && state.view === 'inbox', done,
        error => report(conversation, error));
      if (!state.chatRecorder) return done();
      delete button.dataset.requesting;
      button.disabled = false;
      button.textContent = 'Parar gravação';
      status.textContent = 'Gravando…';
      updateSend();
    } catch (error) { done(); report(conversation, error); }
  };
}

// Escolha de arquivos para anexar à resposta.
export function bindAttachPicker() {
  byId('attach-file').onclick = () => {
    const input = byId('chat-file');
    input.accept = acceptedFiles[byId('attachment-mode').value];
    input.click();
  };
  byId('chat-file').onchange = event => {
    const input = event.currentTarget;
    addChatFiles([...input.files], byId('attachment-mode').value);
    input.value = '';
  };
}
