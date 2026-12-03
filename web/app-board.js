import { icon } from './icons.js';
import { permittedRead, api, report, make, byId, option, labelKey, stageRow } from './app-support.js';
import { setPipelineCatalog, getPipelineCatalog, getDefaultPipelineId, openPipelineCenter, pipelineStages, loadPipelineCatalog } from './pipelines.js';
import { state } from './app-state.js';
import { conversation, pipelineEditor } from './app-dom.js';
// Continuam em app.js; usadas só em execução (ciclo seguro).
import { updateStageOptions, changeStage } from './app-view.js';
import { closeChat, renderNativeLabels, showLead } from './app-chat.js';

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
  if(state.selectedId&&!data.leads.some(lead=>lead.id===state.selectedId)){closeChat();report(null,new Error("Esta conversa não está mais disponível para o seu acesso."));}
  renderBoard();
}

export function initPipelineContext(){
 const bar=make('section',undefined,'pipeline-context');bar.id='pipeline-context';bar.setAttribute('aria-label','Selecionar funil comercial');const left=make('div',undefined,'pipeline-context-label'),symbol=make('span',undefined,'pipeline-context-symbol');symbol.append(icon('columns'));const label=make('label','Funil comercial'),select=make('select');select.id='pipeline-switch';select.setAttribute('aria-label','Funil comercial');select.onchange=async()=>{if(state.view==='inbox'){state.inboxPipelineFilter=select.value;if(select.value!=='all')state.selectedPipelineId=select.value;}else state.selectedPipelineId=select.value;try{await refreshBoard();renderBoard();}catch(error){report(null,error);}};label.append(select);left.append(symbol,label);const hint=make('p','Uma visão comercial para cada área. As conversas continuam reunidas na caixa de entrada.','pipeline-context-copy'),actions=make('div',undefined,'pipeline-context-actions');const manage=make('button','Gerenciar funis');manage.type='button';manage.id='manage-pipelines';manage.dataset.permission='pipeline.manage';manage.prepend(icon('columns'));manage.onclick=()=>openPipelineCenter();const routing=make('button','Regras de entrada');routing.type='button';routing.id='manage-pipeline-routing';routing.dataset.permission='pipeline.manage';routing.dataset.permissionAny='tracking.view tracking.manage';routing.prepend(icon('workflow'));routing.onclick=()=>openPipelineCenter('routing');actions.append(manage,routing);bar.append(left,hint,actions);document.querySelector('.workspace > .intro')?.after(bar);
 const channelFilter=byId('channel-filter');if(!channelFilter.querySelector('option[value=all]'))channelFilter.prepend(option('all','Todas as origens'));if(!channelFilter.querySelector('option[value=email]'))channelFilter.append(option('email','E-mail'));
}

export function renderPipelineContext(){
 const bar=byId('pipeline-context'),select=byId('pipeline-switch');if(!bar||!select)return;bar.hidden=state.view==='native';const pipelines=getPipelineCatalog();const selected=state.view==='inbox'?state.inboxPipelineFilter:state.selectedPipelineId;const marker=JSON.stringify([state.view,pipelines.map(item=>[item.id,item.name]),selected]);if(select.dataset.marker!==marker){select.dataset.marker=marker;select.replaceChildren(...(state.view==='inbox'?[option('all','Todos os funis')]:[]),...pipelines.map(item=>option(item.id,item.name)));select.value=selected||getDefaultPipelineId();}bar.querySelector('label').firstChild.textContent=state.view==='inbox'?'Organização comercial':'Funil comercial';
}

export function replaceLeadCards(container, ...children) {
  const active = document.activeElement;
  const leadId = container.contains(active) ? active.dataset.leadId : undefined;
  const top = container.scrollTop;
  container.replaceChildren(...children);
  container.scrollTop = top;
  if (leadId === undefined) return;
  const card = container.querySelector(`button[data-lead-id="${CSS.escape(leadId)}"]`);
  (card ?? byId('lead-search')).focus();
}

export function renderBoard() {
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

export function renderNativeBoard(leads) {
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
