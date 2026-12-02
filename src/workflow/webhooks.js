import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { iso, WorkflowError, optionalText, required, checkedFields } from './core.js';

// Webhook de entrada: token do fluxo, rotação do token e recepção idempotente do evento.
export function createWorkflowWebhooks({ store, run, resolveIncoming, now }) {
  const { db, parsed, needFlow, writeLog } = store;
  function webhookInfo(id) {
    needFlow(id); const token = db.prepare('SELECT webhook_token FROM workflows WHERE id=?').get(id).webhook_token;
    return { urlPath: `/webhooks/${id}/${token}`, token, method: 'POST', payloadExample: { channel: 'whatsapp', address: '5511999999999', name: 'Novo contato', body: 'Olá', fields: { origem: 'site' }, eventId: 'id-unico-do-evento' } };
  }
  function rotateWebhook(id) { needFlow(id); db.prepare('UPDATE workflows SET webhook_token=?,updated_at=? WHERE id=?').run(randomBytes(32).toString('base64url'), iso(now()), id); return webhookInfo(id); }
  async function receiveWebhook(id, token, payload = {}) {
    const row = db.prepare('SELECT * FROM workflows WHERE id=?').get(id);
    const expected = row?.webhook_token || randomBytes(32).toString('base64url');
    const supplied = Buffer.from(String(token)); const stored = Buffer.from(expected);
    if (!row || supplied.length !== stored.length || !timingSafeEqual(supplied, stored)) throw new WorkflowError(404, 'Webhook não encontrado.');
    const flow = parsed(row); if (!flow.enabled || flow.trigger.type !== 'webhook') throw new WorkflowError(409, 'Este webhook está desativado.');
    if (!resolveIncoming) throw new WorkflowError(503, 'Entrada de contatos indisponível.');
    const eventId = optionalText(payload.eventId, 160);
    const incoming = { channel: payload.channel === 'demo' ? 'demo' : 'whatsapp', address: required(payload.address, 120, 'Informe o número ou identificador do contato.'), name: optionalText(payload.name, 100), body: optionalText(payload.body, 4000), eventId: `${id}:${eventId || randomUUID()}` };
    const fields = checkedFields(payload.fields);
    incoming.fields = fields;
    incoming.channelId = optionalText(payload.channelId, 80);
    incoming.account = optionalText(payload.account, 120);
    incoming.traffic = payload.traffic || Object.fromEntries(Object.entries(payload).filter(([key]) => /^(utm_source|utm_medium|utm_campaign|utm_content|utm_term|gclid|fbclid|landing_url|landingUrl|referrer)$/.test(key)));
    // Reserve before awaiting the contact adapter: simultaneous deliveries cannot duplicate an inbound message.
    if (eventId) {
      const inserted = db.prepare('INSERT INTO workflow_events(event_key,created_at) VALUES(?,?) ON CONFLICT(event_key) DO NOTHING')
        .run(`webhook:${id}:${eventId}`, iso(now()));
      if (!inserted.changes) return { accepted: true, duplicate: true };
    }
    try {
      const lead = await resolveIncoming(incoming);
      const result = await run(id, typeof lead === 'number' ? lead : lead.id, { incoming: incoming.body, fields, eventId, account: typeof lead === 'object' && lead.account ? lead.account : incoming.account || undefined });
      return { accepted: true, run: result };
    } catch (error) {
      // The adapter may have committed an inbound message before failing. Keep the receipt to avoid an unsafe replay.
      try {
        writeLog({ flowId: id, status: 'uncertain',
          message: 'A entrada do webhook não foi concluída. Confira o contato e o histórico do fluxo antes de tentar novamente.' });
      } catch {
        console.error('Falha ao registrar a incerteza da entrada do webhook.');
      } finally {
        throw error;
      }
    }
  }
  return { webhookInfo, rotateWebhook, receiveWebhook };
}
