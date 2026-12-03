import { icon } from './icons.js';
import { byId, api, report, make, option, serializeDraft, stageRow, acceptedFiles, captureVoice, fileBase64 } from './app-support.js';
import { getPipelineCatalog, pipelineStages, getDefaultPipelineId, loadPipelineCatalog } from './pipelines.js';
import { state } from './app-state.js';
import { renderMessages, acceptsReplyMedia, updateSend, refreshLead, showLead, closeChat, renderAiState, refreshReplyChannels, renderReplyChannels, renderNativeLabels } from './app-chat.js';
import { refreshBoard, renderBoard, initPipelineContext, renderPipelineContext } from './app-board.js';
import { oppositionIsCurrent, renderLeadContext, refreshTeam } from './app-lead-context.js';
import { addFlowStep, refreshFlows } from './app-flows.js';
import { renderSchedules } from './app-schedules.js';
import { setAttachmentDraft, addChatFiles, stopRecording, resetRecording, stopChatRecording } from './app-attachments.js';
import { saveQuickReply, refreshQuickReplies, openSavedReplies } from './app-saved.js';
import { openChannel, connectWhatsApp, pollChannel } from './app-channel.js';
import { demo, conversation, channel, reply, stage, sendCommands, pipelineEditor, quickDialog, flowDialog, scheduleDialog, saveDraftDialog, oppositionDialog } from './app-dom.js';




























































export function cancelContactExport() {
  state.contactExport?.abort();
  state.contactExport = undefined;
}
for (const event of ['crm:permissions-changed','crm:permissions-invalidated','crm:archived-email-updated','crm:audience-changing']) {
  document.addEventListener(event, cancelContactExport);
}





export function sendCommand(type, content, attachment, usedDraft) {
  const user = window.crmAccess?.user() ?? window.crmSessionUser?.();
  const signature = JSON.stringify([user?.workspaceId, user?.id, ...content]);
  const previous = sendCommands.get(type);
  if (previous?.signature === signature && previous.attachment === attachment) return previous;
  const key = crypto.randomUUID?.();
  const command = { signature, attachment, key, usedDraft };
  if (key) sendCommands.set(type, command);
  return command;
}

async function postSend(type, path, data, content, attachment) {
  const { key, usedDraft } = sendCommand(type, content, attachment, data.usedDraft);
  const payload = usedDraft === undefined ? data : { ...data, usedDraft };
  let result;
  try {
    result = await api(path, 'POST', payload, key ? { 'Idempotency-Key': key } : {});
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) {
      throw new Error('A operação ficou sem confirmação. Confira a conexão e o histórico antes de tentar novamente.', { cause: error });
    }
    throw error;
  }
  if (sendCommands.get(type)?.key === key) sendCommands.delete(type);
  return result;
}

export function resetChatCommands() {
  for(const type of sendCommands.keys()) if(type!=='demo-inbound')sendCommands.delete(type);
}





export async function changeStage(id, value) {
  await api('/leads/' + id, 'PATCH', { stage: value });
  await refreshBoard();
}



export function setView(nextView) {
  if (nextView !== 'inbox') stopChatRecording();
  state.view = nextView;
  const inboxVisible = state.view === 'inbox';
  const title = inboxVisible ? 'Caixa de entrada' : state.view === 'native' ? 'Funil WhatsApp' : 'Pipeline comercial';
  byId('page-title').textContent = title;
  byId('section-name').textContent = title;
  byId('page-description').textContent = inboxVisible
    ? 'Todas as suas conversas. Uma experiência mais inteligente.'
    : state.view === 'native' ? 'Cada coluna corresponde a uma etiqueta nativa. Um contato pode aparecer em várias colunas.'
      : 'Arraste os cartões ou altere a etapa dentro de uma conversa.';
  byId('overview').hidden = false;
  byId('inbox').hidden = !inboxVisible;
  byId('board').hidden = inboxVisible;
  byId('edit-pipeline').hidden = state.view !== 'board';
  byId('channel-filter').parentElement.hidden = state.view === 'native';
  byId('nav-inbox').setAttribute('aria-current', inboxVisible ? 'page' : 'false');
  byId('nav-board').setAttribute('aria-current', state.view === 'board' ? 'page' : 'false');
  byId('nav-native').setAttribute('aria-current', state.view === 'native' ? 'page' : 'false');
  renderPipelineContext();
  renderBoard();
}

















