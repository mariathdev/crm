import { RequestError } from '../../../http/utils.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';

// Tarefas e alertas do ensaio de escrita.
export function createWriterTasks({ writerPool, workspaceId, auth, canReadArchivedLead, archivedTasks, taskRecords, taskNotifications, archivedAlerts, publishUpdate }) {
  let tickingTaskAlerts = false, taskAlertCursor = null, taskAlertFailureReportedAt = 0;
  function taskRights(tx, member) {
    const canReadLead = canReadArchivedLead(tx, member);
    return {
      canReadLead,
      findAssignee: id => auth.workspaceUser(workspaceId, id, tx),
      readArchived: async id => (await archivedTasks.readArchivedInTransaction(tx, workspaceId, member, { id }, canReadLead,
        { includeArchivePointer: true }))[0]
    };
  }

  return {
    readOperationalTasks(query, requireViewer, { complete = false } = {}) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireViewer(tx);
        const rights = taskRights(tx, member);
        if (query.id) {
          const current = await taskRecords.readInTransaction(tx, workspaceId, member, query.id, rights);
          if (current) return [current];
          return archivedTasks.readArchivedInTransaction(tx, workspaceId, member, { id: query.id }, rights.canReadLead);
        }
        const current = await taskRecords.listInTransaction(tx, workspaceId, member, query, rights, { complete });
        const historical = await archivedTasks.readArchivedInTransaction(tx, workspaceId, member, query, rights.canReadLead, { complete });
        const tasks = current.concat(historical);
        if (complete && tasks.length > 1000) throw new RequestError(422, 'As tarefas excedem o limite da exportação.');
        return tasks.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt)
          || Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, 1000);
      });
    },
    mutateTask(command, requireActor) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireActor(tx);
        return taskRecords.mutateInTransaction(tx, workspaceId, member, command, taskRights(tx, member));
      });
    },
    readTaskAlerts(requireViewer) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireViewer(tx);
        const current = await taskNotifications.listInTransaction(tx, workspaceId, member, canReadArchivedLead(tx, member));
        const historical = await archivedAlerts.readArchivedInTransaction(tx, workspaceId, member, references =>
          archivedTasks.readArchivedInTransaction(tx, workspaceId, member, { mine: '1' }, canReadArchivedLead(tx, member), { references }));
        return current.concat(historical).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 100);
      });
    },
    acknowledgeTaskAlert(id, requireActor) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireActor(tx);
        return taskNotifications.acknowledgeInTransaction(tx, workspaceId, member, id, canReadArchivedLead(tx, member));
      });
    },
    async tickTaskAlerts() {
      if (tickingTaskAlerts) return;
      tickingTaskAlerts = true;
      try {
        const result = await withWorkspaceTransaction(writerPool, workspaceId, tx =>
          taskNotifications.generateInTransaction(tx, workspaceId, Date.now(), taskAlertCursor, {
            resolveRecipient: id => auth.workspaceUser(workspaceId, id, tx),
            canReadLead: (member, id) => canReadArchivedLead(tx, member)(id)
          }));
        taskAlertCursor = result.after;
        if (result.unreadable && Date.now() - taskAlertFailureReportedAt >= 60000) {
          taskAlertFailureReportedAt = Date.now();
          console.error('Há revisões de tarefas cuja leitura exige verificação para gerar alertas.');
        }
        if (result.created) publishUpdate();
      } finally { tickingTaskAlerts = false; }
    },
  };
}
