import { withEmailRecoveryAudit } from './import-audit.js';
import { verifyLegacyEmailArchiveSnapshot } from './legacy-email-import.js';
import { prepareLegacyEmailLeadScope, verifyLegacyEmailLeadSnapshot } from './legacy-email-leads.js';
import { prepareLegacyEmailRemoteScope, verifyLegacyEmailRemoteSnapshot } from './legacy-email-remote.js';

const reasons = new Set([
  'EMAIL_RECOVERY_PORTS_REQUIRED', 'EMAIL_RECOVERY_SCOPE_INVALID', 'EMAIL_RECOVERY_ARCHIVE_SOURCE_UNVERIFIED',
  'EMAIL_IMPORT_AUDIT_REQUIRED', 'EMAIL_IMPORT_WRITER_REQUIRED', 'EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'EMAIL_IMPORT_AUDIT_SESSION_LOST', 'EMAIL_IMPORT_AUDIT_READ_ONLY_REQUIRED', 'EMAIL_IMPORT_DESTINATION_MISMATCH', 'EMAIL_LEAD_SCOPE_INVALID',
  'EMAIL_LEAD_DESTINATION_MISMATCH', 'EMAIL_REMOTE_SOURCE_MISMATCH', 'EMAIL_REMOTE_ARCHIVE_MISMATCH',
  'NATIVE_EMAIL_GRANT_SCOPE_INVALID', 'NATIVE_EMAIL_GRANT_ARCHIVE_MISMATCH', 'OAUTH_INSTALLATION_CUSTODY_REQUIRED',
  'LEGACY_EMAIL_INVALID', 'LEGACY_EMAIL_READ_FAILED', 'LEGACY_EMAIL_AUTHENTICATION_FAILED', 'LEGACY_COPY_CHANGED',
  'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INBOX_INVALID', 'LEGACY_INVENTORY_MISMATCH', 'IMPORT_CONTACTS_MISMATCH',
  'IMPORT_OAUTH_GRANT_MISMATCH', 'IMPORT_OAUTH_GRANT_ARCHIVE_FAILED', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE',
  ...['MAILBOX', 'CURSOR', 'MESSAGE', 'ATTACHMENT'].flatMap(kind =>
    [`IMPORT_EMAIL_${kind}_MISMATCH`, `IMPORT_EMAIL_${kind}_ARCHIVE_FAILED`]),
  '42501', '25006'
]);
const holding = new Set(['pending', 'ambiguous', 'divergent']);
const domainKinds = { accounts: 'mailbox', cursors: 'cursor', messages: 'message', attachments: 'attachment' };
const superseded = new Set(['account_native_grant_unverified', 'message_send_requires_reconciliation',
  'message_sent_copy_requires_reconciliation']);

function recoveryError(code) {
  return Object.assign(new Error('A recuperação offline do e-mail não pôde ser verificada.'), { code });
}

function diagnosticBoundary() {
  const sanitized = new WeakSet();
  return async (position, use) => {
    try { return await use(); }
    catch (error) {
      if (sanitized.has(error)) throw error;
      let reason = 'RECOVERY_FAILED';
      try {
        const code = error?.code;
        if (reasons.has(code)) reason = code;
      }
      catch { /* Dependency failures may contain private data. */ }
      const safe = Object.freeze(Object.assign(recoveryError('EMAIL_RECOVERY_VERIFICATION_FAILED'),
        { position: Object.freeze(position), reason }));
      sanitized.add(safe);
      throw safe;
    }
  };
}

