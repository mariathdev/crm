import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { emailMailboxArchiveBinding, proveEmailMailbox } from './mailboxes.js';
import { normalizeEmail } from '../../email/service.js';
import { RequestError } from '../../http/utils.js';
import { canAccessLead, hasPermission } from '../../auth/permissions.js';
import { requireCapability } from '../../workspace/service-access.js';
import { createEmailMailboxDirectory } from './mailbox-directory.js';
import { createEmailContactAuthority } from './contact-authority.js';
import { emailImportAuditError } from '../import/audit.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { hasImportedActors, isLegacyActorId, matchesImportedActivity } from '../import/memberships.js';
import { legacyEmailMessageMaxBytes, legacyEmailScope, withLegacyEmailMessage, withPreparedLegacyEmail } from '../legacy/email.js';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { archiveEnvelopeProof, createRecordEncryption, withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'mensagens-email';
export function pageEmailHistory(messages, page, limit) {
  const time = value => Date.parse(value) || 0;
  messages.sort((a, b) => time(b.date) - time(a.date) || time(b.createdAt) - time(a.createdAt) || a.id.localeCompare(b.id));
  const pageSize = Math.max(1, Math.min(100, Math.floor(Number(limit) || 40)));
  const pageNumber = Number.isSafeInteger(Number(page)) ? Math.max(1, Number(page)) : 1;
  const start = Math.min(100000, (pageNumber - 1) * pageSize);
  return { messages: messages.slice(start, start + pageSize), total: messages.length,
    hasMore: start + pageSize < messages.length, page: pageNumber, limit: pageSize, archiveOnly: true };
}
const version = 1;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const failureMessages = new Map([
  ['RECORD_KEY_UNAVAILABLE', 'A chave do arquivo de mensagens de e-mail está indisponível.'],
  ['RECORD_ENVELOPE_INVALID', 'O envelope do histórico de e-mail falhou na autenticação.'],
  ['IMPORT_BATCH_CONFLICT', 'O checkpoint diverge da mensagem de e-mail aceita.'],
  ['IMPORT_BATCH_COUNT', 'A quantidade gravada diverge do checkpoint da mensagem de e-mail.'],
  ['42501', 'O papel PostgreSQL informado não tem acesso ao histórico de e-mail.']
]);

function mismatch() {
  return Object.assign(new Error('A mensagem de e-mail diverge do manifesto, da caixa, da autoria ou do checkpoint.'),
    { code: 'IMPORT_EMAIL_MESSAGE_MISMATCH' });
}

async function archiveOperation(operation) {
  try { return await operation(); }
  catch (error) {
    let code;
    try { code = error?.code; }
    catch { /* Dependency failures can contain private data. */ }
    if (['IMPORT_EMAIL_MESSAGE_MISMATCH', 'IMPORT_EMAIL_MAILBOX_MISMATCH', '23503', '23505', '23514'].includes(code)) throw mismatch();
    const auditError = emailImportAuditError(code);
    if (auditError) throw auditError;
    const message = failureMessages.get(code);
    if (message) throw Object.assign(new Error(message), { code });
    throw Object.assign(new Error('Não foi possível acessar o histórico cifrado de e-mail.'), {
      code: 'IMPORT_EMAIL_MESSAGE_ARCHIVE_FAILED'
    });
  }
}

export function emailMessagePosition(selection) {
  const scope = legacyEmailScope(selection);
  const { workspaceId, emailPlanSha256, ordinal } = scope;
  return { ...scope, batchId: deterministicImportBatchId(['follow-leadz.crm.email-message-batch', version, workspaceId, emailPlanSha256, ordinal]) };
}

export function emailMessageCheckpoint(scope) {
  return { batchId: scope.batchId, domain, batchNumber: scope.ordinal, transformVersion: version,
    manifestSha256: scope.emailPlanSha256, expectedCount: 1 };
}

function state({ direction, delivery, content, sentCopy, origin, authorState, leadState, replyState, remoteState, attachmentCount,
  attachmentState, deliveryPaused }) {
  return { direction, delivery, content, sentCopy, origin, authorState, leadState, replyState, remoteState, attachmentCount,
    attachmentState, deliveryPaused };
}

function coordinates(message, proof) {
  return { ...emailMailboxArchiveBinding(proof), ...state({ ...message, deliveryPaused: true }) };
}

function metadata({ identityBatchId, mailboxOrdinal, mailboxBatchId, mailboxConnectionKind, mailboxKeyId, mailboxEnvelopeVersion,
  mailboxArchiveSha256, ...message }) {
  return { identityBatchId, mailboxOrdinal, mailboxBatchId, mailboxConnectionKind, mailboxKeyId, mailboxEnvelopeVersion,
    mailboxArchiveSha256, ...state(message) };
}

function context(scope, row) {
  return { workspaceId: scope.workspaceId, purpose: 'email-message',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.emailPlanSha256, scope.ordinal,
      scope.batchId, ...Object.values(metadata(row))]) };
}

