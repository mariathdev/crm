import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createEmailAttachmentDirectory, emailAttachmentDescription } from './attachment-directory.js';
import { proveEmailMessage } from './messages.js';
import { emailImportAuditError } from '../import/audit.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { legacyEmailAttachmentMaxBytes, legacyEmailScope, validLegacyEmailAttachmentMetadata,
  withLegacyEmailAttachment, withPreparedLegacyEmail } from '../legacy/email.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'anexos-email';
const version = 1;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const prefixBytes = 4;
const maxMetadataBytes = 4096;
const failureMessages = new Map([
  ['RECORD_KEY_UNAVAILABLE', 'A chave do arquivo de anexos de e-mail está indisponível.'],
  ['RECORD_ENVELOPE_INVALID', 'O envelope do anexo de e-mail falhou na autenticação.'],
  ['IMPORT_BATCH_CONFLICT', 'O checkpoint diverge do anexo de e-mail aceito.'],
  ['IMPORT_BATCH_COUNT', 'A quantidade gravada diverge do checkpoint do anexo de e-mail.'],
  ['42501', 'O papel PostgreSQL informado não tem acesso ao arquivo de anexos de e-mail.'],
  ['EMAIL_ATTACHMENT_DIRECTORY_INVALID', 'O cadastro cifrado do anexo diverge do arquivo de e-mail.']
]);

function mismatch() {
  return Object.assign(new Error('O anexo de e-mail diverge do manifesto, da mensagem ou do checkpoint.'),
    { code: 'IMPORT_EMAIL_ATTACHMENT_MISMATCH' });
}

async function archiveOperation(operation) {
  try { return await operation(); }
  catch (error) {
    let code;
    try { code = error?.code; }
    catch { /* Dependency failures can contain private details. */ }
    if (['IMPORT_EMAIL_ATTACHMENT_MISMATCH', 'IMPORT_EMAIL_MESSAGE_MISMATCH', 'IMPORT_EMAIL_MAILBOX_MISMATCH',
      '23503', '23505', '23514'].includes(code)) throw mismatch();
    const auditError = emailImportAuditError(code);
    if (auditError) throw auditError;
    const message = failureMessages.get(code);
    if (message) throw Object.assign(new Error(message), { code });
    throw Object.assign(new Error('Não foi possível acessar o arquivo cifrado de anexos de e-mail.'), {
      code: 'IMPORT_EMAIL_ATTACHMENT_ARCHIVE_FAILED'
    });
  }
}

export function emailAttachmentPosition(selection) {
  const scope = legacyEmailScope(selection);
  const { workspaceId, emailPlanSha256, ordinal } = scope;
  return { ...scope, batchId: deterministicImportBatchId(['follow-leadz.crm.email-attachment-batch', version, workspaceId, emailPlanSha256, ordinal]) };
}

export function emailAttachmentCheckpoint(scope) {
  return { batchId: scope.batchId, domain, batchNumber: scope.ordinal, transformVersion: version,
    manifestSha256: scope.emailPlanSha256, expectedCount: 1 };
}

function metadata({ identityBatchId, messageOrdinal, messageBatchId, mailboxOrdinal, messageAttachmentCount,
  messageAttachmentState, messageKeyId, messageEnvelopeVersion, messageArchiveSha256, partNumber, deliveryPaused, publicationPaused }) {
  return { identityBatchId, messageOrdinal, messageBatchId, mailboxOrdinal, messageAttachmentCount, messageAttachmentState,
    messageKeyId, messageEnvelopeVersion, messageArchiveSha256, partNumber, deliveryPaused, publicationPaused };
}

function coordinates({ partNumber, expectedCount }, proof) {
  if (expectedCount !== proof.attachmentCount || partNumber < 1 || partNumber > expectedCount) throw mismatch();
  return metadata({ identityBatchId: proof.identityBatchId, messageOrdinal: proof.ordinal, messageBatchId: proof.batchId,
    mailboxOrdinal: proof.mailboxOrdinal, messageAttachmentCount: proof.attachmentCount, messageAttachmentState: proof.attachmentState,
    messageKeyId: proof.keyId, messageEnvelopeVersion: proof.envelopeVersion, messageArchiveSha256: proof.archiveSha256,
    partNumber, deliveryPaused: true, publicationPaused: true });
}

