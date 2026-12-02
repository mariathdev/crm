import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { RequestError, requiredText } from '../../http/utils.js';
import { operationText } from '../../operations/validation.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const campaignIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fields = new Set(['title', 'leads', 'interval', 'duration', 'consent', 'acceptRisk', 'body']);
const draftColumns = `d.id,d.command_id AS "commandId",d.actor_user_id AS "actorId",d.created_at AS "createdAt",
  d.recipient_count AS "recipientCount",d.cancellation_id AS "cancellationId",
  d.envelope_version AS version,d.key_id AS "keyId",d.nonce,d.tag,d.ciphertext`;
const cancellationColumns = `actor_user_id AS "actorId",created_at AS "createdAt",envelope_version AS version,
  key_id AS "keyId",nonce,tag,ciphertext`;
const envelopeValues = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const unavailable = () => new RequestError(404, 'Campanha indisponível para este acesso.');
const mismatch = () => new Error('Os destinatários divergem do rascunho autenticado.');

function normalizeDraft(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.has(key))) {
    throw new RequestError(400, 'Confira os campos da campanha.');
  }
  const { leads, interval, duration, consent, acceptRisk } = input;
  if (consent !== true || acceptRisk !== true) throw new RequestError(400, 'Confirme a autorização dos contatos e a conferência do canal.');
  if (!Array.isArray(leads) || leads.length < 1 || leads.length > 100 || new Set(leads).size !== leads.length
    || leads.some(id => !Number.isSafeInteger(id) || id < 1)) {
    throw new RequestError(400, 'Selecione de 1 a 100 contatos.');
  }
  if (!Number.isSafeInteger(interval) || interval < 10 || interval > 86400
    || !Number.isSafeInteger(duration) || duration < 10 || duration > 604800 || duration <= (leads.length - 1) * interval) {
    throw new RequestError(400, 'A janela precisa comportar todos os intervalos e durar até sete dias.');
  }
  const title = requiredText(input.title, 64), body = requiredText(operationText(input.body, 4000, 'Mensagem'), 4000);
  if (!title.isWellFormed() || /[\x00-\x1f\x7f]/.test(title) || !body.isWellFormed() || body.includes('\0')) {
    throw new RequestError(400, 'Confira os caracteres no título e no texto da campanha.');
  }
  return { title, leads: [...leads].sort((a, b) => a - b), interval, duration, consent, acceptRisk, body };
}

function draftContext(workspaceId, row) {
  return { workspaceId, purpose: 'operation-campaign-draft', recordId: JSON.stringify([
    row.id, row.commandId, row.actorId, row.createdAt.toISOString(), row.recipientCount, row.cancellationId
  ]) };
}

function cancellationContext(workspaceId, id, row) {
  return { workspaceId, purpose: 'operation-campaign-cancellation', recordId: JSON.stringify([
    id, row.cancellationId, row.actorId, row.createdAt.toISOString()
  ]) };
}

