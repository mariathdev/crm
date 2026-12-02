import { randomUUID } from 'node:crypto';
import { withBatchRecordEncryption, withPinnedImportKey } from '../core/record-encryption.js';
import { openMessage } from '../contacts/messages.js';
import { openInboxInboundProof, whatsAppReceivedKind } from '../inbox/contact-authority.js';

export const whatsappInboundBatchSize = 64;
const pageSize = 32;
const envelopeColumns = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const receiptColumns = `${envelopeColumns}, generation, channel_id AS "channelId", lookup_digest AS digest, message_digest AS "messageDigest",
  received_at AS "receivedAt", message_id::text AS "messageId", contact_id::text AS "contactId"`;
const identityFormat = 'follow-leadz.crm.whatsapp-inbound';
const invalid = () => Object.assign(new Error('Recibo de WhatsApp inválido.'), { code: 'WHATSAPP_INBOUND_INVALID' });
const divergent = () => Object.assign(new Error('A mensagem de WhatsApp diverge do recibo.'), { code: 'WHATSAPP_INBOUND_CONFLICT' });
const addressReview = () => Object.assign(new Error('Concilie o endereço da mensagem de WhatsApp.'), { code: 'WHATSAPP_INBOUND_ADDRESS_REVIEW' });

export function whatsappSessionAccount(value) {
  if (typeof value !== 'string' || !/^\d{5,20}(?::\d{1,5})?@(s\.whatsapp\.net|lid)$/.test(value)) return null;
  return value.replace(/:\d+@/, '@');
}

