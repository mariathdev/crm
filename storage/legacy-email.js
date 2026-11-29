import { createHash } from 'node:crypto';
import { isEmailServerHost, normalizeEmail } from '../email-service.js';
import { openEmailConfiguration } from '../email-vault.js';
import { isLegacyActorId } from './import-memberships.js';
import { inspectAcceptedLegacyEmail } from './legacy-inventory.js';
import { hasOperationTable, legacyLeadReferenceIssue, reconcileLegacyOperationScope } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const file = 'email.sqlite';
const directions = ['in', 'out', 'unknown'];
const deliveryStates = ['received', 'sent', 'accepted', 'failed', 'sending', 'uncertain', 'unknown'];
const importStates = ['ready', 'oversized', 'unrecorded', 'unknown'];
const sentCopyStates = ['stored', 'failed', 'unavailable', 'pending', 'none', 'unrecorded', 'unknown'];
const leadStates = ['none', 'present', 'missing', 'invalid', 'requires_review'];
const actorStates = ['none', 'active', 'inactive', 'outside_scope', 'invalid'];
const messageOrigins = ['local', 'imap', 'native', 'unrecorded', 'unknown'];
const replyStates = ['none', 'candidate', 'unresolved', 'ambiguous', 'unrecorded', 'unknown'];
export const legacyEmailAttachmentMaxBytes = 10 * 1024 * 1024;
const envelopeMaxChars = 256 * 1024;
export const legacyEmailConfigurationMaxBytes = 192 * 1024;
export const legacyEmailCursorMaxBytes = 2 * 1024 * 1024;
export const legacyEmailMessageMaxBytes = 8 * 1024 * 1024;
const digest = /^[0-9a-f]{64}$/;
const mailboxId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sourceFailures = new Set([
  'LEGACY_PATH_INVALID', 'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID',
  'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING', 'LEGACY_INBOX_INVALID', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_EMAIL_INVALID'
]);

function invalid() {
  return Object.assign(new Error('A cópia de e-mail contém estrutura ou contagens incompatíveis.'), { code: 'LEGACY_EMAIL_INVALID' });
}

function readFailure(error) {
  let code;
  try { code = error?.code; }
  catch { /* Errors from dependencies can include paths or private details. */ }
  return Object.assign(new Error('Não foi possível conferir a cópia congelada de e-mail.'), {
    code: sourceFailures.has(code) ? code : 'LEGACY_EMAIL_READ_FAILED'
  });
}

// All interpolated expressions below are fixed SQL chosen by this module.
const named = (column, values) => `CASE WHEN ${column} COLLATE BINARY IN (${values.map(value => `'${value}'`).join(',')})
  THEN ${column} ELSE 'unknown' END`;
const boundedText = (column, maximum) =>
  `typeof(${column})='text' AND length(${column}) BETWEEN 1 AND ${maximum} AND instr(${column},char(0))=0`;
const boundedActor = column => `CASE WHEN ${boundedText(column, 36)} THEN ${column} END`;
const uuid = column => `(${boundedText(column, 36)} AND length(${column})=36
  AND ${column} GLOB '????????-????-????-????-????????????' AND length(replace(${column},'-',''))=32
  AND replace(${column},'-','') NOT GLOB '*[^0-9a-f]*')`;
const knownValidity = column => `${boundedText(column, 10)} AND ${column} NOT GLOB '*[^0-9]*'
  AND CAST(${column} AS integer) BETWEEN 1 AND 4294967295`;
const withoutDuplicateKeys = (column, keys) => `NOT EXISTS (
  SELECT 1 FROM json_each(${column}) WHERE key COLLATE BINARY IN (${keys.map(key => `'${key}'`).join(',')})
  GROUP BY key COLLATE BINARY HAVING count(*)>1
)`;

function table(database, counts, name, key, required) {
  if (!hasOperationTable(database, counts, name, invalid)) return null;
  const columns = new Set(database.prepare(`PRAGMA main.table_info(${name})`).all().map(row => row.name));
  if (required.some(column => !columns.has(column))
    || database.prepare(`SELECT 1 FROM main.${name} GROUP BY ${key} HAVING count(*) > 1 LIMIT 1`).get()) throw invalid();
  return { columns, count: counts.get(name) };
}

function scan(database, { count }, sql, inspect) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  let ordinal = 0;
  for (const row of statement.iterate()) inspect(row, ++ordinal);
  if (String(ordinal) !== count) throw invalid();
}

function selectOrdinal(database, domain, schema, sql, ordinal, cache) {
  if (!cache) {
    const statement = database.prepare(sql + ' LIMIT 1 OFFSET ?');
    statement.setReadBigInts(true);
    return statement.get(ordinal - 1);
  }
  if (!cache.has(domain)) {
    const statement = database.prepare(sql);
    statement.setReadBigInts(true);
    const rows = statement.all();
    if (String(rows.length) !== schema.count) throw invalid();
    cache.set(domain, rows);
  }
  return cache.get(domain)[ordinal - 1];
}

function classifyActor(id, members) {
  if (!id || !isLegacyActorId(id)) return 'invalid';
  if (!members.has(id)) return 'outside_scope';
  return members.get(id) ? 'active' : 'inactive';
}

function base64(column) {
  const body = `rtrim(${column},'=')`;
  return `length(${column}) % 4=0 AND length(${column})-length(${body}) <= 2
    AND ${body} NOT GLOB '*[^A-Za-z0-9+/]*' AND instr(${column},char(0))=0`;
}

function envelopeShaped() {
  const iv = "json_extract(encrypted,'$.iv')";
  const tag = "json_extract(encrypted,'$.tag')";
  const data = "json_extract(encrypted,'$.data')";
  return `CASE WHEN ${boundedText('encrypted', envelopeMaxChars)} AND json_valid(encrypted)
    THEN json_type(encrypted)='object'
      AND ${withoutDuplicateKeys('encrypted', ['iv', 'tag', 'data'])}
      AND json_type(encrypted,'$.iv')='text' AND length(${iv})=16 AND ${iv} NOT GLOB '*[^A-Za-z0-9+/]*' AND instr(${iv},char(0))=0
      AND json_type(encrypted,'$.tag')='text' AND length(${tag})=24 AND substr(${tag},23)='==' AND ${base64(tag)}
      AND json_type(encrypted,'$.data')='text' AND length(${data})>=4 AND ${base64(data)}
    ELSE 0 END`;
}

function accountFields(columns) {
  const verified = columns.has('verified')
    ? "CASE verified WHEN 1 THEN 'verified' WHEN 0 THEN 'unverified' ELSE 'unknown' END" : "'unrecorded'";
  return `${uuid('id')} AS valid_id, ${boundedActor('owner_user_id')} AS owner,
    CASE shared WHEN 1 THEN 'shared' WHEN 0 THEN 'private' ELSE 'unknown' END AS visibility,
    CASE active WHEN 1 THEN 'active' WHEN 0 THEN 'archived' ELSE 'unknown' END AS lifecycle,
    ${verified} AS verification, ${envelopeShaped()} AS shaped`;
}

function accountEvidence(row, ordinal, members, diagnose) {
  const { visibility, lifecycle, verification } = row;
  const owner = classifyActor(row.owner, members);
  const envelope = row.shaped === 1n ? 'shaped' : 'invalid';
  if (row.valid_id !== 1n) diagnose('account_reference_invalid', 'accounts', ordinal);
  if (owner !== 'active') diagnose(`account_owner_${owner}`, 'accounts', ordinal);
  if (visibility === 'unknown') diagnose('account_visibility_invalid', 'accounts', ordinal);
  if (lifecycle === 'unknown') diagnose('account_lifecycle_invalid', 'accounts', ordinal);
  if (verification === 'unknown') diagnose('account_verification_invalid', 'accounts', ordinal);
  if (envelope === 'invalid') diagnose('account_envelope_invalid', 'accounts', ordinal);
  return { ordinal, visibility, lifecycle, verification, owner, envelope };
}

const mailboxTable = (database, counts) => table(database, counts, 'email_accounts', 'id COLLATE BINARY',
  ['id', 'owner_user_id', 'active', 'shared', 'encrypted']);

