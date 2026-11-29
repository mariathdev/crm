import { RequestError, contactExportResponseLimit } from '../server-utils.js';

const exportedMessage = ({ id, createdAt, direction, body, metadata = {} }) => ({
  id: Number.isSafeInteger(Number(id)) ? Number(id) : id,
  data: createdAt,
  canal: 'whatsapp',
  canal_id: metadata.channelId ?? null,
  conta: metadata.account ?? null,
  direcao: direction,
  autor: metadata.senderUserName ?? null,
  tipo_autor: metadata.senderKind ?? null,
  texto: body,
  anexos: metadata.legacyAttachmentId ? [{ nome: metadata.attachmentName ?? 'Áudio.ogg',
    tipo: metadata.attachmentKind ?? 'audio', mime: metadata.attachmentMime ?? 'audio/ogg' }] : []
});

export async function exportInboxContacts({ readLeads, includeWhatsAppHistory, readPage, checkAccess }) {
  const rows = [];
  let bytes = 0;
  const remainingBytes = () => contactExportResponseLimit - bytes;
  function reserve(added) {
    bytes += Buffer.byteLength(JSON.stringify(added));
    if (bytes > contactExportResponseLimit) throw new RequestError(422, 'O histórico excede o limite de tamanho desta operação.');
  }

  for await (const lead of readLeads(remainingBytes)) {
    if (!['whatsapp', 'email'].includes(lead.channel)) continue;
    const row = { lead_id: lead.id, nome: lead.name, telefone: lead.address.endsWith('@s.whatsapp.net') ? lead.address.split('@')[0] : '',
      email: lead.email || (lead.channel === 'email' ? lead.address : '') };
    reserve(row);
    if (includeWhatsAppHistory) {
      const history = [];
      if (lead.channel === 'whatsapp') {
        let before;
        for (;;) {
          const page = await readPage(lead.id, before, remainingBytes());
          const messages = page.messages.map(exportedMessage);
          for (const message of messages) reserve(message);
          history.push(messages);
          if (!page.hasMore) break;
          if (!page.messages.length || page.messages[0].id === before) throw new RequestError(409, 'O histórico mudou durante a exportação.');
          before = page.messages[0].id;
        }
      }
      row.historico = history.reverse().flat();
    }
    rows.push(row);
  }
  await checkAccess();
  return { rows, includesHistory: includeWhatsAppHistory };
}
