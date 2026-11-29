import { createHmac } from 'node:crypto';
import { isLegacyActorId } from './import-memberships.js';
import { postgresRecordId } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const sealedColumns = `contact_id::text AS id, lookup_key_id AS "lookupKeyId", address_digest AS digest,
  originated_in_postgres AS native, pipeline_ordinal AS ordinal, catalog_revision AS "catalogRevision",
  envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const invalid = () => Object.assign(new Error('O índice de contatos de demonstração diverge da origem.'), { code: 'DEMO_CONTACT_INDEX_INVALID' });
export const nativeDemoContactSource = 'postgres:demo';

function scope(workspaceId, record) {
  const { id, lookupKeyId, digest, native, ordinal, catalogRevision } = record;
  return { workspaceId, purpose: 'inbox-demo-contact-origin', recordId: JSON.stringify([
    id, lookupKeyId, digest.toString('hex'), native, ordinal, catalogRevision === null ? null : String(catalogRevision)
  ]) };
}

export function createInboxDemoContactAddresses(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function activeLookupKey(workspaceId) {
    const active = await keyProvider.getActiveKey({ workspaceId, purpose: 'inbox-demo-address-index' });
    if (typeof active?.id !== 'string' || !Buffer.isBuffer(active.key) || active.key.length !== 32) throw invalid();
    return active;
  }

  async function indexedAddress(workspaceId, address) {
    if (typeof address !== 'string' || !address.length) throw invalid();
    const active = await activeLookupKey(workspaceId);
    const key = Buffer.from(active.key);
    try {
      const digest = createHmac('sha256', key).update(JSON.stringify([workspaceId, 'demo', address])).digest();
      return { lookupKeyId: active.id, digest };
    } finally { key.fill(0); }
  }

  async function origin(workspaceId, row) {
    const evidence = await encryption.open(scope(workspaceId, row), row);
    if (!row.native) {
      if (evidence.source !== 'legacy') throw invalid();
      return null;
    }
    const { source, actorId, createdAt, pipelineId, stageId } = evidence;
    if (source !== nativeDemoContactSource || !actorId || !isLegacyActorId(actorId) || !Number.isSafeInteger(createdAt)
      || typeof pipelineId !== 'string' || typeof stageId !== 'string' || !pipelineId || !stageId) throw invalid();
    return { pipelineId, stageId, ordinal: row.ordinal };
  }

  return {
    async find(tx, workspaceId, address) {
      const { lookupKeyId, digest } = await indexedAddress(workspaceId, address);
      const { rows: [row] } = await tx.query(`SELECT ${sealedColumns} FROM crm.inbox_demo_contact_addresses
        WHERE workspace_id=$1 AND lookup_key_id=$2 AND address_digest=$3`, [workspaceId, lookupKeyId, digest]);
      if (!row) return null;
      await origin(workspaceId, row);
      return row.id;
    },
    async link(tx, workspaceId, id, catalog) {
      const { rows: [row] } = await tx.query(`SELECT ${sealedColumns} FROM crm.inbox_demo_contact_addresses
        WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, postgresRecordId(id)]);
      if (!row) throw invalid();
      const initial = await origin(workspaceId, row);
      if (!initial) return null;
      const { pipelineId, stageId, ordinal } = initial;
      if (catalog?.pipelines[ordinal - 1]?.id !== pipelineId
        || !catalog.stages.some(stage => stage.pipelineId === pipelineId && stage.id === stageId)) throw invalid();
      return { leadId: row.id, pipelineId, stageId, outcome: 'open', lostReason: null, value: null, pinned: false,
        routingState: 'pending', routedRuleId: null, pipelineSource: 'demo', pipelineChannelId: 'demo', pipelineEmailAccountId: null };
    },
    async insert(tx, workspaceId, contactId, address, creation) {
      const { lookupKeyId, digest } = await indexedAddress(workspaceId, address);
      const record = { id: postgresRecordId(contactId), lookupKeyId, digest, native: Boolean(creation),
        ordinal: creation?.ordinal ?? null, catalogRevision: creation?.catalogRevision ?? null };
      const evidence = creation ? { source: nativeDemoContactSource, actorId: creation.actorId, createdAt: creation.createdAt,
        pipelineId: creation.pipelineId, stageId: creation.stageId } : { source: 'legacy' };
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope(workspaceId, record), evidence);
      await tx.query(`INSERT INTO crm.inbox_demo_contact_addresses (workspace_id,contact_id,lookup_key_id,address_digest,
        originated_in_postgres,pipeline_ordinal,catalog_revision,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [workspaceId, record.id, lookupKeyId, digest, record.native,
        record.ordinal, record.catalogRevision, version, keyId, nonce, tag, ciphertext]);
    },
    async assertActiveLookupKey(tx, workspaceId) {
      const active = await activeLookupKey(workspaceId);
      const { rowCount } = await tx.query(`SELECT 1 FROM crm.inbox_demo_contact_addresses
        WHERE workspace_id=$1 AND lookup_key_id<>$2 LIMIT 1`, [workspaceId, active.id]);
      if (rowCount) throw invalid();
    },
    async unindexedIds(tx, workspaceId, after = '0') {
      const { rows } = await tx.query(`SELECT authority.contact_id::text AS id FROM crm.inbox_contact_authority authority
        LEFT JOIN crm.inbox_demo_contact_addresses address ON address.workspace_id=authority.workspace_id
          AND address.contact_id=authority.contact_id
        WHERE authority.workspace_id=$1 AND authority.contact_id>$2 AND address.contact_id IS NULL ORDER BY authority.contact_id LIMIT 100`,
      [workspaceId, postgresRecordId(after)]);
      return rows.map(row => row.id);
    },
    async hasNativeContacts(tx, workspaceId) {
      return (await tx.query(`SELECT 1 FROM crm.inbox_demo_contact_addresses WHERE workspace_id=$1
        AND originated_in_postgres LIMIT 1`, [workspaceId])).rowCount > 0;
    }
  };
}
