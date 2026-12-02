import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { normalizeEmail } from '../../email/service.js';
import { emailImportAuditError } from '../import/audit.js';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { hasImportedActors, identityBatchId, isLegacyActorId, matchesImportedActivity } from '../import/memberships.js';
import { legacyEmailConfigurationMaxBytes, legacyEmailMailboxScope, withLegacyEmailMailbox, withPreparedLegacyEmail } from '../legacy/email.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { archiveEnvelopeProof, withBatchRecordEncryption } from '../core/record-encryption.js';
import { createEmailMailboxDirectory } from './mailbox-directory.js';

const domain = 'caixas-email';
const version = 1;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const headerBytes = 4;
const maxMetadataBytes = 32 * 1024;
const failureMessages = new Map([
  ['RECORD_KEY_UNAVAILABLE', 'A chave do arquivo de caixas de e-mail está indisponível.'],
  ['RECORD_ENVELOPE_INVALID', 'O envelope do arquivo de caixas de e-mail falhou na autenticação.'],
  ['IMPORT_BATCH_CONFLICT', 'O checkpoint diverge da caixa de e-mail aceita.'],
  ['IMPORT_BATCH_COUNT', 'A quantidade gravada diverge do checkpoint da caixa de e-mail.'],
  ['42501', 'O papel PostgreSQL informado não tem acesso ao arquivo de caixas de e-mail.']
]);

function mismatch() {
  return Object.assign(new Error('A caixa de e-mail arquivada diverge da origem, titularidade ou checkpoint verificado.'),
    { code: 'IMPORT_EMAIL_MAILBOX_MISMATCH' });
}

async function archiveOperation(operation) {
  try { return await operation(); }
  catch (error) {
    let code;
    try { code = error?.code; }
    catch { /* Errors from custody and database ports can contain private details. */ }
    if (['IMPORT_EMAIL_MAILBOX_MISMATCH', '23503', '23505', '23514'].includes(code)) throw mismatch();
    const auditError = emailImportAuditError(code);
    if (auditError) throw auditError;
    const message = failureMessages.get(code);
    if (message) throw Object.assign(new Error(message), { code });
    throw Object.assign(new Error('Não foi possível acessar o arquivo cifrado de caixas de e-mail.'), {
      code: 'IMPORT_EMAIL_MAILBOX_ARCHIVE_FAILED'
    });
  }
}

export function emailMailboxPosition(selection) {
  const scope = legacyEmailMailboxScope(selection);
  const { workspaceId, sourceManifestSha256, emailPlanSha256, ordinal } = scope;
  return { ...scope,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256),
    batchId: deterministicImportBatchId(['follow-leadz.crm.email-mailbox-batch', version, workspaceId, emailPlanSha256, ordinal]) };
}

export function emailMailboxCheckpoint(scope) {
  return { batchId: scope.batchId, domain, batchNumber: scope.ordinal, transformVersion: version,
    manifestSha256: scope.emailPlanSha256, expectedCount: 1 };
}

function metadata({ visibility, lifecycle, verification, ownerState, connectionKind, nativeGrant,
  synchronizationPaused, sendPaused, nativeActivationPaused }) {
  return { visibility, lifecycle, verification, ownerState, connectionKind, nativeGrant,
    synchronizationPaused, sendPaused, nativeActivationPaused };
}

function context(scope, row) {
  return { workspaceId: scope.workspaceId, purpose: 'email-mailbox',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.emailPlanSha256, scope.identityBatchId, scope.ordinal,
      scope.batchId, ...Object.values(metadata(row))]) };
}

function privateFields(value) {
  const { id, ownerId, source } = value ?? {};
  if (typeof id !== 'string' || !uuid.test(id) || !ownerId || !isLegacyActorId(ownerId) || !source
    || ['createdAt', 'updatedAt', 'verifiedAt', 'lastSyncAt', 'lastError'].some(field =>
      source[field] !== null && (typeof source[field] !== 'string' || source[field].includes('\0')))) throw mismatch();
  const { createdAt, updatedAt, verifiedAt, lastSyncAt, lastError } = source;
  return { id, ownerId, source: { createdAt, updatedAt, verifiedAt, lastSyncAt, lastError } };
}

function encode(mailbox) {
  const { bytes } = mailbox;
  if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > legacyEmailConfigurationMaxBytes) throw mismatch();
  const values = Buffer.from(JSON.stringify(privateFields(mailbox)));
  try {
    if (values.length > maxMetadataBytes) throw mismatch();
    const header = Buffer.alloc(headerBytes);
    header.writeUInt32BE(values.length);
    return Buffer.concat([header, values, bytes]);
  } finally { values.fill(0); }
}

