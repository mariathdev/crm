import { byId } from './app-support.js';
import { state } from './app-state.js';
import { reply } from './app-dom.js';

export function replyChannel() {
  return state.whatsappChannels.find(item => item.id === state.selectedReplyChannel);
}

export function acceptsReplyMedia() {
  return state.currentLead?.channel !== 'whatsapp' || !replyChannel()?.validation;
}

export function updateSend() {
  const button = byId('send');
  const recordingNow = state.chatRecorder?.state === 'recording';
  const acceptsMedia = acceptsReplyMedia();
  const incompatibleAttachment = !acceptsMedia && state.selectedAttachments.length > 0;
  byId('reply-form').hidden=state.currentLead?.channel==='email';
  byId('history').hidden=state.currentLead?.channel==='email';
  byId('handoff').hidden=state.currentLead?.channel==='email';
  byId('open-schedules').hidden=state.currentLead?.channel==='email';
  byId('save-composer').disabled = state.sending || recordingNow || state.selectedAttachments.length > 1;
  byId('open-schedules').disabled = state.sending || recordingNow || Boolean(state.currentLead?.optedOut) || incompatibleAttachment || state.selectedAttachments.length > 1;
  for (const id of ['quick-menu', 'close-chat', 'channel-filter',
    'nav-board', 'nav-inbox', 'nav-native', 'demo-button', 'use-draft', 'nav-resources']) byId(id).disabled = state.sending;
  byId('attach-file').disabled = state.sending || !acceptsMedia;
  byId('attachment-mode').disabled = state.sending || !acceptsMedia;
  byId('chat-record').disabled = state.sending || (!acceptsMedia && !recordingNow) || byId('chat-record').dataset.requesting === 'true';
  reply.readOnly = state.sending;
  for (const control of byId('attachment-preview').querySelectorAll('button')) control.disabled = state.sending;
  const outgoing = replyChannel();
  const outgoingReady=outgoing?.state==='online';
  if(byId('reply-channel'))byId('reply-channel').disabled=state.sending||state.currentLead?.channel!=='whatsapp';
  button.disabled = state.sending || recordingNow || incompatibleAttachment || !state.currentLead || state.currentLead.optedOut || (state.currentLead.channel === 'whatsapp' && !outgoingReady);
  if (state.currentLead?.optedOut) button.textContent = 'Envio bloqueado por oposição';
  else if (state.currentLead?.channel === 'demo') button.textContent = 'Enviar simulação';
  else button.textContent = outgoingReady ? 'Enviar pelo WhatsApp' : 'Escolha um WhatsApp conectado';
  updateReplyChannelHint();
}

export function updateReplyChannelHint() {
  const hint = byId('reply-channel-hint');
  if (!hint) return;
  const selected = replyChannel();
  if (selected?.state === 'online' && selected.validation) {
    hint.textContent = selected.name + ' aceita apenas texto na validação.'
      + (state.selectedAttachments.length ? ' Remova os anexos para enviar.' : '');
  } else {
    hint.textContent = selected?.state === 'online' ? 'Esta mensagem sairá por ' + selected.name
      : state.currentLead?.channel === 'whatsapp' ? 'Escolha um número conectado para responder.' : '';
  }
}