export async function updateLabel(id, action, value) {
  await api('/leads/' + id, 'PATCH', { label: { action, value } });
  await Promise.all([refreshBoard(), refreshLead(id)]);
}

byId('label-form').onsubmit = async event => {
  event.preventDefault();
  const id = state.selectedId;
  if (!id) return;
  const input = byId('label-value');
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  report(conversation);
  try {
    await updateLabel(id, 'add', input.value);
    if (state.selectedId === id) input.value = '';
  } catch (error) {
    if (state.selectedId === id) report(conversation, error);
  } finally {
    button.disabled = false;
  }
};

byId('load-older').onclick = async event => {
  const button = event.currentTarget;
  const id = state.selectedId;
  const anchor = state.olderMessages[0] ?? state.currentMessages[0];
  if (!id || !anchor) return;
  button.disabled = true;
  report(conversation);
  try {
    const { messages, hasMore } = await api('/leads/' + id + '?before=' + anchor.id);
    if (state.selectedId !== id) return;
    state.olderMessages = [...messages, ...state.olderMessages];
    state.oldestHasMore = hasMore;
    renderMessages(state.currentMessages, hasMore, true);
  } catch (error) {
    if (state.selectedId === id) report(conversation, error);
  } finally {
    button.disabled = false;
  }
};







for (const dialog of [demo, channel, pipelineEditor, quickDialog, flowDialog, scheduleDialog, saveDraftDialog]) {
  dialog.querySelector('.close').onclick = () => dialog.close();
}
channel.addEventListener('close', () => {
  byId('channel-qr').removeAttribute('src');
  byId('channel-qr').hidden = true;
  byId('qr-placeholder').hidden = false;
});
byId('demo-button').onclick = () => { report(demo); demo.showModal(); };
byId('channel-button').onclick = openChannel;
byId('channel-cta').onclick = openChannel;
byId('lead-search').oninput = renderBoard;
for (const button of document.querySelectorAll('[data-inbox-filter]')) {
  button.onclick = () => {
    state.inboxFilter = button.dataset.inboxFilter;
    for (const tab of document.querySelectorAll('[data-inbox-filter]')) tab.setAttribute('aria-pressed', String(tab === button));
    renderBoard();
  };
}
byId('label-filter').onchange = renderBoard;
byId('channel-filter').onchange = () => {
  byId('label-filter').value = '';
  byId('history-status').hidden = byId('channel-filter').value === 'demo';
  closeChat();
};
byId('nav-inbox').onclick = () => setView('inbox');
byId('nav-board').onclick = () => setView('board');
byId('nav-native').onclick = () => {
  byId('channel-filter').value = 'whatsapp';
  byId('label-filter').value = '';
  setView('native');
};
byId('close-chat').onclick = closeChat;

byId('demo-form').onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type=submit]');
  button.disabled = true;
  report(demo);
  const member = window.crmAccess?.user() ?? window.crmSessionUser?.();
  const sameMember = () => {
    const current = window.crmAccess?.user() ?? window.crmSessionUser?.();
    return current?.id === member?.id && current?.workspaceId === member?.workspaceId;
  };
  try {
    const input = Object.fromEntries(new FormData(form));
    const signature=[String(input.address).trim().toLowerCase(),String(input.name).trim(),String(input.body).trim()];
    const lead = await postSend('demo-inbound','/demo/inbound',input,signature);
    if (!demo.open || !sameMember()) return;
    demo.close();
    await refreshBoard();
    if (sameMember()) await showLead(lead.id);
  } catch (error) {
    if (demo.open && sameMember()) report(demo,error);
  } finally {
    button.disabled = false;
  }
};


