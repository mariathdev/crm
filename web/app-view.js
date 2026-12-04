import { byId, api } from './app-support.js';
import { state } from './app-state.js';
import { refreshBoard, renderBoard, renderPipelineContext } from './app-board.js';
import { refreshLead } from './app-chat.js';
import { stopChatRecording } from './app-attachments.js';

const queueFilters = {
  crm: { search: '', tag: '' },
  native: { search: '', tag: '' }
};

// Visão do app: troca de tela, rótulos e exportação de contato.
export function cancelContactExport() {
  state.contactExport?.abort();
  state.contactExport = undefined;
}

export function setView(nextView) {
  if (nextView !== 'inbox') stopChatRecording();
  if (state.view !== nextView) byId('queue-options').open=false;
  const previousScope = state.view === 'native' ? 'native' : 'crm';
  const nextScope = nextView === 'native' ? 'native' : 'crm';
  let restoredFilters;
  if (previousScope !== nextScope) {
    const search = byId('lead-search');
    queueFilters[previousScope] = { search: search.value, tag: byId('label-filter').value };
    restoredFilters = queueFilters[nextScope];
    search.value = restoredFilters.search;
  }
  state.view = nextView;
  const inboxVisible = state.view === 'inbox';
  const title = inboxVisible ? 'Caixa de entrada' : state.view === 'native' ? 'Funil WhatsApp' : 'Pipeline comercial';
  byId('page-title').textContent = title;
  byId('section-name').textContent = title;
  const native=state.view==='native';
  byId('page-description').textContent=native?'Um contato pode estar em várias etiquetas do WhatsApp.':'';
  byId('page-description').hidden=!native;
  byId('queue-options-label').textContent=state.view==='board'?'Ações do funil':'Filtros e ações';
  byId('overview').hidden = false;
  byId('inbox').hidden = !inboxVisible;
  byId('board').hidden = inboxVisible;
  byId('edit-pipeline').hidden = state.view !== 'board';
  byId('manage-pipelines').hidden=native;
  byId('manage-pipeline-routing').hidden=native;
  byId('board').setAttribute('aria-label',native?'Etiquetas nativas do WhatsApp':'Etapas do pipeline');
  byId('channel-filter').parentElement.hidden = state.view === 'native';
  byId('nav-inbox').setAttribute('aria-current', inboxVisible ? 'page' : 'false');
  byId('nav-board').setAttribute('aria-current', state.view === 'board' ? 'page' : 'false');
  byId('nav-native').setAttribute('aria-current', state.view === 'native' ? 'page' : 'false');
  renderPipelineContext();
  renderBoard(restoredFilters);
}

export async function updateLabel(id, action, value) {
  await api('/leads/' + id, 'PATCH', { label: { action, value } });
  await Promise.all([refreshBoard(), refreshLead(id)]);
}
