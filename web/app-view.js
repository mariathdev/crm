import { byId, api, option } from './app-support.js';
import { pipelineStages } from './pipelines.js';
import { state } from './app-state.js';
import { stage } from './app-dom.js';
import { refreshBoard, renderBoard, renderPipelineContext } from './app-board.js';
import { refreshLead } from './app-chat.js';
import { stopChatRecording } from './app-attachments.js';

// Visão do app: troca de tela, etapa do lead, rótulos e exportação de contato.
export function cancelContactExport() {
  state.contactExport?.abort();
  state.contactExport = undefined;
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
