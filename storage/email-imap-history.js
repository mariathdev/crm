import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../server-utils.js';
import { canReadMailbox } from '../workspace-service-access.js';
import { createRecordEncryption } from './record-encryption.js';
import { withImapPresentation } from './email-imap-presentation.js';

const envelope = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const book = 'id,uid_validity AS "uidValidity",uid,attachment_ids AS "attachmentIds"';
const mailboxScope = (workspaceId, accountId, ownerId) => ({ workspaceId, purpose: 'email-imap-mailbox',
  recordId: JSON.stringify([accountId, ownerId]) });
const historyScope = (workspaceId, accountId, { id, uidValidity, uid, attachmentIds }) => ({ workspaceId, purpose: 'email-imap-history',
  recordId: JSON.stringify([accountId, id, String(uidValidity), String(uid), attachmentIds]) });
const unavailable = () => new RequestError(404, 'A caixa ou mensagem não está disponível para este acesso.');
const envelopeValues = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];

export function createEmailImapHistory(keyProvider, inbound) {
  const encryption = createRecordEncryption(keyProvider);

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

  const card = (mailbox, row, summary) => ({
    ...summary, id: row.id, accountId: mailbox.id, leadId: null, createdAt: summary.date,
    syntheticInbound: true, canCreateLeadArchived: false, canLinkArchived: false
  });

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
    async page(tx, workspaceId, mailbox, member, query, { complete = false } = {}) {
      if (!canReadMailbox(member, mailbox)) throw unavailable();
      const page = complete ? 1 : Math.min(2500, Math.max(1, Math.floor(Number(query.page) || 1)));
      const limit = complete ? 500 : Math.min(100, Math.max(1, Math.floor(Number(query.limit) || 40)));
      const offset = (page - 1) * limit;
      const search = String(query.search ?? '').trim().toLocaleLowerCase('pt-BR').slice(0, 200);
      const { rows: [{ total }] } = await tx.query(`SELECT count(*)::int AS total FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2`, [workspaceId, mailbox.id]);
      if ((search || complete) && total > 500) throw new RequestError(422, 'Abra a caixa de validação e selecione um recorte menor.');
      const { rows } = await tx.query(`WITH candidates AS MATERIALIZED (
        SELECT ${book},${envelope} FROM crm.email_imap_history WHERE workspace_id=$1 AND account_id=$2
        ORDER BY uid_validity DESC,uid DESC LIMIT $3 OFFSET $4
      ) SELECT id,"uidValidity",uid,"attachmentIds",version,"keyId",nonce,tag,
        CASE WHEN sum(pg_catalog.octet_length(ciphertext)) OVER () <= 4194304 THEN ciphertext END AS ciphertext
        FROM candidates ORDER BY "uidValidity" DESC,uid DESC`, [workspaceId, mailbox.id, search ? total : limit, search ? 0 : offset]);
      if (rows.some(row => !row.ciphertext)) throw new RequestError(422, 'O conteúdo da busca excede o limite da validação.');
      const messages = [];
      for (const row of rows) {
        const summary = await encryption.open(historyScope(workspaceId, mailbox.id, row), row);
        const text = search && [summary.subject, summary.textSnippet, ...[...summary.from, ...summary.to, ...summary.cc]
          .flatMap(({ address, name }) => [address, name])].join(' ').toLocaleLowerCase('pt-BR');
        if (!search || text.includes(search)) messages.push(card(mailbox, row, summary));
      }
      const available = search ? messages.length : total;
      const shown = search ? messages.slice(offset, offset + limit) : messages;
      return { messages: shown, total: available, hasMore: offset + shown.length < available, page, limit, archiveOnly: true };
    },
    async detail(tx, workspaceId, mailbox, member, id) {
      if (!canReadMailbox(member, mailbox)) return null;
      const { rows: [row] } = await tx.query(`SELECT ${book},${envelope} FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2 AND id=$3`, [workspaceId, mailbox.id, id]);
      if (!row) return null;
      const saved = await encryption.open(historyScope(workspaceId, mailbox.id, row), row);
      return messageValue(tx, workspaceId, mailbox, row, ({ summary, text, attachments }) => {
        if (!isDeepStrictEqual(saved, summary) || !isDeepStrictEqual(row.attachmentIds, attachments.map(({ id }) => id))) throw unavailable();
        return { ...card(mailbox, row, summary), text, attachments: attachments.map(({ bytes, ...descriptor }) => descriptor) };
      });
    },
    async attachment(tx, workspaceId, mailbox, member, id) {
      if (!canReadMailbox(member, mailbox)) return null;
      const { rows: [row] } = await tx.query(`SELECT ${book},${envelope} FROM crm.email_imap_history
        WHERE workspace_id=$1 AND account_id=$2 AND attachment_ids @> ARRAY[$3]::uuid[] LIMIT 1`, [workspaceId, mailbox.id, id]);
      if (!row) return null;
      const saved = await encryption.open(historyScope(workspaceId, mailbox.id, row), row);
      return messageValue(tx, workspaceId, mailbox, row, ({ summary, attachments }) => {
        if (!isDeepStrictEqual(saved, summary) || !isDeepStrictEqual(row.attachmentIds, attachments.map(({ id }) => id))) throw unavailable();
        const selected = attachments.find(file => file.id === id);
        return selected && { ...selected, bytes: Buffer.from(selected.bytes), mime: 'application/octet-stream' };
      });
    }
  };
}
