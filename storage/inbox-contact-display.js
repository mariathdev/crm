import { isDeepStrictEqual } from 'node:util';
import { postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';
import { isLegacyActorId } from './import-memberships.js';

const failure = () => Object.assign(new Error('A apresentação do contato diverge da cópia aceita.'),
  { code: 'INBOX_DISPLAY_MISMATCH' });
const text = (value, limit) => typeof value === 'string' && value.length <= limit && value.isWellFormed();
const labelKey = value => value.normalize('NFC').toLocaleLowerCase('pt-BR');
const validLabels = labels => Array.isArray(labels) && labels.every(label => text(label, 80));

function validate(record) {
  const { handoff, draft, created_at, created_source, labels } = record ?? {};
  if (typeof handoff !== 'boolean' || (draft !== null && !text(draft, 16000))
    || (created_at !== null && !text(created_at, 64)) || !text(created_source, 64)
    || !validLabels(labels)) throw failure();
  return { handoff, draft, created_at, created_source, labels };
}

export function createInboxContactDisplay({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  const context = (workspaceId, id) => ({ workspaceId, purpose: 'inbox-contact-display', recordId: postgresRecordId(id) });
  const historyContext = (workspaceId, id, revision) => ({
    workspaceId, purpose: 'inbox-contact-label-history', recordId: JSON.stringify([postgresRecordId(id), String(revision)])
  });

  async function readFrozen(tx, workspaceId, id) {
    const scope = context(workspaceId, id);
    const { rows: [row] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_display WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, scope.recordId]);
    if (!row) throw failure();
    return validate(await encryption.open(scope, row));
  }

  async function latestLabels(tx, workspaceId, id) {
    const { rows: [row] } = await tx.query(`SELECT revision,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_label_history WHERE workspace_id=$1 AND contact_id=$2
      ORDER BY revision DESC LIMIT 1`, [workspaceId, postgresRecordId(id)]);
    if (!row) return null;
    const { labels, actorId, at } = await encryption.open(historyContext(workspaceId, id, row.revision), row);
    if (!validLabels(labels) || !actorId || typeof actorId !== 'string' || !isLegacyActorId(actorId) || !Number.isSafeInteger(at)) throw failure();
    return { labels, revision: Number(row.revision) };
  }

  return {
    async readInTransaction(tx, workspaceId, id) {
      const frozen = await readFrozen(tx, workspaceId, id);
      const current = await latestLabels(tx, workspaceId, id);
      return { ...frozen, labels: current?.labels ?? frozen.labels };
    },
    async editLabels(tx, workspaceId, id, actorId, { action, value }) {
      const current = await latestLabels(tx, workspaceId, id);
      const previous = current?.labels ?? (await readFrozen(tx, workspaceId, id)).labels;
      const key = labelKey(value);
      const matching = previous.some(label => labelKey(label) === key);
      if ((action === 'add' && matching) || (action === 'remove' && !matching)) return previous;
      const labels = action === 'add'
        ? [...previous, value].sort((left, right) => Buffer.compare(Buffer.from(labelKey(left)), Buffer.from(labelKey(right))))
        : previous.filter(label => labelKey(label) !== key);
      const revision = (current?.revision ?? 0) + 1;
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(historyContext(workspaceId, id, revision),
        { labels, actorId, at: Date.now() });
      if (ciphertext.length > 4 * 1024 * 1024) {
        throw Object.assign(new Error('As etiquetas do contato excedem o tamanho permitido.'), { code: 'INBOX_DISPLAY_LIMIT', status: 413 });
      }
      await tx.query(`INSERT INTO crm.inbox_contact_label_history
        (workspace_id,contact_id,revision,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [workspaceId, postgresRecordId(id), revision, version, keyId, nonce, tag, ciphertext]);
      return labels;
    },
    hasLabelRevisions(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_label_history WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    },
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
      if (!inserted.rowCount && !isDeepStrictEqual(await readFrozen(tx, workspaceId, id), data)) throw failure();
    }
  };
}
