import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../server-utils.js';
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

const commandKey=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fingerprint=({address,name,body})=>createHash('sha256').update(JSON.stringify([address,name,body])).digest('hex');
const commandConflict=()=>new RequestError(409,'A chave já pertence a outra entrada de conversa.');
const inboundContext = (workspaceId, contactId, messageId, receipt, command) => ({ workspaceId, purpose: 'inbox-contact-inbound-policy',
  recordId: JSON.stringify([contactId, messageId, ...(receipt ? [receipt.channelId, receipt.digest] : []),
    ...(command ? [{commandId:command.commandId,actorId:command.actorId}] : [])]) });
const inboundRows=`SELECT m.id::text,inbound.contact_id::text AS "contactId",m.created_at,m.direction,m.envelope_version AS message_version,
  m.key_id AS message_key_id,m.nonce AS message_nonce,m.tag AS message_tag,m.ciphertext AS message_ciphertext,
  m.workflow_run_command_id,inbound.command_id AS "commandId",inbound.command_actor_id AS "actorId",
  inbound.envelope_version AS version,inbound.key_id AS "keyId",inbound.nonce,inbound.tag,inbound.ciphertext,
  inbound.whatsapp_channel_id AS "channelId",inbound.whatsapp_receipt_digest AS digest
  FROM crm.inbox_postgres_inbound inbound JOIN crm.messages m ON m.workspace_id=inbound.workspace_id
  AND m.inbox_inbound_id=inbound.message_id AND m.contact_id=inbound.contact_id`;

async function openInboundPolicy(encryption, workspaceId, contactId, messageId, row, { body, metadata }) {
  const commanded=Boolean(row.commandId);
  const proof = await encryption.open(inboundContext(workspaceId, contactId, messageId, row.channelId ? row : null,
    commanded ? row : null), row);
  const { suppressed, live, requestFingerprint } = proof;
  const expected = row.channelId ? whatsAppReceivedKind(live) : nativeDemoContactSource;
  if (metadata?.receivedKind !== expected || typeof suppressed !== 'boolean' ||
    (row.channelId && (typeof live !== 'boolean' || metadata.channelId !== row.channelId)) ||
    (commanded ? (row.channelId || !commandKey.test(row.commandId) || !userId.test(row.actorId??'')
      || !/^[0-9a-f]{64}$/.test(requestFingerprint??'')) : (requestFingerprint!==undefined || row.actorId)) ||
    (live !== false && !suppressed && isContactOptOutMessage(body))) throw invalid();
  return proof;
}

export async function openInboxInboundProof(encryption, workspaceId, contactId, messageId, row, message) {
  return (await openInboundPolicy(encryption,workspaceId,contactId,messageId,row,message)).suppressed;
}

