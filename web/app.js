import { icon } from './icons.js';
import { byId, api, permittedRead, report, make, option, labelKey, mediaPlayer, serializeDraft, stageRow, acceptedFiles, captureVoice, fileBase64 } from './app-support.js';
import { setPipelineCatalog,getPipelineCatalog,pipelineStages,getDefaultPipelineId,loadPipelineCatalog,openPipelineCenter } from './pipelines.js';
import { state } from './app-state.js';
import { oppositionIsCurrent, renderLeadContext, refreshLeadContext, refreshTeam } from './app-lead-context.js';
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

function resetChatCommands() {
  for(const type of sendCommands.keys()) if(type!=='demo-inbound')sendCommands.delete(type);
}





async function changeStage(id, value) {
  await api('/leads/' + id, 'PATCH', { stage: value });
  await refreshBoard();
}

export async function refreshBoard() {
  if(!await permittedRead('leads.view','inbox.view'))return;
  const request = ++state.boardRequest;
  const data = await api('/board'+(state.selectedPipelineId?'?pipelineId='+encodeURIComponent(state.selectedPipelineId):''));
  if(request!==state.boardRequest)return;
  if(data.pipelines)setPipelineCatalog(data,data.defaultPipelineId);
  else if(!getPipelineCatalog().length)setPipelineCatalog([{id:data.selectedPipelineId||data.pipelineId||'default',name:'Funil principal',isDefault:true,active:true,stages:data.stages||[]}]);
  if(!state.selectedPipelineId||!getPipelineCatalog().some(item=>item.id===state.selectedPipelineId))state.selectedPipelineId=data.selectedPipelineId||data.pipelineId||getDefaultPipelineId();
  if (request !== state.boardRequest || JSON.stringify(state.boardData) === JSON.stringify(data)) return;
  state.boardData = data;
  if(state.selectedId&&!data.leads.some(lead=>lead.id===state.selectedId)){closeChat();report(null,new Error("Esta conversa não está mais disponível para o seu acesso."));}
  renderBoard();
}

function initPipelineContext(){
 const bar=make('section',undefined,'pipeline-context');bar.id='pipeline-context';bar.setAttribute('aria-label','Selecionar funil comercial');const left=make('div',undefined,'pipeline-context-label'),symbol=make('span',undefined,'pipeline-context-symbol');symbol.append(icon('columns'));const label=make('label','Funil comercial'),select=make('select');select.id='pipeline-switch';select.setAttribute('aria-label','Funil comercial');select.onchange=async()=>{if(state.view==='inbox'){state.inboxPipelineFilter=select.value;if(select.value!=='all')state.selectedPipelineId=select.value;}else state.selectedPipelineId=select.value;try{await refreshBoard();renderBoard();}catch(error){report(null,error);}};label.append(select);left.append(symbol,label);const hint=make('p','Uma visão comercial para cada área. As conversas continuam reunidas na caixa de entrada.','pipeline-context-copy'),actions=make('div',undefined,'pipeline-context-actions');const manage=make('button','Gerenciar funis');manage.type='button';manage.id='manage-pipelines';manage.dataset.permission='pipeline.manage';manage.prepend(icon('columns'));manage.onclick=()=>openPipelineCenter();const routing=make('button','Regras de entrada');routing.type='button';routing.id='manage-pipeline-routing';routing.dataset.permission='pipeline.manage';routing.dataset.permissionAny='tracking.view tracking.manage';routing.prepend(icon('workflow'));routing.onclick=()=>openPipelineCenter('routing');actions.append(manage,routing);bar.append(left,hint,actions);document.querySelector('.workspace > .intro')?.after(bar);
 const channelFilter=byId('channel-filter');if(!channelFilter.querySelector('option[value=all]'))channelFilter.prepend(option('all','Todas as origens'));if(!channelFilter.querySelector('option[value=email]'))channelFilter.append(option('email','E-mail'));
}
function renderPipelineContext(){
 const bar=byId('pipeline-context'),select=byId('pipeline-switch');if(!bar||!select)return;bar.hidden=state.view==='native';const pipelines=getPipelineCatalog();const selected=state.view==='inbox'?state.inboxPipelineFilter:state.selectedPipelineId;const marker=JSON.stringify([state.view,pipelines.map(item=>[item.id,item.name]),selected]);if(select.dataset.marker!==marker){select.dataset.marker=marker;select.replaceChildren(...(state.view==='inbox'?[option('all','Todos os funis')]:[]),...pipelines.map(item=>option(item.id,item.name)));select.value=selected||getDefaultPipelineId();}bar.querySelector('label').firstChild.textContent=state.view==='inbox'?'Organização comercial':'Funil comercial';
}