byId('connect').onclick = () => connectWhatsApp(false);
byId('fresh-connect').onclick = () => connectWhatsApp(true);

stage.onchange = async () => {
  if (!state.currentLead) return;
  const { id } = state.currentLead;
  const previousStage = state.currentLead.stage;
  stage.disabled = true;
  report(conversation);
  try {
    await changeStage(id, stage.value);
  } catch (error) {
    stage.value = previousStage;
    report(conversation, error);
  } finally {
    stage.disabled = false;
    if (state.selectedId === id) {
      await refreshLead(id).catch(error => report(conversation, error));
    }
  }
};

byId('handoff').onclick = async event => {
  if (!state.currentLead) return;
  const { id, handoff } = state.currentLead;
  const button = event.currentTarget;
  button.disabled = true;
  report(conversation);
  try {
    await api('/leads/' + id, 'PATCH', { handoff: !handoff });
    await refreshLead(id);
    await refreshBoard();
  } catch (error) {
    report(conversation, error);
  } finally {
    button.disabled = false;
  }
};

byId('use-draft').onclick = () => {
  if (state.currentLead?.draft) {
    setAttachmentDraft();
    reply.value = state.currentLead.draft;
    reply.focus();
  }
};
reply.onkeydown = event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || byId('send').disabled) return;
  event.preventDefault();
  byId('reply-form').requestSubmit();
};
byId('reply-form').onsubmit = async event => {
  event.preventDefault();
  if (!state.currentLead || state.sending || state.chatRecorder?.state === 'recording') return;
  if (!acceptsReplyMedia() && state.selectedAttachments.length) {
    report(conversation, new Error('Remova os anexos para enviar por este canal de validação.'));
    return;
  }
  const { id, draft } = state.currentLead;
  const sendChannelId=state.currentLead.channel==='whatsapp'?state.selectedReplyChannel:undefined;
  if(state.currentLead.channel==='whatsapp'&&!state.whatsappChannels.some(item=>item.id===sendChannelId&&item.state==='online')){report(conversation,new Error('Selecione um número de WhatsApp conectado antes de enviar.'));return;}
  const batch = buildSendBatch();
  if (!batch.length) {
    report(conversation, new Error('Digite uma mensagem ou selecione um anexo.'));
    return;
  }
  state.sending = true;
  updateSend();
  report(conversation);
  const progress = byId('send-progress');
  let confirmed = 0;
  try {
    for (const payload of batch) {
      progress.textContent = batch.length > 1 ? `Enviando ${confirmed + 1} de ${batch.length}…` : '';
      const data = await serializeDraft(payload);
      const usedDraft = !payload.attachment && payload.body === draft;
      await postSend('reply', '/leads/' + id, { ...data, ...(sendChannelId && { channelId: sendChannelId }), usedDraft },
        [id, sendChannelId, payload.body], payload.attachment);
      confirmed++;
    }
    progress.textContent = batch.length > 1 ? `${confirmed} anexos enviados.` : '';
  } catch (error) {
    progress.textContent = '';
    const prefix = confirmed ? `${confirmed} de ${batch.length} enviados. ` : '';
    report(conversation, new Error(prefix + error.message + (batch.length > 1
      ? ' Confira o histórico antes de tentar novamente. Os itens sem confirmação ficaram na fila.' : '')));
  } finally {
    const completed = batch.slice(0, confirmed);
    if (completed.some(payload => payload.body && reply.value.trim() === payload.body)) reply.value = '';
    const completedAttachments = new Set(completed.map(payload => payload.attachment));
    state.sending = false;
    setAttachmentDraft(state.selectedAttachments.filter(attachment => !completedAttachments.has(attachment)));
  }
  try {
    await refreshLead(id);
    await refreshBoard();
  } catch (error) {
    if (confirmed === batch.length) report(conversation, new Error('Envio concluído. Atualize a página para ver o histórico.'));
  }
};

