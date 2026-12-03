import { RequestError } from '../../../http/utils.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';

// Quadro do funil do ensaio de escrita: etapas operacionais e leitura paginada dos leads.
export function createWriterBoard({ writerPool, workspaceId, catalogs, baseline, stageHistories, currentCatalog, stagePairs, stageDetails, authority, repository, loadLeadInTransaction }) {
  return {
    async savePipelineStages(pipelineId, input, requireEditor, { existingIdsOnly = false } = {}) {
      const id = pipelineId === undefined ? currentCatalog()?.pipelines.find(row => row.isDefault).id : pipelineId;
      const revisions = await catalogs.saveOperationalStages(workspaceId, baseline, id, input, { requireEditor, existingIdsOnly });
      stageHistories.set(workspaceId, revisions);
      const details = revisions.get(id).stages.map(({ id: stageId, name, position, outcome }) =>
        ({ id: stageId, name, position, outcome }));
      return { stages: stagePairs(details), stageDetails: details };
    },
    async readBoard({ pipelineId, canRead, includeHistory, includeActivity = true, checkAccess }) {
      const catalog = currentCatalog();
      const defaultPipelineId = catalog?.pipelines.find(row => row.isDefault).id ?? 'default';
      const selectedPipelineId = pipelineId || defaultPipelineId;
      if (selectedPipelineId !== defaultPipelineId && !catalog?.pipelines.some(row => row.id === selectedPipelineId)) {
        throw new RequestError(404, 'Funil não encontrado.');
      }
      const leads = [];
      const counts = new Map();
      let after = '0';
      for (;;) {
        await checkAccess();
        const page = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
          const ids = await authority.listIdsInTransaction(tx, workspaceId, after);
          const visible = [];
          for (const id of ids) {
            const item = await loadLeadInTransaction(tx, id, { commercial: true, canRead, includeDisplay: includeActivity });
            if (!item) continue;
            const recent = includeActivity && item.channel !== 'email'
              && await repository.latestMessageInTransaction(tx, workspaceId, id, { includeHistory });
            visible.push({ activity: recent?.createdAt ?? '', messageId: BigInt(recent?.id ?? 0),
              lead: { ...item, channels: [], nativeLabels: [],
              ...(recent && includeHistory && {
                last_message: (recent.body || recent.metadata?.attachmentName || '').slice(0, 240).toWellFormed(),
                last_activity: recent.createdAt
              }) } });
          }
          return { ids, visible };
        });
        for (const item of page.visible) {
          leads.push(item);
          const pipeline = item.lead.pipeline_id ?? defaultPipelineId;
          counts.set(pipeline, (counts.get(pipeline) ?? 0) + 1);
        }
        if (!page.ids.length) break;
        after = page.ids.at(-1);
      }
      leads.sort((left, right) => {
        const activity = right.activity.localeCompare(left.activity);
        if (activity) return activity;
        if (left.messageId !== right.messageId) return left.messageId > right.messageId ? -1 : 1;
        return right.lead.id - left.lead.id;
      });
      return { stages: stagePairs(stageDetails(catalog, selectedPipelineId)), selectedPipelineId, defaultPipelineId, leads: leads.map(item => item.lead),
        pipelines: (catalog?.pipelines ?? []).filter(row => row.active).map(row => {
          const stages = stageDetails(catalog, row.id);
          return { ...row, stages: stagePairs(stages), stageDetails: stages, leadCount: counts.get(row.id) ?? 0 };
        }), nativeLabels: [], channels: [], defaultChannelId: null, canManageCatalog: false, canManageRouting: false, routingArchive: true };
    },
  };
}
