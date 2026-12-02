import assert from 'node:assert/strict';
import test from 'node:test';
import { corroborateEmailRemoteCoordinates } from '../../src/db/email/remote-evidence.js';

const message = { ordinal: 1, origin: 'imap', mailboxOrdinal: 1, folder: 'inbox', validity: '00017', uid: 7,
  storedAt: '2026-11-29T03:00:00.000Z' };
const cursor = { ordinal: 1, kind: 'imap', disposition: 'known', mailboxOrdinal: 1, folder: 'INBOX', validity: '17', lastUid: 7 };
const verified = { messages: new Set([1]), cursors: new Set([1]) };
const box = { connectionKind: 'imap_smtp', lifecycle: 'active', sourceUpdatedAt: '2026-11-29T01:00:00.000Z' };

function inspect(messages, cursors, mailbox = box, grants = new Map(), archives = verified) {
  return corroborateEmailRemoteCoordinates({ messages, cursors }, archives, new Map([[1, mailbox]]), grants)[0];
}

test('reconciles decimal IMAP generations and case aliases only for INBOX', () => {
  assert.deepEqual(inspect([message], [cursor]), { ordinal: 1, status: 'corroborated', kind: 'imap',
    cursorOrdinal: 1, historicalEndpoint: 'unrecorded' });
  assert.equal(inspect([{ ...message, folder: 'Sent' }], [{ ...cursor, folder: 'sent' }]).code, 'remote_cursor_missing');
  assert.equal(inspect([message], [cursor, { ...cursor, ordinal: 2, folder: 'Inbox' }]).code, 'remote_cursor_ambiguous');
  assert.equal(inspect([message], [cursor], { ...box, sourceUpdatedAt: '2026-11-29T04:00:00.000Z' }).code,
    'imap_mailbox_updated_after_message');
});

test('counts known and unknown generation collisions in the source even when the other row was withheld', () => {
  const other = { ...message, ordinal: 2, folder: 'INBOX', validity: '17' };
  assert.equal(inspect([message, other], [cursor]).code, 'remote_coordinate_ambiguous');
  assert.equal(inspect([message, { ...other, validity: 'unknown' }], [cursor]).code, 'remote_coordinate_conflict_unresolved');
  assert.equal(inspect([message, { ...other, validity: '16' }], [cursor]).status, 'corroborated');
  assert.equal(inspect([message, { ...other, mailboxOrdinal: 2 }], [cursor]).status, 'corroborated');
});

test('keeps native references case-sensitive and requires a verified grant and cursor', () => {
  const nativeBox = { connectionKind: 'native', lifecycle: 'active', provider: 'microsoft' };
  const nativeCursor = { ...cursor, kind: 'native', folder: '$native', validity: null };
  const native = { ...message, origin: 'native', folder: '$native', validity: 'microsoft:AAA', uid: 1 };
  const grants = new Map([[1, { status: 'available' }]]);
  assert.equal(inspect([native], [nativeCursor], nativeBox).code, 'native_grant_unverified');
  assert.equal(inspect([native], [nativeCursor], { ...nativeBox, provider: 'google' }, grants).code, 'native_provider_mismatch');
  assert.equal(inspect([native, { ...native, ordinal: 2, validity: 'microsoft:aaa' }], [nativeCursor], nativeBox, grants).status, 'corroborated');
  assert.equal(inspect([native, { ...native, ordinal: 2, uid: 2, origin: 'unknown' }], [nativeCursor], nativeBox, grants).code,
    'remote_coordinate_ambiguous');
});
