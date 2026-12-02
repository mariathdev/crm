import { createAnalytics } from '../../analytics.js';
import { hasPermission } from '../../auth/permissions.js';
import { csvCell } from '../../../web/csv.js';
import { RequestError } from '../../http/utils.js';

export function dashboardQuery(member, filters) {
  if ((filters.channelId && filters.channelId !== 'demo') || (filters.channel && !['demo', 'all'].includes(filters.channel))) {
    throw new RequestError(422, 'O dashboard PostgreSQL desta prévia usa o canal de demonstração.');
  }
  return { ...filters, channel: 'demo', includeDemo: true,
    ...(!hasPermission(member, 'dashboard.view_team') && { userId: member.id }) };
}

export function reportCommercialEvents(leadId, initial, transitions, createdAt) {
  const event = (pipelineId, actorId, at) => ({ lead_id: leadId, pipeline_id: pipelineId, user_id: actorId,
    created_at: at, channel_id: 'demo' });
  const records = [];
  if (createdAt) {
    records.push({ ...event(initial.pipelineId, initial.actorId, createdAt), type: 'created', to_stage: initial.stageId });
  }
  for (const { from, to, actorId, at } of transitions) {
    const change = event(to.pipelineId, actorId, at);
    const transferred = from.pipelineId !== to.pipelineId;
    if (transferred) {
      records.push({ ...change, type: 'pipeline', details: JSON.stringify({ fromPipelineId: from.pipelineId }) });
    }
    if (from.stageId !== to.stageId || transferred) {
      records.push({ ...change, type: 'stage', from_stage: from.stageId, to_stage: to.stageId });
    }
    const outcomeRecorded = transferred || from.outcome !== to.outcome;
    if (outcomeRecorded || from.value !== to.value) {
      records.push({ ...change, type: outcomeRecorded ? 'outcome' : 'value',
        outcome: to.outcome, from_stage: transferred ? to.stageId : from.stageId, details: JSON.stringify({ value: to.value }) });
    }
  }
  return records;
}

export function createPostgresDashboardAnalysis({ member, snapshot, team, userId }) {
  if (userId) {
    const ids = new Set(snapshot.leads.filter(lead => lead.assigned_user_id === userId).map(lead => lead.id));
    for (const event of snapshot.events) if (event.user_id === userId) ids.add(event.lead_id);
    for (const message of snapshot.messages) if (message.sender_user_id === userId) ids.add(message.lead_id);
    for (const session of snapshot.sessions) if (session.user_id === userId) ids.add(session.lead_id);
    const visible = row => ids.has(row.lead_id);
    snapshot = { ...snapshot, leads: snapshot.leads.filter(lead => ids.has(lead.id)),
      events: snapshot.events.filter(visible), messages: snapshot.messages.filter(visible), touches: snapshot.touches.filter(visible),
      sessions:snapshot.sessions.filter(visible) };
  }
  const channel = { id: 'demo', name: 'Demonstração' };
  const analysis = createAnalytics({ crm: { analyticsSnapshot: () => snapshot, getLeadChannels: () => [{ channelId: 'demo' }] },
    team, channels: [channel], observeHandling: true });
  const canReadTeam = hasPermission(member, 'dashboard.view_team');
  const canReadTraffic = hasPermission(member, 'tracking.view');
  function dashboard(query) {
    const result = analysis.dashboard(query);
    const notes = ['Este painel usa contatos e mensagens de demonstração criados no PostgreSQL.'];
    if (snapshot.excludedOtherContacts) notes.push('Contatos importados e históricos de outros canais aguardam conciliação para o painel.');
    if (snapshot.excludedTransfers) notes.push('Contatos transferidos ficam no recorte Todos os funis até a conciliação do canal histórico.');
    notes.push('O tempo em atendimento soma sessões registradas e pode incluir pausas. Períodos sem sessões disponíveis aparecem como Sem dados.');
    return { ...result,
      attendants: result.attendants.filter(row => canReadTeam || row.id === member.id),
      sources: canReadTraffic ? result.sources : [], traffic: canReadTraffic ? result.traffic : null,
      accessScope: canReadTeam ? 'team' : 'personal', quality: { ...result.quality, coverage:'native_postgres_demo', notes } };
  }
  return {
    dashboard,
    exportCsv(query) {
      const { summary } = dashboard(query);
      const metrics = [['Leads recebidos', summary.leadsReceived], ['Ganhos no período', summary.won],
        ['Perdas no período', summary.lost], ['Conversão da coorte (%)', summary.conversionRate],
        ['Primeira resposta média (s)', summary.firstResponseSeconds], ['Amostras da primeira resposta', summary.firstResponseSamples],
        ['Resposta humana média (s)', summary.averageResponseSeconds], ['Amostras de resposta', summary.responseSamples],
        ['Tempo em atendimento (s)', summary.handleSeconds], ['Amostras de atendimento', summary.handlingSamples]];
      const summaryCsv = [['Indicador','Valor'], ...metrics].map(row => row.map(csvCell).join(',')).join('\r\n');
      return '\uFEFF' + summaryCsv + '\r\n\r\n' + analysis.exportCsv(query).slice(1);
    }
  };
}