function decode(plaintext) {
  if (plaintext.length <= headerBytes) throw mismatch();
  const size = plaintext.readUInt32BE();
  const end = headerBytes + size;
  const bytes = plaintext.subarray(end);
  if (!size || size > maxMetadataBytes || !bytes.length || bytes.length > legacyEmailConfigurationMaxBytes) throw mismatch();
  let values;
  try { values = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext.subarray(headerBytes, end))); }
  catch { throw mismatch(); }
  return { ...privateFields(values), bytes };
}

function nativeCoordinates(bytes, lifecycle) {
  try {
    const { native, provider, email, oauthAccountId: grantId } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (native === true && ['google', 'microsoft'].includes(provider) && normalizeEmail(email) === email
      && (lifecycle === 'archived' ? grantId === null : typeof grantId === 'string' && grantId.length > 0
        && grantId.length <= 2048 && grantId.isWellFormed() && !/[\x00-\x1f\x7f]/.test(grantId))) return { provider, email, grantId };
  } catch { /* Recovery errors must exclude private configuration. */ }
  throw mismatch();
}

function mailboxAddress(bytes) {
  try {
    const { email } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (normalizeEmail(email) === email) return email;
  } catch { /* Configuration details stay within the reader. */ }
  throw mismatch();
}

function mailboxDirectoryEntry(row, mailbox) {
  let config;
  try { config = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(mailbox.bytes)); }
  catch { throw mismatch(); }
  const email = mailboxAddress(mailbox.bytes);
  const native = row.connectionKind === 'native';
  const name = typeof config.name === 'string' ? config.name.trim() : '';
  const lastSyncAt = mailbox.source.lastSyncAt;
  return { id: mailbox.id, name: name && name.isWellFormed() && name.length <= 254 && !/[\u0000-\u001f\u007f]/.test(name) ? name : email,
    email, ownerUserId: mailbox.ownerId, shared: row.visibility === 'shared', native,
    provider: native ? nativeCoordinates(mailbox.bytes, row.lifecycle).provider : 'custom', active: row.lifecycle === 'active',
    lastSyncAt: typeof lastSyncAt === 'string' && lastSyncAt.length <= 64 && /^[\dT:Z.+-]+$/.test(lastSyncAt) ? lastSyncAt : null };
}

const scopeFields = ({ workspaceId, sourceManifestSha256, emailPlanSha256, ordinal, identityBatchId, batchId }) =>
  [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(emailPlanSha256, 'hex'), ordinal, identityBatchId, batchId];

