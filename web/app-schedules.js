import { composerPayload, postSend, clearComposer } from './app-send.js';
import { byId, make, blockedScheduleLabels, scheduleLabels, report, api, serializeDraft } from './app-support.js';
import { state } from './app-state.js';
import { scheduleDialog, reply } from './app-dom.js';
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

// Diálogo de mensagens agendadas.
export function bindSchedules() {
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
}