export function updateStageOptions() {
  if (!state.boardData || stage.disabled&&stage.dataset.accessReadonly!=='true') return;
  const stages=state.currentLead?pipelineStages(state.currentLead.pipeline_id||'default',state.currentLeadStages.length?state.currentLeadStages:state.boardData.stages):pipelineStages(state.selectedPipelineId,state.boardData.stages);
  const marker = JSON.stringify(stages);
  if (stage.dataset.marker !== marker) {
    stage.dataset.marker = marker;
    stage.replaceChildren(...stages.map(([id, name]) => option(id, name)));
  }
  if (state.currentLead) stage.value = state.currentLead.stage;
}



byId('edit-pipeline').onclick = () => {
  if (!state.boardData) return;
  report(pipelineEditor);
  byId('stage-rows').replaceChildren(...pipelineStages(state.selectedPipelineId,state.boardData.stages).map(([id,name])=>stageRow(id,name)));
  pipelineEditor.showModal();
};
byId('add-stage').onclick = () => {
  const rows = byId('stage-rows');
  if (rows.children.length >= 40) return report(pipelineEditor, new Error('O funil permite até 40 etapas.'));
  const row = stageRow(null, '');
  rows.append(row);
  row.querySelector('input').focus();
};
byId('pipeline-form').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('[type=submit]');
  const stages = [...byId('stage-rows').children].map(row => ({
    id: row.dataset.id || null, name: row.querySelector('input').value
  }));
  button.disabled = true;
  report(pipelineEditor);
  try {
    await api('/pipelines/'+encodeURIComponent(state.selectedPipelineId||getDefaultPipelineId())+'/stages','PUT',{stages});
    await loadPipelineCatalog();
    await refreshBoard();
    pipelineEditor.close();
  } catch (error) {
    report(pipelineEditor, error);
  } finally {
    button.disabled = false;
  }
};








function buildSendBatch() {
  if (!state.selectedAttachments.length) return [composerPayload()].filter(Boolean);
  const captionIndex = state.selectedAttachments.findIndex(item => item.attachment.kind !== 'audio');
  return state.selectedAttachments.map((attachment, index) =>
    composerPayload(index === captionIndex ? reply.value.trim() : '', attachment));
}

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

function composerPayload(body = reply.value.trim(), attachment = state.selectedAttachments[0]) {
  if (!attachment) return body ? { body } : null;
  return { body: attachment.attachment.kind === 'audio' ? '' : body, attachment };
}



function clearComposer(payload) {
  if (payload.attachment) setAttachmentDraft(state.selectedAttachments.filter(item => item !== payload.attachment));
  if (payload.body && reply.value.trim() === payload.body) reply.value = '';
}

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
    state.recorder = await captureVoice(() => quickDialog.open && byId('quick-type').value === 'audio', done,
      error => report(quickDialog, error));
    if (!state.recorder) return done();
    byId('stop-record').disabled = false;
    byId('quick-file').disabled = true;
    byId('record-status').textContent = 'Gravando…';
  } catch (error) { done(); report(quickDialog, error); }
};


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
  } catch (error) {
    if (audience === state.quickReplyAudience && quickDialog.open) report(quickDialog, error);
  } finally {
    button.disabled = false;
  }
};







