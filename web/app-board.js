import { icon } from './icons.js';
import { permittedRead, api, report, make, byId, option, labelKey, stageRow } from './app-support.js';
import { setPipelineCatalog, getPipelineCatalog, getDefaultPipelineId, openPipelineCenter, pipelineStages, loadPipelineCatalog } from './pipelines.js';
import { state } from './app-state.js';
import { conversation, pipelineEditor, stage } from './app-dom.js';

let chatActions;

export async function changeStage(id, value) {
  await api('/leads/' + id, 'PATCH', { stage: value });
  await refreshBoard();
}

export function updateStageOptions() {
  if (!state.boardData || stage.disabled && stage.dataset.accessReadonly !== 'true') return;
  const stages = state.currentLead
    ? pipelineStages(state.currentLead.pipeline_id || 'default', state.currentLeadStages.length ? state.currentLeadStages : state.boardData.stages)
    : pipelineStages(state.selectedPipelineId, state.boardData.stages);
  const marker = JSON.stringify(stages);
  if (stage.dataset.marker !== marker) {
    stage.dataset.marker = marker;
    stage.replaceChildren(...stages.map(([id, name]) => option(id, name)));
  }
  if (state.currentLead) stage.value = state.currentLead.stage;
}

// Funil e quadro: cartões, colunas, filtros de funil e atualização do quadro.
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
  if(state.selectedId&&!data.leads.some(lead=>lead.id===state.selectedId)){chatActions.closeChat();report(null,new Error("Esta conversa não está mais disponível para o seu acesso."));}
  renderBoard();
}

// A barra do funil já vem no HTML (mesmo espaço desde a primeira pintura, sem salto de layout); aqui só ganha comportamento.
export function initPipelineContext(actions){
 chatActions=actions;
 const select=byId('pipeline-switch');
 select.onchange=async()=>{if(state.view==='inbox'){state.inboxPipelineFilter=select.value;if(select.value!=='all')state.selectedPipelineId=select.value;}else state.selectedPipelineId=select.value;try{await refreshBoard();renderBoard();}catch(error){report(null,error);}};
 byId('manage-pipelines').onclick=()=>openPipelineCenter();
 byId('manage-pipeline-routing').onclick=()=>openPipelineCenter('routing');
 const clearFilters=()=>{
   byId('lead-search').value='';
   byId('label-filter').value='';
   if(state.view==='inbox') {
     state.inboxPipelineFilter='all';
     document.querySelector('[data-inbox-filter="all"]').click();
   } else renderBoard();
   byId('queue-options').open=false;
   byId('lead-search').focus();
 };
 byId('clear-queue-filters').onclick=clearFilters;
 byId('reset-queue-options').onclick=clearFilters;
 byId('stage-jump').onchange=event=>{
   const select=event.currentTarget;
   if(!select.value)return;
   const heading=byId('board').children[Number(select.value)]?.querySelector('h2');
   heading?.focus();
   select.value='';
 };
 const channelFilter=byId('channel-filter');if(!channelFilter.querySelector('option[value=all]'))channelFilter.prepend(option('all','Todas as origens'));if(!channelFilter.querySelector('option[value=email]'))channelFilter.append(option('email','E-mail'));
}

export function renderPipelineContext(){
 const bar=byId('pipeline-context'),select=byId('pipeline-switch');if(!bar||!select)return;bar.hidden=state.view==='native';const pipelines=getPipelineCatalog();const selected=state.view==='inbox'?state.inboxPipelineFilter:state.selectedPipelineId;const marker=JSON.stringify([state.view,pipelines.map(item=>[item.id,item.name]),selected]);if(select.dataset.marker!==marker){select.dataset.marker=marker;select.replaceChildren(...(state.view==='inbox'?[option('all','Todos os funis')]:[]),...pipelines.map(item=>option(item.id,item.name)));select.value=selected||getDefaultPipelineId();}
}

export function replaceLeadCards(container, ...children) {
  const active = document.activeElement;
  const leadId = container.contains(active) ? active.dataset.leadId : undefined;
  const labelColumn = active.closest('.column')?.dataset.nativeLabel;
  const top = container.scrollTop;
  container.replaceChildren(...children);
  container.scrollTop = top;
  if (leadId === undefined) return;
  const section = labelColumn && container.querySelector(`[data-native-label="${CSS.escape(labelColumn)}"]`);
  const card = (section || container).querySelector(`button[data-lead-id="${CSS.escape(leadId)}"]`);
  (card ?? byId('lead-search')).focus({preventScroll:true});
}