function setView(nextView) {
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



function replaceLeadCards(container, ...children) {
  const active = document.activeElement;
  const leadId = container.contains(active) ? active.dataset.leadId : undefined;
  const top = container.scrollTop;
  container.replaceChildren(...children);
  container.scrollTop = top;
  if (leadId === undefined) return;
  const card = container.querySelector(`button[data-lead-id="${CSS.escape(leadId)}"]`);
  (card ?? byId('lead-search')).focus();
}

function renderBoard() {
  if (!state.boardData) return;
  updateStageOptions();
  renderNativeLabels();
  renderPipelineContext();
  const { leads } = state.boardData;
  const stages=pipelineStages(state.selectedPipelineId,state.boardData.stages);
  const activeChannel = state.view === 'native' ? 'whatsapp' : byId('channel-filter').value;
  const activePipeline=state.view==='board'?state.selectedPipelineId:state.view==='inbox'?state.inboxPipelineFilter:'all';
  const defaultPipelineId = getDefaultPipelineId();
  const source = leads.filter(lead => (activeChannel==='all'||lead.channel===activeChannel)&&(!activePipeline||activePipeline==='all'||(lead.pipeline_id||defaultPipelineId)===activePipeline));
  byId('demo-button').hidden = activeChannel !== 'demo';
  byId('metric-total').textContent = String(source.length);
  byId('metric-whatsapp').textContent = String(source.filter(lead => lead.channel === 'whatsapp').length);
  byId('metric-human').textContent = String(source.filter(lead => lead.handoff).length);
  byId('metric-closed').textContent = String(source.filter(lead => lead.outcome === 'won' || (!lead.outcome && lead.stage === 'ganho')).length);
  const filter = byId('label-filter');
  const previous = filter.value;
  const labels = new Map(source.flatMap(lead => lead.labels.map(label => [labelKey(label), label])));
  filter.replaceChildren(option('', 'Todas as etiquetas'), ...[...labels].sort((a, b) => a[1].localeCompare(b[1], 'pt-BR'))
    .map(([key, label]) => option(key, label)));
  filter.value = labels.has(previous) ? previous : '';
  const query = byId('lead-search').value.trim().toLocaleLowerCase('pt-BR');
  const visible = source.filter(lead =>
    (!filter.value || lead.labels.some(label => labelKey(label) === filter.value))
    && (state.view !== 'inbox' || state.inboxFilter === 'all' || (state.inboxFilter === 'human' ? lead.handoff : !lead.handoff))
    && [lead.name, lead.address, lead.last_message].some(value => value?.toLocaleLowerCase('pt-BR').includes(query))
  );
  byId('board-count').textContent = String(visible.length);
  if (state.view === 'inbox') {
    const list = byId('chat-list');
    const cards = visible.map(lead => leadCard(lead, false));
    if (!visible.length) {
      const empty = make('div', undefined, 'list-empty');
      const filtered = query || filter.value || state.inboxFilter !== 'all';
      empty.append(icon(filtered ? 'search' : 'messages'), make('strong', filtered ? 'Nenhuma conversa encontrada' : 'Tudo pronto para o primeiro olá'), make('p', filtered ? 'Tente outro nome, etiqueta ou tipo de atendimento.' : activeChannel === 'demo' ? 'Crie uma conversa de teste e explore seu novo Inbox.' : 'Suas conversas aparecem aqui quando o WhatsApp estiver conectado.'));
      cards.push(empty);
    }
    replaceLeadCards(list, ...cards);
    return;
  }
  if (state.draggedLead) return;
  if (state.view === 'native') {
    renderNativeBoard(visible);
    return;
  }
  const stageIds = new Set(stages.map(([id]) => id));
  const unplaced = visible.filter(lead => !stageIds.has(lead.stage));
  const columns = unplaced.length ? [...stages, [null, 'Sem etapa']] : stages;
  replaceLeadCards(byId('board'), ...columns.map(([id, label]) => {
    const cards = id === null ? unplaced : visible.filter(lead => lead.stage === id);
    const column = make('section', undefined, 'column');
    const heading = make('h2', label);
    heading.append(make('span', String(cards.length), 'count'));
    column.append(heading);
    if (!cards.length) column.append(make('p', 'Sem conversas nesta etapa', 'empty'));
    for (const lead of cards) column.append(leadCard(lead, lead.canMoveWithinPipeline !== false));
    if (id === null) return column;
    column.dataset.stage = id;
    column.ondragover = event => { if (state.draggedLead) event.preventDefault(); };
    column.ondrop = event => {
      event.preventDefault();
      if (state.draggedLead) changeStage(state.draggedLead, id).catch(error => report(null, error));
    };
    return column;
  }));
}

function renderNativeBoard(leads) {
  const catalog = state.boardData.nativeLabels;
  const board = byId('board');
  if (!catalog.length) {
    board.replaceChildren(make('p', 'Nenhuma etiqueta nativa recebida. Conecte o WhatsApp Business e aguarde a sincronização.', 'empty'));
    return;
  }
  board.replaceChildren(...catalog.map(label => {
    const cards = leads.filter(lead => lead.nativeLabels.some(item => item.id === label.id));
    const column = make('section', undefined, 'column');
    const title = make('h2', label.name);
    title.append(make('span', String(cards.length), 'count'));
    column.append(title);
    for (const lead of cards) column.append(leadCard(lead, false));
    if (!cards.length) column.append(make('p', 'Nenhum contato nesta coluna', 'empty'));
    return column;
  }));
}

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



function leadCard(lead, draggable) {
  const card = make('button', undefined, 'card');
  card.type = 'button';
  card.dataset.leadId = String(lead.id);
  card.draggable = draggable;
  card.setAttribute('aria-pressed', String(lead.id === state.selectedId));
  const header = make('span', undefined, 'card-header');
  header.append(make('strong', lead.name));
  if (lead.last_activity) {
    header.append(make('time', new Date(lead.last_activity).toLocaleDateString('pt-BR', {
      day: '2-digit', month: '2-digit'
    })));
  }
  const initials = lead.name.split(/\s+/).filter(Boolean).slice(0,2).map(word => word[0]).join('').toUpperCase();
  card.append(make('span', initials, 'card-avatar avatar-' + (lead.id % 4)), header, make('span', lead.last_message ?? (lead.channel==='email'?'Histórico de e-mails disponível':'Aguardando mensagens'), 'snippet'));
  if (getPipelineCatalog().length>1 || lead.channel==='email' || lead.handoff || lead.labels.length || lead.nativeLabels.length || lead.channels?.length || lead.assigned_user_name || lead.outcome === 'lost') {
    const chips = make('span', undefined, 'chips');
    if(getPipelineCatalog().length>1)chips.append(make('span',getPipelineCatalog().find(item=>item.id===(lead.pipeline_id||getDefaultPipelineId()))?.name||'Funil comercial','chip lead-pipeline-chip'));
    if(lead.channel==='email')chips.append(make('span','E-mail','chip lead-origin-chip'));
    if (lead.handoff) chips.append(make('span', 'Atendimento humano', 'chip human'));
    for (const label of lead.labels) chips.append(make('span', label, 'chip'));
    for (const label of lead.nativeLabels) chips.append(make('span', label.name, 'chip native-chip'));
    const origin = [...(lead.channels || [])].sort((a,b)=>String(b.lastActivity||'').localeCompare(String(a.lastActivity||'')))[0];
    if(origin){ const channel=state.whatsappChannels.find(item=>item.id===(origin.channelId||origin.channel_id)); if(channel)chips.append(make('span',channel.name,'chip lead-origin-chip')); }
    if(lead.assigned_user_name)chips.append(make('span',lead.assigned_user_name,'chip lead-assignee-chip'));
    if(lead.outcome === 'lost')chips.append(make('span','Perdido','chip lead-lost-chip'));
    card.append(chips);
  }
  card.onclick = () => showLead(lead.id).catch(error => report(conversation, error));
  card.ondragstart = event => {
    state.draggedLead = lead.id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(lead.id));
  };
  card.ondragend = () => { state.draggedLead = undefined; renderBoard(); };
  return card;
}

