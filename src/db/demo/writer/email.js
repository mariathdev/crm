import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../../http/utils.js';
import { canAccessLead, hasPermission } from '../../../auth/permissions.js';
import { canReadMailbox } from '../../../workspace/service-access.js';
import { postgresRecordId, withWorkspaceTransaction } from '../../core/postgres.js';
import { canonicalEmail } from '../../inbox/canonical-email.js';
import { pageEmailHistory } from '../../email/messages.js';
import { syntheticEmailMailbox, validateEmailOutbound } from '../../email/outbound.js';
import { validationImapAccountId } from '../../email/imap-validation-profile.js';

function archivedParticipants(message) {
  return message.direction==='in' ? message.from : message.to;
}
function archivedCounterparties(message) {
  const addresses = new Set(archivedParticipants(message).map(({address})=>canonicalEmail(address)).filter(Boolean));
  addresses.delete(canonicalEmail(message.archiveMailboxEmail));
  return addresses;
}

// E-mail arquivado do ensaio de escrita: leitura, vínculos com leads, anexos, histórico e sincronização IMAP.
export function createWriterEmail({ writerPool, reportPool, workspaceId, auth, authority, repository, canonicalEmails, tasks, publishUpdate, imapHistory, imapValidation, emailDirectory, provisionedOutbound, outboundRelay, outboundEmail, inboundEmail, dispatchOutbound, archivedEmail, archivedEmailAttachments, canReadArchivedLead, authorizeOutbound, leadEmail, loadLeadInTransaction, currentCatalog, createInboxContact }) {
  let archiveMailVersion = 0, pendingArchiveLinks = 0;
  let imapSyncBusy = false;
  let outboundReconciledAt = 0;
  let archiveMailEpoch = randomUUID();
  async function imapMailbox(tx) {
    const saved = await imapHistory.readMailbox(tx, workspaceId, validationImapAccountId);
    const configured = imapValidation?.workspaceId === workspaceId ? imapValidation.mailbox : null;
    const mailbox = saved ?? configured;
    if (!mailbox || await emailDirectory.hasMailboxId(tx, workspaceId, validationImapAccountId)) return null;
    const active = isDeepStrictEqual(mailbox, configured);
    return { ...mailbox, active, verified: active, syncEnabled: active, busy: active && imapSyncBusy,
      ...(saved && active && provisionedOutbound?.workspaceId===workspaceId && {syntheticOutbound:true}) };
  }
  async function requireImapSync(tx, requireViewer) {
    const member = await requireViewer(tx);
    const mailbox = await imapMailbox(tx);
    if (!mailbox?.active || !canReadMailbox(member, mailbox)
      || (member.id !== mailbox.ownerUserId && !await auth.workspaceUser(workspaceId, mailbox.ownerUserId, tx))) {
      throw new RequestError(404, 'A caixa não está disponível para este acesso.');
    }
    return member;
  }
  function readEmailArchive(tx, member, query, messageBatchId, additionalMessages) {
    return archivedEmail.readInTransaction(tx, workspaceId, member, query, canReadArchivedLead(tx, member), { messageBatchId,
      operational: true, additionalMessages,
      loadAttachments: (parent, id) => archivedEmailAttachments.listInTransaction(tx, workspaceId, parent, id) });
  }
  function mutateArchivedEmail(requireEditor, operation) {
    let linkChanged = false;
    return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
      const member=await requireEditor(tx);
      const result=await operation(tx,member,canReadArchivedLead(tx,member));
      if (result.changed) { linkChanged=true;pendingArchiveLinks+=1; }
      return result;
    }).finally(()=>{
      if(linkChanged){
        pendingArchiveLinks-=1;
        archiveMailVersion+=1;
        archiveMailEpoch=randomUUID();
      }
    });
  }
  async function emailForAssociation(tx, member, id, canReadLead) {
    const {message} = await archivedEmail.readInTransaction(tx,workspaceId,member,{id},canReadLead,
      {operational:true,includeLinkCoordinates:true}) ?? {};
    if(!message)throw new RequestError(404,'E-mail indisponível para este acesso.');
    return message;
  }
  const archiveMailEvent = () => `event: archived-email\ndata: ${archiveMailEpoch}\n\n`;
  const rotateArchiveMailEpoch = () => { archiveMailEpoch = randomUUID(); };

  return {
    archiveMailEvent, rotateArchiveMailEpoch, imapMailbox,
    listEmailDirectory(accountId, requireViewer) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireViewer(tx);
        const validationId = syntheticEmailMailbox.id;
        const validation = (!accountId || accountId === validationId)
          && (outboundRelay || await outboundEmail.hasHistory(tx, workspaceId, validationId))
          && !await emailDirectory.hasMailboxId(tx, workspaceId, validationId);
        const accounts = await emailDirectory.listInTransaction(tx, workspaceId, member,
          { accountId, includeArchived: true });
        if (validation) accounts.push({ ...syntheticEmailMailbox, active: Boolean(outboundRelay), verified: Boolean(outboundRelay),
          syncEnabled: false, busy: false });
        if (!accountId || accountId === validationImapAccountId) {
          const imap = await imapMailbox(tx);
          if (canReadMailbox(member, imap)) accounts.push(imap);
        }
        return accounts;
      });
    },
    ...tasks,
    readArchivedEmail(query, requireViewer) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await requireViewer(tx);
        const accountId = syntheticEmailMailbox.id;
        const hasValidation = (!query.accountId || query.accountId === accountId)
          && (outboundRelay || await outboundEmail.hasHistory(tx, workspaceId, accountId))
          && !await emailDirectory.hasMailboxId(tx, workspaceId, accountId);
        const canReadLead = canReadArchivedLead(tx, member);
        if (query.accountId === validationImapAccountId || (query.id && !query.accountId)) {
          const imap = await imapMailbox(tx);
          if (query.direction && !['in','out'].includes(query.direction)) throw new RequestError(400, 'O filtro de e-mail é inválido.');
          if (canReadMailbox(member, imap)) {
            let leadId = null;
            if (query.leadId !== undefined) {
              try { leadId = postgresRecordId(query.leadId); }
              catch { throw new RequestError(400, 'O filtro de contato é inválido.'); }
              if (!await canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível.');
            }
            const unmatched=[true,'1','true'].includes(query.unmatched);
            if (query.id && query.direction!=='out') {
              const message=await imapHistory.detail(tx,workspaceId,imap,member,query.id,canReadLead);
              if(message && (leadId===null || String(message.leadId)===leadId) && (!unmatched || message.leadId===null)){
                const address=message.from?.length===1 ? canonicalEmail(message.from[0].address) : null;
                const reply=address && message.leadId && imap.syntheticOutbound && await authorizeOutbound(tx,member,{
                  accountId:imap.id,leadId:message.leadId,to:address,inReplyTo:message.id
                });
                return {message:{...message,...(reply && !reply.lead.optedOut && {canReply:true})}};
              }
            }
            const sent=query.direction==='in' || unmatched ? null : await outboundEmail.read(tx,workspaceId,
              {...query,accountId:imap.id,leadId},canReadLead);
            if(query.id && sent)return {message:sent};
            if(query.accountId===validationImapAccountId){
              if(query.id)return null;
              if(query.direction==='out')return {...pageEmailHistory(sent||[],query.page,query.limit),
                syntheticOutbound:Boolean(imap.syntheticOutbound)};
              if(!sent?.length)return imapHistory.page(tx,workspaceId,imap,member,query,canReadLead);
              const {messages}=await imapHistory.page(tx,workspaceId,imap,member,query,canReadLead,{complete:true});
              return {...pageEmailHistory(messages.concat(sent),query.page,query.limit),
                syntheticOutbound:Boolean(imap.syntheticOutbound)};
            }
          } else if (query.accountId === validationImapAccountId && imap) {
            return null;
          }
        }
        const eligible = hasValidation && ![true, '1', 'true'].includes(query.unmatched) && (!query.direction || query.direction === 'out');
        if (query.accountId === accountId && hasValidation) {
          if (query.direction && !['in','out'].includes(query.direction)) throw new RequestError(400, 'O filtro de e-mail é inválido.');
          const leadId = query.leadId === undefined ? null : Number(query.leadId);
          if (leadId !== null && (!Number.isSafeInteger(leadId) || leadId < 1)) throw new RequestError(400, 'Informe um contato válido.');
          if (leadId !== null && !await canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível para este acesso.');
          const attempt = eligible && await outboundEmail.read(tx, workspaceId, { ...query, accountId, leadId },
            canReadLead);
          return query.id ? (attempt ? { message: attempt } : null) : { ...pageEmailHistory(attempt || [], query.page, query.limit),
            syntheticOutbound: Boolean(outboundRelay) };
        }
        if (query.id && !query.accountId && eligible && query.leadId === undefined) {
          const attempt = await outboundEmail.read(tx, workspaceId, { ...query, accountId }, canReadLead);
          if (attempt) return { message: attempt };
        }
        const imap=!query.accountId ? await imapMailbox(tx) : null;
        const visibleImap=canReadMailbox(member,imap);
        const extra=!query.accountId ? async ({selectedLead,includeLinked,direction})=>{
          const combined=eligible && includeLinked && direction!=='in'
            ? await outboundEmail.read(tx,workspaceId,{...query,accountId,leadId:selectedLead},canReadLead) : [];
          if(visibleImap && direction!=='out'){
            const inbound=await imapHistory.page(tx,workspaceId,imap,member,query,canReadLead,{complete:true});
            combined.push(...inbound.messages);
          }
          if(visibleImap && includeLinked && direction!=='in' && ![true,'1','true'].includes(query.unmatched)){
            const sent=await outboundEmail.read(tx,workspaceId,{...query,accountId:imap.id,leadId:selectedLead},canReadLead);
            combined.push(...sent);
          }
          return combined;
        } : undefined;
        const result=await readEmailArchive(tx,member,query,null,extra);
        const canSend=outboundRelay && hasValidation || !query.accountId && visibleImap && imap.syntheticOutbound;
        return result && {...result,...(canSend && {syntheticOutbound:true})};
      });
    },
    ...(imapValidation?.workspaceId === workspaceId && {
      imapEmailAccountId: validationImapAccountId,
      async syncImapEmail(requireViewer) {
        const member = await withWorkspaceTransaction(writerPool, workspaceId, tx => requireImapSync(tx, requireViewer));
        if (imapSyncBusy) throw new RequestError(409, 'A sincronização desta caixa está em andamento.');
        imapSyncBusy = true;
        let result;
        try {
          result = await imapValidation.sampler.sync(inboundEmail, workspaceId, validationImapAccountId, {
            authorize: async tx => {
              const current = await requireImapSync(tx, requireViewer);
              if (current.id !== member.id) throw new RequestError(403, 'O acesso mudou durante a sincronização.');
              await imapHistory.bindMailbox(tx, workspaceId, imapValidation.mailbox);
            },
            project: (tx, uidValidity, message) => imapHistory.project(tx, workspaceId, validationImapAccountId, uidValidity, message)
          });
        } catch (error) {
          if (error.code === 'IMAP_VALIDATION_FAILED') throw new RequestError(502, 'O servidor IMAP não confirmou um lote completo.');
          throw error;
        } finally { imapSyncBusy = false; }
        if (result.status === 'stale') throw new RequestError(409, 'A caixa mudou durante a sincronização. Tente novamente.');
        if (result.status === 'committed') {
          archiveMailVersion += 1;
          archiveMailEpoch = randomUUID();
          publishUpdate();
        }
        return { imported: result.imported, remainingBackfill: result.remainingBackfill ? 1 : 0 };
      }
    }),
    ...(dispatchOutbound && {
      async sendOutboundEmail(input, commandId, requireSender) {
        const command = validateEmailOutbound(input, commandId);
        return outboundEmail.enqueue(workspaceId, command, async tx => {
          const member = await requireSender(tx);
          const authorized = await authorizeOutbound(tx, member, command);
          if (!authorized) throw new RequestError(404, 'Caixa ou destinatário indisponível para este acesso.');
          if (authorized.lead.optedOut) throw new RequestError(409, 'O contato não autoriza o envio de mensagens.');
          return {actorId:member.id,fromAddress:authorized.fromAddress,mailboxRevision:authorized.mailboxRevision,
            replyMessageId:authorized.replyMessageId};
        });
      },
      async tickOutbound() {
        let reconciled = false;
        if (Date.now() - outboundReconciledAt > 60_000) {
          const recovery = await outboundEmail.reconcile(workspaceId, { startup: false });
          outboundReconciledAt = Date.now();
          reconciled = Boolean(recovery.rowCount);
        }
        const changed = await outboundEmail.dispatch(workspaceId, async (tx, pending) => {
          const member=await auth.workspaceUser(workspaceId,pending.actorId,tx);
          const authorized=await authorizeOutbound(tx,member,pending);
          return Boolean(authorized && !authorized.lead.optedOut && authorized.fromAddress===pending.fromAddress &&
            authorized.mailboxRevision===pending.mailboxRevision && authorized.replyMessageId===pending.replyMessageId);
        });
        if (changed || reconciled) {
          archiveMailEpoch = randomUUID();
          publishUpdate();
        }
      }
    }),
    archiveMailVersion: () => archiveMailVersion,
    assertArchiveMailVersion(version) {
      if (pendingArchiveLinks || archiveMailVersion !== version) throw new RequestError(409, 'O histórico de e-mails mudou. Atualize a caixa.');
    },
    linkArchivedEmail({ id, leadId }, requireEditor) {
      return mutateArchivedEmail(requireEditor,async (tx,member,canReadLead)=>{
        if (!await canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível para este acesso.');
        const loadAddress = async () => leadEmail(await repository.readContactInTransaction(tx, workspaceId, leadId, { maximumBytes:65536 }));
        const imap = await imapMailbox(tx);
        if (canReadMailbox(member, imap)) {
          const linked = await imapHistory.bindLead(tx, workspaceId, imap, member, id, leadId, loadAddress, canReadLead);
          if (linked !== null) return { message:{ id, leadId }, changed:linked };
        }
        const message=await emailForAssociation(tx,member,id,canReadLead);
        if (message.leadId === leadId) return { message: { id, leadId }, changed: false };
        if (message.leadId !== null || !message.archiveBatchId) throw new RequestError(409, 'O e-mail já tem vínculo. Atualize o histórico.');
        if (!archivedCounterparties(message).has(await loadAddress())) {
          throw new RequestError(409, 'O endereço do contato precisa coincidir com o remetente ou destinatário do e-mail.');
        }
        await archivedEmail.linkInTransaction(tx, workspaceId, member, { batchId:message.archiveBatchId, contactId:String(leadId) });
        return { message: { id, leadId }, changed: true };
      });
    },
    createLeadFromArchivedEmail({id,name,email,pipelineId},requireCreator) {
      return mutateArchivedEmail(requireCreator,async (tx,member,canReadLead)=>{
        if(!canAccessLead(member,{assigned_user_id:member.id}))throw new RequestError(403,'Seu acesso não permite abrir o novo contato.');
        const imap=await imapMailbox(tx);
        const native=canReadMailbox(member,imap)
          ? await imapHistory.detail(tx,workspaceId,imap,member,id,canReadLead,{association:true}) : null;
        const message=native??await emailForAssociation(tx,member,id,canReadLead);
        if(!native&&!message.archiveBatchId)throw new RequestError(409,'Concilie a mensagem antes de criar um contato.');
        const counterparties=archivedCounterparties(message);
        const address=email===undefined&&counterparties.size===1 ? counterparties.values().next().value : canonicalEmail(email);
        if(!address||!counterparties.has(address))throw new RequestError(400,'Informe o endereço da contraparte desta mensagem.');
        const locate=async leadId=>{
          if(!await canReadLead(leadId))throw new RequestError(404,'Contato indisponível para este acesso.');
          return loadLeadInTransaction(tx,leadId,{commercial:true,includeDisplay:false});
        };
        let lead;
        let created=false;
        if(message.leadId!==null){
          lead=await locate(message.leadId);
          if(!lead||(message.archiveCreationAddress??leadEmail(lead))!==address){
            throw new RequestError(409,'O e-mail já está vinculado a outro endereço.');
          }
        } else {
          const {effective,originOnly,restricted}=await canonicalEmails.find(tx,workspaceId,address,canReadLead);
          if(restricted)throw new RequestError(404,'Contato indisponível para este acesso.');
          if(effective.length>1){
            throw new RequestError(409,'Há mais de um lead com este e-mail. Escolha um contato em Vincular lead.');
          }
          if(originOnly){
            throw new RequestError(409,'Concilie o endereço do contato antes de vincular o e-mail.');
          }
          if(effective.length){
            lead=await locate(effective[0]);
            if(!hasPermission(member,'email.manage')&&!hasPermission(member,'leads.edit')){
              throw new RequestError(403,'Seu acesso não permite vincular o e-mail a um contato existente.');
            }
            if(leadEmail(lead)!==address)throw new RequestError(409,'Confira o endereço atual do contato em Vincular lead.');
          } else {
            const fallback=currentCatalog()?.pipelines.find(item=>item.isDefault&&item.active)?.id;
            if(pipelineId&&pipelineId!==fallback)throw new RequestError(409,'Escolha o funil padrão para criar o contato arquivado.');
            const leadId=await createInboxContact(tx,member,{channel:'email',address,email:address,name},'postgres:email',new Date(),
              {emailAccountId:message.accountId,route:false,
                ...(native?{emailImapOriginId:id}:{emailOriginBatchId:message.archiveBatchId})});
            lead=await loadLeadInTransaction(tx,leadId,{commercial:true,includeDisplay:false});
            created=true;
          }
          if(!lead)throw new RequestError(404,'Contato indisponível para este acesso.');
          if(native){
            const linked=await imapHistory.bindLead(tx,workspaceId,imap,member,id,lead.id,async()=>address,canReadLead,{createdContact:created});
            if(!linked)throw new RequestError(409,'O vínculo da mensagem mudou. Atualize a caixa.');
          }else{
            await archivedEmail.linkInTransaction(tx,workspaceId,member,{batchId:message.archiveBatchId,contactId:String(lead.id),
              creationAddress:address,createdContact:created});
          }
        }
        const {id:leadId,name:leadName,email:contactEmail,channel,pipeline_id,stage}=lead;
        return {changed:message.leadId===null,created,
          lead:{id:leadId,name:leadName,email:contactEmail,channel,pipeline_id,stage},message:{id,leadId}};
      });
    },
    async readArchivedEmailAttachment(id, requireViewer) {
      let file;
      try {
        return await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
          const member = await requireViewer(tx);
          file = await archivedEmailAttachments.downloadInTransaction(tx, workspaceId, id, async (batchId, messageId) =>
            (await readEmailArchive(tx, member, { id: messageId }, batchId))?.message);
          if (!file) {
            const imap = await imapMailbox(tx);
            if (canReadMailbox(member, imap)) {
              file = await imapHistory.attachment(tx, workspaceId, imap, member, id, canReadArchivedLead(tx, member));
            }
          }
          return file;
        });
      } catch (error) {
        file?.bytes.fill(0);
        throw error;
      }
    },
    readContactHistoryPage(id, before, maximumBytes, checkAccess) {
      return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await checkAccess(tx);
        const lead = await loadLeadInTransaction(tx, id, { forExport: true, canRead: value => canAccessLead(member, value), maximumBytes });
        if (lead?.channel !== 'whatsapp' || !hasPermission(member, 'inbox.view')) {
          throw new RequestError(404, 'Contato indisponível para este acesso.');
        }
        return repository.boundedHistoryPageInTransaction(tx, workspaceId, id, before, maximumBytes);
      });
    },
    async readContactEmailHistory(ids, maximumBytes, checkAccess, leadId) {
      const member = await checkAccess();
      const allowed = new Set(ids.map(String));
      const emails = await withWorkspaceTransaction(reportPool, workspaceId, async tx => {
        const canRead = canReadArchivedLead(tx, member);
        const canReadSelection = id => allowed.has(String(id)) && canRead(id);
        const query = leadId === undefined ? {} : { leadId };
        const { messages } = await archivedEmail.readInTransaction(tx, workspaceId, member, query, canReadSelection, {
          operational: true, exportMaximumBytes: maximumBytes,
          loadAttachments: (parent, messageId) => archivedEmailAttachments.listInTransaction(tx, workspaceId, parent, messageId)
        });
        if (leadId === undefined) return messages;

        const mailbox = await imapMailbox(tx);
        if (!canReadMailbox(member, mailbox)) return messages;
        const { messages: summaries } = await imapHistory.page(tx, workspaceId, mailbox, member,
          query, canReadSelection, { complete: true });
        let usedBytes = messages.reduce((size, message) => size + Buffer.byteLength(JSON.stringify(message)), 0);
        const append = message => {
          usedBytes += Buffer.byteLength(JSON.stringify(message));
          if (usedBytes > maximumBytes) throw new RequestError(422, 'O histórico excede o limite de tamanho desta operação.');
          messages.push(message);
        };
        for (const [index, { id }] of summaries.entries()) {
          if (index % 16 === 0) await checkAccess();
          const message = await imapHistory.detail(tx, workspaceId, mailbox, member, id, canReadSelection);
          if (!message) throw new RequestError(409, 'O histórico mudou durante a exportação.');
          append(message);
        }
        const sent = await outboundEmail.read(tx, workspaceId, { accountId: mailbox.id, leadId }, canReadSelection,
          { exportMaximumBytes: Math.max(0, maximumBytes - usedBytes), checkAccess });
        for (const message of sent) append(message);
        return messages;
      }, { readOnlySnapshot: true });
      await checkAccess();
      return emails;
    },
    async *exportableContacts({ leadId, checkAccess, remainingBytes }) {
      const readExportable = id => withWorkspaceTransaction(writerPool, workspaceId, async tx => {
        const member = await checkAccess(tx);
        const lead = await loadLeadInTransaction(tx, id, { forExport: true, maximumBytes: remainingBytes(),
          canRead: value => canAccessLead(member, value) });
        return lead && ['email', 'whatsapp'].includes(lead.channel) ? lead : null;
      });
      if (leadId !== undefined) {
        const lead = await readExportable(leadId);
        if (!lead) throw new RequestError(404, 'Contato indisponível para esta exportação.');
        yield lead;
        return;
      }
      let after = '0';
      for (;;) {
        const ids = await withWorkspaceTransaction(writerPool, workspaceId, async tx => {
          await checkAccess(tx);
          return authority.listIdsInTransaction(tx, workspaceId, after);
        });
        if (!ids.length) break;
        for (const id of ids) {
          const lead = await readExportable(id);
          if (lead) yield lead;
        }
        after = ids.at(-1);
      }
    },
  };
}
