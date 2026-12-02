import { icon } from './icons.js';
import { downloadContact } from './contact-tools.js';
import { setPipelineCatalog,getPipelineCatalog,pipelineStages,getDefaultPipelineId,loadPipelineCatalog,openPipelineCenter } from './pipelines.js';
const byId = id => document.getElementById(id);
const demo = byId('demo');
const conversation = byId('conversation');
const channel = byId('channel');
const reply = byId('reply');
const stage = byId('lead-stage');
let currentLead;
let contactExport;
let selectedId;
let view = 'inbox';
let selectedPipelineId='';
let inboxPipelineFilter='all';
let currentLeadStages=[];
let inboxFilter = 'all';
let channelState = 'offline';
let channelArchiveOnly = false;
let whatsappChannels = [];
let defaultReplyChannel = '';
let selectedReplyChannel = '';
let replyChannelLead;
let channelChoicesRequest = 0;
let leadContextRequest = 0;
let teamMembers = [];
let leadMetrics;
let currentAiState;
let attributionView = 'first';
let olderMessages = [];
let oldestHasMore = false;
let currentMessages = [];
let sending = false;
let boardData;
let boardRequest = 0;
let detailRequest = 0;
let channelRequest = 0;
let draggedLead;
let selectedAttachments = [];
let currentSchedules = [];
let scheduledAttachment;
const sendCommands = new Map();
const pipelineEditor = byId('pipeline-editor');
const quickDialog = byId('quick-dialog');
let quickReplyRequest = 0;
let quickReplyAudience = 0;
let pendingQuickReply;
let quickAttachmentRequest;
const flowDialog = byId('flow-dialog');
let flowTemplates = [];
let changingNativeLabel = false;
const scheduleDialog = byId('schedule-dialog');
const saveDraftDialog = byId('save-draft-dialog');
const oppositionDialog = byId('contact-opposition-dialog');
let oppositionTarget;
const draftPreviewUrls = [];
const maxAttachments = 20;
let chatRecorder;
let recorder;
let recording;
let recordedUrl;
let recordingTimer;

function cancelContactExport() {
  contactExport?.abort();
  contactExport = undefined;
}
for (const event of ['crm:permissions-changed','crm:permissions-invalidated','crm:archived-email-updated','crm:audience-changing']) {
  document.addEventListener(event, cancelContactExport);
}

async function permittedRead(...capabilities) { const user=await window.crmSessionReady;return capabilities.some(capability=>user?.permissions?.includes(capability)); }

async function api(path, method = 'GET', data, headers = {}) {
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

function sendCommand(type, content, attachment, usedDraft) {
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

function make(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function report(container, error) {
  const message = container?.querySelector('.error') ?? byId('notice');
  message.textContent = error?.message ?? '';
  message.hidden = !error;
}

async function changeStage(id, value) {
  await api('/leads/' + id, 'PATCH', { stage: value });
  await refreshBoard();
}

async function refreshBoard() {
  if(!await permittedRead('leads.view','inbox.view'))return;
  const request = ++boardRequest;
  const data = await api('/board'+(selectedPipelineId?'?pipelineId='+encodeURIComponent(selectedPipelineId):''));
  if(request!==boardRequest)return;
  if(data.pipelines)setPipelineCatalog(data,data.defaultPipelineId);
  else if(!getPipelineCatalog().length)setPipelineCatalog([{id:data.selectedPipelineId||data.pipelineId||'default',name:'Funil principal',isDefault:true,active:true,stages:data.stages||[]}]);
  if(!selectedPipelineId||!getPipelineCatalog().some(item=>item.id===selectedPipelineId))selectedPipelineId=data.selectedPipelineId||data.pipelineId||getDefaultPipelineId();
  if (request !== boardRequest || JSON.stringify(boardData) === JSON.stringify(data)) return;
  boardData = data;
  if(selectedId&&!data.leads.some(lead=>lead.id===selectedId)){closeChat();report(null,new Error("Esta conversa não está mais disponível para o seu acesso."));}
  renderBoard();
}

function initPipelineContext(){
 const bar=make('section',undefined,'pipeline-context');bar.id='pipeline-context';bar.setAttribute('aria-label','Selecionar funil comercial');const left=make('div',undefined,'pipeline-context-label'),symbol=make('span',undefined,'pipeline-context-symbol');symbol.append(icon('columns'));const label=make('label','Funil comercial'),select=make('select');select.id='pipeline-switch';select.setAttribute('aria-label','Funil comercial');select.onchange=async()=>{if(view==='inbox'){inboxPipelineFilter=select.value;if(select.value!=='all')selectedPipelineId=select.value;}else selectedPipelineId=select.value;try{await refreshBoard();renderBoard();}catch(error){report(null,error);}};label.append(select);left.append(symbol,label);const hint=make('p','Uma visão comercial para cada área. As conversas continuam reunidas na caixa de entrada.','pipeline-context-copy'),actions=make('div',undefined,'pipeline-context-actions');const manage=make('button','Gerenciar funis');manage.type='button';manage.id='manage-pipelines';manage.dataset.permission='pipeline.manage';manage.prepend(icon('columns'));manage.onclick=()=>openPipelineCenter();const routing=make('button','Regras de entrada');routing.type='button';routing.id='manage-pipeline-routing';routing.dataset.permission='pipeline.manage';routing.dataset.permissionAny='tracking.view tracking.manage';routing.prepend(icon('workflow'));routing.onclick=()=>openPipelineCenter('routing');actions.append(manage,routing);bar.append(left,hint,actions);document.querySelector('.workspace > .intro')?.after(bar);
 const channelFilter=byId('channel-filter');if(!channelFilter.querySelector('option[value=all]'))channelFilter.prepend(option('all','Todas as origens'));if(!channelFilter.querySelector('option[value=email]'))channelFilter.append(option('email','E-mail'));
}
function renderPipelineContext(){
 const bar=byId('pipeline-context'),select=byId('pipeline-switch');if(!bar||!select)return;bar.hidden=view==='native';const pipelines=getPipelineCatalog();const selected=view==='inbox'?inboxPipelineFilter:selectedPipelineId;const marker=JSON.stringify([view,pipelines.map(item=>[item.id,item.name]),selected]);if(select.dataset.marker!==marker){select.dataset.marker=marker;select.replaceChildren(...(view==='inbox'?[option('all','Todos os funis')]:[]),...pipelines.map(item=>option(item.id,item.name)));select.value=selected||getDefaultPipelineId();}bar.querySelector('label').firstChild.textContent=view==='inbox'?'Organização comercial':'Funil comercial';
}

function setView(nextView) {
  if (nextView !== 'inbox') stopChatRecording();
  view = nextView;
  const inboxVisible = view === 'inbox';
  const title = inboxVisible ? 'Caixa de entrada' : view === 'native' ? 'Funil WhatsApp' : 'Pipeline comercial';
  byId('page-title').textContent = title;
  byId('section-name').textContent = title;
  byId('page-description').textContent = inboxVisible
    ? 'Todas as suas conversas. Uma experiência mais inteligente.'
    : view === 'native' ? 'Cada coluna corresponde a uma etiqueta nativa. Um contato pode aparecer em várias colunas.'
      : 'Arraste os cartões ou altere a etapa dentro de uma conversa.';
  byId('overview').hidden = false;
  byId('inbox').hidden = !inboxVisible;
  byId('board').hidden = inboxVisible;
  byId('edit-pipeline').hidden = view !== 'board';
  byId('channel-filter').parentElement.hidden = view === 'native';
  byId('nav-inbox').setAttribute('aria-current', inboxVisible ? 'page' : 'false');
  byId('nav-board').setAttribute('aria-current', view === 'board' ? 'page' : 'false');
  byId('nav-native').setAttribute('aria-current', view === 'native' ? 'page' : 'false');
  renderPipelineContext();
  renderBoard();
}

function labelKey(value) {
  return value.normalize('NFC').toLocaleLowerCase('pt-BR');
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
  if (!boardData) return;
  updateStageOptions();
  renderNativeLabels();
  renderPipelineContext();
  const { leads } = boardData;
  const stages=pipelineStages(selectedPipelineId,boardData.stages);
  const activeChannel = view === 'native' ? 'whatsapp' : byId('channel-filter').value;
  const activePipeline=view==='board'?selectedPipelineId:view==='inbox'?inboxPipelineFilter:'all';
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
    && (view !== 'inbox' || inboxFilter === 'all' || (inboxFilter === 'human' ? lead.handoff : !lead.handoff))
    && [lead.name, lead.address, lead.last_message].some(value => value?.toLocaleLowerCase('pt-BR').includes(query))
  );
  byId('board-count').textContent = String(visible.length);
  if (view === 'inbox') {
    const list = byId('chat-list');
    const cards = visible.map(lead => leadCard(lead, false));
    if (!visible.length) {
      const empty = make('div', undefined, 'list-empty');
      const filtered = query || filter.value || inboxFilter !== 'all';
      empty.append(icon(filtered ? 'search' : 'messages'), make('strong', filtered ? 'Nenhuma conversa encontrada' : 'Tudo pronto para o primeiro olá'), make('p', filtered ? 'Tente outro nome, etiqueta ou tipo de atendimento.' : activeChannel === 'demo' ? 'Crie uma conversa de teste e explore seu novo Inbox.' : 'Suas conversas aparecem aqui quando o WhatsApp estiver conectado.'));
      cards.push(empty);
    }
    replaceLeadCards(list, ...cards);
    return;
  }
  if (draggedLead) return;
  if (view === 'native') {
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
    column.ondragover = event => { if (draggedLead) event.preventDefault(); };
    column.ondrop = event => {
      event.preventDefault();
      if (draggedLead) changeStage(draggedLead, id).catch(error => report(null, error));
    };
    return column;
  }));
}