function participantAddresses(json) {
  try {
    const recipients = JSON.parse(json);
    if (!Array.isArray(recipients) || recipients.length > 100) return null;
    return [...new Set(recipients.map(recipient => normalizeEmail(recipient?.address)))];
  } catch { return null; }
}

function parsePrivateMessage(bytes) {
  try {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > legacyEmailMessageMaxBytes) throw mismatch();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch { throw mismatch(); }
}

function privateCoordinates(source, row, includeParticipants = false) {
  const { id, accountId, authorId, leadId, uidValidity, reportedAttachmentCount } = source ?? {};
  if (typeof id !== 'string' || !uuid.test(id) || typeof accountId !== 'string' || !uuid.test(accountId)
    || (row.authorState === 'none' ? authorId !== null : !authorId || !isLegacyActorId(authorId))
    || (row.leadState === 'none' ? leadId !== null : typeof leadId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(leadId))
    || (row.attachmentState === 'matched' && reportedAttachmentCount !== row.attachmentCount)
    || (row.attachmentState === 'unrecorded' && reportedAttachmentCount !== null)) throw mismatch();
  const provider = row.origin === 'native' && typeof uidValidity === 'string' ? /^(google|microsoft):.+/s.exec(uidValidity)?.[1] : null;
  if (row.origin === 'native' && !provider) throw mismatch();
  const participants = includeParticipants && row.leadState === 'candidate'
    ? participantAddresses(row.direction === 'in' ? source.fromJson : source.toJson) : null;
  return { messageId: id, accountId, authorId, provider, reportedAttachmentCount, leadId, participants };
}

function compatibleMailbox(message, { connectionKind, provider }) {
  if (message.origin === 'local' || message.origin === 'unrecorded') return true;
  return message.origin === 'imap' ? connectionKind === 'imap_smtp' : connectionKind === 'native' && provider === message.provider;
}

async function verifyAuthor(tx, scope, identityBatchId, authorState, authorId) {
  if (authorState === 'none') return;
  const identity = { ...scope, identityBatchId };
  if (!await hasImportedActors(tx, identity, [authorId])
    || !await matchesImportedActivity(tx, identity, [[authorId, authorState === 'active']])) throw mismatch();
}

const scopeFields = ({ workspaceId, sourceManifestSha256, emailPlanSha256, ordinal, batchId }) =>
  [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(emailPlanSha256, 'hex'), ordinal, batchId];

const messageColumns = `m.identity_batch_id AS "identityBatchId", m.mailbox_ordinal AS "mailboxOrdinal",
    m.mailbox_batch_id AS "mailboxBatchId", m.mailbox_connection_kind AS "mailboxConnectionKind", m.mailbox_key_id AS "mailboxKeyId",
    m.mailbox_envelope_version AS "mailboxEnvelopeVersion", pg_catalog.encode(m.mailbox_archive_sha256,'hex') AS "mailboxArchiveSha256",
    m.direction, m.delivery, m.content, m.sent_copy AS "sentCopy", m.origin, m.author_state AS "authorState", m.lead_state AS "leadState",
    m.reply_state AS "replyState", m.remote_state AS "remoteState", m.attachment_count AS "attachmentCount",
    m.attachment_state AS "attachmentState", m.delivery_paused AS "deliveryPaused", m.envelope_version AS version,
    m.key_id AS "keyId", m.nonce, m.tag`;
const checkpointJoin = `FROM crm.email_messages m JOIN crm.import_batches b ON b.workspace_id=m.workspace_id AND b.batch_id=m.batch_id
      AND b.domain=m.domain AND b.manifest_sha256=m.email_plan_sha256 AND b.batch_number=m.ordinal AND b.transform_version=m.transform_version`;

