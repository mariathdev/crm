import { isDeepStrictEqual } from 'node:util';
import { postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const purpose = 'inbox-contact-authority';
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

export function createInboxContactAuthority({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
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
  async function getInTransaction(tx, workspaceId, id) {
    const frozen = await readFrozen(tx, workspaceId, id);
    if (!frozen) return null;
    const current = await latestAssignment(tx, workspaceId, id);
    return current ? { ...frozen, ...current.assignment } : frozen;
  }
  return {
    getInTransaction,
    async assignInTransaction(tx, workspaceId, id, actorId, assignee) {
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
        { before, after, actorId, at: Date.now() });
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
      const scope = context(workspaceId, id);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope, validate(value));
      return withWorkspaceTransaction(pool, workspaceId, async tx => {
        if (!await verifySource(tx)) throw invalid();
        const result = await tx.query(`INSERT INTO crm.inbox_contact_authority(workspace_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id,contact_id) DO NOTHING`,
        [workspaceId, scope.recordId, version, keyId, nonce, tag, ciphertext]);
        const stored = await readFrozen(tx, workspaceId, scope.recordId);
        if (!isDeepStrictEqual(stored, value)) throw invalid();
        return result.rowCount === 1;
      });
    }
  };
}
