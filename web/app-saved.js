import { composerPayload } from './app-send.js';
import { make, report, byId, api, maxAttachments, savedReplyMediaKind, mediaLabels, acceptedFiles, captureVoice, fileBase64, serializeDraft } from './app-support.js';
import { state } from './app-state.js';
import { quickDialog, conversation, reply, sendCommands, demo, saveDraftDialog, channel } from './app-dom.js';
// Continuam em app.js; usadas só em execução (ciclo seguro).
import { renderReplyChannels } from './app-chat.js';
import { acceptsReplyMedia } from './app-composer.js';
import { setAttachmentDraft, stopRecording, resetRecording } from './app-attachments.js';

// Respostas salvas: biblioteca, uso na conversa, anexos e paginação.
export async function downloadSavedReply(saved, button, request) {
  button.disabled = true;
  try {
    const response = await fetch('/api/quick-replies/' + encodeURIComponent(saved.id) + '/attachment', { redirect:'error' });
    if (!response.ok) throw new Error('Anexo indisponível para este acesso.');
    const current = () => request === state.quickReplyRequest && quickDialog.open;
    if (!current()) { await response.body?.cancel(); return; }
    const blob = await response.blob();
    if (!current()) return;
    const localUrl = URL.createObjectURL(blob);
    const download = make('a');
    download.href = localUrl;
    download.download = saved.attachment.name;
    download.click();
    setTimeout(() => URL.revokeObjectURL(localUrl), 1000);
  } catch (error) {
    if (quickDialog.open && request === state.quickReplyRequest) report(quickDialog,error);
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

export function canUseSavedReply() {
  return state.view === 'inbox' && !conversation.hidden && !byId('reply-form').hidden
    && !document.body.matches('.crm-studio-open,.workflow-studio-open,.agent-studio-open,.team-studio-open')
    && window.crmAccess?.can('inbox.view') && window.crmAccess.can('inbox.reply');
}

export async function useSavedReply(saved, button, request, leadId, channelId) {
  const current = () => request === state.quickReplyRequest && quickDialog.open && canUseSavedReply()
    && state.selectedId === leadId && state.currentLead?.id === leadId && state.selectedReplyChannel === channelId && !state.sending
    && (!saved.attachment || acceptsReplyMedia());
  if (!current() || state.quickAttachmentRequest) return;
  const controller = new AbortController();
  state.quickAttachmentRequest = controller;
  button.disabled = true;
  report(quickDialog);
  try {
    if (saved.attachment?.kind !== 'audio' && saved.body?.trim().length > reply.maxLength) {
      throw new Error('O texto salvo excede o limite de 4000 caracteres da resposta.');
    }
    if (saved.attachment) {
      if (state.selectedAttachments.length >= maxAttachments) throw new Error(`Use até ${maxAttachments} anexos.`);
      const { name, mime, size } = saved.attachment;
      const kind = savedReplyMediaKind(saved.attachment);
      const mode = kind === 'image' || kind === 'video' ? 'media' : kind;
      const maximum = (kind === 'audio' ? 8 : 24) * 1024 * 1024;
      if (typeof name !== 'string' || name.length > 240 || !Number.isSafeInteger(size) || size < 1 || size > maximum) {
        throw new Error('O anexo excede o limite para uma resposta.');
      }
      const response = await fetch('/api/quick-replies/' + encodeURIComponent(saved.id) + '/attachment',
        { cache:'no-store', redirect:'error', signal:controller.signal });
      if (!response.ok) throw new Error('Anexo indisponível para este acesso.');
      if (!current() || Number(response.headers.get('Content-Length')) !== size) {
        await response.body?.cancel();
        if (!current()) return;
        throw new Error('O tamanho do anexo mudou. Atualize a biblioteca.');
      }
      const blob = await response.blob();
      if (!current()) return;
      if (blob.size !== size) throw new Error('O arquivo foi recebido incompleto.');
      if (state.selectedAttachments.length >= maxAttachments) throw new Error(`Use até ${maxAttachments} anexos.`);
      const file = new File([blob], name, { type:mime });
      setAttachmentDraft([...state.selectedAttachments, { file, mode, attachment:{ kind, name } }]);
    }
    if (saved.body && saved.attachment?.kind !== 'audio' && (!saved.attachment || !reply.value.trim())) reply.value = saved.body;
    quickDialog.close();
    (byId('reply-text').hidden ? byId('attachment-preview').querySelector('button') : reply)?.focus();
  } catch (error) {
    if (!controller.signal.aborted && current()) report(quickDialog, error);
  } finally {
    if (state.quickAttachmentRequest === controller) state.quickAttachmentRequest = undefined;
    if (button.isConnected) button.disabled = false;
  }
}

export async function saveQuickReply(payload, audience) {
  if (!globalThis.crypto?.subtle || typeof crypto.randomUUID !== 'function') return api('/quick-replies','POST',payload);
  const input = new TextEncoder().encode(JSON.stringify(payload));
  let digest;
  try { digest = await crypto.subtle.digest('SHA-256', input); }
  finally { input.fill(0); }
  if (audience !== state.quickReplyAudience) return;
  const signature = Array.from(new Uint8Array(digest)).join(',');
  if (state.pendingQuickReply?.signature !== signature) state.pendingQuickReply = { signature, commandId:crypto.randomUUID() };
  const { commandId } = state.pendingQuickReply;
  const result = await api('/quick-replies','POST',payload,{'Idempotency-Key':commandId});
  if (state.pendingQuickReply?.commandId === commandId) state.pendingQuickReply = undefined;
  return result;
}

export async function refreshQuickReplies(cursors = ['0']) {
  state.quickAttachmentRequest?.abort();
  const request = ++state.quickReplyRequest, after = cursors.at(-1);
  const snapshot = await api('/quick-replies' + (after === '0' ? '' : '?after=' + encodeURIComponent(after)));
  if (request !== state.quickReplyRequest || !quickDialog.open) return;
  const savedMessages = Array.isArray(snapshot) ? snapshot : snapshot.replies;
  const list = byId('quick-list');
  const archived = snapshot.archiveOnly === true;
  byId('quick-create').hidden = archived && !snapshot.writable;
  list.replaceChildren(...savedMessages.map(saved => {
    const row = make('div', undefined, 'saved-row');
    if (archived) {
      const details = make('details');
      details.append(make('summary', saved.title));
      if (saved.body) details.append(make('p', saved.body));
      if (saved.attachment) {
        const download = make('button', 'Baixar ' + saved.attachment.name);
        download.type = 'button';
        download.onclick = () => downloadSavedReply(saved, download, request);
        details.append(download);
      }
      row.append(details);
      if (state.currentLead && canUseSavedReply() && (saved.attachment ? acceptsReplyMedia() : saved.body)) {
        const asDocument = saved.attachment && saved.attachment.kind !== 'document'
          && savedReplyMediaKind(saved.attachment) === 'document';
        const label = asDocument ? 'Anexar como arquivo' : 'Anexar à resposta';
        const use = make('button', saved.attachment ? label : 'Copiar para a resposta');
        use.type = 'button';
        const leadId = state.currentLead.id;
        const channelId = state.selectedReplyChannel;
        use.onclick = () => useSavedReply(saved, use, request, leadId, channelId);
        row.append(use);
      }
      if (snapshot.writable) {
        const remove = make('button','Excluir');
        remove.type = 'button';
        remove.dataset.permission = 'quickReplies.manage';
        remove.setAttribute('aria-label','Excluir '+saved.title);
        let commandId;
        remove.onclick = async () => {
          if (!window.confirm('Excluir a mensagem salva “'+saved.title+'”?')) return;
          commandId ??= crypto.randomUUID();
          remove.disabled = true;
          try {
            await api('/quick-replies/'+encodeURIComponent(saved.id),'DELETE',undefined,{'Idempotency-Key':commandId});
            if (request === state.quickReplyRequest && quickDialog.open) await refreshQuickReplies(cursors);
          } catch(error) {
            if (request === state.quickReplyRequest && quickDialog.open) report(quickDialog,error);
          } finally { if(remove.isConnected)remove.disabled=false; }
        };
        row.append(remove);
      }
      return row;
    }
    const choose = make('button', saved.title + ' · ' + (mediaLabels[saved.attachment?.kind] ?? 'Texto'), 'saved-choice');
    choose.type = 'button';
    choose.disabled = !state.currentLead || !canUseSavedReply();
    choose.title = choose.disabled ? 'Abra uma conversa respondível para usar esta mensagem' : 'Usar na conversa';
    choose.onclick = () => {
      if (request!==state.quickReplyRequest || !quickDialog.open || !canUseSavedReply() || state.sending) return;
      if (saved.audio_id) {
        if (state.selectedAttachments.length >= maxAttachments) return report(quickDialog, new Error(`Use até ${maxAttachments} anexos.`));
        setAttachmentDraft([...state.selectedAttachments, saved]);
      }
      if (saved.attachment?.kind !== 'audio' && (!saved.audio_id || state.selectedAttachments.length === 1)) reply.value = saved.body;
      quickDialog.close();
      if (!saved.audio_id) reply.focus();
    };
    const remove = make('button', 'Excluir');
    remove.type = 'button';
    remove.dataset.permission = 'quickReplies.manage';
    remove.setAttribute('aria-label', 'Excluir ' + saved.title);
    remove.onclick = async () => {
      if (!window.confirm('Excluir a mensagem salva “' + saved.title + '”?')) return;
      remove.disabled = true;
      try {
        await api('/quick-replies/' + saved.id, 'DELETE');
        setAttachmentDraft(state.selectedAttachments.filter(item => item.id !== saved.id));
        await refreshQuickReplies();
      } catch (error) {
        report(quickDialog, error);
        remove.disabled = false;
      }
    };
    row.append(choose, remove);
    return row;
  }));
  if (!savedMessages.length) list.append(make('p', 'Nenhuma mensagem salva.'));
  const pagination = make('div', undefined, 'saved-row');
  const addPage = (label, page) => {
    const button = make('button', label);
    button.type = 'button';
    button.onclick = () => refreshQuickReplies(page).catch(error => report(quickDialog, error));
    pagination.append(button);
  };
  if (cursors.length > 1) addPage('Página anterior', cursors.slice(0, -1));
  if (typeof snapshot.nextAfter === 'string') addPage('Próxima página', [...cursors, snapshot.nextAfter]);
  if (pagination.childElementCount) list.append(pagination);
}

export function openSavedReplies() {
  report(quickDialog);
  if (!quickDialog.open) {
    byId('quick-create').hidden = true;
    byId('quick-create').open = false;
    quickDialog.showModal();
  }
  refreshQuickReplies().catch(error => report(quickDialog, error));
}

// Diálogo de mensagens salvas: abertura, gravação, formulário e eventos.
export function bindSavedReplies() {
  window.openSavedReplies = openSavedReplies;
  byId('quick-menu').onclick = openSavedReplies;
  quickDialog.addEventListener('close', () => {
    state.quickAttachmentRequest?.abort();
    state.quickReplyRequest++;
    byId('quick-list').replaceChildren();
  });
  for (const event of ['crm:lead-closed','crm:workspace-open']) {
    document.addEventListener(event, () => { if (quickDialog.open) quickDialog.close(); });
  }
  document.addEventListener('crm:permissions-changed', () => {
    state.quickReplyAudience++;
    sendCommands.delete('demo-inbound');
    if(demo.open)demo.close();
    state.pendingQuickReply = undefined;
    if (quickDialog.open) quickDialog.close();
    if (saveDraftDialog.open) saveDraftDialog.close();
    state.channelRequest++;
    state.channelChoicesRequest++;
    state.channelArchiveOnly=false;
    state.whatsappChannels=[];
    state.defaultReplyChannel='';
    state.selectedReplyChannel='';
    if(channel.open)channel.close();
    renderReplyChannels();
  });



  byId('quick-type').onchange = () => {
    const type = byId('quick-type').value;
    if (type !== 'audio') stopRecording();
    byId('quick-audio-row').hidden = type === 'text';
    byId('quick-record-actions').hidden = type !== 'audio';
    byId('quick-text-row').hidden = type === 'audio';
    byId('quick-file').accept = acceptedFiles[type] ?? '';
  };
  byId('quick-file').onchange = resetRecording;
  byId('quick-create').addEventListener('toggle', () => {
    if (!byId('quick-create').open) stopRecording();
  });
  quickDialog.addEventListener('close', () => {
    stopRecording();
    resetRecording();
    byId('quick-form').reset();
    byId('quick-type').onchange();
  });



  byId('record-audio').onclick = async () => {
    const button = byId('record-audio');
    button.disabled = true;
    report(quickDialog);
    resetRecording();
    const done = clip => {
      state.recorder = undefined;
      button.disabled = false;
      byId('stop-record').disabled = true;
      byId('quick-file').disabled = false;
      if (!clip) return;
      byId('quick-file').value = '';
      state.recording = clip;
      state.recordedUrl = URL.createObjectURL(clip);
      const preview = byId('record-preview');
      preview.src = state.recordedUrl;
      preview.hidden = false;
      byId('record-status').textContent = 'Gravação pronta para salvar.';
    };
    try {
      state.recorder = await captureVoice(() => quickDialog.open && byId('quick-create').open && byId('quick-type').value === 'audio', done,
        error => report(quickDialog, error));
      if (!state.recorder) return done();
      byId('stop-record').disabled = false;
      byId('quick-file').disabled = true;
      byId('record-status').textContent = 'Gravando…';
    } catch (error) { done(); report(quickDialog, error); }
  };

  byId('stop-record').onclick = stopRecording;



  byId('quick-form').onsubmit = async event => {
    event.preventDefault();
    const audience = state.quickReplyAudience;
    const form = event.currentTarget;
    const button = form.querySelector('[type=submit]');
    button.disabled = true;
    report(quickDialog);
    try {
      const title = byId('quick-name').value;
      const mode = byId('quick-type').value;
      const file = (mode === 'audio' && state.recording) || byId('quick-file').files[0];
      const body = byId('quick-text').value;
      const payload = mode === 'text' ? { title, body } : { title, body, upload: {
        data: await fileBase64(file, mode === 'audio' ? 8 : 24), name: file.name || 'Gravação.ogg', mime: file.type, mode
      } };
      if (audience !== state.quickReplyAudience || !quickDialog.open) return;
      await saveQuickReply(payload,audience);
      if (audience !== state.quickReplyAudience || !quickDialog.open) return;
      form.reset();
      resetRecording();
      byId('quick-type').onchange();
      await refreshQuickReplies();
      if(audience===state.quickReplyAudience && quickDialog.open){
        const create=byId('quick-create');
        create.open=false;
        create.querySelector('summary').focus();
      }
    } catch (error) {
      if (audience === state.quickReplyAudience && quickDialog.open) report(quickDialog, error);
    } finally {
      button.disabled = false;
    }
  };
}

// Salvar a mensagem do chat como resposta salva.
export function bindSaveDraft() {
  byId('save-composer').onclick = () => {
    if (state.sending || state.selectedAttachments.length > 1) return;
    if (!composerPayload()) return report(conversation, new Error('Digite uma mensagem ou selecione um anexo.'));
    byId('save-draft-form').reset();
    report(saveDraftDialog);
    saveDraftDialog.showModal();
  };
  byId('save-draft-form').onsubmit = async event => {
    event.preventDefault();
    if (state.selectedAttachments.length > 1) return;
    const payload = composerPayload();
    if (!payload) return;
    const audience = state.quickReplyAudience;
    const button = event.currentTarget.querySelector('[type=submit]');
    button.disabled = true;
    report(saveDraftDialog);
    try {
      const content = { title: byId('save-draft-name').value, ...await serializeDraft(payload) };
      if (audience !== state.quickReplyAudience || !saveDraftDialog.open) return;
      await saveQuickReply(content,audience);
      if (audience !== state.quickReplyAudience || !saveDraftDialog.open) return;
      saveDraftDialog.close();
      openSavedReplies();
    } catch (error) { if (audience === state.quickReplyAudience && saveDraftDialog.open) report(saveDraftDialog, error); }
    finally { button.disabled = false; }
  };
}
