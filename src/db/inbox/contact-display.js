import { isDeepStrictEqual } from 'node:util';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';
import { isLegacyActorId } from '../import/memberships.js';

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
  const historyContext = (workspaceId, id, revision, commandId) => {
    const record = [postgresRecordId(id), String(revision)];
    if (commandId) record.push(commandId);
    return { workspaceId, purpose: 'inbox-contact-label-history', recordId: JSON.stringify(record) };
  };
  const handoffContext = (workspaceId, id, revision) => ({
    workspaceId, purpose:'inbox-contact-handoff', recordId:JSON.stringify([postgresRecordId(id), String(revision)])
  });

  async function readFrozen(tx, workspaceId, id) {
    const scope = context(workspaceId, id);
    const { rows: [row] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_display WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, scope.recordId]);
    if (!row) throw failure();
    return validate(await encryption.open(scope, row));
  }

  async function latestLabels(tx, workspaceId, id) {
    const { rows: [row] } = await tx.query(`SELECT revision,workflow_run_command_id AS "commandId",
        envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_label_history WHERE workspace_id=$1 AND contact_id=$2
      ORDER BY revision DESC LIMIT 1`, [workspaceId, postgresRecordId(id)]);
    if (!row) return null;
    const { labels, actorId, at } = await encryption.open(historyContext(workspaceId, id, row.revision, row.commandId), row);
    if (!validLabels(labels) || !actorId || typeof actorId !== 'string' || !isLegacyActorId(actorId) || !Number.isSafeInteger(at)) throw failure();
    return { labels, revision: Number(row.revision) };
  }

  async function latestHandoff(tx, workspaceId, id, initial) {
    const { rows:[row] } = await tx.query(`SELECT r.revision,s.current_revision,r.envelope_version AS version,r.key_id AS "keyId",r.nonce,r.tag,r.ciphertext
      FROM crm.inbox_contact_handoff_revisions r JOIN crm.inbox_contact_handoff_state s
        ON s.workspace_id=r.workspace_id AND s.contact_id=r.contact_id
      WHERE r.workspace_id=$1 AND r.contact_id=$2 ORDER BY r.revision DESC LIMIT 1`, [workspaceId, postgresRecordId(id)]);
    if (!row) return { active:initial, revision:0 };
    const { before, active, actorId, at, change } = await encryption.open(handoffContext(workspaceId, id, row.revision), row);
    const revision = Number(row.revision);
    if (row.revision !== row.current_revision || typeof before !== 'boolean' || typeof active !== 'boolean'
      || (before === active ? change !== 'discard-draft' || revision !== 1 : change !== undefined)
      || (revision === 1 && before !== initial) || !actorId || !isLegacyActorId(actorId)
      || !Number.isSafeInteger(at) || at < 0) throw failure();
    return { active, revision };
  }

  async function activeDraft(tx, workspaceId, id, { draft }, handoff) {
    if (draft === null || handoff.revision) return null;
    const consumed = await tx.query(`SELECT 1 FROM crm.inbox_confirmed_drafts marker
      JOIN crm.messages message ON message.workspace_id=marker.workspace_id AND message.id=marker.message_id
        AND message.contact_id=marker.contact_id AND message.direction='out'
      JOIN crm.send_intents job ON job.workspace_id=marker.workspace_id AND job.id=marker.job_id AND job.state='confirmed'
      JOIN crm.send_attempts attempt ON attempt.workspace_id=job.workspace_id AND attempt.intent_id=job.id
        AND attempt.lease_id=job.lease_id AND attempt.confirmed_at IS NOT NULL
      WHERE marker.workspace_id=$1 AND marker.contact_id=$2`, [workspaceId, postgresRecordId(id)]);
    return consumed.rowCount ? null : draft;
  }

  return {
    async readReportOrigin(tx, workspaceId, id) {
      const { created_at, created_source } = await readFrozen(tx, workspaceId, id);
      return { created_at, created_source };
    },
    async readInTransaction(tx, workspaceId, id) {
      const frozen = await readFrozen(tx, workspaceId, id);
      const current = await latestLabels(tx, workspaceId, id);
      const handoff = await latestHandoff(tx, workspaceId, id, frozen.handoff);
      const draft = await activeDraft(tx, workspaceId, id, frozen, handoff);
      return { ...frozen, draft, handoff:handoff.active, labels:current?.labels ?? frozen.labels };
    },
    async setHandoff(tx, workspaceId, id, actorId, active, at = Date.now()) {
      const contactId = postgresRecordId(id);
      await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, contactId]);
      const frozen = await readFrozen(tx, workspaceId, contactId);
      const current = await latestHandoff(tx, workspaceId, contactId, frozen.handoff);
      if (!actorId || !isLegacyActorId(actorId) || typeof active !== 'boolean') throw failure();
      const unchanged = current.active === active;
      if (unchanged && await activeDraft(tx, workspaceId, contactId, frozen, current) === null) return active;
      const revision = current.revision + 1;
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(handoffContext(workspaceId, contactId, revision),
        { before:current.active, active, actorId, at, ...(unchanged && { change:'discard-draft' }) });
      await tx.query(`INSERT INTO crm.inbox_contact_handoff_revisions
        (workspace_id,contact_id,revision,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [workspaceId, contactId, revision, version, keyId, nonce, tag, ciphertext]);
      const head = await tx.query(`INSERT INTO crm.inbox_contact_handoff_state AS state (workspace_id,contact_id,current_revision)
        VALUES ($1,$2,$3) ON CONFLICT (workspace_id,contact_id) DO UPDATE SET current_revision=EXCLUDED.current_revision
        WHERE state.current_revision=$4`, [workspaceId, contactId, revision, current.revision]);
      if (head.rowCount !== 1) throw failure();
      return active;
    },
    async consumeDraft(tx, workspaceId, { contactId, jobId, messageId, body }) {
      const frozen = await readFrozen(tx, workspaceId, contactId);
      const handoff = await latestHandoff(tx, workspaceId, contactId, frozen.handoff);
      const draft = await activeDraft(tx, workspaceId, contactId, frozen, handoff);
      if (draft === null || draft !== body) return;
      await tx.query(`INSERT INTO crm.inbox_confirmed_drafts (workspace_id,contact_id,job_id,message_id)
        SELECT m.workspace_id,m.contact_id,$3,m.id FROM crm.messages m
        WHERE m.workspace_id=$1 AND m.contact_id=$2 AND m.id=$4 AND m.direction='out'
        ON CONFLICT (workspace_id, contact_id) DO NOTHING`, [workspaceId, postgresRecordId(contactId), jobId, postgresRecordId(messageId)]);
    },
    async editLabels(tx, workspaceId, id, actorId, { action, value }, { commandId = null, recordUnchanged = false } = {}) {
      const current = await latestLabels(tx, workspaceId, id);
      const previous = current?.labels ?? (await readFrozen(tx, workspaceId, id)).labels;
      const key = labelKey(value);
      const matching = previous.some(label => labelKey(label) === key);
      const changed = action === 'add' ? !matching : matching;
      if (!changed && !recordUnchanged) return previous;
      let labels = previous;
      if (changed) {
        labels = action === 'add'
          ? [...previous, value].sort((left, right) => Buffer.compare(Buffer.from(labelKey(left)), Buffer.from(labelKey(right))))
          : previous.filter(label => labelKey(label) !== key);
      }
      const revision = (current?.revision ?? 0) + 1;
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(historyContext(workspaceId, id, revision, commandId),
        { labels, actorId, at: Date.now() });
      if (ciphertext.length > 4 * 1024 * 1024) {
        throw Object.assign(new Error('As etiquetas do contato excedem o tamanho permitido.'), { code: 'INBOX_DISPLAY_LIMIT', status: 413 });
      }
      await tx.query(`INSERT INTO crm.inbox_contact_label_history
        (workspace_id,contact_id,revision,envelope_version,key_id,nonce,tag,ciphertext,workflow_run_command_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [workspaceId, postgresRecordId(id), revision, version, keyId, nonce, tag,
        ciphertext, commandId]);
      return labels;
    },
    hasLabelRevisions(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_label_history WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    },
    hasHandoffRevisions(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_handoff_revisions WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    },
    hasConsumedDrafts(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_confirmed_drafts WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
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
