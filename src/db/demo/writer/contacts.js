import { randomUUID } from 'node:crypto';
import { RequestError } from '../../../http/utils.js';
import { canAccessLead, hasPermission } from '../../../auth/permissions.js';
import { InvalidContactIdentifier } from '../../../leads/contacts.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';
import { isNativeContactSource, nativeDemoContactSource } from '../../inbox/contact-addresses.js';

// Captura, recebimento sintético e edição de contatos do ensaio de escrita, com a versão dos responsáveis.
export function createWriterContacts({ writerPool, workspaceId, auth, workflowInbox, contactAddresses, repository, authority, attribution, display, handling, canonicalEmails, createInboxContact, loadLeadInTransaction, applyInboxTrigger, changeCommercialPosition, rotateArchiveMailEpoch }) {
  let leadAccessVersion = 0, pendingLeadAssignments = 0;
  return {
    leadAccessVersion: () => leadAccessVersion,
    assertLeadAccessVersion(version) {
      if (pendingLeadAssignments || version !== leadAccessVersion) {
        throw new RequestError(409, 'Os responsáveis foram alterados. Atualize o painel.');
      }
    },
    async captureContact(input, source, authorizeActor, traffic = null) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const actor = await authorizeActor(tx);
        if (traffic && !hasPermission(actor, 'tracking.manage')) {
          throw Object.assign(new RequestError(403, 'Seu acesso não permite registrar a origem do contato.'),
            { code: 'CONTACT_ORIGIN_DENIED' });
        }
        const existing = await contactAddresses.find(tx, workspaceId, input.channel, input.address);
        if (!existing) {
          const id = await createInboxContact(tx, actor, input, source, new Date(), { traffic });
          return { id: Number(id), status: 'criado' };
        }
        const visible = await loadLeadInTransaction(tx, existing, { canRead: lead => canAccessLead(actor, lead) });
        if (!visible) throw new RequestError(404, 'Contato indisponível para este acesso.');
        const contact = await repository.readContactInTransaction(tx, workspaceId, existing);
        if (contact?.channel !== input.channel || contact.address.trim().toLowerCase() !== input.address) {
          throw new Error('O endereço do contato diverge do índice.');
        }
        return { id: visible.id, status: 'existente' };
      });
    },
    async receiveDemoContact({ address, name, body, commandId }, authorizeActor) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const actor = await authorizeActor(tx);
        if(commandId) {
          const original=await authority.findInboundCommand(tx,workspaceId,commandId,actor.id,{address,name,body});
          if(original) {
            const lead=await loadLeadInTransaction(tx,original,{commercial:true,canRead:value=>canAccessLead(actor,value)});
            if(!lead)throw new RequestError(404,'Contato indisponível para este acesso.');
            return {actor,lead,contactId:Number(original),replayed:true};
          }
        }
        const candidate = await contactAddresses.find(tx, workspaceId, 'demo', address);
        let contactId = candidate;
        let first = !candidate;
        const receivedAt = new Date();
        const createdAt = receivedAt.toISOString();
        if (candidate) {
          const existing = await loadLeadInTransaction(tx, candidate, { lock: true, canRead: lead => canAccessLead(actor, lead) });
          if (!existing) throw new RequestError(404, 'Contato indisponível para este acesso.');
          const contact = await repository.readContactInTransaction(tx, workspaceId, candidate);
          if (contact?.address !== address) throw new Error('O endereço do contato diverge do índice.');
          if(workspaceId===workflowInbox?.workspaceId)first=(await tx.query(`SELECT 1 FROM crm.messages
            WHERE workspace_id=$1 AND contact_id=$2 AND direction='in' LIMIT 1`,[workspaceId,candidate])).rowCount===0;
        } else {
          contactId = await createInboxContact(tx, actor, { channel: 'demo', address, name }, nativeDemoContactSource, receivedAt);
        }
        const message = await repository.appendMessageInTransaction(tx, workspaceId, contactId, {
          createdAt, body, externalId: randomUUID(), direction: 'in',
          metadata: { account: 'demo', channelId: 'demo', receivedKind: nativeDemoContactSource }
        }, { nativeInbound: true });
        await authority.recordInboundInTransaction(tx, workspaceId, contactId, message.messageId, body, null,
          commandId ? {commandId,actorId:actor.id,address,name} : null);
        await applyInboxTrigger(tx,contactId,message.messageId,body,first);
        const lead = await loadLeadInTransaction(tx, contactId, { commercial: true, canRead: value => canAccessLead(actor, value) });
        return { actor, contactId: Number(contactId), lead };
      });
    },
    async editContact(id, { profile, label, assignment, stage, outcome, handoff, pipeline, traffic, opposition }, requireEditor, canRead) {
      let assignmentChanged = false;
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const editor = await requireEditor(tx);
        const lead = await loadLeadInTransaction(tx, id, { commercial:true, lock:opposition===true, canRead:candidate=>canRead(editor,candidate) });
        if (!lead) throw new RequestError(404, 'Lead indisponível para este acesso.');
        if (opposition === true) {
          await authority.recordOpposition(tx,workspaceId,id,editor.id);
          return { ...lead,optedOut:true };
        }
        if (traffic !== undefined) {
          if (!isNativeContactSource(lead.created_source)) {
            throw new RequestError(409, 'Concilie a origem legada antes de registrar outra interação.');
          }
          await attribution.append(tx,workspaceId,id,editor.id,traffic.commandId,traffic.fields);
          const projection = hasPermission(editor,'tracking.view') && await attribution.read(tx,workspaceId,id);
          return { ...lead, ...(projection && { attribution:projection }) };
        }
        if (handoff !== undefined) {
          if (lead.channel === 'email') throw new RequestError(409, 'Use o atendimento da caixa de e-mail para este contato.');
          const changedAt=Date.now();
          const active = await display.setHandoff(tx, workspaceId, id, editor.id, handoff, changedAt);
          if (lead.created_source===nativeDemoContactSource) {
            const at=new Date(changedAt).toISOString();
            if (!active) await handling.stop(tx,workspaceId,id,at);
            else if (lead.pipeline_id) await handling.start(tx,workspaceId,id,{ userId:editor.id,userName:editor.name||editor.email,
              pipelineId:lead.pipeline_id },at);
          }
          return { ...lead, handoff:active, draft:null };
        }
        if (stage !== undefined || outcome !== undefined || pipeline !== undefined) {
          const moved=await changeCommercialPosition(tx,id,lead,{stage,outcome,pipeline},editor);
          return { ...lead, pipeline_id:moved.pipelineId, stage:moved.stageId, outcome:moved.outcome,
            lost_reason:moved.lostReason, value:moved.value, pipeline_pinned:moved.pinned,
            pipeline_routing_state:moved.routingState, routed_rule_id:moved.routedRuleId };
        }
        if (assignment !== undefined) {
          const target = assignment.userId;
          if (!hasPermission(editor, 'inbox.assign') && (target !== editor.id || !hasPermission(editor, 'inbox.reply'))) {
            throw new RequestError(403, 'Seu acesso permite apenas assumir a própria conversa.');
          }
          const member = target && await auth.workspaceUser(workspaceId, target, tx);
          if (target && !member) throw new RequestError(400, 'Escolha um atendente ativo desta empresa.');
          const changedAt=Date.now();
          const { assignedUserId, assignedUserName } = await authority.assignInTransaction(tx, workspaceId, id, editor.id, member, changedAt);
          if (assignedUserId !== lead.assigned_user_id) {
            assignmentChanged = true;
            pendingLeadAssignments += 1;
            if (lead.created_source===nativeDemoContactSource) {
              const at=new Date(changedAt).toISOString();
              await handling.stop(tx,workspaceId,id,at);
              if (lead.handoff&&assignedUserId&&lead.pipeline_id) await handling.start(tx,workspaceId,id,
                { userId:assignedUserId,userName:assignedUserName,pipelineId:lead.pipeline_id },at);
            }
          }
          return { ...lead, assigned_user_id: assignedUserId, assigned_user_name: assignedUserName };
        }
        if (label) {
          const labels = await display.editLabels(tx, workspaceId, id, editor.id, label);
          return { ...lead, labels };
        }
        try {
          const contact = await repository.updateInboxProfileInTransaction(tx, workspaceId, id, profile, editor.id);
          if (!contact) throw new RequestError(404, 'Lead indisponível para este acesso.');
          await canonicalEmails.stamp(tx,workspaceId,contact);
          return { ...lead, name: contact.name, email: contact.email };
        } catch (error) {
          if (error instanceof InvalidContactIdentifier) throw new RequestError(400, error.message);
          throw error;
        }
      }).finally(() => {
        if (assignmentChanged) {
          pendingLeadAssignments -= 1;
          leadAccessVersion += 1;
          rotateArchiveMailEpoch();
        }
      });
    },
  };
}
