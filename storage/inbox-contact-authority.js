import { isDeepStrictEqual } from 'node:util';
import { isContactOptOutMessage } from '../contact-normalization.js';
import { openMessage } from './contact-messages.js';
import { nativeDemoContactSource } from './inbox-contact-addresses.js';
import { createInboxRestoreSuppressions } from './inbox-restore-suppressions.js';
import { postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const purpose = 'inbox-contact-authority';
export const whatsAppReceivedKind = live => live ? 'postgres:whatsapp-live' : 'postgres:whatsapp-history';
const userId = /^(?:owner|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const invalid = () => Object.assign(new Error('O contexto de acesso do contato é inválido.'), { code: 'INBOX_AUTHORITY_INVALID' });

function validate(value) {
  if (!value || !Object.hasOwn(value, 'assignedUserId') || !Object.hasOwn(value, 'assignedUserName')
    || Object.keys(value).length !== 3 || typeof value.suppressed !== 'boolean'
    || (value.assignedUserId !== null && (typeof value.assignedUserId !== 'string' || !userId.test(value.assignedUserId)))
    || (value.assignedUserName !== null && (typeof value.assignedUserName !== 'string'
      || value.assignedUserName.length > 256 || !value.assignedUserName.isWellFormed()))) throw invalid();
  return value;
}

const inboundContext = (workspaceId, contactId, messageId, receipt) => ({ workspaceId, purpose: 'inbox-contact-inbound-policy',
  recordId: JSON.stringify([contactId, messageId, ...(receipt ? [receipt.channelId, receipt.digest] : [])]) });

export async function openInboxInboundProof(encryption, workspaceId, contactId, messageId, row, { body, metadata }) {
  const proof = await encryption.open(inboundContext(workspaceId, contactId, messageId, row.channelId ? row : null), row);
  const { suppressed, live } = proof;
  const expected = row.channelId ? whatsAppReceivedKind(live) : nativeDemoContactSource;
  if (metadata?.receivedKind !== expected || typeof suppressed !== 'boolean' ||
    (row.channelId && (typeof live !== 'boolean' || metadata.channelId !== row.channelId)) ||
    (live !== false && !suppressed && isContactOptOutMessage(body))) throw invalid();
  return suppressed;
}

export function createInboxContactAuthority({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  const restoredSuppressions = createInboxRestoreSuppressions(keyProvider);
  const context = (workspaceId, id) => ({ workspaceId, purpose, recordId: postgresRecordId(id) });
  const revisionContext = (workspaceId, id, revision) => ({ workspaceId, purpose: 'inbox-contact-assignment',
    recordId: JSON.stringify([postgresRecordId(id), String(revision)]) });
  async function readFrozen(tx, workspaceId, id) {
    const scope = context(workspaceId, id);
    const { rows: [row] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_authority WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, scope.recordId]);
    return row ? validate(await encryption.open(scope, row)) : null;
  }
  async function latestAssignment(tx, workspaceId, id) {
    const { rows: [row] } = await tx.query(`SELECT revision,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_assignments WHERE workspace_id=$1 AND contact_id=$2
      ORDER BY revision DESC LIMIT 1`, [workspaceId, postgresRecordId(id)]);
    if (!row) return null;
    const { before, after, actorId, at } = await encryption.open(revisionContext(workspaceId, id, row.revision), row);
    if (typeof actorId !== 'string' || !userId.test(actorId) || !Number.isSafeInteger(at)) throw invalid();
    const previous = validate({ ...before, suppressed: false });
    const current = validate({ ...after, suppressed: false });
    if (previous.assignedUserId === current.assignedUserId && previous.assignedUserName === current.assignedUserName) throw invalid();
    const { assignedUserId, assignedUserName } = current;
    return { assignment: { assignedUserId, assignedUserName }, revision: Number(row.revision) };
  }
  async function isSuppressedByInbound(tx, workspaceId, id) {
    const contactId = postgresRecordId(id);
    const { rows: [row] } = await tx.query(`SELECT m.id::text,m.created_at,m.direction,m.envelope_version AS message_version,
      m.key_id AS message_key_id,m.nonce AS message_nonce,m.tag AS message_tag,m.ciphertext AS message_ciphertext,
      m.workflow_run_command_id,
      inbound.envelope_version AS version,inbound.key_id AS "keyId",inbound.nonce,inbound.tag,inbound.ciphertext,
      inbound.whatsapp_channel_id AS "channelId",inbound.whatsapp_receipt_digest AS digest
      FROM crm.inbox_postgres_inbound inbound JOIN crm.messages m ON m.workspace_id=inbound.workspace_id
        AND m.inbox_inbound_id=inbound.message_id AND m.contact_id=inbound.contact_id
      WHERE inbound.workspace_id=$1 AND inbound.contact_id=$2 ORDER BY inbound.message_id DESC LIMIT 1`, [workspaceId, contactId]);
    if (!row) return false;
    const message = await openMessage(encryption, workspaceId, contactId, row.id, row);
    return openInboxInboundProof(encryption, workspaceId, contactId, row.id, row, message);
  }
  async function getInTransaction(tx, workspaceId, id) {
    const frozen = await readFrozen(tx, workspaceId, id);
    if (!frozen) return null;
    const current = await latestAssignment(tx, workspaceId, id);
    const suppressed = frozen.suppressed || await isSuppressedByInbound(tx, workspaceId, id)
      || await restoredSuppressions.active(tx, workspaceId, id);
    return { ...frozen, ...current?.assignment, suppressed };
  }
  async function registerInTransaction(tx, workspaceId, id, value) {
    const scope = context(workspaceId, id);
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope, validate(value));
    const result = await tx.query(`INSERT INTO crm.inbox_contact_authority(workspace_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id,contact_id) DO NOTHING`,
    [workspaceId, scope.recordId, version, keyId, nonce, tag, ciphertext]);
    const stored = await readFrozen(tx, workspaceId, scope.recordId);
    if (!isDeepStrictEqual(stored, value)) throw invalid();
    return result.rowCount === 1;
  }
  return {
    getInTransaction,
    captureRestoredSuppression: (tx, workspaceId, id) => restoredSuppressions.capture(tx, workspaceId, id, getInTransaction),
    applyRestoredSuppression: restoredSuppressions.apply,
    verifyRestoredSuppressions: restoredSuppressions.verifyRestored,
    hasRestoredSuppressions: restoredSuppressions.has,
    registerInTransaction,
    async assertAddressCoverage(tx, workspaceId) {
      const { rowCount } = await tx.query(`SELECT 1 FROM crm.inbox_contact_addresses indexed
        LEFT JOIN crm.inbox_contact_authority authority ON authority.workspace_id=indexed.workspace_id AND authority.contact_id=indexed.contact_id
        WHERE indexed.workspace_id=$1 AND authority.contact_id IS NULL LIMIT 1`, [workspaceId]);
      if (rowCount) throw Object.assign(new Error('Importe os vínculos dos contatos antes de iniciar o escritor PostgreSQL.'),
        { code: 'INBOX_AUTHORITY_IMPORT_REQUIRED' });
    },
    async recordInboundInTransaction(tx, workspaceId, contact, message, body, receipt = null) {
      const contactId = postgresRecordId(contact);
      const messageId = postgresRecordId(message);
      const prior = await isSuppressedByInbound(tx, workspaceId, contactId);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(
        inboundContext(workspaceId, contactId, messageId, receipt),
        { suppressed: prior || (receipt?.live !== false && isContactOptOutMessage(body)), ...(receipt && { live: receipt.live }) });
      await tx.query(`INSERT INTO crm.inbox_postgres_inbound
        (workspace_id,contact_id,message_id,envelope_version,key_id,nonce,tag,ciphertext,whatsapp_channel_id,whatsapp_receipt_digest)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [workspaceId, contactId, messageId, version, keyId, nonce, tag, ciphertext,
        receipt?.channelId ?? null, receipt?.digest ?? null]);
    },
    async hasInbound(tx, workspaceId) {
      return (await tx.query('SELECT 1 FROM crm.inbox_postgres_inbound WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0;
    },
    async assignInTransaction(tx, workspaceId, id, actorId, assignee, at = Date.now()) {
      const contactId = postgresRecordId(id);
      await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, contactId]);
      const frozen = await readFrozen(tx, workspaceId, id);
      if (!frozen || typeof actorId !== 'string' || !userId.test(actorId)) throw invalid();
      const latest = await latestAssignment(tx, workspaceId, id);
      const current = latest?.assignment ?? frozen;
      const before = { assignedUserId: current.assignedUserId, assignedUserName: current.assignedUserName };
      const after = { assignedUserId: assignee?.id ?? null, assignedUserName: assignee?.name ?? assignee?.email ?? null };
      if (isDeepStrictEqual(before, after)) return after;
      validate({ ...after, suppressed: frozen.suppressed });
      const revision = (latest?.revision ?? 0) + 1;
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(revisionContext(workspaceId, id, revision),
        { before, after, actorId, at });
      await tx.query(`INSERT INTO crm.inbox_contact_assignments
        (workspace_id,contact_id,revision,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [workspaceId, contactId, revision, version, keyId, nonce, tag, ciphertext]);
      return after;
    },
    hasAssignments(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_assignments WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    },
    async listIdsInTransaction(tx, workspaceId, after) {
      const { rows } = await tx.query(`SELECT contact_id::text AS id FROM crm.inbox_contact_authority
        WHERE workspace_id=$1 AND contact_id>$2 ORDER BY contact_id LIMIT 50`, [workspaceId, postgresRecordId(after)]);
      return rows.map(row => row.id);
    },
    async importFrozen(workspaceId, id, value, verifySource) {
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        if (!await verifySource(tx)) throw invalid();
        return registerInTransaction(tx, workspaceId, id, value);
      });
    }
  };
}
