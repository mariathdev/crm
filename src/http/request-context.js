import { RequestError, readJson, requiredText, uploadedAttachment, attachmentMessageBody } from './utils.js';
import { requireLeadAccess } from '../auth/scope.js';
import { canAccessLead, hasPermission } from '../auth/permissions.js';
import { enforceRoutePermissions } from '../auth/route-permissions.js';

// Funções da requisição autenticada: reavaliam sessão, conta ativa e acesso ao contato a cada uso.
export function createRequestContext({ request, path, method, params, user, authority, runtime, auth, objectLead }) {
  const { crm, deliveryFor } = runtime;
  const currentMember=async(input=request,tx)=>{
    if(!authority.active)throw new RequestError(401,'A sessão ou conta ativa foi alterada.');
    const member=await auth.requireWorkspace(input,user.workspaceId,tx);
    if(!authority.active)throw new RequestError(401,'A sessão ou conta ativa foi alterada.');
    if(member.id!==user.id||member.permissionRevision!==user.permissionRevision){
      const error=new RequestError(403,'Seu acesso foi alterado. Atualize o painel e confira a operação.');
      error.code='permission_denied';
      throw error;
    }
    return member;
  };
  const requireCurrentLead = async (id, tx) => {
    if (tx && runtime.readLeadAuthority) {
      return requireLeadAccess(await currentMember(request, tx), await runtime.readLeadAuthority(id, tx));
    }
    const version = runtime.leadAccessVersion?.();
    const lead = runtime.readLeadAuthority ? await runtime.readLeadAuthority(id) : crm.get(id);
    const member = await currentMember();
    runtime.assertLeadAccessVersion?.(version);
    return requireLeadAccess(member, lead);
  };
  const readWorkspaceJson=async(input,limit)=>{
    const payload=await readJson(input,limit);
    if(objectLead)await requireCurrentLead(Number(objectLead[1]));
    else await currentMember(input);
    return payload;
  };
  const requireCapability=capability=>{if(!hasPermission(user,capability))throw new RequestError(403,'Esta ação não está liberada para o seu usuário.');};
  const requirePipelineEditor=async tx=>{
    const member=await currentMember(request,tx);
    enforceRoutePermissions({user:member,path,method,params});
    return member;
  };
  const acceptDurableSend = async (data, lead, dueAt) => {
    if (data.channelId !== undefined && typeof data.channelId !== 'string') throw new RequestError(400, 'Informe um canal válido para o envio.');
    if ((data.upload && !runtime.durableMedia) || data.quickId !== undefined || (data.usedDraft === true && (dueAt || data.upload))) {
      throw new RequestError(409, 'O tipo de envio está indisponível neste ensaio.');
    }
    const commandId = request.headers['idempotency-key'];
    if (typeof commandId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(commandId)) {
      throw new RequestError(400, 'Informe uma chave de idempotência válida para o envio.');
    }
    if (data.upload && (typeof data.upload !== 'object' || Array.isArray(data.upload))) throw new RequestError(400, 'Informe um anexo válido.');
    const member = await currentMember();
    const assertCurrent = tx => requireCurrentLead(lead.id, tx);
    await assertCurrent();
    let upload;
    try {
      if (data.upload) upload = await uploadedAttachment(data.upload, { deferAudio: true });
      const body = upload ? attachmentMessageBody(data.body ?? '', upload) : requiredText(data.body, 4000);
      if (!body.isWellFormed()) throw new RequestError(400, 'Informe um texto válido para o envio.');
      await assertCurrent();
      const result = await runtime.durableManualSend({ commandId, actorId: member.id, leadId: String(crm.canonicalId(lead)),
        channelId: data.channelId, body, upload, dueAt, assertCurrent, usedDraft: data.usedDraft === true,
        async resolveDelivery() {
          const current = await assertCurrent();
          if (runtime.resolveDurableDelivery) return runtime.resolveDurableDelivery(current, { channelId: data.channelId, attachment: Boolean(upload) },
            async (tx, candidate) => canAccessLead(await currentMember(request, tx), candidate));
          return deliveryFor(current, { channelId: data.channelId });
        } });
      await assertCurrent();
      return result;
    } catch (error) {
      await assertCurrent();
      if (error.code === 'SEND_COMMAND_CONFLICT') throw new RequestError(409, 'A chave já pertence a outro envio.');
      if (error.code === 'SEND_NOT_AUTHORIZED') throw new RequestError(403, 'O envio perdeu a autorização.');
      if (error.code === 'SEND_SCHEDULE_TIME') throw new RequestError(400, 'Escolha uma data e hora futuras.');
      if (error.code === 'SEND_SCHEDULE_LIMIT') throw new RequestError(409, 'Esta conversa já tem 50 agendamentos pendentes.');
      throw error;
    } finally { upload?.bytes.fill(0); }
  };
  return { currentMember, requireCurrentLead, readWorkspaceJson, requireCapability, requirePipelineEditor, acceptDurableSend };
}
