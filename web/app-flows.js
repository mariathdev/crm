import { byId, report, make, option, api } from './app-support.js';
import { state } from './app-state.js';
import { flowDialog } from './app-dom.js';
// Continua em app.js; usada só em execução (ciclo seguro).
import { refreshLead } from './app-chat.js';

// Fluxos de mensagens: passos, lista e atualização.
export function renumberFlowSteps() {
  [...byId('flow-steps').children].forEach((row, index) => {
    row.querySelector('strong').textContent = 'Passo ' + (index + 1);
    row.querySelector('.flow-delay').hidden = index === 0;
  });
}

export function addFlowStep() {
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
  select.append(option('', 'Escrever texto'), ...state.flowTemplates.map(item => option(String(item.id), item.title)));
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

export async function refreshFlows() {
  const flows = await api('/flows');
  const list = byId('flow-list');
  list.replaceChildren(...flows.map(flow => {
    const row = make('div', undefined, 'saved-row');
    const info = make('div');
    info.append(make('strong', flow.title), make('p', flow.steps.length + ' passos'));
    const start = make('button', 'Iniciar nesta conversa');
    start.type = 'button';
    start.disabled = !state.currentLead;
    start.title = state.currentLead ? 'Iniciar nesta conversa' : 'Selecione uma conversa antes de iniciar um roteiro';
    start.onclick = async () => {
      const lead = state.currentLead;
      if (!lead || !window.confirm(`Iniciar “${flow.title}” para ${lead.name}?`)) return;
      start.disabled = true;
      report(flowDialog);
      try {
        await api('/leads/' + lead.id + '/flows', 'POST', { flowId:flow.id,...(state.currentLead?.channel==='whatsapp'&&{channelId:state.selectedReplyChannel}) });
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