function readAccounts(database, schema, members, diagnose) {
  const accounts = [];
  scan(database, schema, `SELECT ${accountFields(schema.columns)} FROM main.email_accounts ORDER BY id COLLATE BINARY`, (row, ordinal) => {
    const account = accountEvidence(row, ordinal, members, diagnose);
    accounts.push({ ...account, connection: account.envelope === 'shaped' ? 'awaiting_custody' : 'requires_review',
      cursorCounts: { imap: 0, native: 0, unknown: 0 }, messages: 0 });
  });
  return accounts;
}

const accountIndex = `accounts AS MATERIALIZED (
  SELECT id, ${uuid('id')} AS valid, ${boundedActor('owner_user_id')} AS owner,
    row_number() OVER(ORDER BY id COLLATE BINARY) AS ordinal
  FROM main.email_accounts
)`;
const ordinalAccount = (row, accounts) => row.account_ordinal === null ? null : accounts[Number(row.account_ordinal) - 1];

const cursorTable = (database, counts) => table(database, counts, 'email_cursors', 'account_id COLLATE BINARY, folder COLLATE BINARY',
  ['account_id', 'folder', 'uidvalidity', 'last_uid', 'backfill_before']);
const cursorOrder = 'c.account_id COLLATE BINARY, c.folder COLLATE BINARY';
const cursorFields = `a.ordinal AS account_ordinal,
      CASE WHEN ${boundedText('c.folder', 16384)} AND
          ((${knownValidity('c.uidvalidity')}) OR c.uidvalidity COLLATE BINARY='unknown') THEN 'imap'
        WHEN c.folder COLLATE BINARY='$native' THEN 'native'
        WHEN ${boundedText('c.folder', 16384)} THEN 'imap' ELSE 'unknown' END AS kind,
      CASE WHEN c.folder COLLATE BINARY='$native' AND ${boundedText('c.uidvalidity', 256 * 1024)} AND json_valid(c.uidvalidity)
        THEN CASE WHEN json_type(c.uidvalidity)='object' AND json_type(c.uidvalidity,'$.initialized')='true'
          AND ${withoutDuplicateKeys('c.uidvalidity', ['initialized', 'nextCursor'])}
          THEN CASE WHEN COALESCE(json_type(c.uidvalidity,'$.nextCursor'),'null')='null'
              OR json_extract(c.uidvalidity,'$.nextCursor') COLLATE BINARY='' THEN 'caught_up'
            WHEN json_type(c.uidvalidity,'$.nextCursor')='text' AND ${boundedText("json_extract(c.uidvalidity,'$.nextCursor')", 256 * 1024)}
              THEN 'pending' ELSE 'unknown' END
          ELSE 'unknown' END
        ELSE 'unknown' END AS native_backfill,
      (${knownValidity('c.uidvalidity')}) AS validity_known,
      (c.uidvalidity COLLATE BINARY='unknown') AS validity_missing,
      (typeof(c.last_uid)='integer' AND c.last_uid BETWEEN 0 AND 4294967295 AND
        typeof(c.backfill_before)='integer' AND c.backfill_before BETWEEN 0 AND 9007199254740991) AS numeric_valid,
      (c.last_uid=0 AND c.backfill_before=0) AS native_counters, (c.backfill_before>0) AS imap_pending`;

function cursorEvidence(row) {
  const { kind } = row;
  let disposition = 'invalid';
  if (kind === 'native' && row.native_backfill !== 'unknown' && row.numeric_valid === 1n && row.native_counters === 1n
    || kind === 'imap' && row.validity_known === 1n && row.numeric_valid === 1n) disposition = 'known';
  else if (kind === 'imap' && row.validity_missing === 1n && row.numeric_valid === 1n) disposition = 'uidvalidity_unknown';
  const backfill = disposition !== 'known' ? 'requires_review' : kind === 'native' ? row.native_backfill
    : row.imap_pending === 1n ? 'pending' : 'caught_up';
  return { kind, disposition, backfill };
}

function cursorIssues(row, disposition, ordinal, diagnose) {
  if (row.account_ordinal === null) diagnose('cursor_account_unresolved', 'cursors', ordinal);
  if (disposition !== 'known') diagnose(disposition === 'uidvalidity_unknown' ? 'cursor_uidvalidity_unknown' : 'cursor_shape_invalid',
    'cursors', ordinal);
}

function readCursors(database, schema, accounts, diagnose) {
  if (!schema) return [];
  const cursors = [];
  scan(database, schema, `WITH ${accountIndex} SELECT ${cursorFields}
    FROM main.email_cursors c LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=c.account_id ORDER BY ${cursorOrder}`, (row, ordinal) => {
    const { kind, disposition, backfill } = cursorEvidence(row);
    const account = ordinalAccount(row, accounts);
    if (account) account.cursorCounts[kind] += 1;
    cursorIssues(row, disposition, ordinal, diagnose);
    const shape = disposition === 'known' ? 'shaped' : 'requires_review';
    cursors.push({ ordinal, accountOrdinal: account?.ordinal ?? null, kind, shape, backfill });
  });
  for (const account of accounts) {
    if (account.cursorCounts.imap && account.cursorCounts.native) diagnose('account_cursor_kinds_mixed', 'accounts', account.ordinal);
  }
  return cursors;
}

const countsOf = values => Object.fromEntries(values.map(value => [value, 0]));

function messageOrigin(columns) {
  const fields = ['uid', 'uidvalidity', 'folder'].filter(column => columns.has(column));
  if (!fields.length) return "'unrecorded'";
  if (fields.length !== 3) throw invalid();
  return `CASE WHEN m.uid IS NULL AND m.uidvalidity IS NULL AND m.folder IS NULL THEN 'local'
    WHEN typeof(m.uid)<>'integer' OR m.uid NOT BETWEEN 1 AND 4294967295 THEN 'unknown'
    WHEN m.folder COLLATE BINARY='$native' AND m.uid=1 AND ${boundedText('m.uidvalidity', 2010)}
      AND (m.uidvalidity GLOB 'google:?*' OR m.uidvalidity GLOB 'microsoft:?*') THEN 'native'
    WHEN ${boundedText('m.folder', 16384)} AND (${knownValidity('m.uidvalidity')} OR m.uidvalidity COLLATE BINARY='unknown') THEN 'imap'
    ELSE 'unknown' END`;
}

const messageDirection = named('m.direction', ['in', 'out']);
const messageDelivery = named('m.status', deliveryStates.slice(0, -1));
const messageSentCopy = columns => columns.has('sent_copy_status')
  ? `CASE WHEN m.sent_copy_status IS NULL THEN 'none' ELSE ${named('m.sent_copy_status', ['stored', 'failed', 'unavailable', 'pending'])} END`
  : "'unrecorded'";

const replyIndex = `reply_index AS MATERIALIZED (
  SELECT account_id COLLATE BINARY AS account_id, lead_id, message_id COLLATE BINARY AS reference, count(*) AS total
  FROM main.email_messages WHERE ${boundedText('message_id', 1000)} AND ${uuid('id')}
    AND (lead_id IS NULL OR (typeof(lead_id)='integer' AND lead_id>0))
  GROUP BY account_id COLLATE BINARY, lead_id, message_id COLLATE BINARY
)`;
const selectReply = `CASE WHEN m.in_reply_to IS NULL THEN 'none'
    WHEN NOT (${boundedText('m.in_reply_to', 1000)}) THEN 'unknown'
    ELSE CASE COALESCE(r.total,0) - CASE WHEN m.message_id COLLATE BINARY=m.in_reply_to AND ${uuid('m.id')} THEN 1 ELSE 0 END
      WHEN 0 THEN 'unresolved' WHEN 1 THEN 'candidate' ELSE 'ambiguous' END END`;

function recipientsShaped(column) {
  return `CASE WHEN ${boundedText(column, 1024 * 1024)} AND json_valid(${column})
    THEN json_type(${column})='array' AND json_array_length(${column})<=100
      AND NOT EXISTS (SELECT 1 FROM json_each(${column}) AS recipient WHERE NOT CASE WHEN recipient.type='object'
        THEN ${withoutDuplicateKeys('recipient.value', ['address', 'name'])}
          AND COALESCE(${boundedText("json_extract(recipient.value,'$.address')", 254)},0)
          AND (json_type(recipient.value,'$.name') IS NULL OR (json_type(recipient.value,'$.name')='text'
            AND length(json_extract(recipient.value,'$.name'))<=160 AND instr(json_extract(recipient.value,'$.name'),char(0))=0))
        ELSE 0 END)
    ELSE 0 END`;
}