function updateStageJump(names) {
  const jump=byId('stage-jump');
  byId('stage-jump-row').hidden=names.length<4;
  const marker=JSON.stringify(names);
  if (jump.dataset.marker===marker) return;
  jump.dataset.marker=marker;
  jump.replaceChildren(option('','Ir para a etapa…'),...names.map((name,index)=>option(String(index),name)));
}

function renderEmptyQueue(activeChannel, filtered) {
  const empty=make('div',undefined,'list-empty');
  let title='Nenhuma conversa neste canal';
  let help='Os contatos aparecem aqui quando houver uma conversa.';
  if(filtered) { title='Nenhuma conversa encontrada'; help='Ajuste a busca ou limpe os filtros para ver os contatos.'; }
  else if(activeChannel==='demo') {
    title='Nenhuma conversa de teste';
    help=window.crmAccess?.can('leads.create')?'Simule uma mensagem para iniciar o atendimento neste ambiente.':'As conversas de demonstração desta empresa aparecerão aqui.';
  }
  else if(activeChannel==='whatsapp') {
    if(state.channelArchiveOnly) help='Nenhum histórico de conversa disponível neste recorte.';
    else if(state.channelState==='online') help='As conversas aparecem após a sincronização do WhatsApp.';
    else help=window.crmAccess?.canAny('channels.view','channels.manage')?'Consulte o estado do número para acompanhar a conexão.':'As conversas aparecerão quando um número da empresa estiver conectado.';
  }
  empty.append(icon(filtered?'search':'messages'),make('strong',title),make('p',help));
  return empty;
}

function setVisibleCount(count) {
  byId('board-count').textContent=String(count);
  byId('board-count-label').textContent=count===1?'contato':'contatos';
}

export function boardChannel() {
  return state.view === 'native' ? 'whatsapp' : byId('channel-filter').value;
}

