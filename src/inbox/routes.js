import { RequestError, json, sendAttachment, messageLimit, requiredText, uploadedAttachment, attachmentMessageBody } from '../http/utils.js';
import { enforceRoutePermissions } from '../auth/route-permissions.js';
import { hasPermission, canAccessLead } from '../auth/permissions.js';
import { createHash } from 'node:crypto';
import { convertVoiceNote } from '../audio.js';
import { canReadAttachment } from '../auth/scope.js';

// Respostas rápidas e arquivos de mídia da conversa. Devolve true quando a rota respondeu.
export async function handleInboxRoutes({ path, runtime, method, params, currentMember, request, response, readWorkspaceJson, crm, messagePayload, demoWriter, user }) {
    const archivedReplyPath = /^\/api\/quick-replies(?:\/([1-9]\d{0,18})\/attachment)?$/.exec(path);
    if (runtime.readSavedReplyArchive && method === 'GET' && archivedReplyPath) {
      const version = runtime.savedReplyVersion();
      const id = archivedReplyPath[1] ?? null, after = params.get('after') ?? '0';
      const maximum = 9223372036854775807n;
      if (!/^(?:0|[1-9]\d{0,18})$/.test(after) || BigInt(after) > maximum || (id && BigInt(id) > maximum)) {
        throw new RequestError(400, 'Informe uma posição válida da biblioteca.');
      }
      const result = await runtime.readSavedReplyArchive({ after, id }, async tx => {
        const member = await currentMember(request, tx);
        enforceRoutePermissions({ user:member,path,method,params });
      });
      if (!id) {
        const member = await currentMember();
        if (version !== runtime.savedReplyVersion()) throw new RequestError(409, 'A biblioteca mudou. Atualize a lista.');
        json(response, 200, { ...result, archiveOnly:true, writable:hasPermission(member,'quickReplies.manage') }); return true;
      }
      if (!result) throw new RequestError(404, 'Anexo indisponível para este acesso.');
      const clear = () => result.bytes.fill(0);
      try {
        await currentMember();
        if (version !== runtime.savedReplyVersion()) throw new RequestError(409, 'A biblioteca mudou. Atualize a lista.');
        if (response.destroyed || response.writableEnded) { clear(); return true; }
        response.once('finish', clear);
        response.once('close', clear);
        sendAttachment(response, { ...result, kind:'document' }); return true;
      } catch (error) { clear(); throw error; }
    }
    const nativeRetirement = /^\/api\/quick-replies\/([1-9]\d{0,18})$/.exec(path);
    if (runtime.mutateSavedReply && (path==='/api/quick-replies' && method==='POST' || nativeRetirement && method==='DELETE')) {
      const id = nativeRetirement?.[1], commandId=request.headers['idempotency-key'];
      if (id && BigInt(id)>9223372036854775807n) throw new RequestError(400,'Informe uma mensagem salva válida.');
      if (typeof commandId!=='string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(commandId)) {
        throw new RequestError(400,'Informe uma chave de idempotência válida para a biblioteca.');
      }
      const authorize = async tx => {
        const member=await currentMember(request,tx);
        enforceRoutePermissions({user:member,path,method,params});
        return member;
      };
      if (id) {
        const result=await runtime.mutateSavedReply({id,commandId},authorize);
        await currentMember();
        json(response,200,result); return true;
      }
      const data=await readWorkspaceJson(request,messageLimit);
      if (Object.keys(data).some(field=>!['title','body','upload','audio'].includes(field)) || (data.upload && data.audio!==undefined)) {
        throw new RequestError(400,'Confira o formato da mensagem salva.');
      }
      const title=requiredText(data.title,64);
      if (data.body!==undefined && (typeof data.body!=='string'||data.body.length>16_000)) throw new RequestError(400,'Confira o texto da mensagem.');
      if (data.upload!==undefined && (!data.upload || typeof data.upload!=='object' || Array.isArray(data.upload)
        || Object.keys(data.upload).some(field=>!['name','mime','mode','data'].includes(field))
        || typeof data.upload.name!=='string'||data.upload.name.length>240
        || (data.upload.mime!==undefined&&(typeof data.upload.mime!=='string'||data.upload.mime.length>120))
        || !['audio','media','document'].includes(data.upload.mode)||typeof data.upload.data!=='string')) {
        throw new RequestError(400,'Confira o anexo.');
      }
      if (data.audio!==undefined && typeof data.audio!=='string') throw new RequestError(400,'Confira o áudio.');
      const upload=data.upload;
      const descriptor=upload?[upload.name,upload.mime,upload.mode]:null;
      const requestFingerprint=createHash('sha256').update(JSON.stringify([title,data.body??null,descriptor,data.audio!==undefined]))
        .update('\0').update(upload?.data??data.audio??'').digest('hex');
      const version=runtime.savedReplyVersion();
      const replay=await runtime.savedReplyReceipt(commandId,requestFingerprint,authorize);
      if (replay) {
        await currentMember();
        if (version!==runtime.savedReplyVersion()) throw new RequestError(409,'A biblioteca mudou. Repita a operação.');
        json(response,201,replay); return true;
      }
      let media;
      try {
        if (data.upload) {
          media=await uploadedAttachment(upload);
        } else if (data.audio!==undefined) {
          media=await uploadedAttachment({name:'Gravação.ogg',mode:'audio',data:data.audio});
        }
        const body=media?attachmentMessageBody(data.body??'',media):requiredText(data.body,4000);
        const result=await runtime.mutateSavedReply({commandId,input:{title,body},requestFingerprint,media},authorize);
        await currentMember();
        json(response,201,result); return true;
      } finally { media?.bytes.fill(0); }
    }
    if (path === '/api/quick-replies') {
      if (method === 'GET') { json(response, 200, crm.quickReplies()); return true; }
      if (method === 'POST') {
        const data = await readWorkspaceJson(request, messageLimit);
        const title = requiredText(data.title, 64);
        if (data.upload || data.quickId !== undefined) {
          const payload = await messagePayload(data);
          json(response, 201, crm.addQuickReply(title, payload.body, payload.audio_id)); return true;
        }
        if (data.audio === undefined) { json(response, 201, crm.addQuickReply(title, requiredText(data.body, 4000))); return true; }
        if (typeof data.audio !== 'string' || data.audio.length > 11184812 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data.audio)) {
          throw new RequestError(400, 'Selecione um áudio de até 8 MB.');
        }
        const input = Buffer.from(data.audio, 'base64');
        if (input.length > 8 * 1024 * 1024) throw new RequestError(400, 'Selecione um áudio de até 8 MB.');
        const audio = await convertVoiceNote(input).catch(error => { throw new RequestError(422, error.message); });
        json(response, 201, crm.addQuickReply(title, '[Áudio] ' + title, audio)); return true;
      }
    }
    const quickMatch = path.match(/^\/api\/quick-replies\/(\d+)$/);
    if (method === 'DELETE' && quickMatch) {
      crm.deleteQuickReply(Number(quickMatch[1]));
      json(response, 200, { deleted: true }); return true;
    }
    const mediaMatch = path.match(/^\/api\/(audio|media)\/(\d+)$/);
    if (method === 'GET' && mediaMatch) {
      const mediaId=Number(mediaMatch[2]);
      const canReadMedia = member => demoWriter ? hasPermission(member,'inbox.view') : canReadAttachment(member,crm,mediaId);
      if(!canReadMedia(user))throw new RequestError(404,'Anexo indisponível.');
      const media = await crm.attachment(mediaId, {canReadLead:async(id, authorityLead)=>{
        const member=await currentMember();
        return canReadMedia(member)&&(!runtime.loadLead || authorityLead?.channel!=='email')
          &&canAccessLead(member,runtime.loadLead ? authorityLead : crm.get(id));
      }});
      let allowed=false;
      try {
        if (media && (mediaMatch[1] !== 'audio' || media.kind === 'audio')) {
          const leadAccessVersion = runtime.leadAccessVersion?.();
          const lead = media.authorizedLeadId === undefined ? null : runtime.loadLead
            ? await runtime.loadLead(media.authorizedLeadId, { commercial: false }) : crm.get(media.authorizedLeadId);
          const member=await currentMember();
          runtime.assertLeadAccessVersion?.(leadAccessVersion);
          allowed=canReadMedia(member) && (!runtime.loadLead || lead?.channel!=='email') &&
            (media.authorizedLeadId===undefined||canAccessLead(member,lead));
        }
        if(!allowed)throw new RequestError(404,'Anexo indisponível.');
      } finally { if(!allowed&&media?.authorizedLeadId!==undefined)media.bytes.fill(0); }
      sendAttachment(response, media, request.headers.range); return true;
    }
  return false;
}