function datesShaped(...values) {
  try { return values.every(value => Number.isFinite(legacyUtcMillis(value))); }
  catch { return false; }
}

function messageLead(row, leads) {
  if (row.no_lead === 1n) return ['none'];
  if (row.lead === null) return ['invalid', 'message_lead_invalid'];
  const issue = legacyLeadReferenceIssue(leads, String(row.lead), row.recorded_at);
  if (issue === 'missing') return ['missing', 'message_lead_missing'];
  if (!datesShaped(row.recorded_at)) return ['requires_review', 'message_lead_recorded_at_invalid'];
  if (issue === 'creation_unknown') return ['requires_review', 'message_lead_creation_unknown'];
  // The local ID can be reused after a merge, and manual linking can also occur after receipt.
  if (issue === 'newer_than_link') return ['requires_review', 'message_lead_newer_than_record'];
  return ['present'];
}

const messageTable = (database, counts) => table(database, counts, 'email_messages', 'id COLLATE BINARY',
  ['id', 'account_id', 'lead_id', 'direction', 'status', 'from_json', 'to_json', 'cc_json', 'subject', 'text', 'date', 'created_at']);
const attachmentTable = (database, counts) => table(database, counts, 'email_attachments', 'id COLLATE BINARY',
  ['id', 'message_id', 'name', 'mime', 'size', 'bytes']);

function messageQuery(schema, attachments) {
  const { columns } = schema;
  const content = columns.has('import_status') ? named('m.import_status', ['ready', 'oversized']) : "'unrecorded'";
  const sentCopy = messageSentCopy(columns);
  const author = columns.has('actor_user_id') ? boundedActor('m.actor_user_id') : 'NULL';
  const noAuthor = columns.has('actor_user_id') ? 'm.actor_user_id IS NULL' : '1';
  const replyRecorded = columns.has('in_reply_to') && columns.has('message_id');
  // A candidate is restricted to the same mailbox and lead. The private values stay in SQLite.
  const joinedReplies = replyRecorded ? `LEFT JOIN reply_index r
    ON r.account_id COLLATE BINARY=m.account_id AND r.lead_id IS m.lead_id AND r.reference COLLATE BINARY=m.in_reply_to` : '';
  const origin = messageOrigin(columns);
  const coordinateConflict = columns.has('uid') ? `m.uid IS NOT NULL AND count(*) OVER (
    PARTITION BY m.account_id COLLATE BINARY, m.folder COLLATE BINARY, m.uidvalidity COLLATE BINARY, m.uid)>1` : '0';
  const attachmentCount = attachments ? 'COALESCE(f.total, 0)' : '0';
  const sameAttachments = columns.has('attachment_count')
    ? `typeof(m.attachment_count)='integer' AND m.attachment_count=${attachmentCount}` : '1';
  const groupedAttachments = attachments
    ? `LEFT JOIN (SELECT message_id COLLATE BINARY AS message_id, count(*) AS total FROM main.email_attachments GROUP BY 1) f
      ON f.message_id COLLATE BINARY=m.id` : '';
  return `WITH ${accountIndex}${replyRecorded ? `, ${replyIndex}` : ''}
    SELECT ${uuid('m.id')} AS valid_id, CASE WHEN ${uuid('m.id')} THEN m.id END AS lookup_id,
      a.ordinal AS account_ordinal, a.owner AS mailbox_owner,
      ${messageDirection} AS direction, ${messageDelivery} AS delivery, ${content} AS content, ${sentCopy} AS sent_copy,
      ${origin} AS origin, ${replyRecorded ? selectReply : "'unrecorded'"} AS reply, (${coordinateConflict}) AS coordinate_conflict,
      CASE WHEN typeof(m.lead_id)='integer' AND m.lead_id>0 THEN m.lead_id END AS lead, (m.lead_id IS NULL) AS no_lead,
      ${author} AS author, (${noAuthor}) AS no_author, (${sameAttachments}) AS attachments_match, ${attachmentCount} AS attachment_count,
      (typeof(m.subject)='text' AND length(CAST(m.subject AS BLOB))<=4000 AND
        typeof(m.text)='text' AND length(CAST(m.text AS BLOB))<=800000 AND
        ${['m.from_json', 'm.to_json', 'm.cc_json'].map(recipientsShaped).join(' AND ')}) AS content_shaped,
      CASE WHEN ${boundedText('m.date', 40)} THEN m.date END AS received_at,
      CASE WHEN ${boundedText('m.created_at', 40)} THEN m.created_at END AS recorded_at
    FROM main.email_messages m LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=m.account_id
    ${groupedAttachments} ${joinedReplies} ORDER BY m.id COLLATE BINARY`;
}

function messageEvidence(row, members, leads, note) {
  const { direction, delivery, content, sent_copy: sentCopy, origin } = row;
  const [lead, leadIssue] = messageLead(row, leads);
  const author = row.no_author === 1n ? 'none' : classifyActor(row.author, members);
  const reply = ['candidate', 'ambiguous'].includes(row.reply) && (row.account_ordinal === null || (lead !== 'none' && lead !== 'present'))
    ? 'unresolved' : row.reply;
  const validDelivery = delivery !== 'unknown' && !(direction === 'in' && delivery !== 'received')
    && !(direction === 'out' && delivery === 'received');
  const validContent = row.content_shaped === 1n && datesShaped(row.received_at, row.recorded_at);
  const sendUncertain = delivery === 'sending' || delivery === 'uncertain';
  const sentCopyPending = ['pending', 'failed', 'unavailable'].includes(sentCopy);
  if (row.valid_id !== 1n) note('message_reference_invalid');
  if (row.account_ordinal === null) note('message_account_unresolved');
  if (leadIssue) note(leadIssue);
  if (author !== 'active' && author !== 'none') note(`message_author_${author}`);
  if (direction === 'unknown') note('message_direction_invalid');
  if (!validDelivery) note('message_delivery_invalid');
  if (content === 'unknown') note('message_import_state_invalid');
  if (sentCopy === 'unknown') note('message_sent_copy_state_invalid');
  if (origin === 'unknown') note('message_origin_invalid');
  if (row.coordinate_conflict === 1n) note('message_remote_coordinate_duplicate');
  if (reply === 'ambiguous' || reply === 'unresolved' || reply === 'unknown') note(`message_reply_${reply}`);
  if (!validContent) note('message_content_invalid');
  if (row.attachments_match !== 1n) note('message_attachment_count_mismatch');
  if (sendUncertain) note('message_send_requires_reconciliation');
  if (sentCopyPending) note('message_sent_copy_requires_reconciliation');
  return { direction, delivery, content, sentCopy, origin, lead, author, reply, validContent, validDelivery, sendUncertain, sentCopyPending };
}

function readMessages(database, schema, attachments, accounts, members, leads, diagnose) {
  const totals = { total: 0, directions: countsOf(directions), delivery: countsOf(deliveryStates), content: countsOf(importStates),
    sentCopies: countsOf(sentCopyStates), leadLinks: countsOf(leadStates), authors: countsOf(actorStates),
    origins: countsOf(messageOrigins), replies: countsOf(replyStates), orphanedAccounts: 0, invalidContent: 0,
    remoteCoordinateConflicts: 0, attachmentCountMismatches: 0, sendsToReconcile: 0, sentCopiesToReconcile: 0 };
  if (!schema) return totals;
  scan(database, schema, messageQuery(schema, attachments), (row, ordinal) => {
    const { direction, delivery, content, sentCopy, origin, lead, author, reply, validContent, sendUncertain, sentCopyPending } =
      messageEvidence(row, members, leads, code => diagnose(code, 'messages', ordinal));
    const account = ordinalAccount(row, accounts);
    totals.total += 1;
    totals.directions[direction] += 1;
    totals.delivery[delivery] += 1;
    totals.content[content] += 1;
    totals.sentCopies[sentCopy] += 1;
    totals.leadLinks[lead] += 1;
    totals.authors[author] += 1;
    totals.origins[origin] += 1;
    totals.replies[reply] += 1;
    if (account) account.messages += 1;
    else totals.orphanedAccounts += 1;
    if (row.coordinate_conflict === 1n) totals.remoteCoordinateConflicts += 1;
    if (!validContent) totals.invalidContent += 1;
    if (row.attachments_match !== 1n) totals.attachmentCountMismatches += 1;
    if (sendUncertain) totals.sendsToReconcile += 1;
    if (sentCopyPending) totals.sentCopiesToReconcile += 1;
  });
  return totals;
}

