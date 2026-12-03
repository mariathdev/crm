import { RequestError } from '../../../http/utils.js';
import { canAccessLead, hasPermission } from '../../../auth/permissions.js';
import { localWorkflowPlan } from '../../../../web/workflow-local-plan.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';
import { nativeDemoContactSource } from '../../inbox/contact-addresses.js';
import { readArchivedWorkflowDirectory } from '../../workflow/definitions.js';
import { readArchivedWorkflowHistory } from '../../workflow/runs.js';
import { unavailableWorkflowInput, workflowInputCommandId } from '../../workflow/input-validation-profile.js';

// Rascunhos e execução local de fluxos do ensaio de escrita.
export function createWriterWorkflows({ writerPool, workspaceId, keyProvider, auth, workflowDrafts, workflowValidationTarget, workflowInputScope, canReadArchivedLead, inboxFlowConfigured, workflowInputConfigured, executeLocalWorkflow, workflowWaitSourceAllowed, loadLeadInTransaction, reportWaitFailure, publishUpdate }) {
  let tickingWorkflowWaits = false;
  return {
    readWorkflowArchive(query,requireViewer) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
        await requireViewer(tx);
        return readArchivedWorkflowDirectory(tx,keyProvider,workspaceId,query);
      });
    },
    readWorkflowHistory(query, requireViewer) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireViewer(tx);
        if (!hasPermission(member, 'leads.view_all')
          || !(hasPermission(member, 'leads.view') || hasPermission(member, 'inbox.view'))) {
          throw new RequestError(403, 'O histórico arquivado exige acesso a todos os leads da empresa.');
        }
        return readArchivedWorkflowHistory(tx, keyProvider, workspaceId, query, canReadArchivedLead(tx, member));
      });
    },
    readWorkflowDrafts({ id, after }, requireViewer) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireViewer(tx);
        if (!id) return workflowDrafts.listInTransaction(tx, workspaceId, after);
        const flow = await workflowDrafts.readInTransaction(tx, workspaceId, member, id, workflowValidationTarget);
        if (!flow || !hasPermission(member, 'automations.manage')) return flow;
        const { id: workflowId, version, trigger } = flow;
        const inbox = inboxFlowConfigured(member.id, workflowId, version, trigger.type);
        const webhook = trigger.type === 'webhook' && workflowInputScope && hasPermission(member, 'integrations.manage')
          && workflowInputConfigured(member.id, { id: workflowId, version, leadId: workflowInputScope.leadId },
            workflowInputScope.connectionId) && await canReadArchivedLead(tx, member)(workflowInputScope.leadId);
        if (!inbox && !webhook) return flow;
        const plan = localWorkflowPlan(flow.graph);
        if (!plan?.fieldsComplete || !plan.connected || plan.delay === null) return flow;
        return { ...flow, ...(inbox ? { validationInboxWait: true } : { validationWebhookWait: true }) };
      });
    },
    mutateWorkflowDraft(command, requireEditor) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireEditor(tx);
        return workflowDrafts.mutateInTransaction(tx, workspaceId, member, command, workflowValidationTarget);
      });
    },
    simulateWorkflowDraft(id, input, requireEditor) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx =>
        workflowDrafts.simulateInTransaction(tx, workspaceId, await requireEditor(tx), id, input));
    },
    async runWorkflowInput({ workspaceId: eventWorkspace, actorId, workflowId, leadId, version, connectionId, eventId }) {
      const command = { id:workflowId, leadId, version };
      if (eventWorkspace !== workspaceId || !workflowInputConfigured(actorId, command, connectionId)) {
        throw unavailableWorkflowInput();
      }
      await withWorkspaceTransaction(writerPool,workspaceId,async tx => {
        const actor = await auth.workspaceUser(workspaceId,actorId,tx);
        if (!hasPermission(actor,'automations.manage') || !hasPermission(actor,'integrations.manage')) throw unavailableWorkflowInput();
        const commandId = workflowInputCommandId(workspaceId,connectionId,eventId);
        await executeLocalWorkflow(tx,{...command,commandId},actor,{webhook:{connectionId,eventId}});
      });
      publishUpdate();
    },
    runLocalWorkflow(command, requireActor) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx=>executeLocalWorkflow(tx,command,await requireActor(tx),undefined,requireActor));
    },
    readLocalWorkflowRun(command,requireActor) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
        const actor=await requireActor(tx);
        if(!await canReadArchivedLead(tx,actor)(command.leadId))throw new RequestError(404,'Lead indisponível para este acesso.');
        if(command.publication){
          const receipt=await workflowDrafts.readHttpStatusInTransaction(tx,workspaceId,actor,command);
          const refreshed=await requireActor(tx);
          if(refreshed.id!==actor.id || !hasPermission(refreshed,'integrations.manage') ||
            !await canReadArchivedLead(tx,refreshed)(command.leadId)) {
            throw new RequestError(404,'A execução está indisponível para este acesso.');
          }
          return receipt;
        }
        const commandId=await workflowDrafts.latestLocalWaitCommand(tx,workspaceId,actor,command);
        if(!commandId)return null;
        const wait=command.waitSource && await workflowDrafts.readLocalWait(tx,workspaceId,commandId);
        if(command.waitSource && !workflowWaitSourceAllowed(actor,command,wait)) {
          throw new RequestError(404,'Espera indisponível para este acesso.');
        }
        return executeLocalWorkflow(tx,{...command,commandId},actor,{replayOnly:true,inbound:wait?.inbound,webhook:wait?.webhook});
      });
    },
    resumeRestoredWorkflowWait(command, requireActor) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const actor = await requireActor(tx);
        if (!await canReadArchivedLead(tx, actor)(command.leadId)) throw new RequestError(404, 'Lead indisponível para este acesso.');
        const lead=command.waitSource && await loadLeadInTransaction(tx,command.leadId,{
          commercial:true,lock:true,canRead:value=>canAccessLead(actor,value)
        });
        const authorizeSource=command.waitSource ? wait=>lead?.channel==='demo' &&
          lead.created_source===nativeDemoContactSource && !lead.optedOut && !lead.handoff &&
          workflowWaitSourceAllowed(actor,command,wait) : undefined;
        return workflowDrafts.resumeRestoredWaitInTransaction(tx, workspaceId, actor, command, authorizeSource);
      });
    },
    async tickWorkflowWaits() {
      if(tickingWorkflowWaits)return;
      tickingWorkflowWaits=true;
      try {
        const decision=await withWorkspaceTransaction(writerPool,workspaceId,async tx=>
          workflowDrafts.processLocalWaitInTransaction(tx,workspaceId,async (command,actorId,resume)=>{
            if(resume.inbound && !inboxFlowConfigured(actorId,command.id,command.version,resume.inbound.type)) {
              throw new RequestError(409,'O perfil da automação de caixa está indisponível.');
            }
            const actor=await auth.workspaceUser(workspaceId,actorId,tx);
            if (resume.webhook && (!hasPermission(actor,'integrations.manage')
              || !workflowInputConfigured(actorId, command, resume.webhook.connectionId))) throw unavailableWorkflowInput();
            return executeLocalWorkflow(tx,command,actor,resume);
          }));
        if(decision==='applied')publishUpdate();
        if(decision==='retry')reportWaitFailure();
      } catch {
        reportWaitFailure();
      } finally { tickingWorkflowWaits=false; }
    },
  };
}