function recoveryFindings(archive, evidence) {
  const findings = [];
  const add = (kind, ordinal, stage, code) => findings.push({ kind, ordinal, stage, code });
  for (const { kind, ordinal, status } of archive.pending) add(kind, ordinal, 'archive', status);
  for (const { domain, ordinal, code } of archive.diagnostics) {
    if (!superseded.has(code)) add(domainKinds[domain], ordinal, 'archive', code);
  }
  for (const { messageOrdinal } of archive.attachmentGaps) add('message', messageOrdinal, 'archive', 'attachment_count_requires_review');
  for (const { ordinal, status, code, renewalRequired } of evidence.nativeMailboxes) {
    if (holding.has(status)) add('mailbox', ordinal, 'grant', code);
    if (renewalRequired) add('mailbox', ordinal, 'grant', 'grant_renewal_required');
  }
  for (const [stage, rows] of Object.entries(evidence.messages)) {
    for (const { ordinal, status, code } of rows) {
      if (holding.has(status)) add('message', ordinal, stage, code);
    }
  }
  return findings;
}

/** Decide which archived records can be recovered and which evidence requires review, without activating email. */
export async function verifyLegacyEmailRecovery(ports, directory, inventory, options) {
  const at = diagnosticBoundary();
  const { remoteScope, leadScope } = await at({ stage: 'source' }, async () => {
    const { workspaceId, asOf, batchSize } = options ?? {};
    if (!Number.isSafeInteger(asOf)) throw recoveryError('EMAIL_RECOVERY_SCOPE_INVALID');
    const manifest = structuredClone(inventory);
    const remoteScope = await prepareLegacyEmailRemoteScope(directory, manifest, { workspaceId, asOf });
    const leadScope = await prepareLegacyEmailLeadScope(directory, manifest, { workspaceId, batchSize }, remoteScope.prepared);
    return { remoteScope, leadScope };
  });
  const { selection, prepared, native, mail } = remoteScope;
  const { workspaceId } = selection;
  return at({ workspaceId, stage: 'destination' }, async () => {
    const { pool, auditPool, keyProvider, platformPool, platformKeyProvider, legacyCustody } = ports ?? {};
    const databases = [pool, auditPool, ...(platformPool ? [platformPool] : [])];
    if (!pool || !auditPool || !keyProvider || new Set(databases).size !== databases.length ||
      (platformPool && (!platformKeyProvider || platformKeyProvider === keyProvider))) throw recoveryError('EMAIL_RECOVERY_PORTS_REQUIRED');
    return withEmailRecoveryAudit({ pool, auditPool, platformPool }, ({ pool: runtime, platformPool: central, audit }) => {
      const dependencies = { pool: runtime, keyProvider, platformPool: central, platformKeyProvider };
      const examine = async token => {
        const archive = await at({ workspaceId, stage: 'archive' }, () =>
          verifyLegacyEmailArchiveSnapshot(prepared, selection, token, dependencies, audit, at));
        const { messages: leads, replies } = await at({ workspaceId, stage: 'lead' }, () =>
          verifyLegacyEmailLeadSnapshot(directory, leadScope, dependencies, audit, at, true, token));
        const { remote, deliveries, native: bindings } = await at({ workspaceId, stage: 'remote' }, () =>
          verifyLegacyEmailRemoteSnapshot(remoteScope, dependencies, audit, at, { delivery: true, token, recovery: true }));
        const evidence = { nativeMailboxes: bindings.mailboxes, messages: { lead: leads, reply: replies, remote, delivery: deliveries } };
        const findings = recoveryFindings(archive, evidence);
        const status = archive.status !== 'ready' ? 'not_applicable' : findings.length ? 'requires_review' : 'verified_paused';
        const { status: sourceStatus, sourceTotals, archived } = archive;
        return { ...selection, inboxPlanSha256: leadScope.inboxPlanSha256, batchSize: leadScope.batchSize, asOf: native.asOf,
          status, archive: { sourceStatus, sourceTotals, archived }, findings, evidence,
          deliveryPaused: true, sendPaused: true, synchronizationPaused: true, publicationPaused: true,
          nativeActivationPaused: true, renewalPaused: true, resourcesPaused: true };
      };
      return mail.status === 'ready' ? prepared.authorize(legacyCustody, open => open(workspaceId, examine)) : examine(null);
    });
  });
}