const attachmentFields = `${uuid('a.id')} AS valid_id,
    (typeof(a.size)='integer' AND a.size BETWEEN 1 AND ${legacyEmailAttachmentMaxBytes}
      AND typeof(a.bytes)='blob' AND length(a.bytes)=a.size) AS valid_payload,
    (${boundedText('a.name', 180)} AND ${boundedText('a.mime', 120)}) AS valid_metadata`;

function attachmentIssues(row, note) {
  if (row.valid_id !== 1n) note('attachment_reference_invalid');
  if (row.linked !== 1n) note('attachment_message_unresolved');
  if (row.valid_payload !== 1n) note('attachment_payload_invalid');
  if (row.valid_metadata !== 1n) note('attachment_metadata_invalid');
}

function readAttachments(database, schema, messageTable, diagnose) {
  const totals = { total: 0, linked: 0, orphaned: 0, invalidPayload: 0, invalidMetadata: 0 };
  if (!schema) return totals;
  const messageMatch = messageTable
    ? `(${uuid('a.message_id')} AND EXISTS(SELECT 1 FROM main.email_messages m WHERE m.id COLLATE BINARY=a.message_id))` : '0';
  scan(database, schema, `SELECT ${attachmentFields}, ${messageMatch} AS linked
    FROM main.email_attachments a ORDER BY a.id COLLATE BINARY`, (row, ordinal) => {
    totals.total += 1;
    attachmentIssues(row, code => diagnose(code, 'attachments', ordinal));
    if (row.linked === 1n) totals.linked += 1;
    else totals.orphaned += 1;
    if (row.valid_payload !== 1n) totals.invalidPayload += 1;
    if (row.valid_metadata !== 1n) totals.invalidMetadata += 1;
  });
  return totals;
}

function project(database, accepted, members, leads) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  const accountsTable = mailboxTable(database, counts);
  if (!accountsTable) throw invalid();
  const cursorsTable = cursorTable(database, counts);
  const messagesTable = messageTable(database, counts);
  const attachmentsTable = attachmentTable(database, counts);
  const diagnostics = [];
  const diagnose = (code, domain, ordinal) => diagnostics.push({ code, domain, ordinal });
  const accounts = readAccounts(database, accountsTable, members, diagnose);
  const cursors = readCursors(database, cursorsTable, accounts, diagnose);
  const messages = readMessages(database, messagesTable, attachmentsTable, accounts, members, leads, diagnose);
  const attachments = readAttachments(database, attachmentsTable, messagesTable, diagnose);
  const tables = { accounts: 'present', cursors: cursorsTable ? 'present' : 'absent',
    messages: messagesTable ? 'present' : 'absent', attachments: attachmentsTable ? 'present' : 'absent' };
  return { status: 'ready', tables, accounts, cursors, messages, attachments, diagnostics };
}

export function legacyEmailPlanSha256(sourceManifestSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.email', 1, sourceManifestSha256])).digest('hex');
}

function copyManifest(acceptedInventory) {
  let manifest;
  try { manifest = structuredClone(acceptedInventory); }
  catch { /* Input details remain outside the diagnostic. */ }
  if (manifest?.formatVersion !== 1) throw new TypeError('Informe o manifesto congelado para o inventário de e-mail.');
  return manifest;
}

const acceptedVault = workspace => workspace.databases.find(source => source.file === file || source.file.endsWith(`/${file}`));

/** Inventory scoped mail evidence without reading keys, contacting providers or resuming effects. */
export async function planLegacyEmail(directory, acceptedInventory) {
  const manifest = copyManifest(acceptedInventory);
  try {
    const { manifestSha256, members, leads } = await reconcileLegacyOperationScope(directory, manifest, invalid);
    const workspaces = [];
    for (const workspace of manifest.workspaces) {
      const { id: workspaceId, provisioned } = workspace;
      const accepted = acceptedVault(workspace);
      let projection = { status: provisioned ? 'absent' : 'unprovisioned' };
      if (accepted?.status === 'present') {
        projection = await inspectAcceptedLegacyEmail(directory, workspaceId, accepted, database => {
          try { return project(database, accepted, members.get(workspaceId), leads.get(workspaceId)); }
          catch { throw invalid(); }
        });
      }
      workspaces.push({ workspaceId, ...projection });
    }
    return { formatVersion: 1, manifestSha256, planSha256: legacyEmailPlanSha256(manifestSha256),
      synchronizationPaused: true, sendPaused: true, workspaces };
  } catch (error) { throw readFailure(error); }
}

export function legacyEmailScope(selection) {
  const { workspaceId, sourceManifestSha256, emailPlanSha256, ordinal } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647
    || typeof sourceManifestSha256 !== 'string' || !digest.test(sourceManifestSha256)
    || emailPlanSha256 !== legacyEmailPlanSha256(sourceManifestSha256)) {
    throw new TypeError('Informe a empresa, o plano aceito e o ordinal do registro de e-mail.');
  }
  return { workspaceId, sourceManifestSha256, emailPlanSha256, ordinal };
}

export const legacyEmailMailboxScope = legacyEmailScope;

const sourceFields = [
  ['created_at', 'createdAt', 40], ['updated_at', 'updatedAt', 40], ['verified_at', 'verifiedAt', 40],
  ['last_sync_at', 'lastSyncAt', 40], ['last_error', 'lastError', 4096]
];

function selectedMailbox(database, accepted, members, ordinal, _leads, prepared) {
  const schema = prepared?.schemas.mailbox ?? mailboxTable(database, new Map(accepted.tables.map(({ name, rows }) => [name, rows])));
  if (!schema) throw invalid();
  const row = selectOrdinal(database, 'mailbox', schema, `SELECT ${accountFields(schema.columns)},
    CASE WHEN ${uuid('id')} THEN id END AS lookup_id FROM main.email_accounts ORDER BY id COLLATE BINARY`, ordinal, prepared?.rows);
  if (!row && schema.count === '0') return { status: 'absent', diagnostics: [] };
  if (!row) throw invalid();
  const diagnostics = [];
  const evidence = accountEvidence(row, ordinal, members, (code, domain, item) => diagnostics.push({ code, domain, ordinal: item }));
  const pending = { status: 'requires_review', diagnostics };
  if (diagnostics.some(({ code }) => code !== 'account_owner_inactive')) return pending;

  if (!['name', 'email'].every(column => schema.columns.has(column))) throw invalid();
  const allowed = ([column, , limit]) => schema.columns.has(column)
    ? `(m.${column} IS NULL OR (typeof(m.${column})='text' AND length(m.${column})<=${limit} AND instr(m.${column},char(0))=0))` : '1';
  const optional = sourceFields.map(field => `${schema.columns.has(field[0])
    ? `CASE WHEN ${allowed(field)} THEN m.${field[0]} END` : 'NULL'} AS "${field[1]}"`);
  const selected = database.prepare(`SELECT m.id, m.encrypted,
    CASE WHEN ${boundedText('m.name', 254)} THEN m.name END AS name,
    CASE WHEN ${boundedText('m.email', 254)} THEN m.email END AS email,
    ${optional.join(',')}, (${sourceFields.map(allowed).join(' AND ')}) AS source_valid,
    EXISTS(SELECT 1 FROM main.email_accounts other WHERE other.id COLLATE BINARY<>m.id
      AND (other.encrypted COLLATE BINARY=m.encrypted OR
        (other.email COLLATE BINARY=m.email AND other.name COLLATE BINARY=m.name AND other.shared=m.shared
          AND other.active=m.active))) AS competing_binding
    FROM main.email_accounts m WHERE m.id COLLATE BINARY=?`).get(row.lookup_id);
  const { id, encrypted, name, email, createdAt, updatedAt, verifiedAt, lastSyncAt, lastError } = selected;
  if (!mailboxId.test(id) || !name || !email || selected.source_valid !== 1
    || [createdAt, updatedAt, verifiedAt, lastSyncAt].some(time => time !== null && !datesShaped(time))
    || (createdAt && updatedAt && legacyUtcMillis(createdAt) > legacyUtcMillis(updatedAt))) {
    diagnostics.push({ code: 'account_metadata_invalid', domain: 'accounts', ordinal });
    return pending;
  }
  // The old envelope authenticates the workspace only. Shared coordinates cannot prove which mailbox owns the configuration.
  if (selected.competing_binding === 1) {
    diagnostics.push({ code: 'account_legacy_binding_ambiguous', domain: 'accounts', ordinal });
    return pending;
  }
  return { status: 'ready', diagnostics, evidence, id, ownerId: row.owner, encrypted, name, email,
    source: { createdAt, updatedAt, verifiedAt, lastSyncAt, lastError } };
}