async function snapshot(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT ${messageColumns},m.ciphertext,b.recorded_at AS "recordedAt"
    ${checkpointJoin}
    WHERE m.workspace_id=$1 AND m.source_manifest_sha256=$2 AND m.email_plan_sha256=$3 AND m.ordinal=$4
      AND m.batch_id=$5 AND b.record_count=1`, scopeFields(scope));
  return row ?? null;
}

async function writeMessage(tx, scope, sealed) {
  const { version: envelopeVersion, keyId, nonce, tag, ciphertext } = sealed;
  const { rowCount } = await tx.query(`INSERT INTO crm.email_messages (workspace_id, source_manifest_sha256, email_plan_sha256, ordinal,
    batch_id, identity_batch_id, mailbox_ordinal, mailbox_batch_id, mailbox_connection_kind, mailbox_key_id, mailbox_envelope_version,
    mailbox_archive_sha256, direction, delivery, content, sent_copy, origin, author_state, lead_state, reply_state, remote_state,
    attachment_count, attachment_state, delivery_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,pg_catalog.decode($12,'hex'),$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,
    $25,$26,$27,$28,$29)`, [...scopeFields(scope), ...Object.values(metadata(sealed)), envelopeVersion, keyId, nonce, tag, ciphertext]);
  const { recordedAt: _recordedAt, ...stored } = await snapshot(tx, scope) ?? {};
  if (!isDeepStrictEqual(stored, sealed)) throw mismatch();
  return rowCount;
}

async function useAuthenticatedMessage(scope, row, keyProvider, use, includeParticipants = false) {
  if (!row) throw mismatch();
  const bytes = await withBatchRecordEncryption(keyProvider, encryption => encryption.openBytes(context(scope, row), row));
  try {
    if (row.deliveryPaused !== true) throw mismatch();
    const source = parsePrivateMessage(bytes);
    return await use(bytes, privateCoordinates(source, row, includeParticipants), source);
  } finally { bytes.fill(0); }
}

function archiveParticipants(value) {
  if (value === null) return [];
  let parsed;
  try { parsed = JSON.parse(value); }
  catch { throw mismatch(); }
  if (!Array.isArray(parsed) || parsed.length > 100) throw mismatch();
  return parsed.map(entry => {
    const { address, name = '' } = entry ?? {};
    if (typeof address !== 'string' || address.length > 254 || !normalizeEmail(address)
      || typeof name !== 'string' || name.length > 1000) throw mismatch();
    return { address, name };
  });
}

const emailArchiveRows = 400;
const emailArchiveLinkScan = 3200;
const emailArchiveBytes = 16 * 1024 * 1024;
const archiveLimit = () => Object.assign(new RequestError(409, 'O arquivo excede o limite da consulta. Restrinja o filtro à caixa e à direção.'),
  { code: 'EMAIL_ARCHIVE_LIMIT' });
const operationalLinkScope = (workspaceId, { batchId, linkId, contactId }) => ({ workspaceId,
  purpose: 'email-archived-lead-link', recordId: JSON.stringify([batchId, linkId, contactId]) });
const canLinkMessage = member => hasPermission(member, 'email.view')
  && (hasPermission(member, 'email.manage') || hasPermission(member, 'leads.edit'));
function assertCreationAddress(address) {
  if (address === undefined) return;
  if (participantAddresses(JSON.stringify([{address}]))?.[0] !== address) throw mismatch();
}

async function authorizedArchiveLinks(tx, workspaceId, mailboxIds, { direction, selectedLead, canReadLead, authority, messageBatchId }) {
  const visible = new Map();
  const permitted = new Map();
  let after = null, scanned = 0;
  for (;;) {
    const { rows } = await tx.query(`SELECT m.batch_id AS id,proof.envelope_version AS version,proof.key_id AS "keyId",
        proof.nonce,proof.tag,proof.ciphertext
      ${checkpointJoin} JOIN crm.email_contact_authority proof
        ON proof.workspace_id=m.workspace_id AND proof.message_batch_id=m.batch_id
      WHERE m.workspace_id=$1 AND m.mailbox_batch_id=ANY($2::uuid[]) AND ($3='' OR m.direction=$3)
        AND ($4::uuid IS NULL OR m.batch_id>$4) AND m.lead_state='candidate' AND m.content='ready' AND b.record_count=1
        AND ($5::uuid IS NULL OR m.batch_id=$5)
      ORDER BY m.batch_id LIMIT 80`, [workspaceId, mailboxIds, direction, after, messageBatchId]);
    scanned += rows.length;
    if (scanned > emailArchiveLinkScan) throw archiveLimit();
    for (const { id, ...envelope } of rows) {
      const link = await authority.open(workspaceId, id, envelope);
      const leadId = link.contactId;
      if (selectedLead && leadId !== selectedLead) continue;
      if (!permitted.has(leadId)) permitted.set(leadId, await canReadLead(leadId));
      if (!permitted.get(leadId)) continue;
      await authority.assertContactInTransaction(tx, workspaceId, link);
      visible.set(id, { leadId, proof: link.messageProof });
      if (visible.size > emailArchiveRows) throw archiveLimit();
    }
    if (rows.length < 80) return visible;
    after = rows.at(-1).id;
  }
}

/** Serve authenticated history without opening any provider credentials. */
export function createArchivedEmailReader(keyProvider, { maximumBytes = emailArchiveBytes } = {}) {
  const directory = createEmailMailboxDirectory(keyProvider);
  const authority = createEmailContactAuthority(keyProvider);
  const encryption = createRecordEncryption(keyProvider);

  async function operationalLeadLinks(tx, workspaceId, mailboxIds, { direction, selectedLead, canReadLead, messageBatchId }) {
    const visible = new Map();
    const permitted = new Map();
    let scanned = 0, after = null;
    for (;;) {
      const { rows } = await tx.query(`SELECT link.message_batch_id AS "batchId",link.link_id AS "linkId",
          link.contact_id::text AS "contactId",link.envelope_version AS version,link.key_id AS "keyId",link.nonce,link.tag,link.ciphertext
        FROM crm.email_archived_lead_links link JOIN crm.email_messages m ON m.workspace_id=link.workspace_id
          AND m.batch_id=link.message_batch_id AND m.operational_lead_link=link.link_id
        WHERE m.workspace_id=$1 AND m.mailbox_batch_id=ANY($2::uuid[]) AND ($3='' OR m.direction=$3)
          AND ($4::bigint IS NULL OR link.contact_id=$4) AND ($5::uuid IS NULL OR m.batch_id=$5)
          AND ($6::uuid IS NULL OR link.message_batch_id>$6) AND m.lead_state='none' AND m.content='ready'
        ORDER BY link.message_batch_id LIMIT 80`, [workspaceId,mailboxIds,direction,selectedLead,messageBatchId,after]);
      scanned += rows.length;
      if (scanned > emailArchiveLinkScan) throw archiveLimit();
      for (const link of rows) {
        if (!permitted.has(link.contactId)) permitted.set(link.contactId, await canReadLead(link.contactId));
        if (!permitted.get(link.contactId)) continue;
        const { actorId, linkedAt, creationAddress } = await encryption.open(operationalLinkScope(workspaceId, link), link);
        if (!actorId || !isLegacyActorId(actorId) || typeof linkedAt !== 'string' || !Number.isFinite(Date.parse(linkedAt))) throw mismatch();
        assertCreationAddress(creationAddress);
        visible.set(link.batchId, { linkId:link.linkId, contactId:link.contactId, creationAddress });
        if (visible.size > emailArchiveRows) throw archiveLimit();
      }
      if (rows.length < 80) return visible;
      after = rows.at(-1).batchId;
    }
  }

  return {
    async linkInTransaction(tx, workspaceId, member, { batchId, contactId, creationAddress, createdContact = false }) {
      if (!canLinkMessage(member)&&!(createdContact&&hasPermission(member,'email.view')&&hasPermission(member,'leads.create'))) {
        throw new RequestError(403, 'Seu acesso não permite vincular e-mails.');
      }
      assertCreationAddress(creationAddress);
      if (createdContact && creationAddress === undefined) throw mismatch();
      const linkId = randomUUID();
      const scope = operationalLinkScope(workspaceId, { batchId, linkId, contactId });
      const sealed = await encryption.seal(scope, { actorId:member.id, linkedAt:new Date().toISOString(), creationAddress });
      const head = await tx.query(`UPDATE crm.email_messages SET operational_lead_link=$3
        WHERE workspace_id=$1 AND batch_id=$2 AND operational_lead_link IS NULL AND content='ready' AND lead_state='none'`,
      [workspaceId,batchId,linkId]);
      if (head.rowCount !== 1) throw new RequestError(409, 'O e-mail já tem vínculo. Atualize o histórico.');
      await tx.query(`INSERT INTO crm.email_archived_lead_links
        (workspace_id,message_batch_id,link_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [workspaceId,batchId,linkId,contactId,sealed.version,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext]);
    },
    async readInTransaction(tx, workspaceId, member,
      { id = null, accountId = null, direction = '', search = '', page, limit, leadId, unmatched } = {},
      canReadLead, { messageBatchId = null, loadAttachments, operational = false, includeLinkCoordinates = false,
        exportMaximumBytes = null, additionalMessages } = {}) {
      requireCapability(member, 'email.view');
      const exporting = exportMaximumBytes !== null;
      if (exporting && (id || !canReadLead || !loadAttachments || !Number.isSafeInteger(exportMaximumBytes) || exportMaximumBytes < 0)) {
        throw new TypeError('Informe o escopo e o orçamento da exportação de e-mails.');
      }
      if (operational) await tx.query("SELECT pg_catalog.set_config('crm.email_operational_links', '1', true)");
      if ((accountId && !uuid.test(accountId)) || (id && !uuid.test(id)) || !['', 'in', 'out'].includes(direction)) {
        throw new RequestError(400, 'O filtro de e-mail é inválido.');
      }
      let selectedLead = null;
      if (leadId) {
        try { selectedLead = postgresRecordId(leadId); }
        catch { throw new RequestError(400, 'O filtro de contato é inválido.'); }
        if (!canReadLead || !await canReadLead(selectedLead)) throw new RequestError(404, 'Contato indisponível para este acesso.');
      }
      const includeLinked = Boolean(canReadLead && ![true, '1', 'true'].includes(unmatched));
      const mailboxes = await directory.listInTransaction(tx, workspaceId, member,
        { accountId, includeArchived: true, archiveCoordinates: true });
      if (accountId && !mailboxes.length) throw new RequestError(404, 'Caixa indisponível para este acesso.');
      const allowed = new Map(mailboxes.map(mailbox => [mailbox.batchId, mailbox]));
      const mailboxIds = [...allowed.keys()];
      const visibleLinks = includeLinked && allowed.size ? await authorizedArchiveLinks(tx, workspaceId, mailboxIds,
        { direction, selectedLead, canReadLead, authority, messageBatchId }) : new Map();
      const currentLinks = operational && includeLinked && allowed.size ? await operationalLeadLinks(tx, workspaceId, mailboxIds,
        { direction, selectedLead, canReadLead, messageBatchId }) : new Map();
      const byteLimit = exporting ? Math.min(exportMaximumBytes, maximumBytes) : maximumBytes;
      const params = [workspaceId, mailboxIds, direction, emailArchiveRows + 1, byteLimit,
        [...visibleLinks.keys()], !selectedLead && !exporting, messageBatchId, [...currentLinks.keys()]];
      const { rows } = allowed.size ? await tx.query(`WITH selected AS MATERIALIZED (
          SELECT m.batch_id, pg_catalog.octet_length(m.ciphertext) AS bytes ${checkpointJoin}
          WHERE m.workspace_id=$1 AND m.mailbox_batch_id=ANY($2::uuid[]) AND ($3='' OR m.direction=$3)
            AND ((m.lead_state='none' AND ((m.operational_lead_link IS NULL AND $7::boolean) OR m.batch_id=ANY($9::uuid[])))
              OR (m.lead_state='candidate' AND m.batch_id=ANY($6::uuid[])))
            AND ($8::uuid IS NULL OR m.batch_id=$8)
            AND m.content='ready' AND b.record_count=1
          ORDER BY m.batch_id LIMIT $4
        ), budget AS (
          SELECT batch_id,sum(bytes) OVER () AS total, count(*) OVER () AS items FROM selected
        )
        SELECT ${messageColumns},m.ordinal,m.batch_id AS "batchId",m.operational_lead_link AS "operationalLeadLink",
          pg_catalog.encode(m.source_manifest_sha256,'hex') AS "sourceManifestSha256",
          pg_catalog.encode(m.email_plan_sha256,'hex') AS "emailPlanSha256",
          CASE WHEN budget.total<=$5 AND budget.items<$4 THEN m.ciphertext END AS ciphertext
        FROM budget JOIN crm.email_messages m ON m.workspace_id=$1 AND m.batch_id=budget.batch_id`, params) : { rows: [] };
      if (rows.some(row => row.ciphertext === null)) {
        if (exporting) throw new RequestError(422, 'O histórico de e-mails excede o limite de tamanho desta exportação.');
        throw archiveLimit();
      }
      const messages = [];
      const seen = new Set();
      let projectedBytes = 0, attachmentEntries = 0;
      const needle = String(search).trim().slice(0, 100).toLowerCase();
      for (const row of rows) {
        const mailbox = allowed.get(row.mailboxBatchId);
        const scope = emailMessagePosition({ workspaceId, ordinal: row.ordinal,
          sourceManifestSha256: row.sourceManifestSha256, emailPlanSha256: row.emailPlanSha256 });
        if (!mailbox || scope.batchId !== row.batchId || row.mailboxConnectionKind !== mailbox.connectionKind
          || row.content !== 'ready' || !['none', 'candidate'].includes(row.leadState)) throw mismatch();
        const link = visibleLinks.get(scope.batchId);
        if (row.leadState === 'candidate' && (!link || !isDeepStrictEqual(link.proof, archiveEnvelopeProof(row)))) throw mismatch();
        const provenLead = link?.leadId ?? null;
        const currentLink = currentLinks.get(scope.batchId);
        if (row.operationalLeadLink && currentLink?.linkId !== row.operationalLeadLink) throw mismatch();
        await useAuthenticatedMessage(scope, row, keyProvider, async (_bytes, coordinates, source) => {
          if (coordinates.accountId !== mailbox.id || !compatibleMailbox({ ...row, provider: coordinates.provider }, mailbox)
            || seen.has(source.id) || coordinates.leadId !== provenLead) throw mismatch();
          seen.add(source.id);
          if (id && source.id !== id) return;
          const text = source.text ?? '';
          if (needle && ![source.subject, text, source.fromJson, source.toJson].some(value => value?.toLowerCase().includes(needle))) return;
          const linkedLead = currentLink?.contactId ?? provenLead;
          const visibleLead = linkedLead !== null && Number.isSafeInteger(Number(linkedLead)) ? Number(linkedLead) : linkedLead;
          if (exporting) {
            if (row.attachmentState === 'requires_review') {
              throw new RequestError(409, 'Concilie as referências de anexos antes de exportar o e-mail.');
            }
            attachmentEntries += row.attachmentCount;
            if (attachmentEntries > 2000) throw new RequestError(422, 'As referências de anexos excedem o limite desta exportação.');
          }
          const parts = (id || exporting) && loadAttachments ? await loadAttachments(row, source.id) : { files: [], pending: row.attachmentCount > 0 };
          if (exporting && parts.pending) throw new RequestError(409, 'Concilie as referências de anexos antes de exportar o e-mail.');
          const message = { id: source.id, accountId: mailbox.id, leadId: visibleLead, direction: row.direction, archived: true,
            from: archiveParticipants(source.fromJson), to: archiveParticipants(source.toJson), cc: archiveParticipants(source.ccJson),
            subject: source.subject ?? '', date: source.date, createdAt: source.createdAt, messageId: source.messageId,
            inReplyTo: source.inReplyTo, status: row.delivery, importStatus: row.content, sentCopyStatus: row.sentCopy,
            attachmentsCount: row.attachmentCount, textSnippet: text.slice(0, 220), actorUserId: source.authorId,
            actorUserName: source.authorName,
            ...(operational && linkedLead === null && canLinkMessage(member) && { canLinkArchived:true }),
            ...(operational && linkedLead === null && hasPermission(member,'leads.create')
              && canAccessLead(member,{assigned_user_id:member.id}) && { canCreateLeadArchived:true }),
            ...(includeLinkCoordinates && row.leadState === 'none' && { archiveBatchId:scope.batchId, archiveMailboxEmail:mailbox.email,
              archiveCreationAddress:currentLink?.creationAddress }),
            ...((id || exporting) && { text, attachments: parts.files, attachmentsPending: parts.pending }) };
          if (exporting) {
            projectedBytes += Buffer.byteLength(JSON.stringify(message));
            if (projectedBytes > byteLimit) throw new RequestError(422, 'O histórico de e-mails excede o limite de tamanho desta exportação.');
          }
          messages.push(message);
        });
      }
      if (id) return messages.length ? { message: messages[0], archiveOnly: true } : null;
      const time = value => Date.parse(value) || 0;
      if (exporting) {
        messages.sort((a, b) => time(a.date) - time(b.date) || time(a.createdAt) - time(b.createdAt) || a.id.localeCompare(b.id));
        return { messages, archiveOnly:true };
      }
      if (additionalMessages) messages.push(...await additionalMessages({ selectedLead, includeLinked, direction }));
      return pageEmailHistory(messages, page, limit);
    }
  };
}

