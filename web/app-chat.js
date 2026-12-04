import { icon } from './icons.js';
import { byId, make, report, api, mediaPlayer, permittedRead, option } from './app-support.js';
import { pipelineStages } from './pipelines.js';
import { state } from './app-state.js';
import { conversation, reply, scheduleDialog, flowDialog } from './app-dom.js';
import { refreshBoard, renderBoard, updateStageOptions } from './app-board.js';
import { renderSchedules } from './app-schedules.js';
import { renderLeadContext, refreshLeadContext } from './app-lead-context.js';
import { setAttachmentDraft, stopChatRecording } from './app-attachments.js';
// Continuam em app.js; usadas só em execução (ciclo seguro).
import { updateLabel, setView, cancelContactExport } from './app-view.js';
import { resetChatCommands } from './app-send.js';
import { updateSend, updateReplyChannelHint } from './app-composer.js';

// Conversa: mensagens, cabeçalho do lead, envio e canais de resposta.
export function renderNativeLabels() {
  const lead = state.currentLead;
  const editor = byId('native-label-editor');
  editor.hidden = lead?.channel !== 'whatsapp';
  if (editor.hidden) return;
  const catalog = (state.boardData?.nativeLabels ?? []).filter(item=>!(item.channelId||item.channel_id)||(item.channelId||item.channel_id)===state.selectedReplyChannel);
  const selected = new Set(lead.nativeLabels.map(label => label.id));
  byId('native-label-empty').textContent = catalog.length ? '' : 'Aguardando as etiquetas da sua conta.';
  const list = byId('native-label-options');
  const disabled = !state.whatsappChannels.some(item=>item.id===state.selectedReplyChannel&&item.state==='online') || state.changingNativeLabel;
  const marker = JSON.stringify([lead.id, catalog, [...selected], disabled]);
  if (list.dataset.marker === marker) return;
  list.dataset.marker = marker;
  list.replaceChildren(...catalog.map(label => {
    const row = make('label');
    const checkbox = make('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selected.has(label.id);
    checkbox.disabled = disabled;
    checkbox.onchange = async () => {
      state.changingNativeLabel = true;
      renderNativeLabels();
      report(conversation);
      try {
        const updated = await api('/leads/' + lead.id, 'PATCH', { nativeLabel: { id: label.id, active: checkbox.checked }, channelId: state.selectedReplyChannel });
        await refreshBoard();
        if (state.selectedId === lead.id && updated.id !== lead.id) await showLead(updated.id);
        else await refreshLead(lead.id);
      } catch (error) { if (state.selectedId === lead.id) report(conversation, error); }
      finally { state.changingNativeLabel = false; renderNativeLabels(); }
    };
    row.append(checkbox, make('span', label.name));
    return row;
  }));
}

export function renderMessages(messages, hasMore, preserveTop = false) {
  const history = byId('history');
  const offset = history.scrollHeight - history.scrollTop;
  const atBottom = offset <= history.clientHeight + 35;
  const previousTop = history.scrollTop;
  const unique = new Map([...state.olderMessages, ...messages].map(message => [message.id, message]));
  const ordered = [...unique.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id - b.id);
  byId('load-older').hidden = !hasMore;
  const marker = ordered.map(message => message.id + ':' + (message.audio_id ?? '')).join(',');
  if (history.dataset.marker === marker) return;
  history.dataset.marker = marker;
  history.replaceChildren(...ordered.map(message => {
    const bubble = make('article', undefined, 'message ' + message.direction);
    bubble.append(make('p', message.body));
    if (message.attachment) bubble.append(mediaPlayer(message.attachment, '/api/media/' + message.audio_id));
    const metadata=make('small',new Date(message.created_at).toLocaleString('pt-BR'));
    const number=state.whatsappChannels.find(item=>item.id===message.channel_id);
    const sender=message.sender_kind==='human'?(message.sender_user_name||message.sender_name||'Equipe'):message.sender_kind==='ai'?'Agente de IA':message.sender_kind==='automation'?'Automação':'';
    if(number||message.channel_name||sender)metadata.append(make('span',[number?.name||message.channel_name,sender].filter(Boolean).join(' · '),'message-channel'));
    bubble.append(metadata);
    return bubble;
  }));
  if (!ordered.length&&state.currentLead?.channel!=='email') history.append(make('p', 'O WhatsApp ainda não enviou mensagens desta conversa.', 'empty'));
  history.scrollTop = preserveTop ? history.scrollHeight - offset
    : atBottom || !previousTop && ordered.length === 1 ? history.scrollHeight : previousTop;
}

export async function refreshLead(id) {
  if (state.selectedId !== id) return;
  const request = ++state.detailRequest;
  let detail;
  try {
    detail = await api('/leads/' + id);
  } catch (error) {
    if (request !== state.detailRequest || state.selectedId !== id) return;
    if (state.currentLead) throw error;
    const errorPanel = byId('lead-load-error');
    const firstFailure = errorPanel.hidden;
    conversation.removeAttribute('aria-busy');
    byId('lead-name').textContent = 'Não foi possível abrir a conversa';
    errorPanel.hidden = false;
    byId('lead-load-reason').textContent = error.message || 'Falha ao carregar os dados do contato.';
    const focus = document.activeElement;
    if (firstFailure && showingConversation() && (focus === document.body ||
        conversation.contains(focus) || focus?.closest('[data-lead-id]')?.dataset.leadId === String(id))) {
      byId('retry-lead').focus();
    }
    return;
  }
  if (request !== state.detailRequest || state.selectedId !== id) return;
  const focusAfterRetry = document.activeElement === byId('retry-lead') && showingConversation();
  byId('lead-load-error').hidden = true;
  const { lead, messages, hasMore, schedules, ai } = detail;
  if (!state.currentLead || state.currentLead.channel !== lead.channel) {
    const activities = byId('lead-related');
    const email = lead.channel==='email';
    (email ? byId('reply-form') : conversation.querySelector('.contact-details')).after(activities);
    activities.open=email;
  }
  state.currentLead = lead;state.currentLeadStages=pipelineStages(lead.pipeline_id||'default',lead.pipelineStages||state.boardData?.stages||[]);state.currentAiState=ai;renderAiState();
  renderNativeLabels();
  state.currentSchedules = schedules||[];
  renderSchedules();
  if (state.olderMessages.length && messages.length) {
    const loaded = new Set(state.olderMessages.map(message => message.id));
    const cutoff = messages[0];
    state.olderMessages.push(...state.currentMessages.filter(message => !loaded.has(message.id) &&
      (message.created_at < cutoff.created_at || (message.created_at === cutoff.created_at && message.id < cutoff.id))));
  }
  state.currentMessages = messages;
  renderReplyChannels();
  renderLeadContext();
  void refreshLeadContext(id);
  byId('lead-name').textContent = lead.name;
  byId('lead-avatar').textContent = lead.name.split(/\s+/).filter(Boolean).slice(0,2).map(word => word[0]).join('').toUpperCase();
  byId('lead-channel').textContent = lead.channel === 'demo' ? 'CONVERSA SIMULADA' : lead.channel==='email'?'RELACIONAMENTO POR E-MAIL':'WHATSAPP BUSINESS';
  updateStageOptions();
  byId('handoff').textContent = lead.handoff
    ? (lead.handoffResumesRules === false ? 'Encerrar atendimento humano' : 'Retomar regras')
    : 'Assumir atendimento';
  byId('draft').hidden = !lead.draft;
  byId('draft-text').textContent = lead.draft ?? '';
  const chips = byId('lead-labels');
  const labelMarker = JSON.stringify(lead.labels);
  if (chips.dataset.marker !== labelMarker) {
    chips.dataset.marker = labelMarker;
    chips.replaceChildren(...lead.labels.map(label => {
      const remove = make('button', label + ' ×', 'chip');
      remove.type = 'button';
      remove.setAttribute('aria-label', 'Remover etiqueta ' + label);
      remove.onclick = () => updateLabel(id, 'remove', label).catch(error => report(conversation, error));
      return remove;
    }));
  }
  updateSend();
  renderMessages(messages, state.olderMessages.length ? state.oldestHasMore : hasMore);
  conversation.removeAttribute('aria-busy');
  conversation.querySelector('.controls').inert=false;
  byId('show-contact-details').disabled=false;
  if (focusAfterRetry) byId('lead-name').focus();
  document.dispatchEvent(new CustomEvent('crm:lead-open',{detail:{lead,container:conversation}}));
}

let openedFrom;

function showingConversation() {
  return state.view === 'inbox' && !byId('inbox').classList.contains('searching-inbox')
    && !document.body.classList.contains('crm-studio-open') && !document.querySelector('dialog[open]');
}

export function retryLead() {
  if (state.selectedId == null || state.currentLead || conversation.getAttribute('aria-busy') === 'true') return;
  conversation.setAttribute('aria-busy', 'true');
  return refreshLead(state.selectedId).catch(error => report(conversation, error));
}

function focusOpenedConversation() {
  if (window.matchMedia('(max-width: 720px)').matches) {
    byId('lead-name').focus({ preventScroll: true });
    conversation.scrollIntoView({ block: 'start' });
  }
}

export async function showLead(id, card) {
  if (state.sending) return;
  const source=state.view==='inbox'?byId('chat-list'):byId('board');
  openedFrom=card ? {view:state.view,label:card.closest('.column')?.dataset.nativeLabel,top:card.getBoundingClientRect().top,scroll:source.scrollTop,left:source.scrollLeft}:undefined;
  byId('inbox').classList.remove('searching-inbox');
  if (state.selectedId === id) {
    setView('inbox');
    if (!state.currentLead) await refreshLead(id);
    if(state.selectedId===id && state.currentLead?.id===id && showingConversation()) focusOpenedConversation();
    return;
  }
  stopChatRecording();
  resetChatCommands();
  document.dispatchEvent(new CustomEvent('crm:lead-closed'));
  cancelContactExport();
  state.selectedId = id;
  if(state.replyChannelLead!==id){state.selectedReplyChannel='';state.replyChannelLead=id;}
  state.currentLead = undefined;
  conversation.setAttribute('aria-busy','true');
  byId('lead-load-error').hidden = true;
  conversation.querySelector('.controls').inert=true;
  byId('show-contact-details').disabled=true;
  renderNativeLabels();
  state.currentMessages = [];
  state.currentSchedules = [];
  state.olderMessages = [];
  reply.value = '';
  byId('composer-options').open=false;
  byId('queue-options').open=false;
  byId('lead-profile').open=false;
  conversation.querySelector('.contact-details').open=false;
  byId('send-progress').textContent = '';
  setAttachmentDraft();
  renderSchedules();
  byId('label-value').value = '';
  byId('lead-labels').replaceChildren();
  delete byId('lead-labels').dataset.marker;
  byId('history').replaceChildren();
  delete byId('history').dataset.marker;
  byId('lead-name').textContent = 'Carregando…';
  byId('lead-channel').textContent = '';
  byId('draft').hidden = true;
  byId('load-older').hidden = true;
  byId('chat-empty').hidden = true;
  conversation.hidden = false;
  byId('inbox').classList.add('conversation-open');
  report(conversation);
  updateSend();
  setView('inbox');
  await refreshLead(id);
  if (state.selectedId === id && state.currentLead?.id===id && showingConversation()) focusOpenedConversation();
}

export function closeChat(event) {
  const closedLead = state.selectedId;
  const restoreFocus = conversation.contains(document.activeElement);
  const origin=event?.currentTarget===byId('close-chat') ? openedFrom : undefined;
  openedFrom=undefined;
  cancelContactExport();
  stopChatRecording();
  resetChatCommands();
  setAttachmentDraft();
  state.selectedId = undefined;
  state.currentLead = undefined;
  state.currentMessages=[];state.currentSchedules=[];state.olderMessages=[];state.leadMetrics=undefined;state.currentAiState=undefined;renderAiState();
  byId('history').replaceChildren();
  const profile = byId('lead-profile-body');
  if (profile) {
    profile.replaceChildren();
    delete profile.dataset.marker;
    delete profile.dataset.lead;
  }
  if(scheduleDialog.open)scheduleDialog.close();if(flowDialog.open)flowDialog.close();
  conversation.hidden = true;
  document.dispatchEvent(new CustomEvent('crm:lead-closed'));
  byId('inbox').classList.remove('conversation-open','searching-inbox');
  byId('chat-empty').hidden = false;
  if (origin && origin.view!=='inbox') setView(origin.view);
  else renderBoard();
  if ((origin || restoreFocus) && closedLead != null) {
    const list=state.view==='inbox'?byId('chat-list'):byId('board');
    const column=origin?.label && list.querySelector(`[data-native-label="${CSS.escape(origin.label)}"]`);
    const card=(column || list).querySelector(`button[data-lead-id="${CSS.escape(String(closedLead))}"]`);
    if (card && origin) {
      list.scrollTop=origin.scroll;
      list.scrollLeft=origin.left;
      card.focus({preventScroll:true});
      window.scrollBy(0,card.getBoundingClientRect().top-origin.top);
    } else (card ?? byId('lead-search')).focus();
  }
}

export function renderAiState(){
  const target=byId('lead-ai-state');if(!target)return;
  const pending=!state.currentLead?.handoff?(state.currentAiState?.pending||[]):[];
  const warnings=(state.currentAiState?.warnings||[]).slice(0,2);
  const items=[];
  if(pending.length){
    const job=pending[0],seconds=Math.max(0,Math.ceil((Date.parse(job.dueAt)-Date.now())/1000));
    items.push({kind:'pending',text:job.status==='processing'?'A IA está preparando uma resposta.':seconds>0?'IA reunindo as mensagens · próxima análise em '+seconds+' s.':'A IA está aguardando disponibilidade para responder.'});
  }
  for(const warning of warnings){const recorded=Date.parse(warning.createdAt);items.push({kind:'warning',text:warning.message+(Number.isFinite(recorded)?' · Registro de '+new Date(recorded).toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'}):'')});}
  const marker=JSON.stringify(items);if(target.dataset.marker===marker)return;target.dataset.marker=marker;
  target.hidden=!items.length;target.replaceChildren();
  for(const item of items){const line=make('p',undefined,'lead-ai-state-'+item.kind);line.append(icon(item.kind==='warning'?'help':'sparkles'),make('span',item.text));target.append(line);}
}

export async function refreshReplyChannels(){
  if(!await permittedRead('channels.view','channels.manage','inbox.view','inbox.reply'))return;
  const request=++state.channelChoicesRequest;const data=await api('/channels');if(request!==state.channelChoicesRequest)return;
  const next=Array.isArray(data)?data:data.channels||[];
  const validationChannel=next.find(item=>item.validation&&item.state==='online'&&item.id===data.defaultChannelId);
  state.defaultReplyChannel=data.archiveOnly?validationChannel?.id||'':data.defaultChannelId||next.find(item=>item.isDefault)?.id||next[0]?.id||'';
  const changed=JSON.stringify(next)!==JSON.stringify(state.whatsappChannels);state.whatsappChannels=next;if(changed){renderReplyChannels();renderNativeLabels();renderBoard();updateSend();if(state.currentLead){delete byId('history').dataset.marker;renderMessages(state.currentMessages,state.oldestHasMore);}}
}

export function renderReplyChannels(){
  const select=byId('reply-channel');if(!select)return;byId('reply-channel-row').hidden=state.currentLead?.channel!=='whatsapp';
  if(state.currentLead?.channel==='whatsapp'&&!state.selectedReplyChannel){
    const inbound=[...state.currentMessages].reverse().find(message=>message.direction==='in'&&message.channel_id);
    const linked=[...(state.currentLead.channels||[])].sort((a,b)=>String(b.lastActivity||'').localeCompare(String(a.lastActivity||'')))[0];
    state.selectedReplyChannel=inbound?.channel_id||linked?.channelId||linked?.channel_id||state.defaultReplyChannel;
  }
  const marker=JSON.stringify([state.selectedReplyChannel,state.whatsappChannels.map(item=>[item.id,item.name,item.number,item.state])]);if(select.dataset.marker!==marker){select.dataset.marker=marker;select.replaceChildren(option('','Selecione um número conectado'));for(const item of state.whatsappChannels){const name=item.name+(item.number?' · +'+item.number:'')+(item.state==='online'?'':' · desconectado');const entry=option(item.id,name);entry.disabled=item.state!=='online';select.append(entry);}if(state.selectedReplyChannel&&!state.whatsappChannels.some(item=>item.id===state.selectedReplyChannel)){const gone=option(state.selectedReplyChannel,'Número original indisponível');gone.disabled=true;select.append(gone);}select.value=state.selectedReplyChannel;}
  updateReplyChannelHint();
}