async function snapshot(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT m.visibility, m.lifecycle, m.verification, m.owner_state AS "ownerState",
    m.connection_kind AS "connectionKind", m.native_grant AS "nativeGrant",
    m.synchronization_paused AS "synchronizationPaused", m.send_paused AS "sendPaused", m.native_activation_paused AS "nativeActivationPaused",
    m.envelope_version AS version, m.key_id AS "keyId", m.nonce, m.tag, m.ciphertext, b.recorded_at AS "recordedAt"
    FROM crm.email_mailboxes m JOIN crm.import_batches b ON b.workspace_id=m.workspace_id AND b.batch_id=m.batch_id
      AND b.domain=m.domain AND b.manifest_sha256=m.email_plan_sha256 AND b.batch_number=m.ordinal AND b.transform_version=m.transform_version
    WHERE m.workspace_id=$1 AND m.source_manifest_sha256=$2 AND m.email_plan_sha256=$3 AND m.ordinal=$4
      AND m.identity_batch_id=$5 AND m.batch_id=$6 AND b.record_count=1`, scopeFields(scope));
  return row ?? null;
}

async function verifyOwner(tx, scope, ownerId, ownerState) {
  if (!await hasImportedActors(tx, scope, [ownerId])
    || !await matchesImportedActivity(tx, scope, [[ownerId, ownerState === 'active']])) throw mismatch();
}

async function useAuthenticatedMailbox(scope, row, keyProvider, verify, use) {
  const plaintext = await withBatchRecordEncryption(keyProvider, encryption => encryption.openBytes(context(scope, row), row));
  try {
    if (row.synchronizationPaused !== true || row.sendPaused !== true || row.nativeActivationPaused !== true) throw mismatch();
    const recovered = decode(plaintext);
    await verify(recovered.ownerId, row.ownerState);
    return await use(metadata(row), recovered, plaintext, row.recordedAt, row);
  } finally { plaintext.fill(0); }
}

/** Authenticate outside the writer transaction and bind subsequent writes to the same archive and identity. */
export async function proveEmailMailbox(pool, keyProvider, selection, { includeAddress = false, includeSourceUpdatedAt = false } = {}) {
  const scope = emailMailboxPosition(selection);
  const transact = operation => withWorkspaceTransaction(pool, scope.workspaceId, operation);
  const row = await transact(tx => snapshot(tx, scope));
  if (!row) return null;
  const assertUnchanged = (tx, ownerId) => verifyMailboxSnapshot(tx, scope, row, ownerId);
  return useAuthenticatedMailbox(scope, row, keyProvider, ownerId => transact(tx => assertUnchanged(tx, ownerId)),
    ({ connectionKind, lifecycle, ownerState }, mailbox) => {
    const native = connectionKind === 'native' ? nativeCoordinates(mailbox.bytes, lifecycle) : null;
    const fields = [row.visibility, row.lifecycle, row.verification, row.ownerState, row.nativeGrant].join('|') + '|';
    const archiveSha256 = createHash('sha256').update(fields).update(row.nonce).update(row.tag).update(row.ciphertext).digest('hex');
    const { ownerId } = mailbox;
    return { mailboxId: mailbox.id, connectionKind, lifecycle, ownerState, provider: native?.provider ?? null,
      ...(includeAddress && { address: native?.email ?? mailboxAddress(mailbox.bytes) }),
      ...(includeSourceUpdatedAt && { sourceUpdatedAt: mailbox.source.updatedAt }),
      archiveSha256, identityBatchId: scope.identityBatchId,
      ordinal: scope.ordinal, batchId: scope.batchId, keyId: row.keyId, envelopeVersion: row.version,
      assertUnchanged: tx => assertUnchanged(tx, ownerId) };
  });
}

export function emailMailboxArchiveBinding(proof) {
  return { identityBatchId: proof.identityBatchId, mailboxOrdinal: proof.ordinal, mailboxBatchId: proof.batchId,
    mailboxConnectionKind: proof.connectionKind, mailboxKeyId: proof.keyId, mailboxEnvelopeVersion: proof.envelopeVersion,
    mailboxArchiveSha256: proof.archiveSha256 };
}

async function verifyMailboxSnapshot(tx, scope, row, ownerId) {
  if (!isDeepStrictEqual(await snapshot(tx, scope), row)) throw mismatch();
  await verifyOwner(tx, scope, ownerId, row.ownerState);
}

async function writeMailbox(tx, scope, ownerId, sealed) {
  await verifyOwner(tx, scope, ownerId, sealed.ownerState);
  const { version: envelopeVersion, keyId, nonce, tag, ciphertext } = sealed;
  const { rowCount } = await tx.query(`INSERT INTO crm.email_mailboxes (workspace_id, source_manifest_sha256, email_plan_sha256, ordinal,
    identity_batch_id, batch_id, visibility, lifecycle, verification, owner_state, connection_kind, native_grant,
    synchronization_paused, send_paused, native_activation_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
  [...scopeFields(scope), ...Object.values(metadata(sealed)), envelopeVersion, keyId, nonce, tag, ciphertext]);
  const saved = await snapshot(tx, scope);
  if (!saved) throw mismatch();
  const { recordedAt: _recordedAt, ...stored } = saved;
  if (!isDeepStrictEqual(stored, sealed)) throw mismatch();
  return rowCount;
}