async function readEmailSelection(directory, manifest, scope, select, { includeLeads = false } = {}) {
  const { workspaceId, sourceManifestSha256, ordinal } = scope;
  try {
    const { manifestSha256, members, leads } = await reconcileLegacyOperationScope(directory, manifest, invalid, { includeLeads });
    const workspace = manifest.workspaces.find(({ id }) => id === workspaceId);
    if (manifestSha256 !== sourceManifestSha256 || !workspace) throw invalid();
    const accepted = acceptedVault(workspace);
    if (accepted?.status !== 'present') return { status: 'absent', diagnostics: [] };
    return await inspectAcceptedLegacyEmail(directory, workspaceId, accepted, database => {
      try { return select(database, accepted, members.get(workspaceId), ordinal, leads.get(workspaceId)); }
      catch { throw invalid(); }
    });
  } catch (error) { throw readFailure(error); }
}

const configText = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit
  && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
const secretText = value => value === undefined || (typeof value === 'string' && value.length <= 8192 && !/[\r\n\x00]/.test(value));
const baseConfigFields = ['name', 'email', 'shared', 'syncEnabled', 'createLeads', 'native'];
const nativeConfigFields = new Set([...baseConfigFields, 'provider', 'oauthAccountId']);
const customConfigFields = new Set([...baseConfigFields, 'imap', 'smtp']);
const protocolFields = new Set(['host', 'port', 'secure', 'user', 'authType', 'password', 'accessToken']);
const knownFields = (value, keys) => typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.has(key));

function classifyProtocol(config) {
  if (!config || !knownFields(config, protocolFields) || !configText(config.host, 253) || !isEmailServerHost(config.host)
    || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535
    || typeof config.secure !== 'boolean' || !configText(config.user, 320)
    || !['password', 'oauth2'].includes(config.authType) || !secretText(config.password) || !secretText(config.accessToken)) return 'unknown';
  if (!config.password && !config.accessToken) return 'empty';
  if (config.authType === 'password' ? config.password && !config.accessToken : config.accessToken && !config.password) return 'credential';
  return 'unknown';
}

function mailboxConfiguration(plaintext, selected) {
  let config;
  try {
    if (!plaintext.length || plaintext.length > legacyEmailConfigurationMaxBytes) return null;
    config = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plaintext));
    if (!config || Array.isArray(config) || !configText(config.name, 254) || config.name !== selected.name
      || config.email !== selected.email || normalizeEmail(config.email) !== config.email
      || config.shared !== (selected.evidence.visibility === 'shared')
      || ['syncEnabled', 'createLeads'].some(field => config[field] !== undefined && typeof config[field] !== 'boolean')) return null;
  } catch { return null; }
  const active = selected.evidence.lifecycle === 'active';
  if (config.native === true) {
    if (!knownFields(config, nativeConfigFields) || !['google', 'microsoft'].includes(config.provider)
      || (active ? !configText(config.oauthAccountId, 2048) : config.oauthAccountId !== null)) return null;
    return { connectionKind: 'native', provider: config.provider, nativeGrant: active ? 'awaiting_verification' : 'removed' };
  }
  if (!knownFields(config, customConfigFields) || (config.native !== undefined && config.native !== false)) return null;
  const state = active ? 'credential' : 'empty';
  if ([config.imap, config.smtp].some(protocol => classifyProtocol(protocol) !== state)) return null;
  return { connectionKind: 'imap_smtp', provider: null, nativeGrant: 'none' };
}

/** Give authorized migration code one borrowed mailbox configuration buffer. */
export async function withLegacyEmailMailbox(directory, inventory, selection, custody, use) {
  const scope = legacyEmailMailboxScope(selection);
  if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado da configuração legada.');
  const selected = await readEmailSelection(directory, copyManifest(inventory), scope, selectedMailbox);
  return useSelectedMailbox(scope, selected, custody, use);
}

async function useSelectedMailbox(scope, selected, custody, use, active = () => true) {
  const { workspaceId, sourceManifestSha256, ordinal } = scope;
  const { status, diagnostics, evidence } = selected;
  if (!evidence) return use({ status, ordinal, diagnostics, mailbox: null });
  let provided;
  try { provided = await custody?.getLegacyEmailKey?.({ workspaceId, sourceManifestSha256 }); }
  catch { /* The opaque custody port can contain private details. */ }
  if (!active()) throw invalid();
  if (!Buffer.isBuffer(provided) || provided.length !== 32) {
    return use({ status: 'awaiting_custody', ordinal, diagnostics: [...diagnostics,
      { code: 'account_key_unavailable', domain: 'accounts', ordinal }], mailbox: null });
  }
  const key = Buffer.from(provided);
  let bytes;
  try { bytes = openEmailConfiguration(workspaceId, key, selected.encrypted); }
  catch {
    throw Object.assign(new Error('O envelope da caixa de e-mail falhou na autenticação da empresa.'),
      { code: 'LEGACY_EMAIL_AUTHENTICATION_FAILED' });
  } finally { key.fill(0); }
  try {
    const config = mailboxConfiguration(bytes, selected);
    if (!config) return await use({ status: 'requires_review', ordinal, diagnostics: [...diagnostics,
      { code: 'account_configuration_invalid', domain: 'accounts', ordinal }], mailbox: null });
    const { visibility, lifecycle, verification, owner } = evidence;
    return await use({ status: diagnostics.length ? 'requires_review' : 'ready', ordinal, diagnostics,
      mailbox: { id: selected.id, ownerId: selected.ownerId, source: selected.source, visibility, lifecycle, verification, ownerState: owner,
        ...config, bytes } });
  } finally { bytes.fill(0); }
}

function selectedCursor(database, accepted, members, ordinal, _leads, prepared) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  if (!prepared && !mailboxTable(database, counts)) throw invalid();
  const schema = prepared ? prepared.schemas.cursor : cursorTable(database, counts);
  if (!schema || schema.count === '0') return { status: 'absent', diagnostics: [] };
  const row = selectOrdinal(database, 'cursor', schema, `WITH ${accountIndex} SELECT ${cursorFields}, a.owner, a.id AS lookup_id,
    CASE WHEN ${boundedText('c.folder', 16384)} THEN CAST(c.folder AS BLOB) END AS lookup_folder
    FROM main.email_cursors c LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=c.account_id
    ORDER BY ${cursorOrder}`, ordinal, prepared?.rows);
  if (!row) throw invalid();
  const { kind, disposition, backfill } = cursorEvidence(row);
  const diagnostics = [];
  cursorIssues(row, disposition, ordinal, (code, domain, position) => diagnostics.push({ code, domain, ordinal: position }));
  const pending = { status: 'requires_review', diagnostics };
  if (row.account_ordinal === null || disposition === 'invalid') return pending;
  const owner = classifyActor(row.owner, members);
  if (!['active', 'inactive'].includes(owner)) {
    diagnostics.push({ code: `cursor_mailbox_owner_${owner}`, domain: 'cursors', ordinal });
    return pending;
  }
  const payload = database.prepare(`SELECT CAST(c.account_id AS BLOB) AS id, CAST(c.folder AS BLOB) AS folder,
    CAST(c.uidvalidity AS BLOB) AS validity, c.last_uid AS lastUid, c.backfill_before AS backfillBefore
    FROM main.email_cursors c WHERE c.account_id COLLATE BINARY=? AND CAST(c.folder AS BLOB)=?`).get(row.lookup_id, row.lookup_folder);
  const { id, folder, validity, lastUid, backfillBefore } = payload;
  try {
    const { encoding } = database.prepare('PRAGMA main.encoding').get();
    const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
    const accountId = decoder.decode(id);
    if (!mailboxId.test(accountId)) throw invalid();
    const values = { accountId, folder: decoder.decode(folder), uidValidity: decoder.decode(validity), lastUid, backfillBefore };
    if (kind === 'native') {
      const { nextCursor } = JSON.parse(values.uidValidity);
      if (typeof nextCursor === 'string' && !nextCursor.isWellFormed()) throw invalid();
    }
    const bytes = Buffer.from(JSON.stringify(values));
    if (bytes.length > legacyEmailCursorMaxBytes) {
      bytes.fill(0);
      throw invalid();
    }
    return { status: diagnostics.length ? 'requires_review' : 'ready', diagnostics, cursor: {
      mailboxOrdinal: Number(row.account_ordinal), kind, backfill, bytes
    } };
  } catch {
    diagnostics.push({ code: 'cursor_payload_invalid', domain: 'cursors', ordinal });
    return pending;
  } finally {
    id.fill(0);
    folder.fill(0);
    validity.fill(0);
  }
}

