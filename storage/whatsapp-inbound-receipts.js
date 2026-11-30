import { withBatchRecordEncryption, withPinnedImportKey } from './record-encryption.js';

export const whatsappInboundBatchSize = 64;
const pageSize = 32;
const envelopeColumns = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const receiptColumns = `${envelopeColumns}, generation, channel_id AS "channelId", lookup_digest AS digest, message_digest AS "messageDigest"`;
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
const recordContext = (workspaceId, channelId, generation, digest) =>
  ({ workspaceId, purpose: 'whatsapp-inbound-receipt', recordId: digest, contactId: channelId, direction: 'in', createdAt: generation });

async function openReceipt(encryption, digest, workspaceId, row) {
  const payload = await encryption.open(recordContext(workspaceId, row.channelId, row.generation, row.digest), row);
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
        const sealed = await encryption.seal(recordContext(workspaceId, channelId, row.generation, row.digest),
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

  function verifyRestored(tx, workspaceId) {
    return withPin(tx, workspaceId, false, async (encryption, digest, count) => {
      let cursor = null, checked = 0n;
      for (;;) {
        const { rows } = await tx.query(`SELECT ${receiptColumns}
          FROM crm.whatsapp_inbound_receipts WHERE workspace_id=$1 AND ($2::uuid IS NULL OR (channel_id,lookup_digest)>($2,$3::text))
          ORDER BY channel_id,lookup_digest LIMIT ${pageSize}`, [workspaceId, cursor?.channelId ?? null, cursor?.digest ?? null]);
        for (const row of rows) await openReceipt(encryption, digest, workspaceId, row);
        checked += BigInt(rows.length);
        if (checked > count) throw invalid();
        if (rows.length < pageSize) break;
        cursor = rows.at(-1);
      }
      if (checked !== count || count > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid();
      return Number(count);
    });
  }

  return { receive, verifyRestored };
}