/** Offline workspace archive. Plaintext is borrowed for the duration of an authorized read. */
export function createEmailMailboxRepository({ pool, keyProvider } = {}) {
  const directory = createEmailMailboxDirectory(keyProvider);
  async function readAuthenticated(scope, use, allowMissing = false) {
    const transact = operation => withWorkspaceTransaction(pool, scope.workspaceId, operation);
    const row = await transact(tx => snapshot(tx, scope));
    if (!row && allowMissing) return null;
    if (!row) throw mismatch();
    return useAuthenticatedMailbox(scope, row, keyProvider,
      ownerId => transact(tx => verifyMailboxSnapshot(tx, scope, row, ownerId)), use);
  }

  async function save(scope, mailbox, row, existingOnly) {
    const checkpoint = emailMailboxCheckpoint(scope);
    const { workspaceId, batchId } = scope;
    const entry = mailboxDirectoryEntry(row, mailbox);
    const transact = operation => withWorkspaceTransaction(pool, workspaceId, operation);
    const sealDirectory = () => directory.seal(workspaceId, batchId, entry);
    const readDirectory = async () => {
      const stored = await transact(tx => directory.readEnvelope(tx, workspaceId, batchId));
      if (stored) await directory.verifyEnvelope(workspaceId, batchId, stored, entry);
      return stored;
    };
    const plaintext = encode(mailbox);
    const match = async (stored, recovered, bytes, recordedAt, storedRow) => {
      if (!isDeepStrictEqual(stored, row) || !bytes.equals(plaintext)) throw mismatch();
      const storedEntry = await readDirectory();
      const newEntry = !storedEntry && !existingOnly ? await sealDirectory() : null;
      const assertSnapshot = async (tx, envelope) => {
        await verifyMailboxSnapshot(tx, scope, storedRow, recovered.ownerId);
        await directory.assertEnvelope(tx, workspaceId, batchId, envelope);
      };
      if (!newEntry) await transact(tx => assertSnapshot(tx, storedEntry));
      else {
        const inserted = await transact(async tx => {
          await verifyMailboxSnapshot(tx, scope, storedRow, recovered.ownerId);
          return directory.recordInTransaction(tx, workspaceId, batchId, newEntry);
        });
        if (!inserted) {
          const winner = await readDirectory();
          if (!winner) throw mismatch();
          await transact(tx => assertSnapshot(tx, winner));
        }
      }
      return { ...checkpoint, recordedAt: recordedAt.toISOString(), replayed: true };
    };
    try {
      const existing = await readAuthenticated(scope, match, true);
      if (existing) return existing;
      if (existingOnly) throw mismatch();
      const aad = context(scope, row);
      const envelope = await withBatchRecordEncryption(keyProvider, async encryption => {
        const sealed = await encryption.sealBytes(aad, plaintext);
        const opened = await encryption.openBytes(aad, sealed);
        try { if (!opened.equals(plaintext)) throw mismatch(); }
        finally { opened.fill(0); }
        return sealed;
      });
      const directoryEnvelope = await sealDirectory();
      const saved = await applyImportBatch(pool, workspaceId, checkpoint, async tx => {
        const written = await writeMailbox(tx, scope, mailbox.ownerId, { ...row, ...envelope });
        if (!await directory.recordInTransaction(tx, workspaceId, batchId, directoryEnvelope)) throw mismatch();
        return written;
      });
      return saved.replayed ? await readAuthenticated(scope, match) : saved;
    } finally { plaintext.fill(0); }
  }

  function archive(scope, { status, ordinal, diagnostics, mailbox }, existingOnly) {
    if (!mailbox) return { status, ordinal, diagnostics, checkpoint: null };
    return archiveOperation(async () => {
      const row = metadata({ ...mailbox, synchronizationPaused: true, sendPaused: true, nativeActivationPaused: true });
      if (row.nativeGrant === 'awaiting_verification') {
        diagnostics = [...diagnostics, { code: 'account_native_grant_unverified', domain: 'accounts', ordinal }];
      }
      const checkpoint = await save(scope, mailbox, row, existingOnly);
      return { status: diagnostics.length ? 'requires_review' : 'ready', ordinal, diagnostics, checkpoint, ...row };
    });
  }

  return {
    async importMailbox(directory, inventory, selection, custody) {
      const scope = emailMailboxPosition(selection);
      return withLegacyEmailMailbox(directory, inventory, scope, custody, result => archive(scope, result, false));
    },
    async importPrepared(token, selection, { existingOnly = false } = {}) {
      const scope = emailMailboxPosition(selection);
      return withPreparedLegacyEmail(token, 'mailbox', scope, result => archive(scope, result, existingOnly));
    },
    async withMailbox(selection, use) {
      const scope = emailMailboxPosition(selection);
      if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado da caixa de e-mail.');
      return archiveOperation(() => readAuthenticated(scope, (row, mailbox) => use({ ...row, ...mailbox,
        workspaceId: scope.workspaceId, ordinal: scope.ordinal })));
    },
    async readNativeGrantEvidence(selection) {
      const scope = emailMailboxPosition(selection);
      return archiveOperation(() => readAuthenticated(scope, ({ connectionKind, ownerState, lifecycle }, { id, ownerId, bytes },
        _plaintext, _recordedAt, row) => ({
        mailboxId: id, ownerId, ownerState, lifecycle, connectionKind, envelope: archiveEnvelopeProof(row),
        ...(connectionKind === 'native' ? nativeCoordinates(bytes, lifecycle) : {})
      })));
    }
  };
}