function renderNativeBoard(leads) {
  const catalog = boardData.nativeLabels;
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

function renderNativeLabels() {
  const lead = currentLead;
  const editor = byId('native-label-editor');
  editor.hidden = lead?.channel !== 'whatsapp';
  if (editor.hidden) return;
  const catalog = (boardData?.nativeLabels ?? []).filter(item=>!(item.channelId||item.channel_id)||(item.channelId||item.channel_id)===selectedReplyChannel);
  const selected = new Set(lead.nativeLabels.map(label => label.id));
  byId('native-label-empty').textContent = catalog.length ? '' : 'Aguardando as etiquetas da sua conta.';
  const list = byId('native-label-options');
  const disabled = !whatsappChannels.some(item=>item.id===selectedReplyChannel&&item.state==='online') || changingNativeLabel;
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
      changingNativeLabel = true;
      renderNativeLabels();
      report(conversation);
      try {
        const updated = await api('/leads/' + lead.id, 'PATCH', { nativeLabel: { id: label.id, active: checkbox.checked }, channelId: selectedReplyChannel });
        await refreshBoard();
        if (selectedId === lead.id && updated.id !== lead.id) await showLead(updated.id);
        else await refreshLead(lead.id);
      } catch (error) { if (selectedId === lead.id) report(conversation, error); }
      finally { changingNativeLabel = false; renderNativeLabels(); }
    };
    row.append(checkbox, make('span', label.name));
    return row;
  }));
}

function option(value, label) {
  const element = make('option', label);
  element.value = value;
  return element;
}

function leadCard(lead, draggable) {
  const card = make('button', undefined, 'card');
  card.type = 'button';
  card.dataset.leadId = String(lead.id);
  card.draggable = draggable;
  card.setAttribute('aria-pressed', String(lead.id === selectedId));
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
    if(origin){ const channel=whatsappChannels.find(item=>item.id===(origin.channelId||origin.channel_id)); if(channel)chips.append(make('span',channel.name,'chip lead-origin-chip')); }
    if(lead.assigned_user_name)chips.append(make('span',lead.assigned_user_name,'chip lead-assignee-chip'));
    if(lead.outcome === 'lost')chips.append(make('span','Perdido','chip lead-lost-chip'));
    card.append(chips);
  }
  card.onclick = () => showLead(lead.id).catch(error => report(conversation, error));
  card.ondragstart = event => {
    draggedLead = lead.id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(lead.id));
  };
  card.ondragend = () => { draggedLead = undefined; renderBoard(); };
  return card;
}

function renderMessages(messages, hasMore, preserveTop = false) {
  const history = byId('history');
  const offset = history.scrollHeight - history.scrollTop;
  const atBottom = offset <= history.clientHeight + 35;
  const previousTop = history.scrollTop;
  const unique = new Map([...olderMessages, ...messages].map(message => [message.id, message]));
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
    const number=whatsappChannels.find(item=>item.id===message.channel_id);
    const sender=message.sender_kind==='human'?(message.sender_user_name||message.sender_name||'Equipe'):message.sender_kind==='ai'?'Agente de IA':message.sender_kind==='automation'?'Automação':'';
    if(number||message.channel_name||sender)metadata.append(make('span',[number?.name||message.channel_name,sender].filter(Boolean).join(' · '),'message-channel'));
    bubble.append(metadata);
    return bubble;
  }));
  if (!ordered.length&&currentLead?.channel!=='email') history.append(make('p', 'O WhatsApp ainda não enviou mensagens desta conversa.', 'empty'));
  history.scrollTop = preserveTop ? history.scrollHeight - offset
    : atBottom || !previousTop && ordered.length === 1 ? history.scrollHeight : previousTop;
}

function replyChannel() {
  return whatsappChannels.find(item => item.id === selectedReplyChannel);
}

function acceptsReplyMedia() {
  return currentLead?.channel !== 'whatsapp' || !replyChannel()?.validation;
}

function updateSend() {
  const button = byId('send');
  const recordingNow = chatRecorder?.state === 'recording';
  const acceptsMedia = acceptsReplyMedia();
  const incompatibleAttachment = !acceptsMedia && selectedAttachments.length > 0;
  byId('reply-form').hidden=currentLead?.channel==='email';
  byId('history').hidden=currentLead?.channel==='email';
  byId('handoff').hidden=currentLead?.channel==='email';
  byId('open-schedules').hidden=currentLead?.channel==='email';
  byId('save-composer').disabled = sending || recordingNow || selectedAttachments.length > 1;
  byId('open-schedules').disabled = sending || recordingNow || Boolean(currentLead?.optedOut) || incompatibleAttachment || selectedAttachments.length > 1;
  for (const id of ['quick-menu', 'close-chat', 'channel-filter',
    'nav-board', 'nav-inbox', 'nav-native', 'demo-button', 'use-draft', 'nav-resources']) byId(id).disabled = sending;
  byId('attach-file').disabled = sending || !acceptsMedia;
  byId('attachment-mode').disabled = sending || !acceptsMedia;
  byId('chat-record').disabled = sending || (!acceptsMedia && !recordingNow) || byId('chat-record').dataset.requesting === 'true';
  reply.readOnly = sending;
  for (const control of byId('attachment-preview').querySelectorAll('button')) control.disabled = sending;
  const outgoing = replyChannel();
  const outgoingReady=outgoing?.state==='online';
  if(byId('reply-channel'))byId('reply-channel').disabled=sending||currentLead?.channel!=='whatsapp';
  button.disabled = sending || recordingNow || incompatibleAttachment || !currentLead || currentLead.optedOut || (currentLead.channel === 'whatsapp' && !outgoingReady);
  if (currentLead?.optedOut) button.textContent = 'Envio bloqueado por oposição';
  else if (currentLead?.channel === 'demo') button.textContent = 'Registrar resposta simulada';
  else button.textContent = outgoingReady ? 'Enviar pelo WhatsApp' : 'Escolha um WhatsApp conectado';
  updateReplyChannelHint();
}

async function refreshLead(id) {
  if (selectedId !== id) return;
  const request = ++detailRequest;
  const { lead, messages, hasMore, schedules, ai } = await api('/leads/' + id);
  if (request !== detailRequest || selectedId !== id) return;
  currentLead = lead;currentLeadStages=pipelineStages(lead.pipeline_id||'default',lead.pipelineStages||boardData?.stages||[]);currentAiState=ai;renderAiState();
  renderNativeLabels();
  currentSchedules = schedules||[];
  renderSchedules();
  if (olderMessages.length && messages.length) {
    const loaded = new Set(olderMessages.map(message => message.id));
    const cutoff = messages[0];
    olderMessages.push(...currentMessages.filter(message => !loaded.has(message.id) &&
      (message.created_at < cutoff.created_at || (message.created_at === cutoff.created_at && message.id < cutoff.id))));
  }
  currentMessages = messages;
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
  renderMessages(messages, olderMessages.length ? oldestHasMore : hasMore);
  document.dispatchEvent(new CustomEvent('crm:lead-open',{detail:{lead,container:conversation}}));
}

async function showLead(id) {
  if (sending) return;
  if (selectedId === id) {
    setView('inbox');
    return;
  }
  stopChatRecording();
  resetChatCommands();
  document.dispatchEvent(new CustomEvent('crm:lead-closed'));
  cancelContactExport();
  selectedId = id;
  if(replyChannelLead!==id){selectedReplyChannel='';replyChannelLead=id;}
  currentLead = undefined;
  renderNativeLabels();
  currentMessages = [];
  currentSchedules = [];
  olderMessages = [];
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
  if (window.matchMedia('(max-width: 720px)').matches && selectedId === id) {
    conversation.scrollIntoView({ block: 'start' });
  }
}

function closeChat() {
  cancelContactExport();
  stopChatRecording();
  resetChatCommands();
  setAttachmentDraft();
  selectedId = undefined;
  currentLead = undefined;
  currentMessages=[];currentSchedules=[];olderMessages=[];leadMetrics=undefined;currentAiState=undefined;renderAiState();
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
  const id = selectedId;
  if (!id) return;
  const input = byId('label-value');
  const button = event.currentTarget.querySelector('button');
  button.disabled = true;
  report(conversation);
  try {
    await updateLabel(id, 'add', input.value);
    if (selectedId === id) input.value = '';
  } catch (error) {
    if (selectedId === id) report(conversation, error);
  } finally {
    button.disabled = false;
  }
};

byId('load-older').onclick = async event => {
  const button = event.currentTarget;
  const id = selectedId;
  const anchor = olderMessages[0] ?? currentMessages[0];
  if (!id || !anchor) return;
  button.disabled = true;
  report(conversation);
  try {
    const { messages, hasMore } = await api('/leads/' + id + '?before=' + anchor.id);
    if (selectedId !== id) return;
    olderMessages = [...messages, ...olderMessages];
    oldestHasMore = hasMore;
    renderMessages(currentMessages, hasMore, true);
  } catch (error) {
    if (selectedId === id) report(conversation, error);
  } finally {
    button.disabled = false;
  }
};

