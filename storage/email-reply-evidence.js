import { legacyUtcMillis } from './legacy-snapshot.js';

const atom = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+$/;
const timestamp = /^((?:\d{4}|[+-]\d{6})-\d{2}-\d{2})[Tt ]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function exactHeader(value) {
  if (typeof value !== 'string' || value.length > 1000 || /[^\x21-\x7e]/.test(value)
    || !value.startsWith('<') || !value.endsWith('>')) return false;
  const parts = value.slice(1, -1).split('@');
  return parts.length === 2 && parts.every(part => part.split('.').every(value => atom.test(value)));
}

function instant(value) {
  const match = typeof value === 'string' && timestamp.exec(value);
  if (!match || /[\x00-\x1f\x7f]/.test(value)) throw new TypeError('Informe o horário da mensagem.');
  const [, day, clock, fraction = '', offset] = match;
  return BigInt(legacyUtcMillis(`${day}T${clock}${offset}`)) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}

function earlier(parent, response) {
  try {
    return instant(parent.sentAt) < instant(response.sentAt) && instant(parent.storedAt) <= instant(response.storedAt);
  } catch { return false; }
}

function indexReferences(records) {
  const byReference = new Map();
  for (const record of records) {
    if (!exactHeader(record.messageId)) continue;
    if (!byReference.has(record.messageId)) byReference.set(record.messageId, new Map());
    const boxes = byReference.get(record.messageId);
    if (!boxes.has(record.mailboxOrdinal)) boxes.set(record.mailboxOrdinal, []);
    boxes.get(record.mailboxOrdinal).push(record);
  }
  return byReference;
}

/** Relate source headers only after the archive and the lead proof have been checked. */
export function corroborateEmailReplies(records, leads, archives) {
  const index = indexReferences(records);
  const corroborated = new Set(leads.filter(row => row.status === 'corroborated').map(row => row.ordinal));
  return records.map(response => {
    const { ordinal, reply, recorded, hasReply, hasMessageId, mailboxOrdinal } = response;
    const pending = (code, details) => ({ ordinal, status: 'pending', code, ...details });
    const badReference = recorded && hasReply && !exactHeader(reply);
    if (!archives.has(ordinal)) {
      return pending('reply_source_archive_missing', badReference && { referenceCode: 'reply_reference_invalid' });
    }
    if (!recorded) return pending('reply_headers_unrecorded');
    if (!hasReply) return { ordinal, status: 'unlinked' };
    if (badReference) return pending('reply_reference_invalid');
    if (hasMessageId && !exactHeader(response.messageId)) return pending('reply_message_identifier_invalid');
    if (reply === response.messageId) return pending('reply_self_reference');
    const boxes = index.get(reply);
    if (!boxes) return pending('reply_target_missing');
    const candidates = boxes.get(mailboxOrdinal);
    if (!candidates) return pending('reply_target_outside_mailbox');
    if (candidates.length > 1) return pending('reply_reference_ambiguous');
    const [target] = candidates;
    if (!response.leadId || !target.leadId) return pending('reply_lead_proof_missing');
    if (target.leadId !== response.leadId) return pending('reply_target_lead_mismatch');
    if (!archives.has(target.ordinal)) return pending('reply_target_archive_missing');
    if (!corroborated.has(ordinal) || !corroborated.has(target.ordinal)) return pending('reply_lead_proof_missing');
    if (!earlier(target, response)) return pending('reply_chronology_incompatible');
    return { ordinal, status: 'corroborated', targetOrdinal: target.ordinal };
  });
}