function context(scope, row) {
  return { workspaceId: scope.workspaceId, purpose: 'email-attachment',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.emailPlanSha256, scope.ordinal,
      scope.batchId, ...Object.values(metadata(row))]) };
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function privateFields({ id, messageId, name, mime, partOrder } = {}) {
  if (typeof id !== 'string' || !uuid.test(id) || typeof messageId !== 'string' || !uuid.test(messageId)
    || !validLegacyEmailAttachmentMetadata(name, mime) || !['recorded', 'unverified'].includes(partOrder)) throw mismatch();
  return { id, messageId, name, mime, partOrder };
}

function encode(attachment) {
  const { bytes } = attachment;
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > legacyEmailAttachmentMaxBytes) throw mismatch();
  const header = Buffer.from(JSON.stringify({ ...privateFields(attachment), sha256: digest(bytes) }));
  try {
    if (header.length > maxMetadataBytes) throw mismatch();
    const prefix = Buffer.alloc(prefixBytes);
    prefix.writeUInt32BE(header.length);
    return Buffer.concat([prefix, header, bytes]);
  } finally { header.fill(0); }
}

function decode(plaintext) {
  if (plaintext.length <= prefixBytes) throw mismatch();
  const size = plaintext.readUInt32BE();
  const end = prefixBytes + size;
  const bytes = plaintext.subarray(end);
  if (!size || size > maxMetadataBytes || !bytes.length || bytes.length > legacyEmailAttachmentMaxBytes) throw mismatch();
  let header;
  try { header = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext.subarray(prefixBytes, end))); }
  catch { throw mismatch(); }
  const fields = privateFields(header ?? {});
  if (header.sha256 !== digest(bytes)) throw mismatch();
  return { ...fields, bytes };
}

const scopeFields = ({ workspaceId, sourceManifestSha256, emailPlanSha256, ordinal, batchId }) =>
  [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(emailPlanSha256, 'hex'), ordinal, batchId];