byId('open-flows').onclick = async () => {
  quickDialog.close();
  report(flowDialog);
  flowDialog.showModal();
  try {
    const saved = await api('/quick-replies');
    state.flowTemplates = Array.isArray(saved) ? saved : saved.replies;
    if (!byId('flow-steps').children.length) {
      addFlowStep();
      addFlowStep();
    } else {
      const options = state.flowTemplates.map(item => option(String(item.id), item.title));
      for (const select of byId('flow-steps').querySelectorAll('.flow-source')) {
        const value = select.value;
        select.replaceChildren(option('', 'Escrever texto'), ...options.map(item => item.cloneNode(true)));
        select.value = state.flowTemplates.some(item => String(item.id) === value) ? value : '';
        select.onchange();
      }
    }
    await refreshFlows();
  } catch (error) { report(flowDialog, error); }
};
byId('add-flow-step').onclick = addFlowStep;
byId('flow-form').onsubmit = async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('[type=submit]');
  const steps = [...byId('flow-steps').children].map((row, index) => {
    const quickId = row.querySelector('.flow-source').value;
    const delay = index ? Number(row.querySelector('.flow-delay-value').value) * Number(row.querySelector('.flow-delay-unit').value) : 0;
    return quickId ? { quickId: Number(quickId), delay } : { body: row.querySelector('.flow-body').value, delay };
  });
  button.disabled = true;
  report(flowDialog);
  try {
    await api('/flows', 'POST', { title: byId('flow-name').value, steps });
    byId('flow-name').value = '';
    byId('flow-steps').replaceChildren();
    addFlowStep();
    addFlowStep();
    await refreshFlows();
  } catch (error) { report(flowDialog, error); }
  finally { button.disabled = false; }
};






byId('open-schedules').onclick = () => {
  if (!state.currentLead || state.sending || state.selectedAttachments.length > 1) return;
  report(scheduleDialog);
  const form = byId('schedule-form');
  form.reset();
  form.hidden = false;
  state.scheduledAttachment = state.selectedAttachments[0];
  byId('schedule-content').hidden = !state.scheduledAttachment;
  byId('schedule-text-row').hidden = state.scheduledAttachment?.attachment.kind === 'audio';
  byId('schedule-content').textContent = state.scheduledAttachment?.attachment.name ?? '';
  byId('schedule-text').value = reply.value;
  delete byId('schedule-list').dataset.marker;
  scheduleDialog.showModal();
  renderSchedules();
};
byId('schedule-form').onsubmit = async event => {
  event.preventDefault();
  const id = state.selectedId;
  if (!id) return;
  const payload = composerPayload(byId('schedule-text').value.trim(), state.scheduledAttachment ?? null);
  if (!payload) {
    report(scheduleDialog, new Error('Digite a mensagem a agendar.'));
    return;
  }
  const date = new Date(byId('schedule-date').value);
  if (!Number.isFinite(date.getTime())) {
    report(scheduleDialog, new Error('Escolha uma data e hora futuras.'));
    return;
  }
  const button = event.currentTarget.querySelector('[type=submit]');
  button.disabled = true;
  report(scheduleDialog);
  try {
    const dueAt = date.toISOString();
    const channelId = state.currentLead?.channel === 'whatsapp' ? state.selectedReplyChannel : undefined;
    await postSend('schedule', '/leads/' + id + '/scheduled',
      { ...await serializeDraft(payload), ...(channelId && { channelId }), dueAt },
      [id, channelId, payload.body, dueAt], payload.attachment);
    clearComposer(payload);
    byId('schedule-form').hidden = true;
    await refreshLead(id);
  } catch (error) {
    report(scheduleDialog, error);
  } finally {
    button.disabled = false;
  }
};

setInterval(()=>{if(state.selectedId)renderAiState();},1000);
function initChatContext() {
  const row=make('div',undefined,'reply-channel-row');row.id='reply-channel-row';row.append(icon('whatsapp'));
  const label=make('label','Responder usando');const select=make('select');select.id='reply-channel';select.setAttribute('aria-label','Número de WhatsApp para esta resposta');
  select.onchange=()=>{state.selectedReplyChannel=select.value;renderNativeLabels();updateSend();};label.append(select);const hint=make('span',undefined,'reply-channel-hint');hint.id='reply-channel-hint';row.append(label,hint);conversation.querySelector('.controls').before(row);
  const aiState=make('aside',undefined,'lead-ai-state');aiState.id='lead-ai-state';aiState.hidden=true;aiState.dataset.permission='inbox.view';aiState.setAttribute('role','note');aiState.setAttribute('aria-label','Estado do atendimento pela IA');byId('history').before(aiState);
  const details=make('details',undefined,'lead-profile');details.id='lead-profile';const summary=make('summary');summary.append(icon('trend'),make('span','Dados, funil, responsável e origem'));const body=make('div',undefined,'lead-profile-body');body.id='lead-profile-body';details.append(summary,body);byId('history').before(details);
  details.addEventListener('toggle',()=>{ if(!details.open) cancelContactExport(); });
}