function receiptPayload(event, account) {
  const address = whatsappSessionAccount(event?.address);
  const alternate = event?.alternate == null ? null : whatsappSessionAccount(event.alternate);
  const { body, externalId, createdAt, live } = event ?? {};
  if (!address || (event.alternate != null && (!alternate || address.endsWith('@lid') === alternate.endsWith('@lid')))
    || event?.channel !== 'whatsapp' || typeof live !== 'boolean'
    || event.direction !== 'in' || event.textOnly !== true || typeof externalId !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(externalId)
    || typeof body !== 'string' || !body.trim() || body.length > 4000 || !body.isWellFormed() || body.includes('\0')
    || createdAt !== undefined && (typeof createdAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(createdAt)
      || !Number.isFinite(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt)) throw invalid();
  return { account, address, alternate, externalId, body, createdAt: createdAt ?? null, live };
}

const addressesFor = data => data.alternate ? [data.address, data.alternate] : [data.address];
const messageIndex = (digest, workspaceId, channelId, data) =>
  digest([identityFormat, 1, workspaceId, channelId, data.account, data.externalId]);
function addressIndex(digest, workspaceId, channelId, data) {
  return digest([identityFormat, 1, workspaceId, channelId, data.account, data.address, data.externalId]);
}
const countProof = (digest, workspaceId, count) => digest([identityFormat, 1, workspaceId, 'receipt-count', String(count)]);
const recordContext = (workspaceId, channelId, generation, digest, projection) =>
  ({ workspaceId, purpose: 'whatsapp-inbound-receipt',
    recordId: projection?.messageId ? JSON.stringify([digest, projection.messageId, projection.contactId, projection.receivedAt.toISOString()]) : digest,
    contactId: channelId, direction: 'in', createdAt: generation });

async function openReceipt(encryption, digest, workspaceId, row) {
  const payload = await encryption.open(recordContext(workspaceId, row.channelId, row.generation, row.digest, row), row);
  if (!payload || Object.keys(payload).length !== 7 || whatsappSessionAccount(payload.account) !== payload.account) throw invalid();
  receiptPayload({ ...payload, createdAt: payload.createdAt ?? undefined, channel: 'whatsapp', direction: 'in', textOnly: true }, payload.account);
  if (addressIndex(digest, workspaceId, row.channelId, payload) !== row.digest ||
    messageIndex(digest, workspaceId, row.channelId, payload) !== row.messageDigest) throw invalid();
  return payload;
}

export function createWhatsAppInboundReceipts(keyProvider) {
  async function withPin(tx, workspaceId, allowCreate, operation) {
    const { rows: [row] } = await tx.query(`SELECT lookup_key_id AS "keyId", lookup_tag AS "lookupTag", receipt_count AS "count", count_tag AS "countTag"
      FROM crm.whatsapp_inbound_pins WHERE workspace_id=$1 FOR UPDATE`, [workspaceId]);
    if (!row && !allowCreate) return 0;
    const stored = row && { id: row.keyId, verificationTag: row.lookupTag };
    return withPinnedImportKey(keyProvider, { workspaceId, purpose: 'whatsapp-inbound-index' }, stored,
      [identityFormat, 1, workspaceId], async ({ pin, digest }) => {
        const count = row ? BigInt(row.count) : 0n;
        const authenticateCount = current => countProof(digest, workspaceId, current);
        if (row) {
          if (row.countTag !== authenticateCount(count)) throw invalid();
        } else {
          await tx.query(`INSERT INTO crm.whatsapp_inbound_pins (workspace_id,lookup_key_id,lookup_tag,receipt_count,count_tag)
            VALUES ($1,$2,$3,0,$4)`, [workspaceId, pin.id, pin.verificationTag, authenticateCount(0n)]);
        }
        return withBatchRecordEncryption(keyProvider, encryption => operation(encryption, digest, count, authenticateCount));
      });
  }

  async function compareExisting(tx, encryption, digest, workspaceId, channelId, payload) {
    const message = messageIndex(digest, workspaceId, channelId, payload);
    const { rows } = await tx.query(`SELECT ${receiptColumns} FROM crm.whatsapp_inbound_receipts
      WHERE workspace_id=$1 AND channel_id=$2 AND message_digest=$3 LIMIT 9`, [workspaceId, channelId, message]);
    if (rows.length > 8) throw addressReview();
    const candidates = addressesFor(payload);
    let matched, ambiguous = false;
    for (const row of rows) {
      const saved = await openReceipt(encryption, digest, workspaceId, row);
      const previous = addressesFor(saved);
      if (previous.some(address => candidates.includes(address))) {
        if (matched || saved.body !== payload.body || new Set([...previous, ...candidates]).size > 2) throw divergent();
        matched = { saved, row };
      } else if (!previous.some(a => candidates.some(b => a.endsWith('@lid') === b.endsWith('@lid')))) {
        ambiguous = true;
      }
    }
    if (!matched && ambiguous) throw addressReview();
    if (matched && !matched.saved.alternate) {
      const alternate = candidates.find(address => address !== matched.saved.address);
      if (alternate) {
        const { row } = matched;
        const sealed = await encryption.seal(recordContext(workspaceId, channelId, row.generation, row.digest, row),
          { ...matched.saved, alternate });
        await tx.query(`UPDATE crm.whatsapp_inbound_receipts SET envelope_version=$4,key_id=$5,nonce=$6,tag=$7,ciphertext=$8
          WHERE workspace_id=$1 AND channel_id=$2 AND lookup_digest=$3`, [workspaceId, channelId, row.digest,
          sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
      }
    }
    return { duplicate: Boolean(matched), message };
  }

  /** The caller holds the current session and verifies the provider account in this transaction. */
  async function receive(tx, { workspaceId, channelId, generation, account }, events) {
    if (!Array.isArray(events) || events.length > whatsappInboundBatchSize || whatsappSessionAccount(account) !== account) throw invalid();
    const input = events.filter(event => event?.textOnly === true && event.direction === 'in')
      .map(event => receiptPayload(event, account));
    if (!input.length) return { received: 0, duplicate: 0 };
    return withPin(tx, workspaceId, true, async (encryption, digest, count, authenticateCount) => {
      let received = 0;
      for (const payload of input) {
        const { duplicate, message } = await compareExisting(tx, encryption, digest, workspaceId, channelId, payload);
        if (duplicate) continue;
        const index = addressIndex(digest, workspaceId, channelId, payload);
        const sealed = await encryption.seal(recordContext(workspaceId, channelId, generation, index), payload);
        await tx.query(`INSERT INTO crm.whatsapp_inbound_receipts
          (workspace_id,channel_id,generation,lookup_digest,message_digest,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [workspaceId, channelId, generation, index, message,
          sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
        received++;
      }
      if (received) {
        const updated = count + BigInt(received);
        await tx.query(`UPDATE crm.whatsapp_inbound_pins SET receipt_count=$2,count_tag=$3 WHERE workspace_id=$1`,
          [workspaceId, String(updated), authenticateCount(updated)]);
      }
      return { received, duplicate: input.length - received };
    });
  }

  function projectionFailure(error) {
    if (error?.status === 404) return 'contact_pending';
    if (error?.code === 'RECORD_KEY_UNAVAILABLE') return 'key_unavailable';
    if (['RECORD_ENVELOPE_INVALID', 'WHATSAPP_INBOUND_INVALID', 'INBOX_AUTHORITY_INVALID', 'DEMO_CONTACT_INDEX_INVALID'].includes(error?.code)) {
      return 'record_invalid';
    }
    return null;
  }

  async function projectNext(tx, workspaceId, writeMessage) {
    // Keep the same lock order as the receipt writer, which can also update its authenticated alias.
    const pending = await tx.query(`SELECT 1 FROM crm.whatsapp_inbound_pins p WHERE p.workspace_id=$1
      AND EXISTS (SELECT 1 FROM crm.whatsapp_inbound_receipts r WHERE r.workspace_id=p.workspace_id
        AND r.message_id IS NULL AND r.projection_due_at<=statement_timestamp()) FOR UPDATE`, [workspaceId]);
    if (!pending.rowCount) return false;
    const { rows: [row] } = await tx.query(`SELECT ${receiptColumns} FROM crm.whatsapp_inbound_receipts WHERE workspace_id=$1
      AND message_id IS NULL AND projection_due_at<=statement_timestamp()
      ORDER BY projection_due_at,channel_id,lookup_digest LIMIT 1 FOR UPDATE SKIP LOCKED`, [workspaceId]);
    if (!row) return false;
    const coordinates = [workspaceId, row.channelId, row.digest];
    await tx.query('SAVEPOINT whatsapp_inbox_projection');
    let reason;
    try {
      const projected = await withPin(tx, workspaceId, false, async (encryption, digest) => {
        const payload = await openReceipt(encryption, digest, workspaceId, row);
        const result = await writeMessage(tx, { ...payload, createdAt: payload.createdAt ?? row.receivedAt.toISOString(),
          channelId: row.channelId, digest: row.digest });
        if (!result) return false;
        const proof = { ...result, receivedAt: row.receivedAt };
        const sealed = await encryption.seal(recordContext(workspaceId, row.channelId, row.generation, row.digest, proof), payload);
        await tx.query(`UPDATE crm.whatsapp_inbound_receipts
          SET message_id=$4,contact_id=$5,projection_failure=NULL,envelope_version=$6,key_id=$7,nonce=$8,tag=$9,ciphertext=$10
          WHERE workspace_id=$1 AND channel_id=$2 AND lookup_digest=$3`,
        [...coordinates, result.messageId, result.contactId, sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
        return true;
      });
      if (projected) {
        await tx.query('RELEASE SAVEPOINT whatsapp_inbox_projection');
        return true;
      }
      reason = 'contact_pending';
    } catch (error) {
      reason = projectionFailure(error);
      if (!reason) throw error;
      await tx.query('ROLLBACK TO SAVEPOINT whatsapp_inbox_projection');
    }
    await tx.query('RELEASE SAVEPOINT whatsapp_inbox_projection');
    await tx.query(`UPDATE crm.whatsapp_inbound_receipts SET projection_due_at=statement_timestamp()+INTERVAL '2 minutes',projection_failure=$4
      WHERE workspace_id=$1 AND channel_id=$2 AND lookup_digest=$3`, [...coordinates, reason]);
    return false;
  }

  async function verifyProjection(tx, encryption, workspaceId, row, payload) {
    if (!row.messageId) return;
    const { rows: [saved] } = await tx.query(`SELECT m.direction,m.created_at,m.envelope_version AS message_version,
      m.key_id AS message_key_id,m.nonce AS message_nonce,m.tag AS message_tag,m.ciphertext AS message_ciphertext,
      i.envelope_version AS version,i.key_id AS "keyId",i.nonce,i.tag,i.ciphertext,
      i.whatsapp_channel_id AS "channelId",i.whatsapp_receipt_digest AS digest
      FROM crm.messages m JOIN crm.inbox_postgres_inbound i
        ON i.workspace_id=m.workspace_id AND i.message_id=m.inbox_inbound_id AND i.contact_id=m.contact_id
      WHERE m.workspace_id=$1 AND m.id=$2 AND m.contact_id=$3 AND m.inbox_inbound_id=$2
        AND i.whatsapp_channel_id=$4 AND i.whatsapp_receipt_digest=$5`,
    [workspaceId, row.messageId, row.contactId, row.channelId, row.digest]);
    if (!saved) throw invalid();
    const view = await openMessage(encryption, workspaceId, row.contactId, row.messageId, saved);
    if (view.direction !== 'in' || view.body !== payload.body || view.createdAt !== (payload.createdAt ?? row.receivedAt.toISOString()) ||
      view.metadata?.receivedKind !== whatsAppReceivedKind(payload.live) || view.metadata.channelId !== row.channelId ||
      view.metadata.account !== payload.account || view.metadata.rawExternalId !== payload.externalId) throw invalid();
    await openInboxInboundProof(encryption, workspaceId, row.contactId, row.messageId, saved, view);
  }

  function verifyRestored(tx, workspaceId) {
    return withPin(tx, workspaceId, false, async (encryption, digest, count) => {
      let cursor = null, checked = 0n;
      for (;;) {
        const { rows } = await tx.query(`SELECT ${receiptColumns}
          FROM crm.whatsapp_inbound_receipts WHERE workspace_id=$1 AND ($2::uuid IS NULL OR (channel_id,lookup_digest)>($2,$3::text))
          ORDER BY channel_id,lookup_digest LIMIT ${pageSize}`, [workspaceId, cursor?.channelId ?? null, cursor?.digest ?? null]);
        for (const row of rows) {
          const payload = await openReceipt(encryption, digest, workspaceId, row);
          await verifyProjection(tx, encryption, workspaceId, row, payload);
        }
        checked += BigInt(rows.length);
        if (checked > count) throw invalid();
        if (rows.length < pageSize) break;
        cursor = rows.at(-1);
      }
      if (checked !== count || count > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
      return Number(count);
    });
  }

  return { receive, projectNext, verifyRestored };
}

export function createWhatsAppInboxProjector({ workspaceId, contactAddresses, repository, authority }) {
  return async function projectInboxMessage(tx, receipt) {
    // A LID is meaningful only within its owning account and channel.
    const phone = [receipt.address, receipt.alternate].find(address => address?.endsWith('@s.whatsapp.net'));
    if (!phone) return null;
    const contactId = await contactAddresses.find(tx, workspaceId, 'whatsapp', phone);
    if (!contactId || !await authority.getInTransaction(tx, workspaceId, contactId)) return null;
    const contact = await repository.readContactInTransaction(tx, workspaceId, contactId, { lock: true });
    if (contact?.channel !== 'whatsapp' || whatsappSessionAccount(contact.address) !== phone) return null;
    const message = await repository.appendMessageInTransaction(tx, workspaceId, contactId, {
      body: receipt.body, externalId: randomUUID(), direction: 'in', createdAt: receipt.createdAt,
      metadata: { account: receipt.account, channelId: receipt.channelId, rawExternalId: receipt.externalId,
        receivedKind: whatsAppReceivedKind(receipt.live) }
    }, { nativeInbound: true });
    await authority.recordInboundInTransaction(tx, workspaceId, contactId, message.messageId, receipt.body, receipt);
    return message;
  };
}