const channelLabels = {
  demo: ['Desabilitado', 'O canal está desabilitado no ambiente local.'],
  offline: ['Desconectado', 'Clique em Gerar QR do WhatsApp para iniciar.'],
  connecting: ['Conectando', 'Aguardando o WhatsApp Web…'],
  pairing: ['Aguardando leitura', 'Escaneie o QR com a câmera aberta pelo WhatsApp.'],
  reconnecting: ['Reconectando', 'Restabelecendo a sessão com o WhatsApp Web…'],
  online: ['Conectado', 'Aparelho vinculado. Acompanhe a sincronização na caixa de entrada.']
};

async function refreshChannel() {
  if(!await permittedRead('channels.view','channels.manage','inbox.view','inbox.reply'))return;
  const request = ++channelRequest;
  const pairing=channel.open&&!channelArchiveOnly&&window.crmAccess?.can('channels.manage');
  const result = await api(pairing ? '/channel?pairing=1' : '/channel');
  if (request !== channelRequest) return;
  channelArchiveOnly = result.archiveOnly === true;
  const [short, description] = channelArchiveOnly
    ? result.validation ? ['Validação', 'Canal de texto disponível para a validação do Inbox.']
      : ['Em migração', 'Os números recuperados aguardam a homologação do pareamento.']
    : channelLabels[result.state];
  channelState = result.state;
  await refreshReplyChannels();
  if (request !== channelRequest) return;
  renderNativeLabels();
  updateSend();
  const sync = result.history;
  const syncText = sync?.state === 'received' ? 'Histórico disponível recebido. Novas mensagens aparecem automaticamente.'
    : sync?.state === 'receiving' ? 'Recebendo histórico do WhatsApp…' + (Number.isFinite(sync.progress) ? ' ' + sync.progress + '%' : '')
    : sync?.state === 'error' ? 'Falha ao gravar parte do histórico. Confira o terminal do Inbox.'
    : boardData?.leads.some(lead => lead.channel === 'whatsapp')
      ? 'WhatsApp conectado. Novas mensagens aparecem automaticamente.'
      : 'Conectado. Aguardando o histórico do aparelho. Se você atualizou da versão anterior, veja como parear novamente no README.';
  const historyStatus = byId('history-status');
  const text = channelArchiveOnly ? result.validation ? description
    : 'Os números de WhatsApp estão em migração. O histórico recuperado continua disponível.'
    : (result.totalChannels||1)>1 ? `${result.onlineCount||0} de ${result.totalChannels} números conectados. Os leads de todos os números ficam neste mesmo painel.`
    : result.state === 'online' ? syncText : short + '. As conversas já sincronizadas continuam disponíveis.';
  if (historyStatus.textContent !== text) historyStatus.textContent = text;
  historyStatus.hidden = byId('channel-filter').value === 'demo';
  byId('channel-pill').textContent = !channelArchiveOnly&&(result.totalChannels||1)>1 ? `${result.onlineCount||0} de ${result.totalChannels} conectados` : short;
  byId('channel-dot').dataset.state = result.onlineCount>0 ? 'online' : result.state;
  byId('channel-cta').textContent = channelArchiveOnly ? 'Ver status do WhatsApp'
    : (result.totalChannels||1)>1 ? 'Gerenciar números' : result.state === 'online' ? 'Ver conexão do WhatsApp' : 'Conectar WhatsApp';
  if (!channel.open) return;
  channel.querySelector('.pairing-steps').hidden=channelArchiveOnly;
  channel.querySelector('.channel-intro').textContent=channelArchiveOnly
    ? 'O histórico recuperado está disponível para consulta.' : 'Conecte sua conta para transformar conversas em relacionamentos.';
  byId('qr-frame').hidden=channelArchiveOnly;
  const status = byId('channel-status');
  const message = [result.detail ?? description, result.code && 'Código da conexão: ' + result.code + '.'].filter(Boolean).join(' ');
  if (status.textContent !== message) status.textContent = message;
  const offline = result.state === 'offline' && !channelArchiveOnly;
  const needsFresh = offline && result.savedSession;
  byId('connect').hidden = !offline || (needsFresh && result.code === 401);
  byId('connect').textContent = needsFresh ? 'Tentar reconectar' : 'Gerar QR do WhatsApp';
  byId('fresh-connect').hidden = !needsFresh;
  byId('fresh-note').hidden = !needsFresh;
  const qr = byId('channel-qr');
  const code = channelArchiveOnly ? null : result.qr;
  qr.hidden = !code;
  byId('qr-placeholder').hidden = channelArchiveOnly || Boolean(code);
  byId('qr-placeholder').textContent = result.state === 'online' ? '✓ Aparelho vinculado' : 'O QR aparece aqui quando o WhatsApp Web enviar o código.';
  if (code && qr.getAttribute('src') !== code) qr.src = code;
  if (!code) qr.removeAttribute('src');
}

function openChannel() {
  report(channel);
  for (const id of ['connect','fresh-connect','fresh-note','qr-placeholder','qr-frame']) byId(id).hidden = true;
  channel.querySelector('.pairing-steps').hidden=true;
  byId('channel-status').textContent='Consultando o canal…';
  channel.showModal();
  refreshChannel().catch(error => report(channel, error));
}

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
    inboxFilter = button.dataset.inboxFilter;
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