function renderMessages(messages, hasMore, preserveTop = false) {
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

function replyChannel() {
  return state.whatsappChannels.find(item => item.id === state.selectedReplyChannel);
}

export function acceptsReplyMedia() {
  return state.currentLead?.channel !== 'whatsapp' || !replyChannel()?.validation;
}

export function updateSend() {
  const button = byId('send');
  const recordingNow = state.chatRecorder?.state === 'recording';
  const acceptsMedia = acceptsReplyMedia();
  const incompatibleAttachment = !acceptsMedia && state.selectedAttachments.length > 0;
  byId('reply-form').hidden=state.currentLead?.channel==='email';
  byId('history').hidden=state.currentLead?.channel==='email';
  byId('handoff').hidden=state.currentLead?.channel==='email';
  byId('open-schedules').hidden=state.currentLead?.channel==='email';
  byId('save-composer').disabled = state.sending || recordingNow || state.selectedAttachments.length > 1;
  byId('open-schedules').disabled = state.sending || recordingNow || Boolean(state.currentLead?.optedOut) || incompatibleAttachment || state.selectedAttachments.length > 1;
  for (const id of ['quick-menu', 'close-chat', 'channel-filter',
    'nav-board', 'nav-inbox', 'nav-native', 'demo-button', 'use-draft', 'nav-resources']) byId(id).disabled = state.sending;
  byId('attach-file').disabled = state.sending || !acceptsMedia;
  byId('attachment-mode').disabled = state.sending || !acceptsMedia;
  byId('chat-record').disabled = state.sending || (!acceptsMedia && !recordingNow) || byId('chat-record').dataset.requesting === 'true';
  reply.readOnly = state.sending;
  for (const control of byId('attachment-preview').querySelectorAll('button')) control.disabled = state.sending;
  const outgoing = replyChannel();
  const outgoingReady=outgoing?.state==='online';
  if(byId('reply-channel'))byId('reply-channel').disabled=state.sending||state.currentLead?.channel!=='whatsapp';
  button.disabled = state.sending || recordingNow || incompatibleAttachment || !state.currentLead || state.currentLead.optedOut || (state.currentLead.channel === 'whatsapp' && !outgoingReady);
  if (state.currentLead?.optedOut) button.textContent = 'Envio bloqueado por oposição';
  else if (state.currentLead?.channel === 'demo') button.textContent = 'Registrar resposta simulada';
  else button.textContent = outgoingReady ? 'Enviar pelo WhatsApp' : 'Escolha um WhatsApp conectado';
  updateReplyChannelHint();
}

export async function refreshLead(id) {
  if (state.selectedId !== id) return;
  const request = ++state.detailRequest;
  const { lead, messages, hasMore, schedules, ai } = await api('/leads/' + id);
  if (request !== state.detailRequest || state.selectedId !== id) return;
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
  document.dispatchEvent(new CustomEvent('crm:lead-open',{detail:{lead,container:conversation}}));
}

async function showLead(id) {
  if (state.sending) return;
  if (state.selectedId === id) {
    setView('inbox');
    return;
  }
  stopChatRecording();
  resetChatCommands();
  document.dispatchEvent(new CustomEvent('crm:lead-closed'));
  cancelContactExport();
  state.selectedId = id;
  if(state.replyChannelLead!==id){state.selectedReplyChannel='';state.replyChannelLead=id;}
  state.currentLead = undefined;
  renderNativeLabels();
  state.currentMessages = [];
  state.currentSchedules = [];
  state.olderMessages = [];
  reply.value = '';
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
  if (window.matchMedia('(max-width: 720px)').matches && state.selectedId === id) {
    conversation.scrollIntoView({ block: 'start' });
  }
}

function closeChat() {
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
  byId('inbox').classList.remove('conversation-open');
  byId('chat-empty').hidden = false;
  renderBoard();
}

async function updateLabel(id, action, value) {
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

function updateStageOptions() {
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

function renderAiState(){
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

export async function refreshReplyChannels(){
  if(!await permittedRead('channels.view','channels.manage','inbox.view','inbox.reply'))return;
  const request=++state.channelChoicesRequest;const data=await api('/channels');if(request!==state.channelChoicesRequest)return;
  const next=Array.isArray(data)?data:data.channels||[];
  const validationChannel=next.find(item=>item.validation&&item.state==='online'&&item.id===data.defaultChannelId);
  state.defaultReplyChannel=data.archiveOnly?validationChannel?.id||'':data.defaultChannelId||next.find(item=>item.isDefault)?.id||next[0]?.id||'';
  const changed=JSON.stringify(next)!==JSON.stringify(state.whatsappChannels);state.whatsappChannels=next;if(changed){renderReplyChannels();renderNativeLabels();renderBoard();updateSend();if(state.currentLead){delete byId('history').dataset.marker;renderMessages(state.currentMessages,state.oldestHasMore);}}
}
function renderReplyChannels(){
  const select=byId('reply-channel');if(!select)return;byId('reply-channel-row').hidden=state.currentLead?.channel!=='whatsapp';
  if(state.currentLead?.channel==='whatsapp'&&!state.selectedReplyChannel){
    const inbound=[...state.currentMessages].reverse().find(message=>message.direction==='in'&&message.channel_id);
    const linked=[...(state.currentLead.channels||[])].sort((a,b)=>String(b.lastActivity||'').localeCompare(String(a.lastActivity||'')))[0];
    state.selectedReplyChannel=inbound?.channel_id||linked?.channelId||linked?.channel_id||state.defaultReplyChannel;
  }
  const marker=JSON.stringify([state.selectedReplyChannel,state.whatsappChannels.map(item=>[item.id,item.name,item.number,item.state])]);if(select.dataset.marker!==marker){select.dataset.marker=marker;select.replaceChildren(option('','Selecione um número conectado'));for(const item of state.whatsappChannels){const name=item.name+(item.number?' · +'+item.number:'')+(item.state==='online'?'':' · desconectado');const entry=option(item.id,name);entry.disabled=item.state!=='online';select.append(entry);}if(state.selectedReplyChannel&&!state.whatsappChannels.some(item=>item.id===state.selectedReplyChannel)){const gone=option(state.selectedReplyChannel,'Número original indisponível');gone.disabled=true;select.append(gone);}select.value=state.selectedReplyChannel;}
  updateReplyChannelHint();
}
function updateReplyChannelHint() {
  const hint = byId('reply-channel-hint');
  if (!hint) return;
  const selected = replyChannel();
  if (selected?.state === 'online' && selected.validation) {
    hint.textContent = selected.name + ' aceita apenas texto na validação.'
      + (state.selectedAttachments.length ? ' Remova os anexos para enviar.' : '');
  } else {
    hint.textContent = selected?.state === 'online' ? 'Esta mensagem sairá por ' + selected.name
      : state.currentLead?.channel === 'whatsapp' ? 'Escolha um número conectado para responder.' : '';
  }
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