byId('cancel-contact-opposition').onclick = () => oppositionDialog.close();
oppositionDialog.querySelector('form').onsubmit = async event => {
  event.preventDefault();
  const target = state.oppositionTarget;
  const submit = oppositionDialog.querySelector('[type=submit]');
  if (!target || !oppositionIsCurrent(target) || submit.disabled) return;
  submit.disabled = true;
  report(oppositionDialog);
  try {
    const updated = await api('/leads/' + target.id, 'PATCH', { opposition: true });
    if (!oppositionIsCurrent(target)) return;
    if (updated.optedOut !== true) throw new Error('Reabra a ficha para conferir a oposição.');
    oppositionDialog.close();
    state.currentLead = { ...state.currentLead, optedOut: true };
    state.detailRequest++;
    renderLeadContext();
    updateSend();
    byId('lead-opposition-status')?.focus();
    void refreshBoard().catch(error => {
      if (state.selectedId === target.id) report(conversation, error);
    });
  } catch (error) {
    if (oppositionIsCurrent(target)) report(oppositionDialog, error);
  } finally {
    if (state.oppositionTarget === target) submit.disabled = false;
  }
};
oppositionDialog.addEventListener('close', () => {
  if (!oppositionDialog.open) state.oppositionTarget = undefined;
});
for (const type of ['crm:lead-closed', 'crm:audience-changing', 'crm:permissions-invalidated', 'crm:permissions-changed']) {
  document.addEventListener(type, () => {
    if (oppositionDialog.open) oppositionDialog.close();
  });
}







initPipelineContext();
initChatContext();
void refreshTeam();
window.crmOpenLead=async id=>{const leadId=Number(id);if(!Number.isSafeInteger(leadId)||leadId<1)return;document.dispatchEvent(new Event('crm:exit-studios'));const nav=window.crmAccess?.can('inbox.view')?'nav-inbox':'nav-board';byId(nav)?.click();byId('channel-filter').value='all';state.inboxPipelineFilter='all';try{await refreshBoard();await showLead(leadId);}catch(error){closeChat();report(null,error);}};
window.addEventListener('crm:pipelines-changed',()=>{if(!getPipelineCatalog().some(item=>item.id===state.selectedPipelineId))state.selectedPipelineId=getDefaultPipelineId();void refreshBoard().then(()=>state.selectedId&&refreshLead(state.selectedId)).catch(error=>report(null,error));});
window.addEventListener('crm:lead-updated',()=>{void refreshBoard();if(state.selectedId)void refreshLead(state.selectedId);});
window.addEventListener('crm:channels-changed',()=>{void refreshReplyChannels().catch(()=>{});});
window.addEventListener('crm:team-changed',()=>{void refreshTeam();});


function refreshInbox() {
  refreshBoard().catch(error => report(null, error));
  if (state.selectedId) refreshLead(state.selectedId).catch(error => report(conversation, error));
}
refreshInbox();
pollChannel();
const events = new EventSource('/api/events');
events.addEventListener('inbox',()=>{refreshInbox();document.dispatchEvent(new Event('crm:data-updated'));});

events.addEventListener('archived-email',event=>{
 if(event.data===state.archiveMailEpoch)return;
 state.archiveMailEpoch=event.data;
 document.dispatchEvent(new Event('crm:archived-email-updated'));
});
setInterval(pollChannel, 2000);
setInterval(() => { if (events.readyState !== EventSource.OPEN) refreshInbox(); }, 5000);
