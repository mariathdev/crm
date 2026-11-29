import { createHash } from 'node:crypto';
import { normalizeEmail } from '../email-service.js';
import { emailArchiveInstant, exactMessageId } from './email-archive-headers.js';

const remoteOrigins = new Set(['imap', 'native']);
const unknownCopy = new Set(['none', 'unrecorded']);
const dispositions = { accepted: 'accepted', sent: 'unverified', failed: 'failed', sending: 'interrupted',
  uncertain: 'uncertain', received: 'received', unknown: 'unverified' };
const second = 1_000_000_000n;
const utcSecond = nanos => (nanos - (nanos % second + second) % second) / second;
const isInbox = record => record.origin === 'imap' && /^[Ii][Nn][Bb][Oo][Xx]$/.test(record.folder);

function addresses(value) {
  const entries = JSON.parse(value).map(entry => normalizeEmail(entry.address));
  if (entries.some(address => !address)) throw new TypeError('Endereço histórico inválido.');
  return entries.sort();
}

/** Retain only the evidence needed from an authenticated message while its source lease is open. */
export function emailDeliveryProof(message, mailbox) {
  const { fromJson, toJson, ccJson, subject, text, date, createdAt, inReplyTo, leadId } = JSON.parse(message.bytes);
  try {
    const from = addresses(fromJson), to = addresses(toJson), cc = addresses(ccJson);
    const senderMatches = from.length === 1 && from[0] === mailbox?.address;
    if (!senderMatches || message.content !== 'ready' || to.length === 0) return { senderMatches };
    const comparable = message.attachmentCount === 0 && message.attachmentState === 'matched';
    return { senderMatches, leadId, time: emailArchiveInstant(date), recordedAt: emailArchiveInstant(createdAt),
      content: comparable && createHash('sha256').update(JSON.stringify([from, to, cc, subject, text, inReplyTo])).digest('hex') };
  } catch { return { senderMatches: false }; }
}

function referenceIndex(records) {
  const references = new Map();
  for (const record of records) {
    if (!record.mailboxOrdinal || !exactMessageId(record.messageId)) continue;
    if (!references.has(record.messageId)) references.set(record.messageId, { boxes: new Map(), remoteBoxes: new Set() });
    const { boxes, remoteBoxes } = references.get(record.messageId);
    if (!boxes.has(record.mailboxOrdinal)) boxes.set(record.mailboxOrdinal, []);
    boxes.get(record.mailboxOrdinal).push(record);
    if (record.direction === 'out' && record.delivery === 'sent' && remoteOrigins.has(record.origin)) remoteBoxes.add(record.mailboxOrdinal);
  }
  return references;
}

function observedCopy(record, remote, evidence) {
  const position = remote.get(record.ordinal);
  if (position?.status !== 'corroborated') return position?.code ?? 'sent_copy_position_unverified';
  if (!evidence.get(record.ordinal)?.senderMatches) return 'sent_copy_sender_unverified';
  if (isInbox(record)) return 'sent_copy_inbox';
  return null;
}

function linkedCopy(submission, copy, proofs, remote) {
  if (copy.direction !== 'out' || copy.delivery !== 'sent' || !remoteOrigins.has(copy.origin)) return 'sent_copy_ambiguous';
  const issue = observedCopy(copy, remote, proofs);
  if (issue) return issue;
  const left = proofs.get(submission.ordinal), right = proofs.get(copy.ordinal);
  if (!left?.content || !right?.content) return 'sent_copy_content_unverified';
  if (left.leadId !== null && right.leadId !== null && left.leadId !== right.leadId) return 'sent_copy_lead_conflict';
  if (left.content !== right.content) return 'sent_copy_content_mismatch';
  if (utcSecond(left.time) !== utcSecond(right.time) || left.recordedAt > right.recordedAt) return 'sent_copy_time_mismatch';
  return null;
}

/** Return delivery observations and technical ordinals with every send and publication effect paused. */
export function corroborateEmailDelivery(records, remoteRows, proofs) {
  const references = referenceIndex(records);
  const remote = new Map(remoteRows.map(row => [row.ordinal, row]));
  return records.map(record => {
    const { ordinal, direction, delivery, origin, sentCopy, messageId, hasMessageId, mailboxOrdinal } = record;
    const position = remote.get(ordinal);
    const verified = proofs.has(ordinal);
    const base = { ordinal, delivery: verified ? dispositions[delivery] : 'unverified', recordedDelivery: delivery, recordedCopy: sentCopy };
    const pending = (code, details) => ({ ...base, status: 'pending', code, ...details });
    if (!verified) return pending('delivery_message_archive_missing');
    if (direction === 'in') {
      if (!unknownCopy.has(sentCopy)) return pending('sent_copy_direction_conflict');
      return { ...base, status: 'not_applicable' };
    }
    if (hasMessageId && !exactMessageId(messageId)) return pending('sent_copy_message_identifier_invalid');
    const source = references.get(messageId);
    const candidates = source?.boxes.get(mailboxOrdinal) ?? [];
    const hasRemoteOrigin = remoteOrigins.has(origin);
    const observed = copy => {
      const observation = { delivery: delivery === 'sent' ? 'sent_observed' : base.delivery,
        copyOrdinal: copy.ordinal, copyObservation: copy.origin, historicalSentFolder: 'unrecorded' };
      if (sentCopy === 'failed' || sentCopy === 'unavailable') return pending('sent_copy_record_diverges', observation);
      return { ...base, ...observation, status: 'corroborated' };
    };
    const inconclusive = delivery === 'sending' || delivery === 'uncertain';
    if (inconclusive || delivery === 'failed') {
      if (hasRemoteOrigin || !unknownCopy.has(sentCopy) || candidates.length > 1) return pending('sent_copy_delivery_conflict');
      if (inconclusive) return pending('delivery_result_inconclusive');
      return { ...base, status: 'recorded' };
    }
    if (delivery === 'sent') {
      if (candidates.length > 2) return pending('sent_copy_ambiguous');
      // A distinct submission must prove its association independently. Two observed copies remain ambiguous.
      if (candidates.some(candidate => candidate.ordinal !== ordinal &&
        (candidate.delivery !== 'accepted' || remoteOrigins.has(candidate.origin)))) return pending('sent_copy_ambiguous');
      const issue = observedCopy(record, remote, proofs);
      return issue ? pending(issue) : observed(record);
    }
    if (delivery !== 'accepted') return pending('delivery_status_invalid');
    if (candidates.length > (hasRemoteOrigin ? 1 : 2)) return pending('sent_copy_ambiguous');
    if (hasRemoteOrigin) {
      if (position?.status !== 'corroborated') return pending(position?.code ?? 'sent_copy_position_unverified');
      if (isInbox(record)) return pending('sent_copy_inbox');
      // Legacy sync could add coordinates to an existing submission without preserving the fetched payload.
      return pending('sent_copy_payload_unrecorded', { remotePosition: origin, historicalSentFolder: 'unrecorded' });
    }
    const copy = candidates.find(candidate => candidate.ordinal !== ordinal);
    if (copy) {
      const issue = linkedCopy(record, copy, proofs, remote);
      return issue ? pending(issue) : observed(copy);
    }
    if (source?.remoteBoxes.size && !source.remoteBoxes.has(mailboxOrdinal)) return pending('sent_copy_outside_mailbox');
    if (sentCopy === 'stored') return { ...base, status: 'recorded' };
    return pending('sent_copy_not_corroborated', position?.status === 'pending' ? { remoteCode: position.code } : {});
  });
}