/** Borrow the exact resume coordinates of one cursor from the accepted mailbox database. */
export async function withLegacyEmailCursor(directory, inventory, selection, use) {
  const scope = legacyEmailScope(selection);
  if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado do cursor legado.');
  const { ordinal } = scope;
  const { status, diagnostics, cursor } = await readEmailSelection(directory, copyManifest(inventory), scope, selectedCursor);
  const bytes = cursor?.bytes;
  try { return await use({ status, ordinal, diagnostics, cursor: cursor ?? null }); }
  finally { bytes?.fill(0); }
}

const privateMessageFields = [
  ['id', 'id', 144], ['account_id', 'accountId', 144], ['from_json', 'fromJson', 1024 * 1024],
  ['to_json', 'toJson', 1024 * 1024], ['cc_json', 'ccJson', 1024 * 1024],
  ['subject', 'subject', 4000], ['text', 'text', 800000], ['date', 'date', 160], ['created_at', 'createdAt', 160],
  ['message_id', 'messageId', 4000], ['in_reply_to', 'inReplyTo', 4000], ['folder', 'folder', 65536],
  ['uidvalidity', 'uidValidity', 8040], ['actor_user_id', 'authorId', 144], ['actor_user_name', 'authorName', 4096]
];

function messagePayload(database, { columns }, id, lead) {
  const strings = privateMessageFields.filter(([column]) => columns.has(column));
  const acceptable = ([column, , limit]) =>
    `(${column} IS NULL OR (typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${limit}))`;
  const valuesSql = strings.map(field => `CASE WHEN ${acceptable(field)} THEN CAST(${field[0]} AS BLOB) END AS "${field[1]}"`);
  const declared = columns.has('attachment_count') ? 'attachment_count' : 'NULL';
  const uid = columns.has('uid') ? 'uid' : 'NULL';
  const statement = database.prepare(`SELECT ${valuesSql.join(',')}, (${strings.map(acceptable).join(' AND ')}) AS text_shaped,
    ${uid} AS uid, ${declared} AS declared FROM main.email_messages WHERE id COLLATE BINARY=?`);
  statement.setReadBigInts(true);
  const { text_shaped: textShaped, uid: remoteUid, declared: declaredCount, ...buffers } = statement.get(id);
  try {
    if (textShaped !== 1n || (declaredCount !== null && (typeof declaredCount !== 'bigint' || declaredCount < 0n || declaredCount > 2147483647n))) {
      throw invalid();
    }
    const { encoding } = database.prepare('PRAGMA main.encoding').get();
    const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
    const decoded = Object.fromEntries(privateMessageFields.map(([, key]) => [key, buffers[key] ? decoder.decode(buffers[key]) : null]));
    if (!mailboxId.test(decoded.id) || !mailboxId.test(decoded.accountId) || !datesShaped(decoded.date, decoded.createdAt)
      || (decoded.authorId !== null && (!decoded.authorId || !isLegacyActorId(decoded.authorId)))) throw invalid();
    return { ...decoded, leadId: lead === null ? null : lead.toString(),
      uid: remoteUid === null ? null : Number(remoteUid), reportedAttachmentCount: declaredCount === null ? null : Number(declaredCount) };
  } finally {
    for (const value of Object.values(buffers)) value?.fill(0);
  }
}

function messageMailboxAddress(database, prepared, accountId) {
  if (!prepared.schemas.mailbox.columns.has('email')) return null;
  const cache = prepared.mailboxAddresses ??= new Map();
  if (!cache.has(accountId)) {
    const row = database.prepare(`SELECT CASE WHEN ${boundedText('email', 254)} THEN email END AS address
      FROM main.email_accounts WHERE id COLLATE BINARY=?`).get(accountId);
    cache.set(accountId, row?.address ?? null);
  }
  return cache.get(accountId);
}

function selectedMessage(database, accepted, members, ordinal, leads, prepared, includeMailboxAddress = false) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  if (!prepared && !mailboxTable(database, counts)) throw invalid();
  const schema = prepared ? prepared.schemas.message : messageTable(database, counts);
  if (!schema || schema.count === '0') return { status: 'absent', diagnostics: [] };
  const attachments = prepared ? prepared.schemas.attachment : attachmentTable(database, counts);
  const row = selectOrdinal(database, 'message', schema, messageQuery(schema, attachments), ordinal, prepared?.rows);
  if (!row) throw invalid();
  const diagnostics = [];
  const note = code => diagnostics.push({ code, domain: 'messages', ordinal });
  const evidence = messageEvidence(row, members, leads, note);
  const pending = { status: 'requires_review', diagnostics };
  if (row.account_ordinal === null || row.valid_id !== 1n) return pending;
  const mailboxOwner = classifyActor(row.mailbox_owner, members);
  if (!['active', 'inactive'].includes(mailboxOwner)) {
    note(`message_mailbox_owner_${mailboxOwner}`);
    return pending;
  }
  const { direction, delivery, content, sentCopy, origin, author, lead, reply, validDelivery, validContent } = evidence;
  if (!validDelivery || !validContent || [direction, content, sentCopy, origin, reply].includes('unknown')
    || ['invalid', 'outside_scope'].includes(author) || lead === 'invalid') return pending;
  try {
    if (row.attachment_count > 2147483647n) throw invalid();
    const payload = messagePayload(database, schema, row.lookup_id, row.lead);
    // Keep historical coordinates for reconciliation without claiming unique provider identity.
    let remoteState = 'not_applicable';
    if (origin === 'imap' || origin === 'native') {
      remoteState = row.coordinate_conflict === 1n ? 'ambiguous' : payload.uidValidity === 'unknown' ? 'unverified' : 'candidate';
      if (remoteState === 'unverified') note('message_remote_uidvalidity_unknown');
    }
    const binding = includeMailboxAddress && lead === 'present'
      ? { sourceMailboxAddress: messageMailboxAddress(database, prepared, payload.accountId) } : {};
    const bytes = Buffer.from(JSON.stringify(payload));
    if (bytes.length > legacyEmailMessageMaxBytes) {
      bytes.fill(0);
      throw invalid();
    }
    return { status: diagnostics.length ? 'requires_review' : 'ready', diagnostics, message: {
      mailboxOrdinal: Number(row.account_ordinal), direction, delivery, content, sentCopy, origin, authorState: author,
      leadState: lead === 'present' ? 'candidate' : lead, replyState: reply, remoteState, attachmentCount: Number(row.attachment_count),
      attachmentState: row.attachments_match !== 1n ? 'requires_review' : payload.reportedAttachmentCount === null ? 'unrecorded' : 'matched',
      ...binding, bytes
    } };
  } catch {
    note('message_payload_invalid');
    return pending;
  }
}

/** Borrow the private source message of an authorized mailbox in the frozen workspace. */
export async function withLegacyEmailMessage(directory, inventory, selection, use) {
  const scope = legacyEmailScope(selection);
  if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado da mensagem legada.');
  const { ordinal } = scope;
  const { status, diagnostics, message } = await readEmailSelection(directory, copyManifest(inventory), scope, selectedMessage, { includeLeads: true });
  const bytes = message?.bytes;
  try { return await use({ status, ordinal, diagnostics, message: message ?? null }); }
  finally { bytes?.fill(0); }
}

function attachmentOrder(database, schema) {
  const info = database.prepare("PRAGMA main.table_list('email_attachments')").get();
  const recorded = info?.wr === 0 || [...schema.columns].some(column => column.toLowerCase() === 'rowid');
  return {
    expression: recorded ? 'a.rowid, a.id COLLATE BINARY' : 'a.id COLLATE BINARY',
    confirmed: recorded
      ? '(a.rowid IS NOT NULL AND count(*) OVER (PARTITION BY a.message_id COLLATE BINARY, a.rowid)=1)' : '0'
  };
}