export function renderBoard({ tag } = {}) {
  if (!state.boardData) return;
  updateStageOptions();
  chatActions.renderNativeLabels();
  renderPipelineContext();
  const { leads } = state.boardData;
  const stages=pipelineStages(state.selectedPipelineId,state.boardData.stages);
  const activeChannel = boardChannel();
  byId('history-status').hidden = activeChannel === 'demo';
  const activePipeline=state.view==='board'?state.selectedPipelineId:state.view==='inbox'?state.inboxPipelineFilter:'all';
  const defaultPipelineId = getDefaultPipelineId();
  const source = leads.filter(lead => (activeChannel==='all'||lead.channel===activeChannel)&&(!activePipeline||activePipeline==='all'||(lead.pipeline_id||defaultPipelineId)===activePipeline));
  byId('demo-button').hidden = activeChannel !== 'demo';
  byId('metric-total').textContent = String(source.length);
  byId('metric-whatsapp').textContent = String(source.filter(lead => lead.channel === 'whatsapp').length);
  byId('metric-human').textContent = String(source.filter(lead => lead.handoff).length);
  byId('metric-closed').textContent = String(source.filter(lead => lead.outcome === 'won' || (!lead.outcome && lead.stage === 'ganho')).length);
  const filter = byId('label-filter');
  const previous = tag ?? filter.value;
  const labels = new Map(source.flatMap(lead => lead.labels.map(label => [labelKey(label), label])));
  filter.replaceChildren(option('', 'Todas as tags do CRM'), ...[...labels].sort((a, b) => a[1].localeCompare(b[1], 'pt-BR'))
    .map(([key, label]) => option(key, label)));
  filter.value = labels.has(previous) ? previous : '';
  const activeTag=byId('active-tag');
  activeTag.hidden=!filter.value;
  activeTag.textContent=filter.value ? ' · '+labels.get(filter.value) : '';
  const query = byId('lead-search').value.trim().toLocaleLowerCase('pt-BR');
  const filtered=Boolean(query || filter.value || (state.view==='inbox' && (state.inboxFilter!=='all' || state.inboxPipelineFilter!=='all')));
  byId('reset-queue-options').hidden=!filtered;
  const visible = source.filter(lead =>
    (!filter.value || lead.labels.some(label => labelKey(label) === filter.value))
    && (state.view !== 'inbox' || state.inboxFilter === 'all' || (state.inboxFilter === 'human' ? lead.handoff : !lead.handoff))
    && [lead.name, lead.address, lead.last_message].some(value => value?.toLocaleLowerCase('pt-BR').includes(query))
  );
  if (state.view !== 'native') setVisibleCount(visible.length);
  if (state.view === 'inbox') {
    updateStageJump([]);
    const list = byId('chat-list');
    const cards = visible.map(lead => leadCard(lead, false));
    byId('inbox').classList.toggle('queue-empty',!cards.length);
    byId('queue-empty-actions').hidden=Boolean(cards.length);
    byId('clear-queue-filters').hidden=!filtered;
    byId('try-demo').hidden=filtered || activeChannel!=='demo';
    byId('empty-connect').hidden=filtered || activeChannel!=='whatsapp';
    byId('empty-connect').textContent=byId('channel-cta').textContent;
    if (!visible.length) {
      cards.push(renderEmptyQueue(activeChannel,filtered));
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
  updateStageJump(columns.map(([,name])=>name));
  replaceLeadCards(byId('board'), ...columns.map(([id, label]) => {
    const cards = id === null ? unplaced : visible.filter(lead => lead.stage === id);
    const column = make('section', undefined, 'column');
    const heading = make('h2', label);
    heading.tabIndex=-1;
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

export function renderNativeBoard(leads) {
  const catalog = state.boardData.nativeLabels;
  const board = byId('board');
  updateStageJump(catalog.map(label=>label.name));
  if (!catalog.length) {
    setVisibleCount(0);
    const help=state.channelArchiveOnly?'Nenhuma etiqueta nativa no histórico de WhatsApp disponível.':state.channelState==='online'?'Aguardando as etiquetas da conta de WhatsApp Business conectada.':'Nenhuma etiqueta nativa recebida. Confira a conexão do WhatsApp Business.';
    board.replaceChildren(make('p',help,'empty'));
    return;
  }
  const included=new Set();
  replaceLeadCards(board,...catalog.map(label => {
    const channelId=label.channelId || label.channel_id;
    const cards = leads.filter(lead => lead.nativeLabels.some(item =>
      item.id === label.id && (!channelId || !(item.channelId || item.channel_id) || (item.channelId || item.channel_id)===channelId)));
    const column = make('section', undefined, 'column');
    column.dataset.nativeLabel=JSON.stringify([channelId,label.id]);
    const title = make('h2', label.name);
    title.tabIndex=-1;
    title.append(make('span', String(cards.length), 'count'));
    column.append(title);
    const channel=channelId && state.whatsappChannels.find(item=>item.id===channelId);
    if (channel) column.append(make('small',channel.name,'column-channel'));
    for (const lead of cards) { included.add(lead.id); column.append(leadCard(lead, false)); }
    if (!cards.length) column.append(make('p', 'Nenhum contato nesta coluna', 'empty'));
    return column;
  }));
  setVisibleCount(included.size);
}

export function leadCard(lead, draggable) {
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
  const origin = [...(lead.channels || [])].sort((a,b)=>String(b.lastActivity||'').localeCompare(String(a.lastActivity||'')))[0];
  const number = origin && state.whatsappChannels.find(item => item.id === (origin.channelId || origin.channel_id));
  const channel = lead.channel==='email' ? 'E-mail' : lead.channel==='demo' ? 'Ambiente de teste' : number?.name || 'WhatsApp Business';
  card.append(make('span', initials, 'card-avatar avatar-' + (lead.id % 4)), header);
  if (state.view === 'inbox') {
    card.append(make('span',lead.last_message || (lead.channel==='email'?'Histórico de e-mails disponível':'Aguardando mensagens'),'snippet'));
  }
  const details = [channel, lead.assigned_user_name];
  if (lead.outcome==='lost') details.push('Perdido');
  else if (lead.handoff) details.push('Em atendimento humano');
  card.append(make('span',details.filter(Boolean).join(' · '),'card-context'));
  card.onclick = () => chatActions.showLead(lead.id,card).catch(error => report(conversation, error));
  if (draggable) card.ondragstart = event => {
    state.draggedLead = lead.id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', String(lead.id));
  };
  card.ondragend = () => { state.draggedLead = undefined; renderBoard(); };
  return card;
}

// Editor de etapas do funil.
export function bindPipelineEditor() {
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
}
