import { isDeepStrictEqual } from 'node:util';
import { normalizeLeadTraffic } from '../../leads/tools.js';
import { RequestError } from '../../http/utils.js';
import { isLegacyActorId } from '../import/memberships.js';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const invalid = () => Object.assign(new Error('O histórico de origem do contato é inválido.'),
  { code:'INBOX_CONTACT_ATTRIBUTION_INVALID' });
const columns = `e.contact_id,e.revision,e.command_id,e.envelope_version AS version,e.key_id AS "keyId",e.nonce,e.tag,e.ciphertext`;
const scope = (workspaceId, contactId, revision, commandId) => ({
  workspaceId, purpose:'inbox-contact-attribution', recordId:JSON.stringify([contactId,String(revision),commandId])
});

export function createInboxContactAttribution({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);

  async function open(workspaceId, row) {
    const { fields, actorId, occurredAt } = await encryption.open(scope(workspaceId,row.contact_id,row.revision,row.command_id),row);
    let normalized;
    try { normalized = normalizeLeadTraffic(fields,{canonical:true}); }
    catch { throw invalid(); }
    if (!actorId || !isLegacyActorId(actorId) || !normalized || !isDeepStrictEqual(fields,normalized)
      || typeof occurredAt !== 'string' || !Number.isFinite(Date.parse(occurredAt))
      || new Date(occurredAt).toISOString() !== occurredAt) throw invalid();
    return { fields, actorId, occurredAt };
  }

  async function read(tx, workspaceId, id) {
    const contactId = postgresRecordId(id);
    const { rows } = await tx.query(`SELECT ${columns},s.current_revision
      FROM crm.inbox_contact_attribution_state s JOIN crm.inbox_contact_attribution_entries e
        ON e.workspace_id=s.workspace_id AND e.contact_id=s.contact_id AND e.revision IN(1,s.current_revision)
      WHERE s.workspace_id=$1 AND s.contact_id=$2 ORDER BY e.revision`, [workspaceId,contactId]);
    if (!rows.length) return { firstTouch:null, lastTouch:null };
    if (rows[0].revision !== '1' || rows.at(-1).revision !== rows[0].current_revision) throw invalid();
    const items = [];
    for (const row of rows) {
      const { fields, occurredAt } = await open(workspaceId,row);
      items.push({ ...fields, occurred_at:occurredAt });
    }
    return { firstTouch:items[0], lastTouch:items.at(-1) };
  }

  return {
    read,
    async reportSources(tx, workspaceId, id, budget) {
      const contactId = postgresRecordId(id);
      const maximumRevisions = 32;
      const { rows } = await tx.query(`WITH sample AS MATERIALIZED (
          SELECT revision,pg_catalog.octet_length(ciphertext) AS bytes FROM crm.inbox_contact_attribution_entries
          WHERE workspace_id=$1 AND contact_id=$2 ORDER BY revision LIMIT $3+1
        ), room AS (SELECT count(*)<=$3 AND sum(bytes)<=$4 AS allowed FROM sample)
        SELECT e.contact_id,e.revision,e.command_id,e.envelope_version AS version,e.key_id AS "keyId",e.nonce,e.tag,
          CASE WHEN room.allowed THEN e.ciphertext END AS ciphertext,s.current_revision,room.allowed,sample.bytes
        FROM sample CROSS JOIN room JOIN crm.inbox_contact_attribution_entries e
          ON e.workspace_id=$1 AND e.contact_id=$2 AND e.revision=sample.revision
        JOIN crm.inbox_contact_attribution_state s ON e.workspace_id=s.workspace_id AND e.contact_id=s.contact_id
        ORDER BY sample.revision`, [workspaceId,contactId,maximumRevisions,Math.min(budget.bytes,1024*1024)]);
      if (rows[0] && !rows[0].allowed) throw new RequestError(422, 'O histórico de origem excede o limite deste relatório.');
      budget.bytes -= rows.reduce((total, row) => total + row.bytes, 0);
      if (rows.length && rows.at(-1).revision !== rows[0].current_revision) throw invalid();
      const touches = [];
      for (const row of rows) {
        if (Number(row.revision) !== touches.length + 1) throw invalid();
        const { fields, occurredAt } = await open(workspaceId,row);
        const { utm_source, utm_medium, utm_campaign } = fields;
        touches.push({ lead_id:Number(contactId), occurred_at:occurredAt, utm_source, utm_medium, utm_campaign });
      }
      return touches;
    },
    async append(tx, workspaceId, id, actorId, commandId, fields) {
      const contactId = postgresRecordId(id);
      await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId,contactId]);
      const { rows:[prior] } = await tx.query(`SELECT ${columns} FROM crm.inbox_contact_attribution_entries e
        WHERE e.workspace_id=$1 AND e.command_id=$2`, [workspaceId,commandId]);
      if (prior) {
        if (prior.contact_id !== contactId) throw new RequestError(409, 'A chave já pertence a outro registro de origem.');
        const record = await open(workspaceId,prior);
        if (record.actorId !== actorId || !isDeepStrictEqual(record.fields,fields)) {
          throw new RequestError(409, 'A chave já pertence a outro registro de origem.');
        }
        return;
      }
      const { rows:[head] } = await tx.query(`SELECT current_revision FROM crm.inbox_contact_attribution_state
        WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId,contactId]);
      const revision = Number(head?.current_revision ?? 0)+1;
      const payload = { fields, actorId, occurredAt:new Date().toISOString() };
      if (Buffer.byteLength(JSON.stringify(payload)) > 65_536) {
        throw new RequestError(413, 'Os campos de origem excedem o limite do registro.');
      }
      const { version,keyId,nonce,tag,ciphertext } = await encryption.seal(scope(workspaceId,contactId,revision,commandId),
        payload);
      await tx.query(`INSERT INTO crm.inbox_contact_attribution_entries
        (workspace_id,contact_id,revision,command_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [workspaceId,contactId,revision,commandId,version,keyId,nonce,tag,ciphertext]);
      const stored = await tx.query(`INSERT INTO crm.inbox_contact_attribution_state AS state (workspace_id,contact_id,current_revision)
        VALUES ($1,$2,$3) ON CONFLICT (workspace_id,contact_id) DO UPDATE SET current_revision=EXCLUDED.current_revision
        WHERE state.current_revision=$3-1`, [workspaceId,contactId,revision]);
      if (stored.rowCount !== 1) throw invalid();
    },
    hasEntries(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_attribution_state WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    }
  };
}
