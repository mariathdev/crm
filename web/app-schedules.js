import { byId, make, blockedScheduleLabels, scheduleLabels, report, api } from './app-support.js';
import { state } from './app-state.js';
import { scheduleDialog } from './app-dom.js';
// Continua em app.js; usada só em execução (ciclo seguro).
import { refreshLead } from './app-chat.js';

// Agendamentos da conversa: lista e cancelamento.
export function renderSchedules() {
  const count = state.currentSchedules.filter(job => !job.historical && job.status === 'pending').length;
  byId('open-schedules').textContent = count ? 'Agendar (' + count + ')' : 'Agendar';
  if (!scheduleDialog.open) return;
  const list = byId('schedule-list');
  const marker = JSON.stringify(state.currentSchedules);
  if (list.dataset.marker === marker) return;
  list.dataset.marker = marker;
  const leadId = state.selectedId;
  list.replaceChildren(...state.currentSchedules.map(job => {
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
  if (!state.currentSchedules.length) list.append(make('p', 'Nenhuma mensagem agendada nesta conversa.'));
}
