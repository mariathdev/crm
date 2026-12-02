import assert from 'node:assert/strict';
import test from 'node:test';
import { corroborateEmailReplies } from '../../src/db/email/reply-evidence.js';

const first = '2026-11-29T02:00:00.000Z';
const second = '2026-11-29T03:00:00.000Z';

function link(header, parent = {}, response = {}) {
  const shared = { mailboxOrdinal: 1, leadId: '2', recorded: true };
  const messages = [
    { ...shared, ordinal: 1, messageId: header, hasReply: false, sentAt: first, storedAt: first, ...parent },
    { ...shared, ordinal: 2, reply: header, hasReply: true, sentAt: second, storedAt: second, ...response }
  ];
  const leads = messages.map(({ ordinal }) => ({ ordinal, status: 'corroborated' }));
  return corroborateEmailReplies(messages, leads, new Set([1, 2]))[1];
}

test('uses exact single message identifiers and withholds malformed or differently cased references', () => {
  const header = '<anchor.42+tag@example.test>';
  assert.deepEqual(link(header), { ordinal: 2, status: 'corroborated', targetOrdinal: 1 });
  assert.equal(link(header, {}, { reply: '<Anchor.42+tag@example.test>' }).code, 'reply_target_missing');
  for (const invalid of ['<a..b@x..y>', '<a(b)@x>', '<.a@x>', '<a@x.>', '<a@x>\n',
    '<a@x> <b@x>', '<a@x\u0000>']) {
    assert.equal(link(invalid).code, 'reply_reference_invalid');
  }
  assert.equal(link(header, {}, { messageId: '<invalid..own@example.test>', hasMessageId: true }).code, 'reply_message_identifier_invalid');
});

test('holds back unrecorded headers, identical message dates and inverted storage times', () => {
  const header = '<anchor@example.test>';
  assert.equal(link(header, {}, { recorded: false }).code, 'reply_headers_unrecorded');
  assert.equal(link(header, {}, { sentAt: first }).code, 'reply_chronology_incompatible');
  assert.equal(link(header, { storedAt: second }, { storedAt: first }).code, 'reply_chronology_incompatible');
  assert.equal(link(header, { storedAt: '2026-11-29T03:00:00.0009Z' },
    { storedAt: '2026-11-29T03:00:00.0001Z' }).code, 'reply_chronology_incompatible');
  assert.equal(link(header, {}, { sentAt: '2026-11-29T24:00:00Z' }).code, 'reply_chronology_incompatible');
  assert.equal(link(header, { sentAt: '2026-11-29T02:00:00.000100001Z' },
    { sentAt: '2026-11-28T23:00:00.000100002-03:00' }).status, 'corroborated');
});