export function createInboxContactAuthority({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  const restoredSuppressions = createInboxRestoreSuppressions(keyProvider);
  const context = (workspaceId, id) => ({ workspaceId, purpose, recordId: postgresRecordId(id) });
  const revisionContext = (workspaceId, id, revision) => ({ workspaceId, purpose: 'inbox-contact-assignment',
    recordId: JSON.stringify([postgresRecordId(id), String(revision)]) });
  async function readFrozen(tx, workspaceId, id) {
    const scope = context(workspaceId, id);
    const { rows: [row] } = await tx.query(`SELECT authority.envelope_version AS version,authority.key_id AS "keyId",
      authority.nonce,authority.tag,authority.ciphertext,restored.contact_id IS NOT NULL AS "hasRestoredSuppression",
      opposition.contact_id IS NOT NULL AS "hasOpposition"
      FROM crm.inbox_contact_authority authority
      LEFT JOIN crm.inbox_restore_suppressions restored USING (workspace_id,contact_id)
      LEFT JOIN crm.inbox_contact_oppositions opposition USING (workspace_id,contact_id)
      WHERE authority.workspace_id=$1 AND authority.contact_id=$2`, [workspaceId, scope.recordId]);
    if (!row) return null;
    return { record:validate(await encryption.open(scope, row)), hasRestoredSuppression:row.hasRestoredSuppression,
      hasOpposition:row.hasOpposition };
  }
  const oppositionContext = (workspaceId, id) => ({ workspaceId, purpose:'inbox-contact-opposition', recordId:postgresRecordId(id) });
  const oppositionEnvelope = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
  async function openOpposition(workspaceId, id, row) {
    if (!row) throw invalid();
    const record = await encryption.open(oppositionContext(workspaceId,id), row);
    if (!record || Object.keys(record).length!==2 || typeof record.actorId!=='string' || !userId.test(record.actorId)
      || !Number.isSafeInteger(record.recordedAt) || record.recordedAt<0) throw invalid();
    return record;
  }
  async function readOpposition(tx, workspaceId, id) {
    const { rows:[row] } = await tx.query(`SELECT ${oppositionEnvelope} FROM crm.inbox_contact_oppositions
      WHERE workspace_id=$1 AND contact_id=$2`,[workspaceId,postgresRecordId(id)]);
    return openOpposition(workspaceId,id,row);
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
    const { rows: [row] } = await tx.query(`${inboundRows}
      WHERE inbound.workspace_id=$1 AND inbound.contact_id=$2 ORDER BY inbound.message_id DESC LIMIT 1`, [workspaceId, contactId]);
    if (!row) return false;
    const message = await openMessage(encryption, workspaceId, contactId, row.id, row);
    return openInboxInboundProof(encryption, workspaceId, contactId, row.id, row, message);
  }
  async function getInTransaction(tx, workspaceId, id) {
    const frozen = await readFrozen(tx, workspaceId, id);
    if (!frozen) return null;
    const current = await latestAssignment(tx, workspaceId, id);
    const opposition = frozen.hasOpposition && await readOpposition(tx, workspaceId, id);
    const suppressed = Boolean(opposition) || frozen.record.suppressed || await isSuppressedByInbound(tx, workspaceId, id)
      || (frozen.hasRestoredSuppression && await restoredSuppressions.active(tx, workspaceId, id));
    return { ...frozen.record, ...current?.assignment, suppressed };
  }
  async function registerInTransaction(tx, workspaceId, id, value) {
    const scope = context(workspaceId, id);
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope, validate(value));
    const result = await tx.query(`INSERT INTO crm.inbox_contact_authority(workspace_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id,contact_id) DO NOTHING`,
    [workspaceId, scope.recordId, version, keyId, nonce, tag, ciphertext]);
    const stored = (await readFrozen(tx, workspaceId, scope.recordId))?.record;
    if (!isDeepStrictEqual(stored, value)) throw invalid();
    return result.rowCount === 1;
  }
  return {
    getInTransaction,
    async recordOpposition(tx, workspaceId, id, actorId, recordedAt = Date.now()) {
      if (typeof actorId!=='string' || !userId.test(actorId) || !Number.isSafeInteger(recordedAt) || recordedAt<0) throw invalid();
      const scope = oppositionContext(workspaceId,id);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(scope,{actorId,recordedAt});
      await tx.query(`INSERT INTO crm.inbox_contact_oppositions(workspace_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(workspace_id,contact_id) DO NOTHING`,
      [workspaceId,scope.recordId,version,keyId,nonce,tag,ciphertext]);
      await readOpposition(tx,workspaceId,id);
    },
    async hasOppositions(tx, workspaceId) {
      const { rowCount } = await tx.query('SELECT 1 FROM crm.inbox_contact_oppositions WHERE workspace_id=$1 LIMIT 1', [workspaceId]);
      return rowCount > 0;
    },
    async verifyOppositions(tx, workspaceId) {
      let after = '0';
      for (;;) {
        const { rows } = await tx.query(`SELECT contact_id::text AS id, ${oppositionEnvelope}
          FROM crm.inbox_contact_oppositions WHERE workspace_id=$1 AND contact_id>$2
          ORDER BY contact_id LIMIT 64`,[workspaceId,after]);
        for (const row of rows) await openOpposition(workspaceId,row.id,row);
        if (rows.length<64) return;
        after=rows.at(-1).id;
      }
    },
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
    async findInboundCommand(tx,workspaceId,commandId,actorId,input) {
      if(!commandKey.test(commandId) || !userId.test(actorId)) throw invalid();
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['inbox-inbound-command',workspaceId,commandId])]);
      const { rows:[row] } = await tx.query(`${inboundRows} WHERE inbound.workspace_id=$1 AND inbound.command_id=$2`,
        [workspaceId,commandId]);
      if(!row)return null;
      if(row.actorId!==actorId)throw commandConflict();
      const message=await openMessage(encryption,workspaceId,row.contactId,row.id,row);
      const { requestFingerprint }=await openInboundPolicy(encryption,workspaceId,row.contactId,row.id,row,message);
      if(requestFingerprint!==fingerprint(input))throw commandConflict();
      return row.contactId;
    },
    async verifyNativeInboundProofs(tx,workspaceId) {
      let after='0';
      for(;;){
        const { rows }=await tx.query(`${inboundRows} WHERE inbound.workspace_id=$1 AND inbound.whatsapp_channel_id IS NULL
          AND inbound.message_id>$2 ORDER BY inbound.message_id LIMIT 64`,[workspaceId,after]);
        for(const row of rows){
          const message=await openMessage(encryption,workspaceId,row.contactId,row.id,row);
          await openInboundPolicy(encryption,workspaceId,row.contactId,row.id,row,message);
        }
        if(rows.length<64)return;
        after=rows.at(-1).id;
      }
    },
    async recordInboundInTransaction(tx, workspaceId, contact, message, body, receipt = null, command = null) {
      const contactId = postgresRecordId(contact);
      const messageId = postgresRecordId(message);
      const prior = await isSuppressedByInbound(tx, workspaceId, contactId);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(
        inboundContext(workspaceId, contactId, messageId, receipt, command),
        { suppressed: prior || (receipt?.live !== false && isContactOptOutMessage(body)), ...(receipt && { live: receipt.live }),
          ...(command && {requestFingerprint:fingerprint({...command,body})}) });
      await tx.query(`INSERT INTO crm.inbox_postgres_inbound
        (workspace_id,contact_id,message_id,envelope_version,key_id,nonce,tag,ciphertext,whatsapp_channel_id,whatsapp_receipt_digest,
          command_id,command_actor_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [workspaceId, contactId, messageId, version, keyId, nonce, tag, ciphertext,
        receipt?.channelId ?? null, receipt?.digest ?? null,command?.commandId??null,command?.actorId??null]);
    },
    async hasInbound(tx, workspaceId) {
      return (await tx.query('SELECT 1 FROM crm.inbox_postgres_inbound WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0;
    },
    async assignInTransaction(tx, workspaceId, id, actorId, assignee, at = Date.now()) {
      const contactId = postgresRecordId(id);
      await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, contactId]);
      const frozen = (await readFrozen(tx, workspaceId, id))?.record;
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
