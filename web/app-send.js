import { api } from './app-support.js';
import { state } from './app-state.js';
import { reply, sendCommands } from './app-dom.js';
import { setAttachmentDraft } from './app-attachments.js';

// Envio e composição: comandos idempotentes, lote de anexos e limpeza do rascunho.
export function sendCommand(type, content, attachment, usedDraft) {
  const user = window.crmAccess?.user() ?? window.crmSessionUser?.();
  const signature = JSON.stringify([user?.workspaceId, user?.id, ...content]);
  const previous = sendCommands.get(type);
  if (previous?.signature === signature && previous.attachment === attachment) return previous;
  const key = crypto.randomUUID?.();
  const command = { signature, attachment, key, usedDraft };
  if (key) sendCommands.set(type, command);
  return command;
}

export async function postSend(type, path, data, content, attachment) {
  const { key, usedDraft } = sendCommand(type, content, attachment, data.usedDraft);
  const payload = usedDraft === undefined ? data : { ...data, usedDraft };
  let result;
  try {
    result = await api(path, 'POST', payload, key ? { 'Idempotency-Key': key } : {});
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) {
      throw new Error('A operação ficou sem confirmação. Confira a conexão e o histórico antes de tentar novamente.', { cause: error });
    }
    throw error;
  }
  if (sendCommands.get(type)?.key === key) sendCommands.delete(type);
  return result;
}

export function resetChatCommands() {
  for(const type of sendCommands.keys()) if(type!=='demo-inbound')sendCommands.delete(type);
}

export function buildSendBatch() {
  if (!state.selectedAttachments.length) return [composerPayload()].filter(Boolean);
  const captionIndex = state.selectedAttachments.findIndex(item => item.attachment.kind !== 'audio');
  return state.selectedAttachments.map((attachment, index) =>
    composerPayload(index === captionIndex ? reply.value.trim() : '', attachment));
}

export function composerPayload(body = reply.value.trim(), attachment = state.selectedAttachments[0]) {
  if (!attachment) return body ? { body } : null;
  return { body: attachment.attachment.kind === 'audio' ? '' : body, attachment };
}

export function clearComposer(payload) {
  if (payload.attachment) setAttachmentDraft(state.selectedAttachments.filter(item => item !== payload.attachment));
  if (payload.body && reply.value.trim() === payload.body) reply.value = '';
}
