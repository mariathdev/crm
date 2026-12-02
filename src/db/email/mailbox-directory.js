import { isDeepStrictEqual } from 'node:util';
import { canReadMailbox } from '../../workspace/service-access.js';
import { isLegacyActorId } from '../import/memberships.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const mismatch = () => Object.assign(new Error('O cadastro cifrado da caixa de e-mail não corresponde ao arquivo.'),
  { code: 'EMAIL_MAILBOX_DIRECTORY_INVALID' });
const context = (workspaceId, batchId) => ({ workspaceId, purpose: 'email-mailbox-directory', recordId: batchId });
const visibleText = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit
  && value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);

function validate({ id, name, email, ownerUserId, shared, native, provider, active, lastSyncAt } = {}) {
  if (typeof id !== 'string' || !uuid.test(id) || !visibleText(name, 254) || !visibleText(email, 254)
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !ownerUserId || !isLegacyActorId(ownerUserId)
    || typeof shared !== 'boolean' || typeof native !== 'boolean' || typeof active !== 'boolean'
    || (native ? !['google', 'microsoft'].includes(provider) : provider !== 'custom')
    || (lastSyncAt !== null && !visibleText(lastSyncAt, 64))) throw mismatch();
  return { id, name, email, ownerUserId, shared, native, provider, active, lastSyncAt };
}

export function createEmailMailboxDirectory(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function readEnvelope(tx, workspaceId, batchId) {
    const { rows: [stored] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.email_mailbox_directory WHERE workspace_id=$1 AND mailbox_batch_id=$2`, [workspaceId, batchId]);
    return stored;
  }
  async function* entries(tx, workspaceId, includeArchived) {
    const ids = new Set();
    let afterOrdinal = 0, afterId = null;
    for (;;) {
      const { rows } = await tx.query(`SELECT mailbox.batch_id AS id,mailbox.ordinal,mailbox.lifecycle,mailbox.visibility,mailbox.connection_kind,
        directory.envelope_version AS version,directory.key_id AS "keyId",directory.nonce,directory.tag,directory.ciphertext
        FROM crm.email_mailboxes mailbox
        LEFT JOIN crm.email_mailbox_directory directory ON directory.workspace_id=mailbox.workspace_id
          AND directory.mailbox_batch_id=mailbox.batch_id
        WHERE mailbox.workspace_id=$1 AND ($2::boolean OR mailbox.lifecycle='active')
          AND (mailbox.ordinal,mailbox.batch_id)>($3,$4)
        ORDER BY mailbox.ordinal,mailbox.batch_id LIMIT 40`, [workspaceId, includeArchived, afterOrdinal, afterId]);
      for (const row of rows) {
        if (row.version === null) throw Object.assign(new Error('O cadastro de caixas ainda está pendente de migração.'),
          { status: 409, code: 'EMAIL_MAILBOX_DIRECTORY_INCOMPLETE' });
        const account = validate(await encryption.open(context(workspaceId, row.id), row));
        if (ids.has(account.id) || account.active !== (row.lifecycle === 'active')
          || account.shared !== (row.visibility === 'shared') || account.native !== (row.connection_kind === 'native')) throw mismatch();
        ids.add(account.id);
        yield { account, batchId: row.id, connectionKind: row.connection_kind };
      }
      if (rows.length < 40) break;
      ({ ordinal: afterOrdinal, id: afterId } = rows.at(-1));
    }
  }

  return {
    readEnvelope,
    async verifyEnvelope(workspaceId, batchId, envelope, input) {
      if (!isDeepStrictEqual(validate(await encryption.open(context(workspaceId, batchId), envelope)), validate(input))) throw mismatch();
    },
    async seal(workspaceId, batchId, input) {
      const aad = context(workspaceId, batchId);
      const record = validate(input);
      const envelope = await encryption.seal(aad, record);
      if (!isDeepStrictEqual(validate(await encryption.open(aad, envelope)), record)) throw mismatch();
      return envelope;
    },
    async assertEnvelope(tx, workspaceId, batchId, expected) {
      if (!isDeepStrictEqual(await readEnvelope(tx, workspaceId, batchId), expected)) throw mismatch();
    },
    async recordInTransaction(tx, workspaceId, batchId, { version, keyId, nonce, tag, ciphertext }) {
      const { rowCount } = await tx.query(`INSERT INTO crm.email_mailbox_directory (workspace_id,mailbox_batch_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id,mailbox_batch_id) DO NOTHING`,
      [workspaceId, batchId, version, keyId, nonce, tag, ciphertext]);
      return rowCount === 1;
    },
    async hasMailboxId(tx, workspaceId, accountId) {
      for await (const { account } of entries(tx, workspaceId, true)) {
        if (account.id === accountId) return true;
      }
      return false;
    },
    async listInTransaction(tx, workspaceId, member, { accountId = null, includeArchived = false, archiveCoordinates = false } = {}) {
      const visible = [];
      for await (const { account, batchId, connectionKind } of entries(tx, workspaceId, Boolean(accountId) || includeArchived)) {
        if ((!accountId || accountId === account.id) && canReadMailbox(member, account)) {
          visible.push(archiveCoordinates ? { ...account, batchId, connectionKind }
            : { ...account, syncEnabled: false, verified: false, busy: false });
        }
      }
      return visible;
    }
  };
}