async function verifyMessageParents(tx, scope, proof, row, authorId) {
  await proof.assertUnchanged(tx);
  await verifyAuthor(tx, scope, row.identityBatchId, row.authorState, authorId);
}

async function verifyMessageSnapshot(tx, scope, row, proof, authorId) {
  await verifyMessageParents(tx, scope, proof, row, authorId);
  if (!isDeepStrictEqual(await snapshot(tx, scope), row)) throw mismatch();
}

async function inspectArchivedMessage(pool, keyProvider, scope, row, use, includeParticipants = false) {
  return useAuthenticatedMessage(scope, row, keyProvider, async (bytes, source) => {
    const proof = await proveEmailMailbox(pool, keyProvider, { ...scope, ordinal: row.mailboxOrdinal }, { includeAddress: includeParticipants });
    if (!proof || proof.mailboxId !== source.accountId || !compatibleMailbox({ ...row, provider: source.provider }, proof)
      || !isDeepStrictEqual(metadata(row), coordinates(row, proof))) throw mismatch();
    const { authorId } = source;
    const assertUnchanged = tx => verifyMessageSnapshot(tx, scope, row, proof, authorId);
    await withWorkspaceTransaction(pool, scope.workspaceId, assertUnchanged);
    return use(bytes, source, assertUnchanged, proof);
  }, includeParticipants);
}