async function connectWhatsApp(fresh) {
  if(channelArchiveOnly)return;
  const buttons = [byId('connect'), byId('fresh-connect')];
  for (const button of buttons) button.disabled = true;
  report(channel);
  try {
    await api('/channel/connect', 'POST', { fresh });
    await refreshChannel();
  } catch (error) {
    report(channel, error);
    await refreshChannel().catch(() => {});
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}
byId('connect').onclick = () => connectWhatsApp(false);
byId('fresh-connect').onclick = () => connectWhatsApp(true);

stage.onchange = async () => {
  if (!currentLead) return;
  const { id } = currentLead;
  const previousStage = currentLead.stage;
  stage.disabled = true;
  report(conversation);
  try {
    await changeStage(id, stage.value);
  } catch (error) {
    stage.value = previousStage;
    report(conversation, error);
  } finally {
    stage.disabled = false;
    if (selectedId === id) {
      await refreshLead(id).catch(error => report(conversation, error));
    }
  }
};

byId('handoff').onclick = async event => {
  if (!currentLead) return;
  const { id, handoff } = currentLead;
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
  if (currentLead?.draft) {
    setAttachmentDraft();
    reply.value = currentLead.draft;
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
  if (!currentLead || sending || chatRecorder?.state === 'recording') return;
  if (!acceptsReplyMedia() && selectedAttachments.length) {
    report(conversation, new Error('Remova os anexos para enviar por este canal de validação.'));
    return;
  }
  const { id, draft } = currentLead;
  const sendChannelId=currentLead.channel==='whatsapp'?selectedReplyChannel:undefined;
  if(currentLead.channel==='whatsapp'&&!whatsappChannels.some(item=>item.id===sendChannelId&&item.state==='online')){report(conversation,new Error('Selecione um número de WhatsApp conectado antes de enviar.'));return;}
  const batch = buildSendBatch();
  if (!batch.length) {
    report(conversation, new Error('Digite uma mensagem ou selecione um anexo.'));
    return;
  }
  sending = true;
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
    sending = false;
    setAttachmentDraft(selectedAttachments.filter(attachment => !completedAttachments.has(attachment)));
  }
  try {
    await refreshLead(id);
    await refreshBoard();
  } catch (error) {
    if (confirmed === batch.length) report(conversation, new Error('Envio concluído. Atualize a página para ver o histórico.'));
  }
};

function updateStageOptions() {
  if (!boardData || stage.disabled&&stage.dataset.accessReadonly!=='true') return;
  const stages=currentLead?pipelineStages(currentLead.pipeline_id||'default',currentLeadStages.length?currentLeadStages:boardData.stages):pipelineStages(selectedPipelineId,boardData.stages);
  const marker = JSON.stringify(stages);
  if (stage.dataset.marker !== marker) {
    stage.dataset.marker = marker;
    stage.replaceChildren(...stages.map(([id, name]) => option(id, name)));
  }
  if (currentLead) stage.value = currentLead.stage;
}

function stageRow(id, name) {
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

byId('edit-pipeline').onclick = () => {
  if (!boardData) return;
  report(pipelineEditor);
  byId('stage-rows').replaceChildren(...pipelineStages(selectedPipelineId,boardData.stages).map(([id,name])=>stageRow(id,name)));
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
    await api('/pipelines/'+encodeURIComponent(selectedPipelineId||getDefaultPipelineId())+'/stages','PUT',{stages});
    await loadPipelineCatalog();
    await refreshBoard();
    pipelineEditor.close();
  } catch (error) {
    report(pipelineEditor, error);
  } finally {
    button.disabled = false;
  }
};

const mediaLabels = { audio: 'Áudio', image: 'Foto', video: 'Vídeo', document: 'Arquivo', media: 'Foto ou vídeo' };
const acceptedFiles = { audio: 'audio/*,.ogg,.opus,.webm,.m4a', media: '.jpg,.jpeg,.png,.mp4', document: '' };

function mediaPlayer(attachment, url) {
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

function setAttachmentDraft(items = []) {
  selectedAttachments = items;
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

function addChatFiles(files, mode) {
  if (!files.length || sending) return;
  if (selectedAttachments.length + files.length > maxAttachments) {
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
  setAttachmentDraft([...selectedAttachments, ...additions]);
}

function buildSendBatch() {
  if (!selectedAttachments.length) return [composerPayload()].filter(Boolean);
  const captionIndex = selectedAttachments.findIndex(item => item.attachment.kind !== 'audio');
  return selectedAttachments.map((attachment, index) =>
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

function composerPayload(body = reply.value.trim(), attachment = selectedAttachments[0]) {
  if (!attachment) return body ? { body } : null;
  return { body: attachment.attachment.kind === 'audio' ? '' : body, attachment };
}

async function serializeDraft({ body, attachment }) {
  if (!attachment) return { body };
  if (!attachment.file) return { body, quickId: attachment.id };
  const { file, mode } = attachment;
  return { body, upload: { data: await fileBase64(file, mode === 'audio' ? 8 : 24), name: attachment.attachment.name, mime: file.type, mode } };
}

function clearComposer(payload) {
  if (payload.attachment) setAttachmentDraft(selectedAttachments.filter(item => item !== payload.attachment));
  if (payload.body && reply.value.trim() === payload.body) reply.value = '';
}

byId('save-composer').onclick = () => {
  if (sending || selectedAttachments.length > 1) return;
  if (!composerPayload()) return report(conversation, new Error('Digite uma mensagem ou selecione um anexo.'));
  byId('save-draft-form').reset();
  report(saveDraftDialog);
  saveDraftDialog.showModal();
};
byId('save-draft-form').onsubmit = async event => {
  event.preventDefault();
  if (selectedAttachments.length > 1) return;
  const payload = composerPayload();
  if (!payload) return;
  const audience = quickReplyAudience;
  const button = event.currentTarget.querySelector('[type=submit]');
  button.disabled = true;
  report(saveDraftDialog);
  try {
    const content = { title: byId('save-draft-name').value, ...await serializeDraft(payload) };
    if (audience !== quickReplyAudience || !saveDraftDialog.open) return;
    await saveQuickReply(content,audience);
    if (audience !== quickReplyAudience || !saveDraftDialog.open) return;
    saveDraftDialog.close();
    openSavedReplies();
  } catch (error) { if (audience === quickReplyAudience && saveDraftDialog.open) report(saveDraftDialog, error); }
  finally { button.disabled = false; }
};

async function downloadSavedReply(saved, button, request) {
  button.disabled = true;
  try {
    const response = await fetch('/api/quick-replies/' + encodeURIComponent(saved.id) + '/attachment', { redirect:'error' });
    if (!response.ok) throw new Error('Anexo indisponível para este acesso.');
    const current = () => request === quickReplyRequest && quickDialog.open;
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
    if (quickDialog.open && request === quickReplyRequest) report(quickDialog,error);
  } finally {
    if (button.isConnected) button.disabled = false;
  }
}

function canUseSavedReply() {
  return view === 'inbox' && !conversation.hidden && !byId('reply-form').hidden
    && !document.body.matches('.crm-studio-open,.workflow-studio-open,.agent-studio-open,.team-studio-open')
    && window.crmAccess?.can('inbox.view') && window.crmAccess.can('inbox.reply');
}

function savedReplyMediaKind({ kind, name, mime }) {
  if (kind === 'audio') return 'audio';
  if (kind === 'image' && (mime === 'image/jpeg' || mime === 'image/png')) return 'image';
  if (kind === 'video' && mime === 'video/mp4' && /\.mp4$/i.test(name)) return 'video';
  return 'document';
}

async function useSavedReply(saved, button, request, leadId, channelId) {
  const current = () => request === quickReplyRequest && quickDialog.open && canUseSavedReply()
    && selectedId === leadId && currentLead?.id === leadId && selectedReplyChannel === channelId && !sending
    && (!saved.attachment || acceptsReplyMedia());
  if (!current() || quickAttachmentRequest) return;
  const controller = new AbortController();
  quickAttachmentRequest = controller;
  button.disabled = true;
  report(quickDialog);
  try {
    if (saved.attachment?.kind !== 'audio' && saved.body?.trim().length > reply.maxLength) {
      throw new Error('O texto salvo excede o limite de 4000 caracteres da resposta.');
    }
    if (saved.attachment) {
      if (selectedAttachments.length >= maxAttachments) throw new Error(`Use até ${maxAttachments} anexos.`);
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
      if (selectedAttachments.length >= maxAttachments) throw new Error(`Use até ${maxAttachments} anexos.`);
      const file = new File([blob], name, { type:mime });
      setAttachmentDraft([...selectedAttachments, { file, mode, attachment:{ kind, name } }]);
    }
    if (saved.body && saved.attachment?.kind !== 'audio' && (!saved.attachment || !reply.value.trim())) reply.value = saved.body;
    quickDialog.close();
    (byId('reply-text').hidden ? byId('attachment-preview').querySelector('button') : reply)?.focus();
  } catch (error) {
    if (!controller.signal.aborted && current()) report(quickDialog, error);
  } finally {
    if (quickAttachmentRequest === controller) quickAttachmentRequest = undefined;
    if (button.isConnected) button.disabled = false;
  }
}

async function saveQuickReply(payload, audience) {
  if (!globalThis.crypto?.subtle || typeof crypto.randomUUID !== 'function') return api('/quick-replies','POST',payload);
  const input = new TextEncoder().encode(JSON.stringify(payload));
  let digest;
  try { digest = await crypto.subtle.digest('SHA-256', input); }
  finally { input.fill(0); }
  if (audience !== quickReplyAudience) return;
  const signature = Array.from(new Uint8Array(digest)).join(',');
  if (pendingQuickReply?.signature !== signature) pendingQuickReply = { signature, commandId:crypto.randomUUID() };
  const { commandId } = pendingQuickReply;
  const result = await api('/quick-replies','POST',payload,{'Idempotency-Key':commandId});
  if (pendingQuickReply?.commandId === commandId) pendingQuickReply = undefined;
  return result;
}

async function refreshQuickReplies(cursors = ['0']) {
  quickAttachmentRequest?.abort();
  const request = ++quickReplyRequest, after = cursors.at(-1);
  const snapshot = await api('/quick-replies' + (after === '0' ? '' : '?after=' + encodeURIComponent(after)));
  if (request !== quickReplyRequest || !quickDialog.open) return;
  const savedMessages = Array.isArray(snapshot) ? snapshot : snapshot.replies;
  const list = byId('quick-list');
  const archived = snapshot.archiveOnly === true;
  byId('quick-form').hidden = archived && !snapshot.writable;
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
      if (currentLead && canUseSavedReply() && (saved.attachment ? acceptsReplyMedia() : saved.body)) {
        const asDocument = saved.attachment && saved.attachment.kind !== 'document'
          && savedReplyMediaKind(saved.attachment) === 'document';
        const label = asDocument ? 'Anexar como arquivo' : 'Anexar à resposta';
        const use = make('button', saved.attachment ? label : 'Copiar para a resposta');
        use.type = 'button';
        const leadId = currentLead.id;
        const channelId = selectedReplyChannel;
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
            if (request === quickReplyRequest && quickDialog.open) await refreshQuickReplies(cursors);
          } catch(error) {
            if (request === quickReplyRequest && quickDialog.open) report(quickDialog,error);
          } finally { if(remove.isConnected)remove.disabled=false; }
        };
        row.append(remove);
      }
      return row;
    }
    const choose = make('button', saved.title + ' · ' + (mediaLabels[saved.attachment?.kind] ?? 'Texto'), 'saved-choice');
    choose.type = 'button';
    choose.disabled = !currentLead;
    choose.title = currentLead ? 'Usar na conversa' : 'Selecione uma conversa para usar esta mensagem';
    choose.onclick = () => {
      if (saved.audio_id) {
        if (selectedAttachments.length >= maxAttachments) return report(quickDialog, new Error(`Use até ${maxAttachments} anexos.`));
        setAttachmentDraft([...selectedAttachments, saved]);
      }
      if (saved.attachment?.kind !== 'audio' && (!saved.audio_id || selectedAttachments.length === 1)) reply.value = saved.body;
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
        setAttachmentDraft(selectedAttachments.filter(item => item.id !== saved.id));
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
function openSavedReplies() {
  report(quickDialog);
  byId('quick-form').hidden = true;
  if (!quickDialog.open) quickDialog.showModal();
  refreshQuickReplies().catch(error => report(quickDialog, error));
}
window.openSavedReplies = openSavedReplies;
byId('quick-menu').onclick = openSavedReplies;
quickDialog.addEventListener('close', () => {
  quickAttachmentRequest?.abort();
  quickReplyRequest++;
  byId('quick-list').replaceChildren();
});
for (const event of ['crm:lead-closed','crm:workspace-open']) {
  document.addEventListener(event, () => { if (quickDialog.open) quickDialog.close(); });
}
document.addEventListener('crm:permissions-changed', () => {
  quickReplyAudience++;
  sendCommands.delete('demo-inbound');
  if(demo.open)demo.close();
  pendingQuickReply = undefined;
  if (quickDialog.open) quickDialog.close();
  if (saveDraftDialog.open) saveDraftDialog.close();
  channelRequest++;
  channelChoicesRequest++;
  channelArchiveOnly=false;
  whatsappChannels=[];
  defaultReplyChannel='';
  selectedReplyChannel='';
  if(channel.open)channel.close();
  renderReplyChannels();
});

function stopRecording() {
  if (recorder?.state === 'recording') recorder.stop();
}

function resetRecording() {
  recording = undefined;
  if (recordedUrl) URL.revokeObjectURL(recordedUrl);
  recordedUrl = undefined;
  byId('record-preview').removeAttribute('src');
  byId('record-preview').hidden = true;
  byId('record-status').textContent = '';
}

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

async function captureVoice(isActive, onStop, onError) {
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

byId('record-audio').onclick = async () => {
  const button = byId('record-audio');
  button.disabled = true;
  report(quickDialog);
  resetRecording();
  const done = clip => {
    recorder = undefined;
    button.disabled = false;
    byId('stop-record').disabled = true;
    byId('quick-file').disabled = false;
    if (!clip) return;
    byId('quick-file').value = '';
    recording = clip;
    recordedUrl = URL.createObjectURL(clip);
    const preview = byId('record-preview');
    preview.src = recordedUrl;
    preview.hidden = false;
    byId('record-status').textContent = 'Gravação pronta para salvar.';
  };
  try {
    recorder = await captureVoice(() => quickDialog.open && byId('quick-type').value === 'audio', done,
      error => report(quickDialog, error));
    if (!recorder) return done();
    byId('stop-record').disabled = false;
    byId('quick-file').disabled = true;
    byId('record-status').textContent = 'Gravando…';
  } catch (error) { done(); report(quickDialog, error); }
};

function stopChatRecording() {
  if (chatRecorder?.state === 'recording') chatRecorder.stop();
}

byId('chat-record').onclick = async () => {
  if (chatRecorder?.state === 'recording') return stopChatRecording();
  if (!acceptsReplyMedia()) return;
  const id = selectedId;
  if (!id) return;
  const button = byId('chat-record');
  button.disabled = true;
  button.dataset.requesting = 'true';
  const status = byId('chat-record-status');
  const done = clip => {
    chatRecorder = undefined;
    button.disabled = false;
    button.textContent = 'Gravar áudio';
    status.textContent = '';
    delete button.dataset.requesting;
    if (clip) addChatFiles([clip], 'audio');
    updateSend();
  };
  try {
    chatRecorder = await captureVoice(() => selectedId === id && view === 'inbox', done,
      error => report(conversation, error));
    if (!chatRecorder) return done();
    delete button.dataset.requesting;
    button.disabled = false;
    button.textContent = 'Parar gravação';
    status.textContent = 'Gravando…';
    updateSend();
  } catch (error) { done(); report(conversation, error); }
};
byId('stop-record').onclick = stopRecording;

async function fileBase64(file, limit = 8) {
  if (!file?.size || file.size > limit * 1024 * 1024) throw new Error('Selecione um arquivo de até ' + limit + ' MB.');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = reader.onabort = () => reject(new Error('Não foi possível ler o arquivo.'));
    reader.readAsDataURL(file);
  });
}

byId('quick-form').onsubmit = async event => {
  event.preventDefault();
  const audience = quickReplyAudience;
  const form = event.currentTarget;
  const button = form.querySelector('[type=submit]');
  button.disabled = true;
  report(quickDialog);
  try {
    const title = byId('quick-name').value;
    const mode = byId('quick-type').value;
    const file = (mode === 'audio' && recording) || byId('quick-file').files[0];
    const body = byId('quick-text').value;
    const payload = mode === 'text' ? { title, body } : { title, body, upload: {
      data: await fileBase64(file, mode === 'audio' ? 8 : 24), name: file.name || 'Gravação.ogg', mime: file.type, mode
    } };
    if (audience !== quickReplyAudience || !quickDialog.open) return;
    await saveQuickReply(payload,audience);
    if (audience !== quickReplyAudience || !quickDialog.open) return;
    form.reset();
    resetRecording();
    byId('quick-type').onchange();
    await refreshQuickReplies();
  } catch (error) {
    if (audience === quickReplyAudience && quickDialog.open) report(quickDialog, error);
  } finally {
    button.disabled = false;
  }
};

function renumberFlowSteps() {
  [...byId('flow-steps').children].forEach((row, index) => {
    row.querySelector('strong').textContent = 'Passo ' + (index + 1);
    row.querySelector('.flow-delay').hidden = index === 0;
  });
}

function addFlowStep() {
  const steps = byId('flow-steps');
  if (steps.children.length >= 20) return report(flowDialog, new Error('Use até 20 passos.'));
  const row = make('div', undefined, 'flow-step');
  const header = make('div', undefined, 'actions');
  header.append(make('strong'));
  for (const [direction, name] of [[-1, 'Subir'], [1, 'Descer'], [0, 'Remover']]) {
    const button = make('button', name);
    button.type = 'button';
    button.onclick = () => {
      if (direction === -1) row.previousElementSibling?.before(row);
      else if (direction === 1) row.nextElementSibling?.after(row);
      else row.remove();
      renumberFlowSteps();
    };
    header.append(button);
  }
  const select = make('select', undefined, 'flow-source');
  select.setAttribute('aria-label', 'Mensagem do passo');
  select.append(option('', 'Escrever texto'), ...flowTemplates.map(item => option(String(item.id), item.title)));
  const body = make('textarea', undefined, 'flow-body');
  body.setAttribute('aria-label', 'Texto do passo');
  body.maxLength = 4000;
  body.required = true;
  select.onchange = () => { body.hidden = Boolean(select.value); body.required = !select.value; };
  const delay = make('label', 'Intervalo após o passo anterior', 'flow-delay');
  const value = make('input', undefined, 'flow-delay-value');
  value.type = 'number';
  value.min = 0;
  value.max = 604800;
  value.value = 1;
  const units = make('select', undefined, 'flow-delay-unit');
  units.setAttribute('aria-label', 'Unidade do intervalo');
  units.append(option('1', 'Segundos'), option('60', 'Minutos'), option('3600', 'Horas'), option('86400', 'Dias'));
  units.value = '60';
  delay.append(value, units);
  row.append(header, select, body, delay);
  steps.append(row);
  renumberFlowSteps();
}

async function refreshFlows() {
  const flows = await api('/flows');
  const list = byId('flow-list');
  list.replaceChildren(...flows.map(flow => {
    const row = make('div', undefined, 'saved-row');
    const info = make('div');
    info.append(make('strong', flow.title), make('p', flow.steps.length + ' passos'));
    const start = make('button', 'Iniciar nesta conversa');
    start.type = 'button';
    start.disabled = !currentLead;
    start.title = currentLead ? 'Iniciar nesta conversa' : 'Selecione uma conversa antes de iniciar um roteiro';
    start.onclick = async () => {
      const lead = currentLead;
      if (!lead || !window.confirm(`Iniciar “${flow.title}” para ${lead.name}?`)) return;
      start.disabled = true;
      report(flowDialog);
      try {
        await api('/leads/' + lead.id + '/flows', 'POST', { flowId:flow.id,...(currentLead?.channel==='whatsapp'&&{channelId:selectedReplyChannel}) });
        flowDialog.close();
        await refreshLead(lead.id);
        byId('send-progress').textContent = 'Roteiro iniciado. Acompanhe em Agendar.';
      } catch (error) { report(flowDialog, error); }
      finally { start.disabled = false; }
    };
    const remove = make('button', 'Excluir roteiro');
    remove.type = 'button';
    remove.onclick = async () => {
      if (!window.confirm('Excluir “' + flow.title + '” da lista de roteiros?')) return;
      try { await api('/flows/' + flow.id, 'DELETE'); await refreshFlows(); }
      catch (error) { report(flowDialog, error); }
    };
    row.append(info, start, remove);
    return row;
  }));
  if (!flows.length) list.append(make('p', 'Nenhum roteiro salvo.'));
}

byId('open-flows').onclick = async () => {
  quickDialog.close();
  report(flowDialog);
  flowDialog.showModal();
  try {
    const saved = await api('/quick-replies');
    flowTemplates = Array.isArray(saved) ? saved : saved.replies;
    if (!byId('flow-steps').children.length) {
      addFlowStep();
      addFlowStep();
    } else {
      const options = flowTemplates.map(item => option(String(item.id), item.title));
      for (const select of byId('flow-steps').querySelectorAll('.flow-source')) {
        const value = select.value;
        select.replaceChildren(option('', 'Escrever texto'), ...options.map(item => item.cloneNode(true)));
        select.value = flowTemplates.some(item => String(item.id) === value) ? value : '';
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

const scheduleLabels = {
  waiting: 'Aguardando o passo anterior', blocked: 'Roteiro interrompido por falta de confirmação',
  pending: 'Aguardando envio', sending: 'Enviando', sent: 'Enviada',
  cancelled: 'Cancelada', uncertain: 'Envio sem confirmação. Confira a conversa antes de reenviar.',
  paused: 'Pausada após o restauro. Confira a conversa antes de reagendar.'
};
const blockedScheduleLabels = {
  actor_missing: 'Agendamento antigo sem responsável identificado. Revise a mensagem antes de reagendar.',
  membership_inactive: 'O responsável perdeu o acesso à empresa. Revise a mensagem antes de reagendar.',
  reply_denied: 'O responsável perdeu a permissão de responder. Revise a mensagem antes de reagendar.',
  lead_out_of_scope: 'A conversa saiu do escopo do responsável. Revise a mensagem antes de reagendar.'
};

function renderSchedules() {
  const count = currentSchedules.filter(job => !job.historical && job.status === 'pending').length;
  byId('open-schedules').textContent = count ? 'Agendar (' + count + ')' : 'Agendar';
  if (!scheduleDialog.open) return;
  const list = byId('schedule-list');
  const marker = JSON.stringify(currentSchedules);
  if (list.dataset.marker === marker) return;
  list.dataset.marker = marker;
  const leadId = selectedId;
  list.replaceChildren(...currentSchedules.map(job => {
    const row = make('div', undefined, 'schedule-row');
    const details = make('div');
    const label = job.run_id ? 'Roteiro · Passo ' + job.step_no : '';
    const date = job.run_id && ['waiting', 'blocked'].includes(job.status) ? '' : new Date(job.due_at).toLocaleString('pt-BR');
    const state = job.status === 'blocked' ? blockedScheduleLabels[job.blocked_reason] || scheduleLabels.blocked : scheduleLabels[job.status];
    const status = job.historical ? 'Histórico · ' + state : state;
    details.append(make('strong', [label, date].filter(Boolean).join(' · ')),
      make('p', job.body || job.attachment?.name || ''), make('small', status));
    row.append(details);
    if (!job.historical && (['pending', 'blocked', 'paused'].includes(job.status) || (job.run_id && job.status === 'waiting'))) {
      const cancel = make('button', job.run_id ? 'Cancelar roteiro' : 'Cancelar');
      cancel.type = 'button';
      cancel.onclick = async () => {
        cancel.disabled = true;
        report(scheduleDialog);
        try {
          await api('/leads/' + leadId + '/scheduled/' + job.id, 'DELETE');
          await refreshLead(leadId);
        } catch (error) {
          report(scheduleDialog, error);
          cancel.disabled = false;
        }
      };
      row.append(cancel);
    }
    return row;
  }));
  if (!currentSchedules.length) list.append(make('p', 'Nenhuma mensagem agendada nesta conversa.'));
}

byId('open-schedules').onclick = () => {
  if (!currentLead || sending || selectedAttachments.length > 1) return;
  report(scheduleDialog);
  const form = byId('schedule-form');
  form.reset();
  form.hidden = false;
  scheduledAttachment = selectedAttachments[0];
  byId('schedule-content').hidden = !scheduledAttachment;
  byId('schedule-text-row').hidden = scheduledAttachment?.attachment.kind === 'audio';
  byId('schedule-content').textContent = scheduledAttachment?.attachment.name ?? '';
  byId('schedule-text').value = reply.value;
  delete byId('schedule-list').dataset.marker;
  scheduleDialog.showModal();
  renderSchedules();
};
byId('schedule-form').onsubmit = async event => {
  event.preventDefault();
  const id = selectedId;
  if (!id) return;
  const payload = composerPayload(byId('schedule-text').value.trim(), scheduledAttachment ?? null);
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
    const channelId = currentLead?.channel === 'whatsapp' ? selectedReplyChannel : undefined;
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
  const pending=!currentLead?.handoff?(currentAiState?.pending||[]):[];
  const warnings=(currentAiState?.warnings||[]).slice(0,2);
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
setInterval(()=>{if(selectedId)renderAiState();},1000);
function initChatContext() {
  const row=make('div',undefined,'reply-channel-row');row.id='reply-channel-row';row.append(icon('whatsapp'));
  const label=make('label','Responder usando');const select=make('select');select.id='reply-channel';select.setAttribute('aria-label','Número de WhatsApp para esta resposta');
  select.onchange=()=>{selectedReplyChannel=select.value;renderNativeLabels();updateSend();};label.append(select);const hint=make('span',undefined,'reply-channel-hint');hint.id='reply-channel-hint';row.append(label,hint);conversation.querySelector('.controls').before(row);
  const aiState=make('aside',undefined,'lead-ai-state');aiState.id='lead-ai-state';aiState.hidden=true;aiState.dataset.permission='inbox.view';aiState.setAttribute('role','note');aiState.setAttribute('aria-label','Estado do atendimento pela IA');byId('history').before(aiState);
  const details=make('details',undefined,'lead-profile');details.id='lead-profile';const summary=make('summary');summary.append(icon('trend'),make('span','Dados, funil, responsável e origem'));const body=make('div',undefined,'lead-profile-body');body.id='lead-profile-body';details.append(summary,body);byId('history').before(details);
  details.addEventListener('toggle',()=>{ if(!details.open) cancelContactExport(); });
}

function oppositionIsCurrent(target) {
  const user = window.crmSessionUser?.();
  return oppositionTarget === target && oppositionDialog.open && selectedId === target.id
    && currentLead?.id === target.id && window.crmAccess?.can('leads.edit')
    && user?.id === target.userId && user?.workspaceId === target.workspaceId;
}

byId('cancel-contact-opposition').onclick = () => oppositionDialog.close();
oppositionDialog.querySelector('form').onsubmit = async event => {
  event.preventDefault();
  const target = oppositionTarget;
  const submit = oppositionDialog.querySelector('[type=submit]');
  if (!target || !oppositionIsCurrent(target) || submit.disabled) return;
  submit.disabled = true;
  report(oppositionDialog);
  try {
    const updated = await api('/leads/' + target.id, 'PATCH', { opposition: true });
    if (!oppositionIsCurrent(target)) return;
    if (updated.optedOut !== true) throw new Error('Reabra a ficha para conferir a oposição.');
    oppositionDialog.close();
    currentLead = { ...currentLead, optedOut: true };
    detailRequest++;
    renderLeadContext();
    updateSend();
    byId('lead-opposition-status')?.focus();
    void refreshBoard().catch(error => {
      if (selectedId === target.id) report(conversation, error);
    });
  } catch (error) {
    if (oppositionIsCurrent(target)) report(oppositionDialog, error);
  } finally {
    if (oppositionTarget === target) submit.disabled = false;
  }
};
oppositionDialog.addEventListener('close', () => {
  if (!oppositionDialog.open) oppositionTarget = undefined;
});
for (const type of ['crm:lead-closed', 'crm:audience-changing', 'crm:permissions-invalidated', 'crm:permissions-changed']) {
  document.addEventListener(type, () => {
    if (oppositionDialog.open) oppositionDialog.close();
  });
}

async function refreshReplyChannels(){
  if(!await permittedRead('channels.view','channels.manage','inbox.view','inbox.reply'))return;
  const request=++channelChoicesRequest;const data=await api('/channels');if(request!==channelChoicesRequest)return;
  const next=Array.isArray(data)?data:data.channels||[];
  const validationChannel=next.find(item=>item.validation&&item.state==='online'&&item.id===data.defaultChannelId);
  defaultReplyChannel=data.archiveOnly?validationChannel?.id||'':data.defaultChannelId||next.find(item=>item.isDefault)?.id||next[0]?.id||'';
  const changed=JSON.stringify(next)!==JSON.stringify(whatsappChannels);whatsappChannels=next;if(changed){renderReplyChannels();renderNativeLabels();renderBoard();updateSend();if(currentLead){delete byId('history').dataset.marker;renderMessages(currentMessages,oldestHasMore);}}
}
function renderReplyChannels(){
  const select=byId('reply-channel');if(!select)return;byId('reply-channel-row').hidden=currentLead?.channel!=='whatsapp';
  if(currentLead?.channel==='whatsapp'&&!selectedReplyChannel){
    const inbound=[...currentMessages].reverse().find(message=>message.direction==='in'&&message.channel_id);
    const linked=[...(currentLead.channels||[])].sort((a,b)=>String(b.lastActivity||'').localeCompare(String(a.lastActivity||'')))[0];
    selectedReplyChannel=inbound?.channel_id||linked?.channelId||linked?.channel_id||defaultReplyChannel;
  }
  const marker=JSON.stringify([selectedReplyChannel,whatsappChannels.map(item=>[item.id,item.name,item.number,item.state])]);if(select.dataset.marker!==marker){select.dataset.marker=marker;select.replaceChildren(option('','Selecione um número conectado'));for(const item of whatsappChannels){const name=item.name+(item.number?' · +'+item.number:'')+(item.state==='online'?'':' · desconectado');const entry=option(item.id,name);entry.disabled=item.state!=='online';select.append(entry);}if(selectedReplyChannel&&!whatsappChannels.some(item=>item.id===selectedReplyChannel)){const gone=option(selectedReplyChannel,'Número original indisponível');gone.disabled=true;select.append(gone);}select.value=selectedReplyChannel;}
  updateReplyChannelHint();
}
function updateReplyChannelHint() {
  const hint = byId('reply-channel-hint');
  if (!hint) return;
  const selected = replyChannel();
  if (selected?.state === 'online' && selected.validation) {
    hint.textContent = selected.name + ' aceita apenas texto na validação.'
      + (selectedAttachments.length ? ' Remova os anexos para enviar.' : '');
  } else {
    hint.textContent = selected?.state === 'online' ? 'Esta mensagem sairá por ' + selected.name
      : currentLead?.channel === 'whatsapp' ? 'Escolha um número conectado para responder.' : '';
  }
}
const secondsLabel=value=>{if(value===null||value===undefined||!Number.isFinite(Number(value)))return 'Sem dados';const seconds=Math.round(Number(value));return seconds<60?seconds+' s':seconds<3600?Math.round(seconds/60)+' min':(seconds/3600).toLocaleString('pt-BR',{maximumFractionDigits:1})+' h';};
async function refreshLeadContext(id){if(!await permittedRead('dashboard.view','dashboard.view_team'))return;const request=++leadContextRequest;try{const result=await api('/leads/'+id+'/metrics');if(request!==leadContextRequest||selectedId!==id)return;leadMetrics=result;renderLeadContext();}catch{if(request===leadContextRequest&&selectedId===id){leadMetrics=undefined;renderLeadContext();}}}
async function refreshTeam(){if(!await permittedRead('inbox.view','inbox.assign'))return;try{const result=await api('/team/directory');teamMembers=Array.isArray(result)?result:result.members||[];renderLeadContext();}catch{teamMembers=[];}}
function renderContactOpposition(container, lead) {
 const marker = JSON.stringify([lead.id, lead.optedOut, lead.contactOpposition]);
 if (container.dataset.marker === marker) return;
 container.dataset.marker = marker;
 container.replaceChildren();
 if (lead.optedOut) {
  const status = make('p', 'Envios bloqueados por oposição deste contato.');
  status.id = 'lead-opposition-status';
  status.tabIndex = -1;
  status.setAttribute('role', 'status');
  container.append(status);
 } else if (lead.contactOpposition) {
  const oppose = make('button', 'Registrar oposição');
  oppose.type = 'button';
  oppose.dataset.permission = 'leads.edit';
  oppose.onclick = () => {
   const user = window.crmSessionUser?.();
   if (!user?.id || !window.crmAccess?.can('leads.edit') || selectedId !== lead.id || currentLead?.optedOut) return;
   oppositionTarget = { id: lead.id, userId: user.id, workspaceId: user.workspaceId };
   report(oppositionDialog);
   oppositionDialog.querySelector('[type=submit]').disabled = false;
   oppositionDialog.showModal();
  };
  container.append(oppose);
 }
}
function renderLeadContact(body){
 if(!currentLead)return;const lead=currentLead;
 const profile=make('section',undefined,'lead-contact-editor');profile.append(make('h4','Dados de contato'));const grid=make('div',undefined,'lead-contact-grid'),name=make('input'),email=make('input');name.value=lead.name||'';name.maxLength=100;name.required=true;name.id='lead-contact-name';name.dataset.permission='leads.edit';name.dataset.permissionMode='disable';email.type='email';email.value=lead.email||(lead.channel==='email'?lead.address:'');email.maxLength=254;email.id='lead-contact-email';email.dataset.permission='leads.edit';email.dataset.permissionMode='disable';email.placeholder='nome@empresa.com';const nameLabel=make('label','Nome'),emailLabel=make('label','E-mail');nameLabel.append(name);emailLabel.append(email);grid.append(nameLabel,emailLabel);const save=make('button','Salvar contato');save.type='button';save.dataset.permission='leads.edit';save.onclick=async()=>{if(!name.reportValidity()||!email.reportValidity())return;save.disabled=true;try{await api('/leads/'+lead.id,'PATCH',{profile:{name:name.value.trim(),email:email.value.trim()}});await Promise.all([refreshLead(lead.id),refreshBoard()]);}catch(error){report(conversation,error);}finally{save.disabled=false;}};profile.append(grid,save);
 if (lead.contactExport) {
  const download = make('button', 'Baixar dados deste contato');
  download.type = 'button';
  download.dataset.permission = 'dashboard.export';
  download.onclick = async () => {
   const user = window.crmSessionUser?.();
   const isCurrent = () => {
    const session = window.crmSessionUser?.();
    return download.isConnected && download.closest('details')?.open && selectedId === lead.id && currentLead?.id === lead.id
      && user?.id && user.id === session?.id && user.workspaceId === session.workspaceId
      && window.crmAccess?.can('dashboard.export');
   };
   if (!isCurrent()) return;
   cancelContactExport();
   const controller = contactExport = new AbortController();
   download.disabled = true;
   report(conversation);
   try {
    await downloadContact(lead.id, controller.signal, isCurrent);
   } catch (error) {
    if (error.name !== 'AbortError' && isCurrent()) report(conversation, error);
   } finally {
    if (contactExport === controller) contactExport = undefined;
    download.disabled = false;
   }
  };
  profile.append(download);
 }
 const opposition = make('div');
 opposition.id = 'lead-opposition';
 renderContactOpposition(opposition, lead);
 profile.append(opposition);
 body.append(profile);
 const pipeline=make('section',undefined,'lead-pipeline-editor');pipeline.append(make('h4','Jornada comercial'));const chooser=make('select');chooser.id='lead-pipeline';chooser.dataset.permission='leads.edit';chooser.dataset.permissionMode='disable';for(const item of getPipelineCatalog())chooser.append(option(item.id,item.name));chooser.value=lead.pipeline_id||'default';const stage=make('select');stage.id='lead-pipeline-entry-stage';stage.dataset.permission='leads.edit';stage.dataset.permissionMode='disable';const sync=()=>{stage.replaceChildren(option('','Primeira etapa do funil'),...pipelineStages(chooser.value).map(([id,name])=>option(id,name)));if(chooser.value===(lead.pipeline_id||'default'))stage.value=lead.stage;};sync();chooser.onchange=sync;const pipelineLabel=make('label','Funil'),stageLabel=make('label','Etapa de destino');pipelineLabel.append(chooser);stageLabel.append(stage);const move=make('button','Atualizar funil');move.type='button';move.dataset.permission='leads.edit';move.onclick=async()=>{move.disabled=true;try{await api('/leads/'+lead.id,'PATCH',{pipeline:{id:chooser.value,stageId:stage.value||undefined}});await Promise.all([refreshLead(lead.id),refreshBoard()]);}catch(error){report(conversation,error);}finally{move.disabled=false;}};if (lead.canMoveWithinPipeline === false) {
   chooser.disabled = stage.disabled = move.disabled = true;
 }
 pipeline.append(pipelineLabel,stageLabel);
 if (!move.disabled) pipeline.append(make('p','Uma escolha manual preserva este funil nas próximas entradas do contato.'));
 pipeline.append(move);
 body.append(pipeline);
}
function renderLeadContext(){
  const body=byId('lead-profile-body');if(!body||!currentLead)return;
  if (body.dataset.lead === String(currentLead.id)) {
    const editing = body.contains(document.activeElement) && document.activeElement.matches('input,textarea,select');
    const unsavedOrigin = [...body.querySelectorAll('.lead-traffic-form input')].some(input => input.value.trim());
    if (editing || unsavedOrigin) {
      const opposition = byId('lead-opposition');
      if (opposition) renderContactOpposition(opposition, currentLead);
      return;
    }
  }
  const attribution=(leadMetrics?.leadId===currentLead.id?leadMetrics.attribution:undefined)??currentLead.attribution;
  const marker=JSON.stringify([currentLead.id,currentLead.name,currentLead.email,currentLead.contactExport,currentLead.contactOpposition,currentLead.optedOut,currentLead.pipeline_id,currentLead.stage,getPipelineCatalog().map(item=>[item.id,item.name,item.stages]),currentLead.assigned_user_id,currentLead.outcome,currentLead.lost_reason,currentLead.value,teamMembers,leadMetrics?.leadId===currentLead.id?leadMetrics:null,attribution]);if(body.dataset.marker===marker)return;body.dataset.marker=marker;body.dataset.lead=String(currentLead.id);body.replaceChildren();
  renderLeadContact(body);
  const leadId=currentLead.id;const controls=make('div',undefined,'lead-profile-controls');const assigned=make('select');assigned.id='lead-assignee';assigned.append(option('','Não atribuído'));for(const user of teamMembers.filter(item=>item.active!==false))assigned.append(option(user.id,user.name||user.email));if(currentLead.assigned_user_id&&!teamMembers.some(item=>item.id===currentLead.assigned_user_id))assigned.append(option(currentLead.assigned_user_id,currentLead.assigned_user_name||'Usuário anterior'));assigned.value=currentLead.assigned_user_id||'';assigned.onchange=async()=>{assigned.disabled=true;try{await api('/leads/'+leadId,'PATCH',{assignment:{userId:assigned.value||null}});await Promise.all([refreshLead(leadId),refreshBoard()]);}catch(error){report(conversation,error);assigned.value=currentLead?.assigned_user_id||'';}finally{assigned.disabled=false;}};const assignment=make('label','Responsável pelo atendimento');assignment.dataset.permission='inbox.assign';assignment.append(assigned);controls.append(assignment);
  const canRecordOutcome = currentLead.canMoveWithinPipeline !== false;
  const outcome = make('select');
  outcome.id = 'lead-outcome';
  outcome.append(option('open','Em andamento'), option('won','Ganho'), option('lost','Perdido'));
  outcome.value = currentLead.outcome || 'open';
  outcome.disabled = !canRecordOutcome;
  const outcomeLabel = make('label','Resultado comercial');
  outcomeLabel.dataset.permission = 'leads.edit';
  outcomeLabel.append(outcome);
  controls.append(outcomeLabel);
  body.append(controls);
  const outcomeActions = make('div', undefined, 'lead-outcome-actions');
  outcomeActions.dataset.permission = 'leads.edit';
  const reason = make('input');
  reason.id = 'lead-lost-reason';
  reason.maxLength = 200;
  reason.disabled = !canRecordOutcome;
  reason.placeholder = 'Ex.: prazo, orçamento, concorrente';
  reason.value = currentLead.lost_reason || '';
  const reasonLabel = make('label', 'Motivo da perda');
  reasonLabel.append(reason);
  reasonLabel.hidden = outcome.value !== 'lost';
  outcome.onchange = () => { reasonLabel.hidden = outcome.value !== 'lost'; };
  const value = make('input');
  value.id = 'lead-value';
  value.type = 'number';
  value.min = '0';
  value.max = '1000000000000';
  value.step = 'any';
  value.disabled = !canRecordOutcome;
  value.placeholder = 'Opcional';
  value.value = currentLead.value ?? '';
  const valueLabel = make('label', 'Valor do negócio (R$)');
  valueLabel.append(value);
  const save = make('button', 'Atualizar resultado');
  save.type = 'button';
  save.disabled = !canRecordOutcome;
  save.onclick = async () => {
    if (!canRecordOutcome || !value.reportValidity()) return;
    save.disabled = true;
    report(conversation);
    try {
      await api('/leads/'+leadId, 'PATCH', { outcome:{
        status:outcome.value, reason:reason.value.trim(), value:value.value === '' ? null : value.valueAsNumber
      } });
      await Promise.all([refreshLead(leadId), refreshBoard()]);
    } catch (error) {
      if (selectedId === leadId) report(conversation, error);
    } finally { save.disabled = false; }
  };
  outcomeActions.append(reasonLabel, valueLabel, save);
  if (!canRecordOutcome) outcomeActions.append(make('p', 'Vincule o contato a um funil para registrar o resultado.'));
  body.append(outcomeActions);
  const metrics = leadMetrics?.leadId === leadId ? leadMetrics : null;
  const summary = make('div', undefined, 'lead-response-metrics');
  summary.dataset.permissionAny = 'dashboard.view dashboard.view_team';
  const measures = [
    ['Primeira resposta humana', metrics?.firstResponseSeconds, metrics?.firstResponseSamples],
    ['Média de resposta humana', metrics?.averageResponseSeconds, metrics?.responseSamples],
    ['Tempo registrado em atendimento', metrics?.handlingSeconds, metrics?.handlingSamples]
  ];
  for (const [label, seconds, samples] of measures) {
    const item = make('div');
    item.append(make('span', label), make('strong', secondsLabel(seconds)));
    if (Number.isInteger(samples)) {
      item.append(make('small', samples === 1 ? '1 amostra' : samples + ' amostras'));
    }
    summary.append(item);
  }
  body.append(summary);
  const tabs=make('div',undefined,'lead-attribution-tabs');tabs.dataset.permission='tracking.view';const table=make('dl',undefined,'lead-attribution-table');table.dataset.permission='tracking.view';const renderTraffic=()=>{table.replaceChildren();const touch=attributionView==='first'?attribution?.firstTouch:attribution?.lastTouch;const labels=[['utm_source','Origem'],['utm_medium','Mídia'],['utm_campaign','Campanha'],['utm_content','Conteúdo'],['utm_term','Termo'],['utm_id','ID da campanha'],['landing_url','Página de entrada'],['referrer','Referência'],['gclid','Google — GCLID'],['gbraid','Google — GBRAID'],['wbraid','Google — WBRAID'],['fbclid','Meta — FBCLID'],['fbc','Meta — identificador de clique (fbc)'],['fbp','Meta — identificador do navegador (fbp)']];if(!touch){table.append(make('p',currentLead.trackingHistoryReady===false?'A origem deste contato aguarda a conciliação do histórico.':'Origem ainda não registrada. WhatsApp não envia UTMs automaticamente.','ac-muted'));return;}for(const [key,label]of labels){if(!touch[key]&&!['utm_source','utm_medium','utm_campaign'].includes(key))continue;const item=make('div');item.append(make('dt',label),make('dd',touch[key]||'Não informado'));table.append(item);}if(touch.occurred_at){const item=make('div');item.append(make('dt','Registrado em'),make('dd',new Date(touch.occurred_at).toLocaleString('pt-BR')));table.append(item);}};for(const [id,text]of [['first','Primeira origem'],['last','Última origem']]){const button=make('button',text);button.type='button';button.setAttribute('aria-pressed',String(attributionView===id));button.onclick=()=>{attributionView=id;for(const child of tabs.children)child.setAttribute('aria-pressed',String(child===button));renderTraffic();};tabs.append(button);}body.append(tabs,table);renderTraffic();
  const details=make('details',undefined,'lead-traffic-editor');details.dataset.permission='tracking.manage';details.hidden=currentLead.trackingHistoryReady===false;details.append(make('summary','Registrar origem de uma interação'));const form=make('form',undefined,'lead-traffic-form');const fields={};for(const [key,label]of [['utm_source','Origem (utm_source)'],['utm_medium','Mídia (utm_medium)'],['utm_campaign','Campanha (utm_campaign)'],['utm_content','Conteúdo (utm_content)'],['utm_term','Termo (utm_term)'],['utm_id','ID da campanha (utm_id)'],['landing_url','URL da página de entrada'],['referrer','Página de referência'],['gclid','Google — GCLID'],['gbraid','Google — GBRAID'],['wbraid','Google — WBRAID'],['fbclid','Meta — FBCLID'],['fbc','Meta — identificador de clique (fbc)'],['fbp','Meta — identificador do navegador (fbp)']]){const control=make('input');control.maxLength=['landing_url','referrer'].includes(key)?2000:500;control.name=key;fields[key]=control;const labelElement=make('label',label);labelElement.append(control);form.append(labelElement);}form.append(make('p','Cada registro adiciona uma interação. A primeira origem é preservada e a última é atualizada. A captura pode receber UTMs e identificadores de clique da página. Informe os identificadores reais; UTMs sozinhas não comprovam a atribuição de uma venda.'));const record=make('button','Registrar origem');record.type='submit';form.append(record);form.onsubmit=async event=>{event.preventDefault();const traffic=Object.fromEntries(Object.entries(fields).map(([key,control])=>[key,control.value.trim()]).filter(([,value])=>value));if(!Object.keys(traffic).length){report(conversation,new Error('Preencha a origem ou a URL antes de registrar.'));return;}record.disabled = true;
  report(conversation);
  const { key } = sendCommand('tracking', [leadId, traffic]);
  try {
    await api('/leads/'+leadId, 'PATCH', { traffic }, key ? { 'Idempotency-Key':key } : {});
    if (sendCommands.get('tracking')?.key === key) sendCommands.delete('tracking');
    if (selectedId === leadId) {
      const edited = Object.entries(fields).some(([name, control]) => control.value.trim() !== (traffic[name] ?? ''));
      if (!edited) form.reset();
      await refreshLead(leadId);
    }
  } catch (error) {
    if (selectedId === leadId) report(conversation, error);
  } finally { record.disabled = false; }};details.append(form);body.append(details);
}
initPipelineContext();
initChatContext();
void refreshTeam();
window.crmOpenLead=async id=>{const leadId=Number(id);if(!Number.isSafeInteger(leadId)||leadId<1)return;document.dispatchEvent(new Event('crm:exit-studios'));const nav=window.crmAccess?.can('inbox.view')?'nav-inbox':'nav-board';byId(nav)?.click();byId('channel-filter').value='all';inboxPipelineFilter='all';try{await refreshBoard();await showLead(leadId);}catch(error){closeChat();report(null,error);}};
window.addEventListener('crm:pipelines-changed',()=>{if(!getPipelineCatalog().some(item=>item.id===selectedPipelineId))selectedPipelineId=getDefaultPipelineId();void refreshBoard().then(()=>selectedId&&refreshLead(selectedId)).catch(error=>report(null,error));});
window.addEventListener('crm:lead-updated',()=>{void refreshBoard();if(selectedId)void refreshLead(selectedId);});
window.addEventListener('crm:channels-changed',()=>{void refreshReplyChannels().catch(()=>{});});
window.addEventListener('crm:team-changed',()=>{void refreshTeam();});

function pollChannel() {
  if(channelArchiveOnly)return;
  refreshChannel().catch(error => {
    if (channel.open) report(channel, error);
    else byId('channel-pill').textContent = 'Servidor indisponível';
  });
}
function refreshInbox() {
  refreshBoard().catch(error => report(null, error));
  if (selectedId) refreshLead(selectedId).catch(error => report(conversation, error));
}
refreshInbox();
pollChannel();
const events = new EventSource('/api/events');
events.addEventListener('inbox',()=>{refreshInbox();document.dispatchEvent(new Event('crm:data-updated'));});
let archiveMailEpoch;
events.addEventListener('archived-email',event=>{
 if(event.data===archiveMailEpoch)return;
 archiveMailEpoch=event.data;
 document.dispatchEvent(new Event('crm:archived-email-updated'));
});
setInterval(pollChannel, 2000);
setInterval(() => { if (events.readyState !== EventSource.OPEN) refreshInbox(); }, 5000);