export function validLegacyEmailAttachmentMetadata(name, mime) {
  const text = (value, limit) => typeof value === 'string' && value.length > 0 && value.length <= limit
    && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
  return text(name, 180) && !/[/\\]/.test(name) && text(mime, 120);
}

function attachmentPayload(database, lookupId) {
  const selected = database.prepare(`SELECT CAST(a.id AS BLOB) AS id, CAST(a.message_id AS BLOB) AS messageId,
    CAST(a.name AS BLOB) AS name, CAST(a.mime AS BLOB) AS mime, a.bytes
    FROM main.email_attachments a WHERE a.id COLLATE BINARY=?`).get(lookupId);
  try {
    const { encoding } = database.prepare('PRAGMA main.encoding').get();
    const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
    const id = decoder.decode(selected.id);
    const messageId = decoder.decode(selected.messageId);
    const name = decoder.decode(selected.name);
    const mime = decoder.decode(selected.mime);
    if (!mailboxId.test(id) || !mailboxId.test(messageId) || !validLegacyEmailAttachmentMetadata(name, mime)
      || !(selected.bytes instanceof Uint8Array) || !selected.bytes.length || selected.bytes.length > legacyEmailAttachmentMaxBytes) throw invalid();
    return { id, messageId, name, mime, bytes: Buffer.from(selected.bytes) };
  } finally {
    for (const value of Object.values(selected)) value?.fill(0);
  }
}

function selectedAttachment(database, accepted, members, ordinal, _leads, prepared) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  if (!prepared && !mailboxTable(database, counts)) throw invalid();
  const schema = prepared ? prepared.schemas.attachment : attachmentTable(database, counts);
  if (!schema || schema.count === '0') return { status: 'absent', diagnostics: [] };
  const messages = prepared ? prepared.schemas.message : messageTable(database, counts);
  const historicalOrder = attachmentOrder(database, schema);
  const author = messages?.columns.has('actor_user_id') ? boundedActor('m.actor_user_id') : 'NULL';
  const hasAuthor = messages?.columns.has('actor_user_id') ? 'm.actor_user_id IS NOT NULL' : '0';
  const source = messages ? `WITH ${accountIndex}, messages AS MATERIALIZED (
      SELECT m.id, ${uuid('m.id')} AS valid, row_number() OVER(ORDER BY m.id COLLATE BINARY) AS ordinal,
        box.ordinal AS mailbox_ordinal, box.owner AS mailbox_owner, ${author} AS author, (${hasAuthor}) AS has_author
      FROM main.email_messages m LEFT JOIN accounts box ON box.valid=1 AND box.id COLLATE BINARY=m.account_id
    ) SELECT ${attachmentFields}, CASE WHEN ${uuid('a.id')} THEN a.id END AS lookup_id,
      (m.ordinal IS NOT NULL) AS linked, m.ordinal AS message_ordinal,
      m.mailbox_ordinal, m.mailbox_owner, m.author, m.has_author,
      row_number() OVER (PARTITION BY a.message_id COLLATE BINARY ORDER BY ${historicalOrder.expression}) AS part_number,
      count(*) OVER (PARTITION BY a.message_id COLLATE BINARY) AS expected_count, ${historicalOrder.confirmed} AS recorded_order
    FROM main.email_attachments a LEFT JOIN messages m ON m.valid=1 AND m.id COLLATE BINARY=a.message_id`
    : `SELECT ${attachmentFields}, 0 AS linked FROM main.email_attachments a`;
  const row = selectOrdinal(database, 'attachment', schema, source + ' ORDER BY a.id COLLATE BINARY', ordinal, prepared?.rows);
  if (!row) throw invalid();
  const diagnostics = [];
  const note = code => diagnostics.push({ code, domain: 'attachments', ordinal });
  attachmentIssues(row, note);
  const pending = { status: 'requires_review', diagnostics };
  if (diagnostics.length) return pending;
  if (row.mailbox_ordinal === null) {
    note('attachment_mailbox_unresolved');
    return pending;
  }
  const owner = classifyActor(row.mailbox_owner, members);
  const authorState = row.has_author === 1n ? classifyActor(row.author, members) : 'none';
  if (!['active', 'inactive'].includes(owner)) note(`attachment_mailbox_owner_${owner}`);
  if (!['active', 'inactive', 'none'].includes(authorState)) note(`attachment_author_${authorState}`);
  if (diagnostics.length) return pending;
  if (row.expected_count > 2147483647n) {
    note('attachment_count_invalid');
    return pending;
  }
  let payload;
  try { payload = attachmentPayload(database, row.lookup_id); }
  catch {
    note('attachment_metadata_invalid');
    return pending;
  }
  const partOrder = row.recorded_order === 1n ? 'recorded' : 'unverified';
  if (partOrder === 'unverified') note('attachment_order_unverified');
  return { status: diagnostics.length ? 'requires_review' : 'ready', diagnostics, attachment: { ...payload, messageOrdinal: Number(row.message_ordinal),
    partNumber: Number(row.part_number), expectedCount: Number(row.expected_count), partOrder } };
}

/** Borrow an attachment from a frozen email database, keeping its private bytes within the callback. */
export async function withLegacyEmailAttachment(directory, inventory, selection, use) {
  const scope = legacyEmailScope(selection);
  if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado do anexo legado.');
  const { ordinal } = scope;
  const { status, diagnostics, attachment } = await readEmailSelection(directory, copyManifest(inventory), scope, selectedAttachment);
  const bytes = attachment?.bytes;
  try { return await use({ status, ordinal, diagnostics, attachment: attachment ?? null }); }
  finally { bytes?.fill(0); }
}

const emailReaders = {
  mailbox: [mailboxTable, selectedMailbox, 'email_accounts'],
  cursor: [cursorTable, selectedCursor, 'email_cursors'],
  message: [messageTable, selectedMessage, 'email_messages'],
  attachment: [attachmentTable, selectedAttachment, 'email_attachments']
};
const preparedEmailVaults = new WeakMap();

function preparedCoordinateVault(token, selection) {
  const scope = legacyEmailScope({ ...selection, ordinal: 1 });
  const vault = preparedEmailVaults.get(token);
  if (!vault?.active() || vault.busy || vault.workspaceId !== scope.workspaceId
    || vault.manifestSha256 !== scope.sourceManifestSha256) throw invalid();
  return vault;
}

/** Read technical reply coordinates from the same frozen mailbox snapshot used for message proof. */
export function readPreparedEmailReplyCoordinates(token, selection) {
  const vault = preparedCoordinateVault(token, selection);
  const schema = vault.prepared.schemas.message;
  if (!schema) return [];
  const recorded = schema.columns.has('message_id') && schema.columns.has('in_reply_to');
  const field = name => `CASE WHEN ${boundedText(`m.${name}`, 1000)} THEN m.${name} END`;
  const query = vault.database.prepare(`WITH ${accountIndex}
    SELECT a.ordinal AS box, CASE WHEN typeof(m.lead_id)='integer' AND m.lead_id>0 THEN m.lead_id END AS lead,
      ${recorded ? `${field('message_id')} AS message_id, ${field('in_reply_to')} AS reply,
        m.message_id IS NOT NULL AS has_message_id, m.in_reply_to IS NOT NULL AS has_reply`
        : 'NULL AS message_id, NULL AS reply, 0 AS has_message_id, 0 AS has_reply'},
      CASE WHEN ${boundedText('m.date', 40)} THEN m.date END AS sent_at,
      CASE WHEN ${boundedText('m.created_at', 40)} THEN m.created_at END AS stored_at
    FROM main.email_messages m LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=m.account_id ORDER BY m.id COLLATE BINARY`);
  query.setReadBigInts(true);
  const records = [];
  for (const row of query.iterate()) {
    records.push({ ordinal: records.length + 1, mailboxOrdinal: row.box === null ? null : Number(row.box), leadId: row.lead?.toString(),
      messageId: row.message_id, reply: row.reply, hasMessageId: row.has_message_id === 1n, hasReply: row.has_reply === 1n,
      recorded, sentAt: row.sent_at, storedAt: row.stored_at });
  }
  if (records.length !== vault.totals.message) throw invalid();
  return records;
}