/** Authenticate the parent message and mailbox without disclosing the message body to dependent archives. */
export async function proveEmailMessage(pool, keyProvider, selection) {
  const scope = emailMessagePosition(selection);
  const row = await withWorkspaceTransaction(pool, scope.workspaceId, tx => snapshot(tx, scope));
  if (!row) return null;
  return inspectArchivedMessage(pool, keyProvider, scope, row, (_bytes, { messageId }, assertUnchanged) => {
    // The same fixed-order ASCII fields form the generated digest in migration 033.
    const fields = Object.values(metadata(row)).map(value => value === true ? '1' : String(value)).join('|') + '|';
    const archiveSha256 = createHash('sha256').update(fields).update(row.nonce).update(row.tag).update(row.ciphertext).digest('hex');
    return { messageId, archiveSha256, ordinal: scope.ordinal, batchId: scope.batchId, identityBatchId: row.identityBatchId,
      mailboxOrdinal: row.mailboxOrdinal, attachmentCount: row.attachmentCount, attachmentState: row.attachmentState,
      keyId: row.keyId, envelopeVersion: row.version, assertUnchanged };
  });
}

/** Offline history scoped to a verified mailbox. No message delivery is scheduled by this repository. */
export function emailMessageSourceCoordinates(message) {
  return privateCoordinates(parsePrivateMessage(message.bytes), message);
}

