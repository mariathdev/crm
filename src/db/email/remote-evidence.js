import { legacyUtcMillis } from '../legacy/snapshot.js';

const maxUid = 4_294_967_295;
const inbox = /^[Ii][Nn][Bb][Oo][Xx]$/;
const nativeReference = /^(google|microsoft):(.+)$/s;

const coordinate = (...parts) => JSON.stringify(parts);
const folderKey = folder => folder?.length === 5 && inbox.test(folder) ? 'INBOX' : folder;

function generation(value) {
  const number = typeof value === 'string' && /^[0-9]{1,10}$/.test(value) ? Number(value) : 0;
  return number >= 1 && number <= maxUid ? number : null;
}

function nativeIdentity({ folder, validity }) {
  if (folder !== '$native' || typeof validity !== 'string' || !validity.isWellFormed() || /[\x00-\x1f\x7f]/.test(validity)) return null;
  const match = nativeReference.exec(validity);
  return match && match[2].length <= 2000 ? { provider: match[1], reference: match[2] } : null;
}

function index(messages, cursors) {
  const native = new Map(), imap = new Map(), byFolder = new Map();
  for (const row of messages) {
    if (!row.mailboxOrdinal || !row.folder) continue;
    const identity = nativeIdentity(row);
    if (identity) {
      const key = coordinate(row.mailboxOrdinal, identity.provider, identity.reference);
      native.set(key, (native.get(key) ?? 0) + 1);
    } else if (row.uid !== null) {
      const key = coordinate(row.mailboxOrdinal, folderKey(row.folder), row.uid);
      if (!imap.has(key)) imap.set(key, new Map());
      const generations = imap.get(key);
      const value = generation(row.validity);
      generations.set(value, (generations.get(value) ?? 0) + 1);
    }
  }
  for (const cursor of cursors) {
    if (!cursor.mailboxOrdinal || !cursor.folder) continue;
    const key = coordinate(cursor.mailboxOrdinal, folderKey(cursor.folder));
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(cursor);
  }
  return { native, imap, byFolder };
}

function remoteIssue(message, indexes, box) {
  const { mailboxOrdinal, folder, origin, validity, uid } = message;
  if (origin === 'native') {
    const identity = nativeIdentity(message);
    if (!identity) return 'native_reference_invalid';
    if (box && (box.connectionKind !== 'native' || identity.provider !== box.provider)) return 'native_provider_mismatch';
    if (indexes.native.get(coordinate(mailboxOrdinal, identity.provider, identity.reference)) > 1) return 'remote_coordinate_ambiguous';
  } else if (origin === 'imap') {
    if (!folder) return 'imap_folder_unverified';
    if (box && box.connectionKind !== 'imap_smtp') return 'remote_mailbox_kind_mismatch';
    const expected = generation(validity);
    if (expected === null) return 'imap_message_uidvalidity_unknown';
    const generations = indexes.imap.get(coordinate(mailboxOrdinal, folderKey(folder), uid));
    if ((generations?.get(expected) ?? 0) > 1) return 'remote_coordinate_ambiguous';
    if (generations?.has(null)) return 'remote_coordinate_conflict_unresolved';
  }
  return null;
}

function cursorIssue(message, cursor) {
  if (cursor.kind !== message.origin) return 'remote_cursor_kind_mismatch';
  if (cursor.disposition === 'invalid') return 'remote_cursor_invalid';
  if (message.origin !== 'imap') return null;
  const current = generation(cursor.validity);
  if (current === null) return 'imap_cursor_uidvalidity_unknown';
  if (generation(message.validity) !== current) return 'imap_uidvalidity_mismatch';
  return message.uid > cursor.lastUid ? 'imap_uid_beyond_cursor' : null;
}

function mailboxUpdatedAfter(message, box) {
  try { return legacyUtcMillis(box?.sourceUpdatedAt) > legacyUtcMillis(message.storedAt); }
  catch { return false; }
}

/** Report only technical positions after the email archive has been authenticated. */
export function corroborateEmailRemoteCoordinates({ messages, cursors }, archives, mailboxes, grants) {
  const indexes = index(messages, cursors);
  return messages.map(message => {
    const { ordinal, origin, mailboxOrdinal, folder } = message;
    const pending = code => ({ ordinal, status: 'pending', code });
    const box = mailboxes.get(mailboxOrdinal);
    if (origin === 'unknown') return pending('remote_coordinates_invalid');
    const issue = remoteIssue(message, indexes, box);
    if (issue) return pending(issue);
    if (!archives.messages.has(ordinal)) return pending('remote_message_archive_missing');
    if (origin === 'local') return { ordinal, status: 'not_applicable' };
    if (origin === 'unrecorded') return pending('remote_coordinates_unrecorded');
    const slots = indexes.byFolder.get(coordinate(mailboxOrdinal, folderKey(folder)));
    if (!slots) return pending('remote_cursor_missing');
    if (slots.length > 1) return pending('remote_cursor_ambiguous');
    const [cursor] = slots;
    const cursorProblem = cursorIssue(message, cursor);
    if (cursorProblem) return pending(cursorProblem);
    if (!archives.cursors.has(cursor.ordinal)) return pending('remote_cursor_archive_missing');
    if (origin === 'imap' && mailboxUpdatedAfter(message, box)) return pending('imap_mailbox_updated_after_message');
    if (origin === 'native' && box?.lifecycle === 'archived') return pending('native_mailbox_archived');
    if (origin === 'native' && grants.get(mailboxOrdinal)?.status !== 'available') return pending('native_grant_unverified');
    return { ordinal, status: 'corroborated', kind: origin, cursorOrdinal: cursor.ordinal, historicalEndpoint: 'unrecorded' };
  });
}
