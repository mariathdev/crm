import { isDeepStrictEqual } from 'node:util';
import { emailMailboxArchiveBinding, proveEmailMailbox } from './mailboxes.js';
import { emailImportAuditError } from '../import/audit.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { legacyEmailCursorMaxBytes, legacyEmailScope, withLegacyEmailCursor, withPreparedLegacyEmail } from '../legacy/email.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { archiveEnvelopeProof, withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'cursores-email';
const version = 1;
const mailboxId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxUid = 4_294_967_295;
const failureMessages = new Map([
  ['RECORD_KEY_UNAVAILABLE', 'A chave do arquivo de cursores de e-mail está indisponível.'],
  ['RECORD_ENVELOPE_INVALID', 'O envelope do arquivo de e-mail falhou na autenticação.'],
  ['IMPORT_BATCH_CONFLICT', 'O checkpoint diverge do cursor de e-mail aceito.'],
  ['IMPORT_BATCH_COUNT', 'A quantidade gravada diverge do checkpoint do cursor de e-mail.'],
  ['42501', 'O papel PostgreSQL informado não tem acesso ao arquivo de cursores de e-mail.']
]);

function mismatch() {
  return Object.assign(new Error('O cursor de e-mail diverge do manifesto, da caixa autenticada ou do checkpoint.'),
    { code: 'IMPORT_EMAIL_CURSOR_MISMATCH' });
}

async function archiveOperation(operation) {
  try { return await operation(); }
  catch (error) {
    let code;
    try { code = error?.code; }
    catch { /* Database and custody ports can carry private details. */ }
    if (['IMPORT_EMAIL_CURSOR_MISMATCH', 'IMPORT_EMAIL_MAILBOX_MISMATCH', '23503', '23505', '23514'].includes(code)) throw mismatch();
    const auditError = emailImportAuditError(code);
    if (auditError) throw auditError;
    const message = failureMessages.get(code);
    if (message) throw Object.assign(new Error(message), { code });
    throw Object.assign(new Error('Não foi possível acessar o arquivo cifrado de cursores de e-mail.'), {
      code: 'IMPORT_EMAIL_CURSOR_ARCHIVE_FAILED'
    });
  }
}

export function emailCursorPosition(selection) {
  const scope = legacyEmailScope(selection);
  const { workspaceId, emailPlanSha256, ordinal } = scope;
  return { ...scope, batchId: deterministicImportBatchId(['follow-leadz.crm.email-cursor-batch', version, workspaceId, emailPlanSha256, ordinal]) };
}

export function emailCursorCheckpoint(scope) {
  return { batchId: scope.batchId, domain, batchNumber: scope.ordinal, transformVersion: version,
    manifestSha256: scope.emailPlanSha256, expectedCount: 1 };
}

function metadata({ mailboxOrdinal, mailboxBatchId, mailboxConnectionKind, mailboxKeyId, mailboxEnvelopeVersion,
  mailboxArchiveSha256, kind, backfill, synchronizationPaused }) {
  return { mailboxOrdinal, mailboxBatchId, mailboxConnectionKind, mailboxKeyId, mailboxEnvelopeVersion,
    mailboxArchiveSha256, kind, backfill, synchronizationPaused };
}

function context(scope, row) {
  return { workspaceId: scope.workspaceId, purpose: 'email-cursor',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.emailPlanSha256, row.identityBatchId,
      scope.ordinal, scope.batchId, ...Object.values(metadata(row))]) };
}

function cursorContents(bytes, { kind, backfill }) {
  let parsed;
  try {
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > legacyEmailCursorMaxBytes) throw mismatch();
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch { throw mismatch(); }
  const { accountId, folder, uidValidity, lastUid, backfillBefore } = parsed ?? {};
  if (typeof accountId !== 'string' || !mailboxId.test(accountId)
    || typeof folder !== 'string' || !folder || !folder.isWellFormed() || folder.includes('\0')
    || typeof uidValidity !== 'string' || !uidValidity.isWellFormed() || uidValidity.includes('\0')
    || !Number.isInteger(lastUid) || lastUid < 0 || lastUid > maxUid || !Number.isSafeInteger(backfillBefore) || backfillBefore < 0) {
    throw mismatch();
  }
  if (kind === 'imap') {
    const expected = uidValidity === 'unknown' ? 'requires_review' : backfillBefore ? 'pending' : 'caught_up';
    if (backfill !== expected || (expected !== 'requires_review'
      && (!/^[0-9]{1,10}$/.test(uidValidity) || Number(uidValidity) < 1 || Number(uidValidity) > maxUid))) throw mismatch();
    return { accountId, nextCursor: null };
  }
  if (kind !== 'native' || folder !== '$native' || lastUid !== 0 || backfillBefore !== 0) throw mismatch();
  let raw;
  try { raw = JSON.parse(uidValidity); }
  catch { throw mismatch(); }
  const nextCursor = raw?.nextCursor === '' ? null : raw?.nextCursor ?? null;
  if (!raw || Array.isArray(raw) || raw.initialized !== true
    || (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor || !nextCursor.isWellFormed() || nextCursor.includes('\0')))
    || backfill !== (nextCursor === null ? 'caught_up' : 'pending')) throw mismatch();
  return { accountId, nextCursor };
}