export function emailMessageSourceIssue(message, { accountId, provider }, mailbox) {
  if (accountId !== mailbox.mailboxId) throw mismatch();
  return compatibleMailbox({ ...message, provider }, mailbox) ? null : 'message_mailbox_origin_mismatch';
}

export function createEmailMessageRepository({ pool, keyProvider } = {}) {
  const proofFor = (scope, mailboxOrdinal) => proveEmailMailbox(pool, keyProvider, { ...scope, ordinal: mailboxOrdinal });
  const transact = (scope, operation) => withWorkspaceTransaction(pool, scope.workspaceId, operation);
  const read = scope => transact(scope, tx => snapshot(tx, scope));

  async function verifySource(scope, message, inspectPeers, use) {
    const row = await read(scope);
    return inspectArchivedMessage(pool, keyProvider, scope, row, (bytes, source, _assertUnchanged, mailbox) => {
      if (!message?.bytes || !bytes.equals(message.bytes) || message.mailboxOrdinal !== row.mailboxOrdinal
        || (inspectPeers && message.sourceMailboxAddress !== mailbox.address)
        || !isDeepStrictEqual(state(row), state({ ...message, deliveryPaused: true }))) throw mismatch();
      const proof = { envelope: archiveEnvelopeProof(row),
        mailboxProof: [mailbox.ordinal, mailbox.envelopeVersion, mailbox.keyId, mailbox.archiveSha256] };
      return use(row, source, mailbox, proof);
    }, inspectPeers);
  }

  async function replay(scope, stored, row, message, proof) {
    return useAuthenticatedMessage(scope, stored, keyProvider, async (bytes, { authorId }) => {
      if (!isDeepStrictEqual(metadata(stored), metadata(row)) || !bytes.equals(message.bytes)) throw mismatch();
      await transact(scope, tx => verifyMessageSnapshot(tx, scope, stored, proof, authorId));
      return { ...emailMessageCheckpoint(scope), recordedAt: stored.recordedAt.toISOString(), replayed: true };
    });
  }

  async function save(scope, message, proof, authorId, existingOnly) {
    const row = coordinates(message, proof);
    const existing = await read(scope);
    if (existing) return replay(scope, existing, row, message, proof);
    if (existingOnly) throw mismatch();
    const aad = context(scope, row);
    const envelope = await withBatchRecordEncryption(keyProvider, async encryption => {
      const sealed = await encryption.sealBytes(aad, message.bytes);
      const opened = await encryption.openBytes(aad, sealed);
      try { if (!opened.equals(message.bytes)) throw mismatch(); }
      finally { opened.fill(0); }
      return sealed;
    });
    const { checkpoint, stored } = await transact(scope, async tx => {
      await verifyMessageParents(tx, scope, proof, row, authorId);
      const checkpoint = await applyImportBatchInTransaction(tx, scope.workspaceId, emailMessageCheckpoint(scope),
        tx => writeMessage(tx, scope, { ...row, ...envelope }));
      return { checkpoint, stored: checkpoint.replayed ? await snapshot(tx, scope) : null };
    });
    if (checkpoint.replayed) return replay(scope, stored, row, message, proof);
    return checkpoint;
  }

  function archive(scope, { status, ordinal, diagnostics, message }, existingOnly) {
    const report = { status, ordinal, diagnostics, checkpoint: null, deliveryPaused: true };
    if (!message) return report;
    return archiveOperation(async () => {
      const pending = (status, code) => ({ ...report, status, diagnostics: [...diagnostics, { code, domain: 'messages', ordinal }] });
      const proof = await proofFor(scope, message.mailboxOrdinal);
      if (!proof) return pending('awaiting_mailbox_archive', 'message_mailbox_archive_missing');
      const coordinates = emailMessageSourceCoordinates(message);
      const issue = emailMessageSourceIssue(message, coordinates, proof);
      if (issue) return pending('requires_review', issue);
      const checkpoint = await save(scope, message, proof, coordinates.authorId, existingOnly);
      return { ...report, ...state({ ...message, deliveryPaused: true }), checkpoint, mailboxOrdinal: proof.ordinal };
    });
  }

  return {
    async importMessage(directory, inventory, selection) {
      const scope = emailMessagePosition(selection);
      return withLegacyEmailMessage(directory, inventory, scope, result => archive(scope, result, false));
    },
    async importPrepared(token, selection, { existingOnly = false } = {}) {
      const scope = emailMessagePosition(selection);
      return withPreparedLegacyEmail(token, 'message', scope, result => archive(scope, result, existingOnly));
    },
    async verifyArchivedLeadSource(selection, message) {
      const scope = emailMessagePosition(selection);
      return archiveOperation(() => verifySource(scope, message, message?.leadState === 'candidate',
        ({ leadState }, { leadId, participants }, { address }, proof) =>
          ({ leadId, leadState, peers: participants?.filter(item => item !== address) ?? null, ...proof })));
    },
    async verifyArchivedRemoteSource(selection, message) {
      const scope = emailMessagePosition(selection);
      return archiveOperation(() => verifySource(scope, message, false, (_row, _source, _mailbox, proof) => proof));
    },
    async withMessage(selection, use) {
      const scope = emailMessagePosition(selection);
      if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado da mensagem de e-mail.');
      return archiveOperation(async () => {
        const row = await read(scope);
        return inspectArchivedMessage(pool, keyProvider, scope, row, bytes =>
          use({ workspaceId: scope.workspaceId, ordinal: scope.ordinal, mailboxOrdinal: row.mailboxOrdinal, ...state(row), bytes }));
      });
    }
  };
}
