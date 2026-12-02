import { RequestError, contactExportResponseLimit } from '../../http/utils.js';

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

const exportedEmail = ({ id, accountId, date, direction, from, actorUserName, subject, text, attachments }) => ({
  id, data:date, direcao:direction, canal:'email', conta:accountId,
  autor:actorUserName || from.map(person => person.address).join(', '),
  assunto:subject, texto:text, anexos:attachments.map(({ name, mime }) => ({ nome:name, mime }))
});

const exportedTask = ({ id, title, description, status, dueAt, createdAt, completedAt }) => ({
  id, titulo: title, descricao: description, estado: status, prazo: dueAt, criada_em: createdAt,
  concluida_em: completedAt
});

const exportedAppointment = ({ id, title, description, location, status, start, end, timezone }) => ({
  id, titulo: title, descricao: description, local: location, estado: status, inicio: start, fim: end, fuso: timezone
});

const exportedTranscript = ({ id, eventId, title, status, createdAt, completedAt, text, incomplete }) => ({
  id, compromisso_id: eventId, titulo: title, estado: status, criada_em: createdAt, concluida_em: completedAt,
  ...(typeof incomplete === 'boolean' && { texto:text, incompleta:incomplete })
});

export async function exportInboxContacts({
  readLeads, includeWhatsAppHistory, readPage, readEmail, readTasks, readAppointments, readTranscripts, checkAccess
}) {
  const rows = [];
  const includesHistory = includeWhatsAppHistory || Boolean(readEmail);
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
    if (includesHistory) {
      const history = [];
      if (includeWhatsAppHistory && lead.channel === 'whatsapp') {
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
  if (readEmail && rows.length) {
    const contacts=new Map(rows.map(row=>[String(row.lead_id),row]));
    const emails=await readEmail(rows.map(row=>row.lead_id),remainingBytes());
    const touched=new Set();
    for(const message of emails){
      const lead=contacts.get(String(message.leadId));
      if(!lead)throw new RequestError(409,'O histórico mudou durante a exportação.');
      const item=exportedEmail(message);
      reserve(item);
      lead.historico.push(item);
      touched.add(lead);
    }
    for(const lead of touched)lead.historico.sort((left,right)=>Date.parse(left.data)-Date.parse(right.data));
  }
  if (readTasks) {
    for (const row of rows) {
      row.tarefas = (await readTasks(row.lead_id)).map(exportedTask);
      reserve(row.tarefas);
    }
  }
  if (readAppointments) {
    for (const row of rows) {
      row.compromissos = (await readAppointments(row.lead_id)).map(exportedAppointment);
      reserve(row.compromissos);
    }
  }
  if (readTranscripts) {
    for (const row of rows) {
      row.transcricoes = (await readTranscripts(row.lead_id, remainingBytes())).map(exportedTranscript);
      reserve(row.transcricoes);
    }
  }
  await checkAccess();
  return { rows, includesHistory };
}
