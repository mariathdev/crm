import { isDeepStrictEqual } from 'node:util';
import { postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const failure = () => Object.assign(new Error('A apresentação do contato diverge da cópia aceita.'),
  { code: 'INBOX_DISPLAY_MISMATCH' });
const text = (value, limit) => typeof value === 'string' && value.length <= limit && value.isWellFormed();

function validate(record) {
  const { handoff, draft, created_at, created_source, labels } = record ?? {};
  if (typeof handoff !== 'boolean' || (draft !== null && !text(draft, 16000))
    || (created_at !== null && !text(created_at, 64)) || !text(created_source, 64)
    || !Array.isArray(labels) || labels.some(label => !text(label, 80))) throw failure();
  return { handoff, draft, created_at, created_source, labels };
}

export function createInboxContactDisplay({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  const context = (workspaceId, id) => ({ workspaceId, purpose: 'inbox-contact-display', recordId: postgresRecordId(id) });

  async function readInTransaction(tx, workspaceId, id) {
    const scope = context(workspaceId, id);
    const { rows: [row] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_display WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, scope.recordId]);
    if (!row) throw failure();
    return validate(await encryption.open(scope, row));
  }

  return {
    readInTransaction,
    async assertImported(workspaceId) {
      const result = await withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`SELECT 1 FROM crm.inbox_contact_authority authority
        LEFT JOIN crm.inbox_contact_display display ON display.workspace_id=authority.workspace_id AND display.contact_id=authority.contact_id
        WHERE authority.workspace_id=$1 AND display.contact_id IS NULL LIMIT 1`, [workspaceId]));
      if (result.rowCount) throw Object.assign(new Error('Importe a apresentação dos contatos com o CRM parado.'), { code: 'INBOX_DISPLAY_IMPORT_REQUIRED' });
    },
    async importInTransaction(tx, workspaceId, id, data) {
      const scope = context(workspaceId, id);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope, validate(data));
      if (ciphertext.length > 4 * 1024 * 1024) {
        throw Object.assign(new Error('A apresentação do contato excede o tamanho permitido.'), { code: 'INBOX_DISPLAY_LIMIT' });
      }
      const inserted = await tx.query(`INSERT INTO crm.inbox_contact_display
        (workspace_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id,contact_id) DO NOTHING`,
      [workspaceId, scope.recordId, version, keyId, nonce, tag, ciphertext]);
      if (!inserted.rowCount && !isDeepStrictEqual(await readInTransaction(tx, workspaceId, id), data)) throw failure();
    }
  };
}
