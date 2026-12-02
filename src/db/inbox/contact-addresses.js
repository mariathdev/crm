import { createHmac } from 'node:crypto';
import { RequestError } from '../../http/utils.js';
import { isLegacyActorId } from '../import/memberships.js';
import { postgresRecordId } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const sealedColumns = `contact_id::text AS id, lookup_key_id AS "lookupKeyId", address_digest AS digest,
  originated_in_postgres AS native, pipeline_ordinal AS ordinal, catalog_revision AS "catalogRevision",
  email_origin_batch_id AS "emailOriginBatchId", email_imap_origin_id AS "emailImapOriginId", routing_activation_sequence::text AS "routingActivationSequence",
  routing_draft_revision::text AS "routingDraftRevision", initial_attribution_command_id AS "initialAttributionCommandId",
  envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const invalid = () => Object.assign(new Error('O índice de contatos diverge da origem.'), { code: 'DEMO_CONTACT_INDEX_INVALID' });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const nativeDemoContactSource = 'postgres:demo';
export const isNativeContactSource = source => [nativeDemoContactSource, 'postgres:manual', 'postgres:import', 'postgres:email'].includes(source);
export const supportsContactAddress = ({ channel, address } = {}) =>
  ['demo', 'whatsapp', 'email'].includes(channel) && typeof address === 'string' && Boolean(address.trim());

function scope(workspaceId, record) {
  const { id, lookupKeyId, digest, native, ordinal, catalogRevision, emailOriginBatchId, emailImapOriginId,
    routingActivationSequence, routingDraftRevision, initialAttributionCommandId } = record;
  return { workspaceId, purpose: 'inbox-demo-contact-origin', recordId: JSON.stringify([
    id, lookupKeyId, digest.toString('hex'), native, ordinal, catalogRevision === null ? null : String(catalogRevision),
    ...(emailOriginBatchId ? [emailOriginBatchId] : []),
    ...(emailImapOriginId ? [{ emailImapOriginId }] : []),
    ...(routingActivationSequence ? [{ routingActivationSequence, routingDraftRevision }] : []),
    ...(initialAttributionCommandId ? [{ initialAttributionCommandId }] : [])
  ]) };
}

export function createInboxContactAddresses(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function activeLookupKey(workspaceId) {
    const active = await keyProvider.getActiveKey({ workspaceId, purpose: 'inbox-demo-address-index' });
    if (typeof active?.id !== 'string' || !Buffer.isBuffer(active.key) || active.key.length !== 32) throw invalid();
    return active;
  }

  async function indexedAddress(workspaceId, channel, address) {
    if (!supportsContactAddress({ channel, address })) throw invalid();
    const normalized = channel === 'demo' ? address : address.trim().toLowerCase();
    const active = await activeLookupKey(workspaceId);
    const key = Buffer.from(active.key);
    try {
      const digest = createHmac('sha256', key).update(JSON.stringify([workspaceId, channel, normalized])).digest();
      return { lookupKeyId: active.id, digest };
    } finally { key.fill(0); }
  }

  async function origin(workspaceId, row) {
    const evidence = await encryption.open(scope(workspaceId, row), row);
    if (!row.native) {
      if (evidence.source !== 'legacy') throw invalid();
      return null;
    }
    const { source, actorId, createdAt, pipelineId, stageId, emailAccountId, routedRuleId } = evidence;
    const routed = Boolean(row.routingActivationSequence);
    const emailOrigin = uuid.test(row.emailOriginBatchId ?? '') !== uuid.test(row.emailImapOriginId ?? '');
    if (!isNativeContactSource(source) || !actorId || !isLegacyActorId(actorId) || !Number.isSafeInteger(createdAt)
      || typeof pipelineId !== 'string' || typeof stageId !== 'string' || !pipelineId || !stageId
      || (source==='postgres:email' ? !uuid.test(emailAccountId??'') || !emailOrigin
        : emailAccountId!==undefined || row.emailOriginBatchId!==null || row.emailImapOriginId!=null)
      || (row.initialAttributionCommandId !== null && (!uuid.test(row.initialAttributionCommandId)
        || !['postgres:manual', 'postgres:import'].includes(source)))
      || (routed ? routedRuleId !== null && (typeof routedRuleId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(routedRuleId))
        : routedRuleId !== undefined)) throw invalid();
    return { pipelineId, stageId, ordinal: row.ordinal, source, actorId, createdAt, emailAccountId,
      routingState: routed ? 'attributed' : 'pending', routedRuleId: routedRuleId ?? null };
  }

  return {
    async addressProof(tx, workspaceId, id) {
      const { rows: [row] } = await tx.query(`SELECT ${sealedColumns} FROM crm.inbox_contact_addresses
        WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, postgresRecordId(id)]);
      if (!row) return null;
      await origin(workspaceId,row);
      return { lookupKeyId: row.lookupKeyId,digest: row.digest.toString('hex') };
    },
    async find(tx, workspaceId, channel, address) {
      const { lookupKeyId, digest } = await indexedAddress(workspaceId, channel, address);
      const { rows } = await tx.query(`SELECT ${sealedColumns} FROM crm.inbox_contact_addresses
        WHERE workspace_id=$1 AND lookup_key_id=$2 AND address_digest=$3 LIMIT 2`, [workspaceId, lookupKeyId, digest]);
      if (rows.length > 1) throw new RequestError(404, 'Contato indisponível para este acesso.');
      const [row] = rows;
      if (!row) return null;
      await origin(workspaceId, row);
      return row.id;
    },
    async link(tx, workspaceId, id, catalog) {
      const { rows: [row] } = await tx.query(`SELECT ${sealedColumns} FROM crm.inbox_contact_addresses
        WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId, postgresRecordId(id)]);
      if (!row) throw invalid();
      const initial = await origin(workspaceId, row);
      if (!initial) return null;
      const { pipelineId, stageId, ordinal, source, actorId, createdAt, emailAccountId, routingState, routedRuleId } = initial;
      if (catalog?.pipelines[ordinal - 1]?.id !== pipelineId
        || !catalog.stages.some(stage => stage.pipelineId === pipelineId && stage.id === stageId)) throw invalid();
      return { leadId: row.id, pipelineId, stageId, outcome: 'open', lostReason: null, value: null, pinned: false,
        actorId, createdAt,
        routingState, routedRuleId, pipelineSource: source.slice('postgres:'.length),
        pipelineChannelId: source === nativeDemoContactSource ? 'demo' : null, pipelineEmailAccountId: emailAccountId ?? null };
    },
    async insert(tx, workspaceId, contactId, channel, address, creation) {
      const { lookupKeyId, digest } = await indexedAddress(workspaceId, channel, address);
      const record = { id: postgresRecordId(contactId), lookupKeyId, digest, native: Boolean(creation),
        ordinal: creation?.ordinal ?? null, catalogRevision: creation?.catalogRevision ?? null,
        emailOriginBatchId: creation?.emailOriginBatchId ?? null, emailImapOriginId: creation?.emailImapOriginId ?? null,
        routingActivationSequence: creation?.activation?.sequence ?? null,
        routingDraftRevision: creation?.activation?.draftRevision ?? null,
        initialAttributionCommandId: creation?.initialAttributionCommandId ?? null };
      const evidence = creation ? { source: creation.source, actorId: creation.actorId, createdAt: creation.createdAt,
        pipelineId: creation.pipelineId, stageId: creation.stageId, emailAccountId: creation.emailAccountId,
        ...(creation.activation && { routedRuleId: creation.routedRuleId }) } : { source: 'legacy' };
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope(workspaceId, record), evidence);
      await tx.query(`INSERT INTO crm.inbox_contact_addresses (workspace_id,contact_id,lookup_key_id,address_digest,
        originated_in_postgres,pipeline_ordinal,catalog_revision,email_origin_batch_id,routing_activation_sequence,routing_draft_revision,
        envelope_version,key_id,nonce,tag,ciphertext,initial_attribution_command_id,email_imap_origin_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`, [workspaceId, record.id, lookupKeyId, digest, record.native,
        record.ordinal, record.catalogRevision, record.emailOriginBatchId, record.routingActivationSequence, record.routingDraftRevision,
        version, keyId, nonce, tag, ciphertext, record.initialAttributionCommandId, record.emailImapOriginId]);
    },
    async assertActiveLookupKey(tx, workspaceId) {
      const active = await activeLookupKey(workspaceId);
      const { rowCount } = await tx.query(`SELECT 1 FROM crm.inbox_contact_addresses
        WHERE workspace_id=$1 AND lookup_key_id<>$2 LIMIT 1`, [workspaceId, active.id]);
      if (rowCount) throw invalid();
    },
    async unindexedIds(tx, workspaceId, after = '0') {
      const { rows } = await tx.query(`SELECT contact.id::text, authority.contact_id IS NOT NULL AS "hasAuthority"
        FROM crm.contacts contact LEFT JOIN crm.inbox_contact_addresses address ON address.workspace_id=contact.workspace_id
          AND address.contact_id=contact.id
        LEFT JOIN crm.inbox_contact_authority authority ON authority.workspace_id=contact.workspace_id AND authority.contact_id=contact.id
        WHERE contact.workspace_id=$1 AND contact.id>$2 AND address.contact_id IS NULL ORDER BY contact.id LIMIT 100`,
      [workspaceId, postgresRecordId(after)]);
      return rows;
    },
    async hasNativeContacts(tx, workspaceId) {
      return (await tx.query(`SELECT 1 FROM crm.inbox_contact_addresses WHERE workspace_id=$1
        AND originated_in_postgres LIMIT 1`, [workspaceId])).rowCount > 0;
    }
  };
}
