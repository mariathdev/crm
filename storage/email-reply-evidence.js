import { emailArchiveInstant as instant, exactMessageId as exactHeader } from './email-archive-headers.js';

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