function coordinateText(bytes, decoder) {
  if (!bytes) return null;
  try { return decoder.decode(bytes); }
  catch { return null; }
  finally { bytes.fill(0); }
}

/** Read all positions, including those omitted from the encrypted archive. */
export function readPreparedEmailRemoteCoordinates(token, selection, { includeDelivery = false } = {}) {
  const { database, totals, prepared: { schemas } } = preparedCoordinateVault(token, selection);
  const { encoding } = database.prepare('PRAGMA main.encoding').get();
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  const field = (name, limit) => `CASE WHEN ${boundedText(name, limit)} THEN CAST(${name} AS BLOB) END`;
  const scanCoordinates = (kind, sql, map) => {
    const query = database.prepare(sql);
    query.setReadBigInts(true);
    const records = Array.from(query.iterate(), (row, index) => ({ ordinal: index + 1,
      mailboxOrdinal: row.box === null ? null : Number(row.box), folder: coordinateText(row.folder, decoder),
      validity: coordinateText(row.validity, decoder), ...map(row) }));
    if (records.length !== totals[kind]) throw invalid();
    return records;
  };
  const recorded = schemas.message?.columns.has('uid');
  const hasMessageId = schemas.message?.columns.has('message_id');
  const messages = schemas.message ? scanCoordinates('message', `WITH ${accountIndex}
    SELECT a.ordinal AS box, ${messageOrigin(schemas.message.columns)} AS origin,
      CASE WHEN ${boundedText('m.created_at', 40)} THEN m.created_at END AS stored_at,
      ${recorded ? `${field('m.folder', 16384)} AS folder, ${field('m.uidvalidity', 2010)} AS validity,
        CASE WHEN typeof(m.uid)='integer' AND m.uid BETWEEN 1 AND 4294967295 THEN m.uid END AS uid`
        : 'NULL AS folder, NULL AS validity, NULL AS uid'}${includeDelivery ? `,
        ${messageDirection} AS direction, ${messageDelivery} AS delivery, ${messageSentCopy(schemas.message.columns)} AS sent_copy,
        ${hasMessageId ? `${field('m.message_id', 1000)} AS message_id, m.message_id IS NOT NULL AS has_message_id`
          : 'NULL AS message_id, 0 AS has_message_id'}` : ''}
    FROM main.email_messages m LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=m.account_id ORDER BY m.id COLLATE BINARY`,
  row => ({ origin: row.origin, uid: row.uid === null ? null : Number(row.uid), storedAt: row.stored_at,
    ...(includeDelivery ? { direction: row.direction, delivery: row.delivery, sentCopy: row.sent_copy,
      messageId: coordinateText(row.message_id, decoder), hasMessageId: row.has_message_id === 1n } : {}) })) : [];
  const cursors = schemas.cursor ? scanCoordinates('cursor', `WITH ${accountIndex}
    SELECT a.ordinal AS box, ${cursorFields}, ${field('c.folder', 16384)} AS folder,
      ${field('c.uidvalidity', 10)} AS validity, c.last_uid AS last_uid
    FROM main.email_cursors c LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=c.account_id ORDER BY ${cursorOrder}`,
  row => ({ ...cursorEvidence(row), lastUid: row.numeric_valid === 1n ? Number(row.last_uid) : null })) : [];
  return { messages, cursors };
}

/** Read an accepted record under its live, workspace-scoped source lease. */
export async function withPreparedLegacyEmail(token, kind, selection, use, { includeMailboxAddress = false } = {}) {
  const scope = legacyEmailScope(selection);
  const vault = preparedEmailVaults.get(token);
  if (!vault?.active() || vault.busy || !Object.hasOwn(emailReaders, kind) || typeof use !== 'function'
    || vault.workspaceId !== scope.workspaceId || vault.manifestSha256 !== scope.sourceManifestSha256
    || scope.ordinal > vault.totals[kind]) throw invalid();
  vault.busy = true;
  try {
    let selected;
    try {
      const [, select] = emailReaders[kind];
      selected = select(vault.database, vault.accepted, vault.members, scope.ordinal, vault.leads, vault.prepared, includeMailboxAddress);
    } catch { throw invalid(); }
    const guarded = result => {
      const bytes = result[kind]?.bytes;
      vault.clear = () => bytes?.fill(0);
      if (!vault.active()) throw invalid();
      return use(result);
    };
    if (kind === 'mailbox') return await useSelectedMailbox(scope, selected, vault.custody, guarded, vault.active);
    const { status, diagnostics } = selected;
    return await guarded({ status, diagnostics, ordinal: scope.ordinal, [kind]: selected[kind] ?? null });
  } finally {
    vault.clear?.();
    vault.clear = null;
    vault.busy = false;
  }
}

/** Prepare a coordinated scan with one immutable SQLite copy per workspace and pass. */
export async function prepareLegacyEmailImport(directory, inventory) {
  const manifest = copyManifest(inventory);
  let reconciled;
  try { reconciled = await reconcileLegacyOperationScope(directory, manifest, invalid); }
  catch (error) { throw readFailure(error); }
  const { manifestSha256, members, leads } = reconciled;
  const sources = new Map(manifest.workspaces.map(workspace => {
    const workspaceId = workspace.id;
    const accepted = acceptedVault(workspace);
    const status = accepted?.status === 'present' ? 'ready' : workspace.provisioned ? 'absent' : 'unprovisioned';
    const counts = new Map(accepted?.tables?.map(({ name, rows }) => [name, rows]));
    const totals = Object.fromEntries(Object.entries(emailReaders).map(([kind, [, , name]]) => {
      const count = Number(counts.get(name) ?? 0);
      if (!Number.isInteger(count) || count < 0 || count > 2_147_483_647) throw invalid();
      return [kind, count];
    }));
    return [workspaceId, { workspaceId, status, totals, accepted, counts }];
  }));
  const workspaces = [...sources.values()].map(({ workspaceId, status, totals }) => ({ workspaceId, status, totals: { ...totals } }));
  return {
    plan: { manifestSha256, emailPlanSha256: legacyEmailPlanSha256(manifestSha256), workspaces },
    async authorize(custody, run) {
      const keys = new Map();
      let active = true, opened = false, current;
      async function open(workspaceId, use) {
        const source = sources.get(workspaceId);
        if (!active || opened || source?.status !== 'ready' || typeof use !== 'function') throw invalid();
        const { accepted, counts, totals } = source;
        let callbackFailed = false, callbackError;
        opened = true;
        try {
          return await inspectAcceptedLegacyEmail(directory, workspaceId, accepted, async database => {
            if (!active) throw invalid();
            const schemas = Object.fromEntries(Object.entries(emailReaders).map(([kind, [schema]]) => [kind, schema(database, counts)]));
            if (!schemas.mailbox) throw invalid();
            const token = Object.freeze({});
            let alive = true;
            const vaultActive = () => active && alive;
            const vault = { workspaceId, manifestSha256, database, accepted, totals,
              members: members.get(workspaceId), leads: leads.get(workspaceId), prepared: { schemas, rows: new Map() },
              active: vaultActive, busy: false, clear: null, custody: {
                async getLegacyEmailKey(coordinate) {
                  if (!vaultActive()) return null;
                  if (!keys.has(workspaceId)) {
                    let key;
                    try { key = await custody?.getLegacyEmailKey?.(coordinate); }
                    catch { /* Custody details stay outside the report. */ }
                    if (!vaultActive()) return null;
                    keys.set(workspaceId, Buffer.isBuffer(key) && key.length === 32 ? Buffer.from(key) : null);
                  }
                  return keys.get(workspaceId);
                }
              } };
            current = vault;
            preparedEmailVaults.set(token, vault);
            try { return await use(token); }
            catch (error) { callbackFailed = true; callbackError = error; throw error; }
            finally {
              alive = false;
              vault.clear?.();
              for (const row of vault.prepared.rows.get('cursor') ?? []) row.lookup_folder?.fill(0);
              vault.prepared.mailboxAddresses?.clear();
              preparedEmailVaults.delete(token);
              current = null;
            }
          });
        } catch (error) { throw callbackFailed && error === callbackError ? error : readFailure(error); }
        finally { opened = false; }
      }
      try { return await run(open); }
      finally {
        active = false;
        current?.clear?.();
        for (const key of keys.values()) key?.fill(0);
        keys.clear();
      }
    }
  };
}
