import { permittedRead, api, channelLabels, byId, report } from './app-support.js';
import { state } from './app-state.js';
import { boardChannel, renderBoard } from './app-board.js';
import { channel } from './app-dom.js';
// Funções que continuam em app.js; importadas por ciclo, só usadas depois da carga dos módulos.
import { refreshReplyChannels, renderNativeLabels } from './app-chat.js';
import { updateSend } from './app-composer.js';

// Canal de WhatsApp: estado da conexão, pareamento por QR e consulta periódica.
export async function refreshChannel() {
  if(!await permittedRead('channels.view','channels.manage','inbox.view','inbox.reply'))return;
  const request = ++state.channelRequest;
  const pairing=channel.open&&!state.channelArchiveOnly&&window.crmAccess?.can('channels.manage');
  const result = await api(pairing ? '/channel?pairing=1' : '/channel');
  if (request !== state.channelRequest) return;
  const changed = state.channelArchiveOnly !== (result.archiveOnly===true) || state.channelState !== result.state;
  state.channelArchiveOnly = result.archiveOnly === true;
  const [short, description] = state.channelArchiveOnly
    ? result.validation ? ['Validação', 'Canal de texto disponível para a validação do Inbox.']
      : ['Em migração', 'Os números recuperados aguardam a homologação do pareamento.']
    : channelLabels[result.state];
  state.channelState = result.state;
  await refreshReplyChannels();
  if (request !== state.channelRequest) return;
  renderNativeLabels();
  updateSend();
  const sync = result.history;
  const syncText = sync?.state === 'received' ? 'Histórico disponível recebido. Novas mensagens aparecem automaticamente.'
    : sync?.state === 'receiving' ? 'Recebendo histórico do WhatsApp…' + (Number.isFinite(sync.progress) ? ' ' + sync.progress + '%' : '')
    : sync?.state === 'error' ? 'Falha ao gravar parte do histórico. Confira o terminal do Inbox.'
    : state.boardData?.leads.some(lead => lead.channel === 'whatsapp')
      ? 'WhatsApp conectado. Novas mensagens aparecem automaticamente.'
      : 'Conectado. Aguardando o histórico do aparelho. Se você atualizou da versão anterior, veja como parear novamente no README.';
  const historyStatus = byId('history-status');
  const text = state.channelArchiveOnly ? result.validation ? description
    : 'Os números de WhatsApp estão em migração. O histórico recuperado continua disponível.'
    : (result.totalChannels||1)>1 ? `${result.onlineCount||0} de ${result.totalChannels} números conectados. Os leads de todos os números ficam neste mesmo painel.`
    : result.state === 'online' ? syncText : short + '. As conversas já sincronizadas continuam disponíveis.';
  if (historyStatus.textContent !== text) historyStatus.textContent = text;
  historyStatus.hidden = boardChannel() === 'demo';
  byId('channel-pill').textContent = !state.channelArchiveOnly&&(result.totalChannels||1)>1 ? `${result.onlineCount||0} de ${result.totalChannels} conectados` : short;
  byId('channel-dot').dataset.state = result.onlineCount>0 ? 'online' : result.state;
  byId('channel-cta').textContent = state.channelArchiveOnly || !window.crmAccess?.can('channels.manage') ? 'Ver status do WhatsApp'
    : (result.totalChannels||1)>1 ? 'Gerenciar números' : result.state === 'online' ? 'Ver conexão do WhatsApp' : 'Conectar WhatsApp';
  byId('empty-connect').textContent=byId('channel-cta').textContent;
  if (changed) renderBoard();
  if (!channel.open) return;
  channel.querySelector('.pairing-steps').hidden=state.channelArchiveOnly;
  channel.querySelector('.channel-intro').textContent=state.channelArchiveOnly
    ? 'O histórico recuperado está disponível para consulta.' : 'Conecte sua conta para transformar conversas em relacionamentos.';
  byId('qr-frame').hidden=state.channelArchiveOnly;
  const status = byId('channel-status');
  const message = [result.detail ?? description, result.code && 'Código da conexão: ' + result.code + '.'].filter(Boolean).join(' ');
  if (status.textContent !== message) status.textContent = message;
  const offline = result.state === 'offline' && !state.channelArchiveOnly;
  const needsFresh = offline && result.savedSession;
  byId('connect').hidden = !offline || (needsFresh && result.code === 401);
  byId('connect').textContent = needsFresh ? 'Tentar reconectar' : 'Gerar QR do WhatsApp';
  byId('fresh-connect').hidden = !needsFresh;
  byId('fresh-note').hidden = !needsFresh;
  const qr = byId('channel-qr');
  const code = state.channelArchiveOnly ? null : result.qr;
  qr.hidden = !code;
  byId('qr-placeholder').hidden = state.channelArchiveOnly || Boolean(code);
  byId('qr-placeholder').textContent = result.state === 'online' ? '✓ Aparelho vinculado' : 'O QR aparece aqui quando o WhatsApp Web enviar o código.';
  if (code && qr.getAttribute('src') !== code) qr.src = code;
  if (!code) qr.removeAttribute('src');
}

export function openChannel() {
  report(channel);
  for (const id of ['connect','fresh-connect','fresh-note','qr-placeholder','qr-frame']) byId(id).hidden = true;
  channel.querySelector('.pairing-steps').hidden=true;
  byId('channel-status').textContent='Consultando o canal…';
  channel.showModal();
  refreshChannel().catch(error => report(channel, error));
}

export async function connectWhatsApp(fresh) {
  if(state.channelArchiveOnly)return;
  const buttons = [byId('connect'), byId('fresh-connect')];
  for (const button of buttons) button.disabled = true;
  report(channel);
  try {
    await api('/channel/connect', 'POST', { fresh });
    await refreshChannel();
  } catch (error) {
    report(channel, error);
    await refreshChannel().catch(() => {});
  } finally {
    for (const button of buttons) button.disabled = false;
  }
}

export function pollChannel() {
  if(state.channelArchiveOnly)return;
  refreshChannel().catch(error => {
    if (channel.open) report(channel, error);
    else byId('channel-pill').textContent = 'Servidor indisponível';
  });
}