function validProviderCursor(provider, value) {
  if (value === null) return true;
  if (/[\x00-\x20\x7f]/.test(value)) return false;
  if (provider === 'google') return true;
  if (provider !== 'microsoft') return false;
  try {
    const url = new URL(value);
    return url.origin === 'https://graph.microsoft.com' && url.pathname === '/v1.0/me/messages'
      && !url.hash && !url.username && !url.password && Boolean(url.search);
  } catch { return false; }
}

function coordinates(cursor, proof) {
  return {
    ...emailMailboxArchiveBinding(proof),
    kind: cursor.kind, backfill: cursor.backfill, synchronizationPaused: true
  };
}

const scopeFields = ({ workspaceId, sourceManifestSha256, emailPlanSha256, ordinal, batchId }) =>
  [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(emailPlanSha256, 'hex'), ordinal, batchId];

async function snapshot(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT c.identity_batch_id AS "identityBatchId", c.mailbox_ordinal AS "mailboxOrdinal",
    c.mailbox_batch_id AS "mailboxBatchId", c.mailbox_connection_kind AS "mailboxConnectionKind", c.mailbox_key_id AS "mailboxKeyId",
    c.mailbox_envelope_version AS "mailboxEnvelopeVersion", pg_catalog.encode(c.mailbox_archive_sha256,'hex') AS "mailboxArchiveSha256",
    c.kind, c.backfill, c.synchronization_paused AS "synchronizationPaused", c.envelope_version AS version,
    c.key_id AS "keyId", c.nonce, c.tag, c.ciphertext, b.recorded_at AS "recordedAt"
    FROM crm.email_cursors c JOIN crm.import_batches b ON b.workspace_id=c.workspace_id AND b.batch_id=c.batch_id
      AND b.domain=c.domain AND b.manifest_sha256=c.email_plan_sha256 AND b.batch_number=c.ordinal AND b.transform_version=c.transform_version
    WHERE c.workspace_id=$1 AND c.source_manifest_sha256=$2 AND c.email_plan_sha256=$3 AND c.ordinal=$4
      AND c.batch_id=$5 AND b.record_count=1`, scopeFields(scope));
  return row ?? null;
}

async function writeCursor(tx, scope, sealed) {
  const { identityBatchId, version: envelopeVersion, keyId, nonce, tag, ciphertext } = sealed;
  const { rowCount } = await tx.query(`INSERT INTO crm.email_cursors (workspace_id, source_manifest_sha256, email_plan_sha256,
    ordinal, batch_id, identity_batch_id, mailbox_ordinal, mailbox_batch_id, mailbox_connection_kind, mailbox_key_id, mailbox_envelope_version,
    mailbox_archive_sha256, kind, backfill, synchronization_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,pg_catalog.decode($12,'hex'),$13,$14,$15,$16,$17,$18,$19,$20)`,
  [...scopeFields(scope), identityBatchId, ...Object.values(metadata(sealed)), envelopeVersion, keyId, nonce, tag, ciphertext]);
  const { recordedAt: _recordedAt, ...stored } = await snapshot(tx, scope) ?? {};
  if (!isDeepStrictEqual(stored, sealed)) throw mismatch();
  return rowCount;
}

async function useAuthenticatedCursor(scope, row, keyProvider, use) {
  if (!row) throw mismatch();
  const bytes = await withBatchRecordEncryption(keyProvider, encryption => encryption.openBytes(context(scope, row), row));
  try {
    if (row.synchronizationPaused !== true) throw mismatch();
    return await use(bytes, cursorContents(bytes, row));
  } finally { bytes.fill(0); }
}

/** Offline cursor archive. The writing transaction checks the exact authenticated mailbox. */
export function emailCursorSourceIssue(cursor, { mailboxId, connectionKind, provider }) {
  const { accountId, nextCursor } = cursorContents(cursor.bytes, cursor);
  if (accountId !== mailboxId) throw mismatch();
  if (connectionKind !== (cursor.kind === 'native' ? 'native' : 'imap_smtp')) return 'cursor_mailbox_kind_mismatch';
  return validProviderCursor(provider, nextCursor) ? null : 'cursor_provider_value_invalid';
}

export function createEmailCursorRepository({ pool, keyProvider } = {}) {
  const proofFor = (scope, mailboxOrdinal) => proveEmailMailbox(pool, keyProvider, { ...scope, ordinal: mailboxOrdinal });
  const transact = (scope, operation) => withWorkspaceTransaction(pool, scope.workspaceId, operation);
  const read = scope => transact(scope, tx => snapshot(tx, scope));

  function assertIntact(scope, stored, proof) {
    return transact(scope, async tx => {
      await proof.assertUnchanged(tx);
      if (!isDeepStrictEqual(await snapshot(tx, scope), stored)) throw mismatch();
    });
  }

  function inspectCursor(scope, row, use) {
    return useAuthenticatedCursor(scope, row, keyProvider, async (bytes, { accountId, nextCursor }) => {
      const proof = await proofFor(scope, row.mailboxOrdinal);
      if (!proof || proof.mailboxId !== accountId || !validProviderCursor(proof.provider, nextCursor)) throw mismatch();
      const expected = coordinates(row, proof);
      if (row.identityBatchId !== expected.identityBatchId || !isDeepStrictEqual(metadata(row), metadata(expected))) throw mismatch();
      await assertIntact(scope, row, proof);
      return use(bytes, proof);
    });
  }

  async function replay(scope, stored, row, cursor, proof) {
    return useAuthenticatedCursor(scope, stored, keyProvider, async bytes => {
      if (stored.identityBatchId !== row.identityBatchId || !isDeepStrictEqual(metadata(stored), metadata(row))
        || !bytes.equals(cursor.bytes)) throw mismatch();
      await assertIntact(scope, stored, proof);
      return { ...emailCursorCheckpoint(scope), recordedAt: stored.recordedAt.toISOString(), replayed: true };
    });
  }

  async function save(scope, cursor, proof, existingOnly) {
    const row = coordinates(cursor, proof);
    const existing = await read(scope);
    if (existing) return replay(scope, existing, row, cursor, proof);
    if (existingOnly) throw mismatch();
    const aad = context(scope, row);
    const envelope = await withBatchRecordEncryption(keyProvider, async encryption => {
      const sealed = await encryption.sealBytes(aad, cursor.bytes);
      const opened = await encryption.openBytes(aad, sealed);
      try { if (!opened.equals(cursor.bytes)) throw mismatch(); }
      finally { opened.fill(0); }
      return sealed;
    });
    const { checkpoint, stored } = await transact(scope, async tx => {
      await proof.assertUnchanged(tx);
      const checkpoint = await applyImportBatchInTransaction(tx, scope.workspaceId, emailCursorCheckpoint(scope),
        tx => writeCursor(tx, scope, { ...row, ...envelope }));
      return { checkpoint, stored: checkpoint.replayed ? await snapshot(tx, scope) : null };
    });
    if (checkpoint.replayed) return replay(scope, stored, row, cursor, proof);
    return checkpoint;
  }

  function archive(scope, { status, ordinal, diagnostics, cursor }, existingOnly) {
    const report = { status, ordinal, diagnostics, checkpoint: null, synchronizationPaused: true };
    if (!cursor) return report;
    return archiveOperation(async () => {
      const pending = (state, code) => ({ ...report, status: state,
        diagnostics: [...diagnostics, { code, domain: 'cursors', ordinal }] });
      const proof = await proofFor(scope, cursor.mailboxOrdinal);
      if (!proof) return pending('awaiting_mailbox_archive', 'cursor_mailbox_archive_missing');
      const issue = emailCursorSourceIssue(cursor, proof);
      if (issue) return pending('requires_review', issue);
      const checkpoint = await save(scope, cursor, proof, existingOnly);
      const { kind, backfill, mailboxOrdinal } = cursor;
      return { ...report, checkpoint, kind, backfill, mailboxOrdinal, mailboxLifecycle: proof.lifecycle, mailboxOwnerState: proof.ownerState };
    });
  }

  return {
    async importCursor(directory, inventory, selection) {
      const scope = emailCursorPosition(selection);
      return withLegacyEmailCursor(directory, inventory, scope, result => archive(scope, result, false));
    },
    async importPrepared(token, selection, { existingOnly = false } = {}) {
      const scope = emailCursorPosition(selection);
      return withPreparedLegacyEmail(token, 'cursor', scope, result => archive(scope, result, existingOnly));
    },
    async withCursor(selection, use) {
      const scope = emailCursorPosition(selection);
      if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado do cursor de e-mail.');
      return archiveOperation(async () => {
        const row = await read(scope);
        return inspectCursor(scope, row, bytes => use({ workspaceId: scope.workspaceId, ordinal: scope.ordinal,
          mailboxOrdinal: row.mailboxOrdinal, kind: row.kind, backfill: row.backfill, synchronizationPaused: true, bytes }));
      });
    },
    async verifyArchivedRemoteSource(selection, cursor) {
      const scope = emailCursorPosition(selection);
      return archiveOperation(async () => {
        const row = await read(scope);
        return inspectCursor(scope, row, (bytes, proof) => {
          if (!cursor?.bytes || !bytes.equals(cursor.bytes) || row.kind !== cursor.kind || row.backfill !== cursor.backfill
            || row.mailboxOrdinal !== cursor.mailboxOrdinal) throw mismatch();
          return { envelope: archiveEnvelopeProof(row),
            mailboxProof: [proof.ordinal, proof.envelopeVersion, proof.keyId, proof.archiveSha256] };
        });
      });
    }
  };
}