async function snapshot(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT a.identity_batch_id AS "identityBatchId", a.message_ordinal AS "messageOrdinal",
    a.message_batch_id AS "messageBatchId", a.mailbox_ordinal AS "mailboxOrdinal", a.message_attachment_count AS "messageAttachmentCount",
    a.message_attachment_state AS "messageAttachmentState", a.message_key_id AS "messageKeyId",
    a.message_envelope_version AS "messageEnvelopeVersion", pg_catalog.encode(a.message_archive_sha256,'hex') AS "messageArchiveSha256",
    a.part_number AS "partNumber", a.delivery_paused AS "deliveryPaused", a.publication_paused AS "publicationPaused",
    a.envelope_version AS version, a.key_id AS "keyId", a.nonce, a.tag, a.ciphertext, b.recorded_at AS "recordedAt"
    FROM crm.email_attachments a JOIN crm.import_batches b ON b.workspace_id=a.workspace_id AND b.batch_id=a.batch_id
      AND b.domain=a.domain AND b.manifest_sha256=a.email_plan_sha256 AND b.batch_number=a.ordinal AND b.transform_version=a.transform_version
    WHERE a.workspace_id=$1 AND a.source_manifest_sha256=$2 AND a.email_plan_sha256=$3 AND a.ordinal=$4
      AND a.batch_id=$5 AND b.record_count=1`, scopeFields(scope));
  return row ?? null;
}

async function writeAttachment(tx, scope, sealed) {
  const { version: envelopeVersion, keyId, nonce, tag, ciphertext } = sealed;
  const { rowCount } = await tx.query(`INSERT INTO crm.email_attachments (workspace_id, source_manifest_sha256, email_plan_sha256, ordinal,
    batch_id, identity_batch_id, message_ordinal, message_batch_id, mailbox_ordinal, message_attachment_count, message_attachment_state,
    message_key_id, message_envelope_version, message_archive_sha256, part_number, delivery_paused, publication_paused,
    envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,pg_catalog.decode($14,'hex'),$15,$16,$17,$18,$19,$20,$21,$22)`,
  [...scopeFields(scope), ...Object.values(metadata(sealed)), envelopeVersion, keyId, nonce, tag, ciphertext]);
  const { recordedAt: _recordedAt, ...stored } = await snapshot(tx, scope) ?? {};
  if (!isDeepStrictEqual(stored, sealed)) throw mismatch();
  return rowCount;
}

async function useAuthenticatedAttachment(scope, row, keyProvider, use) {
  if (!row) throw mismatch();
  const plaintext = await withBatchRecordEncryption(keyProvider, encryption => encryption.openBytes(context(scope, row), row));
  try {
    if (row.deliveryPaused !== true || row.publicationPaused !== true) throw mismatch();
    return await use(decode(plaintext), plaintext);
  } finally { plaintext.fill(0); }
}

/** Offline attachments are bound to the authenticated message and retain their original bytes. */
export function createEmailAttachmentRepository({ pool, keyProvider } = {}) {
  const directory = createEmailAttachmentDirectory(keyProvider);
  const proofFor = (scope, messageOrdinal) => proveEmailMessage(pool, keyProvider, { ...scope, ordinal: messageOrdinal });
  const transact = (scope, operation) => withWorkspaceTransaction(pool, scope.workspaceId, operation);
  const read = scope => transact(scope, tx => snapshot(tx, scope));

  async function assertIntactInTransaction(tx, scope, stored, proof) {
    await proof.assertUnchanged(tx);
    if (!isDeepStrictEqual(await snapshot(tx, scope), stored)) throw mismatch();
  }

  async function replay(scope, stored, row, plaintext, proof, description, existingOnly) {
    const { workspaceId, batchId } = scope;
    const readDirectory = () => transact(scope, tx => directory.readInTransaction(tx, workspaceId, batchId));
    return useAuthenticatedAttachment(scope, stored, keyProvider, async (_file, bytes) => {
      if (!isDeepStrictEqual(metadata(stored), metadata(row)) || !bytes.equals(plaintext)) throw mismatch();
      const previous = await readDirectory();
      if (previous) await directory.verify(workspaceId, previous, description);
      const proposed = !previous && !existingOnly ? await directory.seal(workspaceId, { batchId, ...row }, description) : null;
      const inserted = await transact(scope, async tx => {
        await assertIntactInTransaction(tx, scope, stored, proof);
        if (proposed) return directory.recordInTransaction(tx, workspaceId, proposed);
        if (!isDeepStrictEqual(await directory.readInTransaction(tx, workspaceId, batchId), previous)) throw mismatch();
        return false;
      });
      if (proposed && !inserted) {
        const winner = await readDirectory();
        if (!winner) throw mismatch();
        await directory.verify(workspaceId, winner, description);
      }
      return { ...emailAttachmentCheckpoint(scope), recordedAt: stored.recordedAt.toISOString(), replayed: true };
    });
  }

  async function save(scope, attachment, proof, existingOnly) {
    const row = coordinates(attachment, proof);
    const description = emailAttachmentDescription(attachment);
    const plaintext = encode(attachment);
    try {
      const existing = await read(scope);
      if (existing) return await replay(scope, existing, row, plaintext, proof, description, existingOnly);
      if (existingOnly) throw mismatch();
      const aad = context(scope, row);
      const envelope = await withBatchRecordEncryption(keyProvider, async encryption => {
        const sealed = await encryption.sealBytes(aad, plaintext);
        const opened = await encryption.openBytes(aad, sealed);
        try { if (!opened.equals(plaintext)) throw mismatch(); }
        finally { opened.fill(0); }
        return sealed;
      });
      const directoryEnvelope = await directory.seal(scope.workspaceId, { batchId: scope.batchId, ...row }, description);
      const { checkpoint, stored } = await transact(scope, async tx => {
        await proof.assertUnchanged(tx);
        const checkpoint = await applyImportBatchInTransaction(tx, scope.workspaceId, emailAttachmentCheckpoint(scope), async tx => {
          const count = await writeAttachment(tx, scope, { ...row, ...envelope });
          if (!await directory.recordInTransaction(tx, scope.workspaceId, directoryEnvelope)) throw mismatch();
          return count;
        });
        return { checkpoint, stored: checkpoint.replayed ? await snapshot(tx, scope) : null };
      });
      return checkpoint.replayed ? await replay(scope, stored, row, plaintext, proof, description, existingOnly) : checkpoint;
    } finally { plaintext.fill(0); }
  }

  function archive(scope, { status, ordinal, diagnostics, attachment }, existingOnly) {
    const report = { status, ordinal, diagnostics, checkpoint: null, deliveryPaused: true, publicationPaused: true };
    if (!attachment) return report;
    return archiveOperation(async () => {
      const { messageOrdinal, partNumber, expectedCount, partOrder, messageId } = attachment;
      const proof = await proofFor(scope, messageOrdinal);
      const issue = code => [...diagnostics, { code, domain: 'attachments', ordinal }];
      if (!proof) return { ...report, status: 'awaiting_message_archive', diagnostics: issue('attachment_message_archive_missing') };
      if (proof.messageId !== messageId) throw mismatch();
      const checkpoint = await save(scope, attachment, proof, existingOnly);
      const needsReview = proof.attachmentState === 'requires_review';
      return { ...report, status: needsReview ? 'requires_review' : status,
        diagnostics: needsReview ? issue('attachment_message_count_requires_review') : diagnostics,
        checkpoint, messageOrdinal, partNumber, expectedCount, partOrder };
    });
  }

  return {
    async importAttachment(directory, inventory, selection) {
      const scope = emailAttachmentPosition(selection);
      return withLegacyEmailAttachment(directory, inventory, scope, result => archive(scope, result, false));
    },
    async importPrepared(token, selection, { existingOnly = false } = {}) {
      const scope = emailAttachmentPosition(selection);
      return withPreparedLegacyEmail(token, 'attachment', scope, result => archive(scope, result, existingOnly));
    },
    async withAttachment(selection, use) {
      const scope = emailAttachmentPosition(selection);
      if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado do anexo de e-mail.');
      return archiveOperation(async () => {
        const row = await read(scope);
        return useAuthenticatedAttachment(scope, row, keyProvider, async file => {
          const proof = await proofFor(scope, row.messageOrdinal);
          const { partNumber, messageAttachmentCount: expectedCount } = row;
          if (!proof || proof.messageId !== file.messageId
            || !isDeepStrictEqual(metadata(row), coordinates({ partNumber, expectedCount }, proof))) throw mismatch();
          await transact(scope, tx => assertIntactInTransaction(tx, scope, row, proof));
          return use({ workspaceId: scope.workspaceId, ordinal: scope.ordinal, messageOrdinal: row.messageOrdinal, partNumber,
            expectedCount, deliveryPaused: true, publicationPaused: true, ...file });
        });
      });
    }
  };
}

/** The caller must authenticate the parent and authorize access before the attachment envelope is read. */
export function createArchivedEmailAttachments(keyProvider) {
  const directory = createEmailAttachmentDirectory(keyProvider);
  return {
    async listInTransaction(tx, workspaceId, parent, messageId) {
      if (!parent.attachmentCount) return { files: [], pending: false };
      if (parent.attachmentState !== 'matched' || parent.attachmentCount > 100) return { files: [], pending: true };
      const parts = await directory.forMessage(tx, workspaceId, parent.batchId, messageId, parent.attachmentCount);
      return { files: (parts ?? []).map(({ id, name, mime, size }) => ({ id, name, mime, size })), pending: !parts };
    },
    async downloadInTransaction(tx, workspaceId, id, authorizeParent) {
      const result = await directory.findById(tx, workspaceId, id);
      if (!result || result.row.attachmentState !== 'matched') return null;
      const { row, file } = result;
      const parent = await authorizeParent(row.messageBatchId, file.messageId);
      if (!parent || parent.id !== file.messageId || !parent.attachments.some(part => part.id === id)) return null;
      const { ordinal, sourceManifestSha256, emailPlanSha256 } = row;
      const scope = emailAttachmentPosition({ workspaceId, ordinal, sourceManifestSha256, emailPlanSha256 });
      if (scope.batchId !== row.batchId) throw mismatch();
      const envelope = await snapshot(tx, scope);
      if (!envelope || envelope.messageBatchId !== row.messageBatchId || envelope.partNumber !== row.partNumber
        || envelope.messageAttachmentState !== row.attachmentState || envelope.messageAttachmentCount !== row.expectedCount) throw mismatch();
      return useAuthenticatedAttachment(scope, envelope, keyProvider, attachment => {
        if (!isDeepStrictEqual(emailAttachmentDescription(attachment), file)) throw mismatch();
        return { name: attachment.name, mime: attachment.mime, bytes: Buffer.from(attachment.bytes) };
      });
    }
  };
}