export function createOperationCampaigns({ keyProvider, clock = Date.now }) {
  const encryption = createRecordEncryption(keyProvider);

  async function find(tx, workspaceId, id) {
    if (!campaignIdPattern.test(id ?? '')) throw unavailable();
    const { rows: [row] } = await tx.query(`SELECT ${draftColumns} FROM crm.operation_campaign_drafts d
      WHERE d.workspace_id=$1 AND d.id=$2`, [workspaceId, id]);
    return row;
  }

  async function openDraft(workspaceId, row, ids) {
    const { input, channelId } = await encryption.open(draftContext(workspaceId, row), row);
    if (channelId !== 'demo' || !isDeepStrictEqual(normalizeDraft(input), input)
      || !isDeepStrictEqual(ids, input.leads)) throw mismatch();
    return input;
  }

  async function cancellation(tx, workspaceId, { id, cancellationId }) {
    if (!cancellationId) return null;
    const { rows: [row] } = await tx.query(`SELECT ${cancellationColumns} FROM crm.operation_campaign_cancellations
      WHERE workspace_id=$1 AND campaign_id=$2 AND cancellation_id=$3`, [workspaceId, id, cancellationId]);
    if (!row) throw mismatch();
    const receipt = await encryption.open(cancellationContext(workspaceId, id, { ...row, cancellationId }), row);
    if (receipt.cancelled !== true) throw mismatch();
    return row.createdAt.toISOString();
  }

  async function allowedRecipients(tx, ids, readContact, { forDraft = false } = {}) {
    const scoped = [];
    for (const id of ids) {
      const contact = await readContact(tx, id);
      if (!contact || contact.channel !== 'demo' || (forDraft && contact.optedOut)) return null;
      scoped.push({ id, name: contact.name, optedOut: contact.optedOut });
    }
    return scoped;
  }

  async function scopedManifest(tx, workspaceId, row, readContact, options) {
    const { rows } = await tx.query(`SELECT contact_id FROM crm.operation_campaign_recipients
      WHERE workspace_id=$1 AND campaign_id=$2 ORDER BY contact_id LIMIT 101`, [workspaceId, row.id]);
    const ids = rows.map(item => Number(item.contact_id));
    if (row.recipientCount !== ids.length || ids.some(id => !Number.isSafeInteger(id) || id < 1)) return null;
    const contacts = await allowedRecipients(tx, ids, readContact, options);
    return contacts && { ids, contacts };
  }

  function dto(row, input, cancelledAt) {
    return { id: row.id, title: input.title, status: cancelledAt ? 'cancelled' : 'draft',
      total: input.leads.length, sent: 0, remaining: 0, channelId: 'demo', createdAt: row.createdAt.toISOString(), cancelledAt };
  }

  return {
    async list(tx, workspaceId, readContact) {
      const { rows } = await tx.query(`SELECT ${draftColumns} FROM crm.operation_campaign_drafts d
        WHERE d.workspace_id=$1 ORDER BY d.created_at DESC,d.id LIMIT 25`, [workspaceId]);
      const result = [];
      for (const row of rows) {
        const manifest = await scopedManifest(tx, workspaceId, row, readContact);
        if (!manifest) continue;
        const input = await openDraft(workspaceId, row, manifest.ids);
        result.push(dto(row, input, await cancellation(tx, workspaceId, row)));
      }
      return result;
    },
    async detail(tx, workspaceId, id, readContact) {
      const row = await find(tx, workspaceId, id);
      if (!row) throw unavailable();
      const manifest = await scopedManifest(tx, workspaceId, row, readContact);
      if (!manifest) throw unavailable();
      const input = await openDraft(workspaceId, row, manifest.ids);
      return { ...dto(row, input, await cancellation(tx, workspaceId, row)), contacts: manifest.contacts,
        body: input.body, interval: input.interval, duration: input.duration };
    },
    async dispatchable(tx, workspaceId, id, readContact) {
      const row = await find(tx, workspaceId, id);
      if (!row) throw unavailable();
      const manifest = await scopedManifest(tx, workspaceId, row, readContact);
      if (!manifest) throw unavailable();
      const input = await openDraft(workspaceId, row, manifest.ids);
      return { draft: dto(row, input, await cancellation(tx, workspaceId, row)), input,
        hasSuppression: manifest.contacts.some(contact => contact.optedOut) };
    },
    async draft(tx, workspaceId, actorId, commandId, data, readContact) {
      if (!campaignIdPattern.test(commandId ?? '')) throw new RequestError(400, 'Informe uma chave de idempotência para o rascunho.');
      const input = normalizeDraft(data);
      if (!await allowedRecipients(tx, input.leads, readContact, { forDraft: true })) {
        throw new RequestError(403, 'Revise a seleção de contatos autorizados desta campanha.');
      }
      const { rows: [previous] } = await tx.query(`SELECT ${draftColumns} FROM crm.operation_campaign_drafts d
        WHERE d.workspace_id=$1 AND d.actor_user_id=$2 AND d.command_id=$3`, [workspaceId, actorId, commandId]);
      if (previous) {
        const manifest = await scopedManifest(tx, workspaceId, previous, readContact, { forDraft: true });
        if (!manifest) throw unavailable();
        const previousInput = await openDraft(workspaceId, previous, manifest.ids);
        if (!isDeepStrictEqual(previousInput, input)) {
          throw new RequestError(409, 'Esta chave já pertence a outro rascunho de campanha.');
        }
        return dto(previous, previousInput, await cancellation(tx, workspaceId, previous));
      }
      const row = { id: randomUUID(), commandId, actorId, createdAt: new Date(clock()), recipientCount: input.leads.length, cancellationId: null };
      const sealed = await encryption.seal(draftContext(workspaceId, row), { input, channelId: 'demo' });
      await tx.query(`INSERT INTO crm.operation_campaign_drafts
        (workspace_id,id,command_id,actor_user_id,created_at,recipient_count,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [workspaceId,row.id,commandId,actorId,row.createdAt,row.recipientCount,...envelopeValues(sealed)]);
      await tx.query(`INSERT INTO crm.operation_campaign_recipients (workspace_id,campaign_id,contact_id)
        SELECT $1,$2,id FROM unnest($3::bigint[]) AS id`, [workspaceId, row.id, input.leads]);
      return dto(row, input, null);
    },
    async revoke(tx, workspaceId, actorId, id, readContact) {
      const row = await find(tx, workspaceId, id);
      if (!row) throw unavailable();
      const manifest = await scopedManifest(tx, workspaceId, row, readContact);
      if (!manifest) throw unavailable();
      const input = await openDraft(workspaceId, row, manifest.ids);
      const previous = await cancellation(tx, workspaceId, row);
      if (previous) return dto(row, input, previous);
      const record = { actorId, createdAt: new Date(clock()), cancellationId: randomUUID() };
      const sealed = await encryption.seal(cancellationContext(workspaceId, id, record), { cancelled: true });
      await tx.query(`INSERT INTO crm.operation_campaign_cancellations
        (workspace_id,campaign_id,cancellation_id,actor_user_id,created_at,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [workspaceId,id,record.cancellationId,actorId,record.createdAt,...envelopeValues(sealed)]);
      const updated = await encryption.seal(draftContext(workspaceId, { ...row, cancellationId: record.cancellationId }), { input, channelId: 'demo' });
      const { rowCount } = await tx.query(`UPDATE crm.operation_campaign_drafts SET cancellation_id=$3,envelope_version=$4,
        key_id=$5,nonce=$6,tag=$7,ciphertext=$8 WHERE workspace_id=$1 AND id=$2 AND cancellation_id IS NULL`,
      [workspaceId,id,record.cancellationId,...envelopeValues(updated)]);
      if (rowCount !== 1) throw mismatch();
      return dto(row, input, record.createdAt.toISOString());
    }
  };
}
