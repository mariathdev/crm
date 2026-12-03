import { RequestError } from '../../../http/utils.js';
import { canAccessLead, hasPermission } from '../../../auth/permissions.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';
import { isNativeContactSource, nativeDemoContactSource } from '../../inbox/contact-addresses.js';
import { operationalPipelineCatalog } from '../../pipelines/catalog.js';
import { reportCommercialEvents } from '../../commercial/dashboard.js';

// Painel comercial do ensaio de escrita: autoridade do lead, histórico de resposta e indicadores do período.
export function createWriterDashboard({ writerPool, reportPool, workspaceId, repository, authority, display, handling, contactAddresses, stageMoves, attribution, catalogs, operationalCatalogs, stagePairs, stageDetails, loadLead, loadLeadInTransaction }) {
  async function nativeTiming(tx, id, before, budget) {
    const history = await repository.timingHistoryInTransaction(tx, workspaceId, id, before, budget);
    return history.flatMap(({ direction, createdAt, account, channelId, receivedKind, senderKind, senderUserId, localWorkflowCommandId, campaignIntentId }) => {
      const knownIncoming = direction === 'in' && receivedKind === nativeDemoContactSource;
      const knownSender = senderKind === 'human' || (senderKind === 'automation' && (localWorkflowCommandId || campaignIntentId));
      const knownOutgoing = direction === 'out' && knownSender && typeof senderUserId === 'string' && senderUserId;
      if (account !== 'demo' || channelId !== 'demo' || (!knownIncoming && !knownOutgoing)) {
        throw new RequestError(409, 'O histórico deste contato precisa ser conciliado para calcular o indicador.');
      }
      if (senderKind === 'automation') return [];
      return [{ direction, created_at:createdAt, received_kind:'live', channel_id:channelId,
        sender_kind:senderKind, sender_user_id:senderUserId }];
    });
  }
  return {
    readLeadAuthority(id, tx) {
      return tx ? loadLeadInTransaction(tx, id, { lock: true }) : loadLead(id, { commercial: false });
    },
    readLeadResponseHistory(id, { pipelineId, channelId, after, before }, requireViewer) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireViewer(tx);
        const lead = await loadLeadInTransaction(tx, id, { canRead:row => canAccessLead(member, row), commercial:true, forMetrics:true });
        if (!lead) throw new RequestError(404, 'Lead indisponível para este acesso.');
        if (pipelineId && pipelineId !== 'all') {
          if (lead.hasPipelineTransfers) {
            throw new RequestError(409, 'O histórico deste contato precisa de atribuição por funil para aplicar esse filtro.');
          }
          if (lead.pipeline_id !== pipelineId) throw new RequestError(404, 'Lead indisponível para este acesso.');
        }
        if (lead.channel !== 'demo' || !isNativeContactSource(lead.created_source)) {
          throw new RequestError(409, 'O histórico deste contato precisa ser conciliado para calcular o indicador.');
        }
        if (channelId && channelId !== 'demo') throw new RequestError(404, 'Lead indisponível para este acesso.');
        const messages = await nativeTiming(tx, id, before);
        const sessions = await handling.list(tx,workspaceId,id,{after,before});
        return { messages, sessions:pipelineId && pipelineId!=='all' ? sessions.filter(row => row.pipeline_id===pipelineId) : sessions };
      });
    },
    readCommercialDashboard({ pipelineId, after, before }, member) {
      return withWorkspaceTransaction(reportPool, workspaceId, async tx => {
        const started = performance.now();
        const baselineCatalog = operationalCatalogs.get(workspaceId);
        const changes = await catalogs.readStageHistoryInTransaction(tx, workspaceId, baselineCatalog);
        const catalog = operationalPipelineCatalog(baselineCatalog, changes);
        const pipelines = catalog.pipelines.filter(row => row.active).map(row => ({ ...row, stages: stagePairs(stageDetails(catalog,row.id)) }));
        const defaultPipelineId = pipelines.find(row => row.isDefault).id;
        const selected = pipelineId || defaultPipelineId;
        if (selected !== 'all' && !pipelines.some(row => row.id === selected)) throw new RequestError(400, 'Funil não encontrado.');
        const snapshot = { pipelines, defaultPipelineId, stages:stagePairs(stageDetails(catalog,selected)),
          stageRows:stageDetails(catalog,selected), leads:[], messages:[], events:[], sessions:[], touches:[] };
        const budget = { rows: 10_000, bytes: 24 * 1024 * 1024 };
        const tooLarge = () => new RequestError(422, 'O volume excede o limite de cálculo deste relatório da prévia.');
        const canReadTraffic = hasPermission(member, 'tracking.view');
        const { rows: candidates } = await tx.query(`SELECT contact_id::text AS id FROM crm.inbox_contact_authority
          WHERE workspace_id=$1 ORDER BY contact_id LIMIT 501`, [workspaceId]);
        if (candidates.length > 500) throw tooLarge();
        for (const { id } of candidates) {
          if (performance.now() - started > 3800) throw tooLarge();
          const access = await authority.getInTransaction(tx, workspaceId, id);
          if (!canAccessLead(member, { assignedUserId:access?.assignedUserId })) continue;
          const placement = await display.readReportOrigin(tx, workspaceId, id);
          if (placement.created_source !== nativeDemoContactSource) {
            snapshot.excludedOtherContacts = true;
            continue;
          }
          const initial = await contactAddresses.link(tx, workspaceId, id, catalog);
          if (!initial || initial.pipelineChannelId !== 'demo' || Date.parse(placement.created_at) !== initial.createdAt) {
            throw new RequestError(409, 'A criação de um contato do relatório precisa ser conciliada.');
          }
          const transitions = await stageMoves.reportTransitions(tx, workspaceId, initial, catalog, budget);
          if (selected !== 'all' && transitions.some(({ from, to }) => from.pipelineId !== to.pipelineId)) {
            snapshot.excludedTransfers = true;
            continue;
          }
          const last = transitions.at(-1)?.to ?? initial;
          if (selected !== 'all' && selected !== last.pipelineId) continue;
          if (snapshot.leads.length >= 100) throw tooLarge();
          const contact = await repository.readContactInTransaction(tx, workspaceId, id, { maximumBytes: 65536 });
          const leadId = Number(id);
          if (!contact || contact.channel !== 'demo' || !Number.isSafeInteger(leadId)) {
            throw new RequestError(409, 'Um contato do relatório precisa ser conciliado.');
          }
          snapshot.leads.push({ id:leadId, name:contact.name, channel:contact.channel, ...placement,
            assigned_user_id:access.assignedUserId, assigned_user_name:access.assignedUserName,
            pipeline_id:last.pipelineId, stage:last.stageId, outcome:last.outcome, value:last.value });
          snapshot.events.push(...reportCommercialEvents(leadId,initial,transitions,placement.created_at));
          const history = await nativeTiming(tx, id, before, budget);
          snapshot.messages.push(...history.map(message => ({ ...message, lead_id:leadId, pipeline_id:last.pipelineId })));
          snapshot.sessions.push(...await handling.list(tx,workspaceId,id,{after,before},budget));
          if (canReadTraffic) snapshot.touches.push(...await attribution.reportSources(tx, workspaceId, id, budget));
        }
        if (performance.now() - started > 3800) throw tooLarge();
        return snapshot;
      }, { readOnlySnapshot:true });
    },
  };
}
