import { icon } from './icons.js';
import { byId, api, report, make, serializeDraft } from './app-support.js';
import { getPipelineCatalog, getDefaultPipelineId } from './pipelines.js';
import { state } from './app-state.js';
import { bindOpposition } from './app-lead-context.js';
import { bindSchedules } from './app-schedules.js';
import { bindFlows } from './app-flows.js';
import { bindChatRecording, bindAttachPicker } from './app-attachments.js';
import { bindSavedReplies, bindSaveDraft } from './app-saved.js';
import { bindPipelineEditor, changeStage, refreshBoard, renderBoard, initPipelineContext } from './app-board.js';
import { cancelContactExport, setView, updateLabel } from './app-view.js';
import { postSend, buildSendBatch } from './app-send.js';
import { renderMessages, refreshLead, retryLead, showLead, closeChat, renderAiState, refreshReplyChannels, renderNativeLabels } from './app-chat.js';
import { acceptsReplyMedia, updateSend } from './app-composer.js';
import { refreshTeam } from './app-lead-context.js';
import { setAttachmentDraft } from './app-attachments.js';
import { openChannel, connectWhatsApp, pollChannel } from './app-channel.js';
import { demo, conversation, channel, reply, stage, pipelineEditor, quickDialog, flowDialog, scheduleDialog, saveDraftDialog } from './app-dom.js';




























































for (const event of ['crm:permissions-changed','crm:permissions-invalidated','crm:archived-email-updated','crm:audience-changing']) {
  document.addEventListener(event, cancelContactExport);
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
byId('nav-native').onclick = () => setView('native');
byId('close-chat').onclick = closeChat;
byId('retry-lead').onclick = retryLead;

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




bindPipelineEditor();

bindAttachPicker();

bindSaveDraft();

bindSavedReplies();
bindChatRecording();
bindFlows();
bindSchedules();

setInterval(()=>{if(state.selectedId)renderAiState();},1000);
function initChatContext() {
  const row=make('div',undefined,'reply-channel-row');row.id='reply-channel-row';row.append(icon('whatsapp'));
  const label=make('label','Responder usando');const select=make('select');select.id='reply-channel';select.setAttribute('aria-label','Número de WhatsApp para esta resposta');
  select.onchange=()=>{state.selectedReplyChannel=select.value;renderNativeLabels();updateSend();};label.append(select);const hint=make('span',undefined,'reply-channel-hint');hint.id='reply-channel-hint';row.append(label,hint);conversation.querySelector('.controls').before(row);
  const aiState=make('aside',undefined,'lead-ai-state');aiState.id='lead-ai-state';aiState.hidden=true;aiState.dataset.permission='inbox.view';aiState.setAttribute('role','note');aiState.setAttribute('aria-label','Estado do atendimento pela IA');byId('history').before(aiState);
  const details=make('details',undefined,'lead-profile');details.id='lead-profile';const summary=make('summary');summary.append(icon('trend'),make('span','Dados, funil, responsável e origem'));const body=make('div',undefined,'lead-profile-body');body.id='lead-profile-body';details.append(summary,body);conversation.querySelector('.contact-details').before(details);
  byId('show-contact-details').onclick=()=>{details.open=true;summary.focus();};
  details.addEventListener('toggle',()=>{ if(!details.open) cancelContactExport(); });
}



bindOpposition();

initPipelineContext({ closeChat, renderNativeLabels, showLead });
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
