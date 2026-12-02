import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { canAccessLead, hasPermission } from '../../auth/permissions.js';
import { canReadMailbox } from '../../workspace/service-access.js';
import { canonicalEmail } from '../inbox/canonical-email.js';
import { createEmailImapLeadLinks } from './imap-lead-links.js';
import { postgresRecordId } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';
import { withImapPresentation } from './imap-presentation.js';

const envelope = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const book = 'id,uid_validity AS "uidValidity",uid,attachment_ids AS "attachmentIds",linked_contact_id AS "linkedContactId"';
const mailboxScope = (workspaceId, accountId, ownerId) => ({ workspaceId, purpose: 'email-imap-mailbox',
  recordId: JSON.stringify([accountId, ownerId]) });
const historyScope = (workspaceId, accountId, { id, uidValidity, uid, attachmentIds, linkedContactId }) => ({ workspaceId, purpose: 'email-imap-history',
  recordId: JSON.stringify([accountId, id, String(uidValidity), String(uid), attachmentIds, ...(linkedContactId ? [String(linkedContactId)] : [])]) });
const unavailable = () => new RequestError(404, 'A caixa ou mensagem não está disponível para este acesso.');
const envelopeValues = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
export const isReplyHeader = value => typeof value==='string' && value.length<=254 && /^<[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+>$/.test(value);

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function validateMessageId(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw new RequestError(400, 'Informe um identificador de e-mail válido.');
}

export function createEmailImapHistory(keyProvider, inbound) {
  const encryption = createRecordEncryption(keyProvider);
  const links = createEmailImapLeadLinks(keyProvider);

  async function readMailbox(tx, workspaceId, accountId) {
    const { rows: [row] } = await tx.query(`SELECT owner_id AS "ownerUserId",${envelope}
      FROM crm.email_imap_mailboxes WHERE workspace_id=$1 AND account_id=$2`, [workspaceId, accountId]);
    if (!row) return null;
    const mailbox = await encryption.open(mailboxScope(workspaceId, accountId, row.ownerUserId), row);
    if (mailbox.id !== accountId || mailbox.ownerUserId !== row.ownerUserId) throw unavailable();
    return mailbox;
  }

  async function messageValue(tx, workspaceId, mailbox, row, use) {
    return inbound.withMessageInTransaction(tx, workspaceId, mailbox.id, Number(row.uidValidity), Number(row.uid),
      ({ source, internalDate, receiptKind }) => withImapPresentation(row.id, source, internalDate, use, receiptKind));
  }

  const canCreateContact = member => hasPermission(member, 'email.view') && hasPermission(member, 'leads.create')
    && canAccessLead(member, { assigned_user_id: member.id });
  const card = (mailbox, member, row, summary) => ({
    ...summary, id: row.id, accountId: mailbox.id, leadId: row.linkedContactId ? Number(row.linkedContactId) : null, createdAt: summary.date,
    syntheticInbound: true, canCreateLeadArchived: !row.linkedContactId && canCreateContact(member), canLinkArchived: !row.linkedContactId
      && (hasPermission(member, 'email.manage') || hasPermission(member, 'leads.edit'))
  });
  const allowed = async (row, canReadLead) => Boolean(row && (!row.linkedContactId || await canReadLead(row.linkedContactId)));

  async function openSummary(tx, workspaceId, accountId, row) {
    const link = row.linkedContactId ? await links.prove(tx, workspaceId, row.id, row.linkedContactId) : null;
    const summary = await encryption.open(historyScope(workspaceId, accountId, row), row);
    return { summary, link };
  }

  async function visibleLinkedContacts(tx, workspaceId, accountId, canReadLead, selectedLead, unmatched) {
    if (unmatched) return [];
    if (selectedLead !== null) return await canReadLead(selectedLead) ? [selectedLead] : [];
    const visible = [];
    let after = '0';
    for (;;) {
      const { rows } = await tx.query(`SELECT DISTINCT linked_contact_id AS "contactId" FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2 AND linked_contact_id>$3
        ORDER BY linked_contact_id LIMIT 64`, [workspaceId, accountId, after]);
      for (const { contactId } of rows) if (await canReadLead(contactId)) visible.push(contactId);
      if (visible.length > 500) throw new RequestError(422, 'Selecione um contato ou filtre mensagens sem vínculo.');
      if (rows.length < 64) return visible;
      after = rows.at(-1).contactId;
    }
  }

  return {
    readMailbox,
    async bindMailbox(tx, workspaceId, mailbox) {
      const { id, ownerUserId } = mailbox;
      const saved = await readMailbox(tx, workspaceId, id);
      if (saved) {
        if (!isDeepStrictEqual(saved, mailbox)) throw unavailable();
        return;
      }
      const sealed = await encryption.seal(mailboxScope(workspaceId, id, ownerUserId), mailbox);
      await tx.query(`INSERT INTO crm.email_imap_mailboxes (workspace_id,account_id,owner_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [workspaceId, id, ownerUserId, ...envelopeValues(sealed)]);
    },
    project(tx, workspaceId, accountId, uidValidity, { id, uid, internalDateMs, source, receiptKind }) {
      return withImapPresentation(id, source, new Date(internalDateMs), async ({ summary, attachments }) => {
        const attachmentIds = attachments.map(({ id }) => id);
        const coordinates = { id, uidValidity, uid, attachmentIds };
        const sealed = await encryption.seal(historyScope(workspaceId, accountId, coordinates), summary);
        await tx.query(`INSERT INTO crm.email_imap_history
          (workspace_id,account_id,uid_validity,uid,id,attachment_ids,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [workspaceId, accountId, uidValidity, uid, id, attachmentIds, ...envelopeValues(sealed)]);
      }, receiptKind);
    },
    async page(tx, workspaceId, mailbox, member, query, canReadLead, { complete = false } = {}) {
      if (!canReadMailbox(member, mailbox)) throw unavailable();
      const page = complete ? 1 : Math.min(2500, Math.max(1, Math.floor(Number(query.page) || 1)));
      const limit = complete ? 500 : Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 40)));
      const offset = (page - 1) * limit;
      const search = String(query.search ?? '').trim().toLocaleLowerCase('pt-BR').slice(0, 200);
      const leadId = query.leadId === undefined ? null : postgresRecordId(query.leadId);
      const unmatched = [true, '1', 'true'].includes(query.unmatched);
      const visible = await visibleLinkedContacts(tx, workspaceId, mailbox.id, canReadLead, leadId, unmatched);
      const filter = `workspace_id=$1 AND account_id=$2 AND ($3::bigint IS NULL OR linked_contact_id=$3)
        AND (linked_contact_id IS NULL OR linked_contact_id=ANY($4::bigint[]))`;
      const parameters = [workspaceId, mailbox.id, leadId, visible];
      const { rows: [{ total }] } = await tx.query(`SELECT count(*)::int AS total FROM crm.email_imap_history
        WHERE ${filter}`, parameters);
      if ((search || complete) && total > 500) throw new RequestError(422, 'Abra a caixa de validação e selecione um recorte menor.');
      const { rows } = await tx.query(`WITH candidates AS MATERIALIZED (
        SELECT ${book},${envelope} FROM crm.email_imap_history WHERE ${filter}
        ORDER BY uid_validity DESC,uid DESC LIMIT $5 OFFSET $6
      ) SELECT id,"uidValidity",uid,"attachmentIds","linkedContactId",version,"keyId",nonce,tag,
        CASE WHEN sum(pg_catalog.octet_length(ciphertext)) OVER () <= 4194304 THEN ciphertext END AS ciphertext
        FROM candidates ORDER BY "uidValidity" DESC,uid DESC`, [...parameters, search ? total : limit, search ? 0 : offset]);
      if (rows.some(row => !row.ciphertext)) throw new RequestError(422, 'O conteúdo da busca excede o limite da validação.');
      const messages = [];
      for (const row of rows) {
        const { summary } = await openSummary(tx, workspaceId, mailbox.id, row);
        const text = search && [summary.subject, summary.textSnippet, ...[...summary.from, ...summary.to, ...summary.cc]
          .flatMap(({ address, name }) => [address, name])].join(' ').toLocaleLowerCase('pt-BR');
        if (!search || text.includes(search)) messages.push(card(mailbox, member, row, summary));
      }
      const available = search ? messages.length : total;
      const shown = search ? messages.slice(offset, offset + limit) : messages;
      return { messages: shown, total: available, hasMore: offset + shown.length < available, page, limit, archiveOnly: true };
    },
    async detail(tx, workspaceId, mailbox, member, id, canReadLead, { association = false } = {}) {
      if (!canReadMailbox(member, mailbox)) return null;
      validateMessageId(id);
      const { rows: [row] } = await tx.query(`SELECT ${book},${envelope} FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2 AND id=$3`, [workspaceId, mailbox.id, id]);
      if (!await allowed(row, canReadLead)) return null;
      const { summary: saved, link } = await openSummary(tx, workspaceId, mailbox.id, row);
      if (association) return { ...card(mailbox, member, row, saved), archiveMailboxEmail: mailbox.email, archiveCreationAddress: link?.address };
      return messageValue(tx, workspaceId, mailbox, row, ({ summary, text, attachments }) => {
        if (!isDeepStrictEqual(saved, summary) || !isDeepStrictEqual(row.attachmentIds, attachments.map(({ id }) => id))) throw unavailable();
        return { ...card(mailbox, member, row, summary), text, attachments: attachments.map(({ bytes, ...descriptor }) => descriptor) };
      });
    },
    async replyReference(tx,workspaceId,accountId,{id,leadId,to}) {
      validateMessageId(id);
      const {rows:[row]}=await tx.query(`SELECT ${book},${envelope} FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2 AND id=$3 AND linked_contact_id=$4`,
      [workspaceId,accountId,id,postgresRecordId(leadId)]);
      if(!row)return null;
      const {summary,link}=await openSummary(tx,workspaceId,accountId,row);
      if(summary.direction!=='in' || link?.address!==to || summary.from.length!==1 ||
        canonicalEmail(summary.from[0].address)!==to || !isReplyHeader(summary.messageId))return null;
      return summary.messageId;
    },
    async attachment(tx, workspaceId, mailbox, member, id, canReadLead) {
      if (!canReadMailbox(member, mailbox)) return null;
      validateMessageId(id);
      const { rows: [row] } = await tx.query(`SELECT ${book},${envelope} FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2 AND attachment_ids @> ARRAY[$3]::uuid[] LIMIT 1`, [workspaceId, mailbox.id, id]);
      if (!await allowed(row, canReadLead)) return null;
      const { summary: saved } = await openSummary(tx, workspaceId, mailbox.id, row);
      return messageValue(tx, workspaceId, mailbox, row, ({ summary, attachments }) => {
        if (!isDeepStrictEqual(saved, summary) || !isDeepStrictEqual(row.attachmentIds, attachments.map(({ id }) => id))) throw unavailable();
        const selected = attachments.find(file => file.id === id);
        return selected && { ...selected, bytes: Buffer.from(selected.bytes), mime: 'application/octet-stream' };
      });
    },
    async bindLead(tx, workspaceId, mailbox, member, id, contactId, loadAddress, canReadLead, { createdContact = false } = {}) {
      const canLink = hasPermission(member, 'email.manage') || hasPermission(member, 'leads.edit');
      if (!canReadMailbox(member, mailbox) || !hasPermission(member, 'email.view')
        || (!canLink && !(createdContact && canCreateContact(member)))) throw unavailable();
      if (!await canReadLead(contactId)) throw unavailable();
      validateMessageId(id);
      const linkedContactId = postgresRecordId(contactId);
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['crm.email-imap-link', workspaceId, id])]);
      const { rows: [row] } = await tx.query(`SELECT ${book},${envelope} FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2 AND id=$3`, [workspaceId, mailbox.id, id]);
      if (!row) return null;
      if (!await allowed(row, canReadLead)) throw unavailable();
      const { summary } = await openSummary(tx, workspaceId, mailbox.id, row);
      if (row.linkedContactId === linkedContactId) return false;
      if (row.linkedContactId) throw new RequestError(409, 'O e-mail já tem vínculo. Atualize o histórico.');
      const address = await loadAddress();
      if (!summary.from.some(from => from.address === address) || address === mailbox.email) {
        throw new RequestError(409, 'O endereço do contato precisa coincidir com o remetente do e-mail.');
      }
      await links.bind(tx, workspaceId, id, linkedContactId, { actorId: member.id, address, createdContact });
      const sealed = await encryption.seal(historyScope(workspaceId, mailbox.id, { ...row, linkedContactId }), summary);
      const result = await tx.query(`UPDATE crm.email_imap_history SET linked_contact_id=$4,envelope_version=$5,
        key_id=$6,nonce=$7,tag=$8,ciphertext=$9 WHERE workspace_id=$1 AND account_id=$2 AND id=$3 AND linked_contact_id IS NULL`,
      [workspaceId, mailbox.id, id, linkedContactId, ...envelopeValues(sealed)]);
      if (result.rowCount !== 1) throw new RequestError(409, 'O vínculo mudou. Atualize a mensagem.');
      return true;
    }
  };
}
