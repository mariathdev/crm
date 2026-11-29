import { createHash } from 'node:crypto';
import { isLegacyActorId } from './import-memberships.js';
import { inspectAcceptedLegacyEmail } from './legacy-inventory.js';
import { hasOperationTable, legacyLeadReferenceIssue, reconcileLegacyOperationScope } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';

const file = 'email.sqlite';
const directions = ['in', 'out', 'unknown'];
const deliveryStates = ['received', 'sent', 'accepted', 'failed', 'sending', 'uncertain', 'unknown'];
const importStates = ['ready', 'oversized', 'unrecorded', 'unknown'];
const sentCopyStates = ['stored', 'failed', 'unavailable', 'pending', 'none', 'unrecorded', 'unknown'];
const leadStates = ['none', 'present', 'missing', 'invalid', 'requires_review'];
const actorStates = ['none', 'active', 'inactive', 'outside_scope', 'invalid'];
const messageOrigins = ['local', 'imap', 'native', 'unrecorded', 'unknown'];
const replyStates = ['none', 'candidate', 'unresolved', 'ambiguous', 'unrecorded', 'unknown'];
const attachmentMaxBytes = 10 * 1024 * 1024;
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
  return `CASE WHEN ${boundedText('encrypted', 256 * 1024)} AND json_valid(encrypted)
    THEN json_type(encrypted)='object'
      AND ${withoutDuplicateKeys('encrypted', ['iv', 'tag', 'data'])}
      AND json_type(encrypted,'$.iv')='text' AND length(${iv})=16 AND ${iv} NOT GLOB '*[^A-Za-z0-9+/]*' AND instr(${iv},char(0))=0
      AND json_type(encrypted,'$.tag')='text' AND length(${tag})=24 AND substr(${tag},23)='==' AND ${base64(tag)}
      AND json_type(encrypted,'$.data')='text' AND length(${data})>=4 AND ${base64(data)}
    ELSE 0 END`;
}

function readAccounts(database, schema, members, diagnose) {
  const accounts = [];
  const verified = schema.columns.has('verified')
    ? "CASE verified WHEN 1 THEN 'verified' WHEN 0 THEN 'unverified' ELSE 'unknown' END" : "'unrecorded'";
  scan(database, schema, `SELECT ${uuid('id')} AS valid_id, ${boundedActor('owner_user_id')} AS owner,
    CASE shared WHEN 1 THEN 'shared' WHEN 0 THEN 'private' ELSE 'unknown' END AS visibility,
    CASE active WHEN 1 THEN 'active' WHEN 0 THEN 'archived' ELSE 'unknown' END AS lifecycle,
    ${verified} AS verification, ${envelopeShaped()} AS shaped FROM main.email_accounts ORDER BY id COLLATE BINARY`, (row, ordinal) => {
    const { visibility, lifecycle, verification } = row;
    const owner = classifyActor(row.owner, members);
    const envelope = row.shaped === 1n ? 'shaped' : 'invalid';
    if (row.valid_id !== 1n) diagnose('account_reference_invalid', 'accounts', ordinal);
    if (owner !== 'active') diagnose(`account_owner_${owner}`, 'accounts', ordinal);
    if (visibility === 'unknown') diagnose('account_visibility_invalid', 'accounts', ordinal);
    if (lifecycle === 'unknown') diagnose('account_lifecycle_invalid', 'accounts', ordinal);
    if (verification === 'unknown') diagnose('account_verification_invalid', 'accounts', ordinal);
    if (envelope === 'invalid') diagnose('account_envelope_invalid', 'accounts', ordinal);
    accounts.push({ ordinal, visibility, lifecycle, verification, owner, envelope,
      connection: envelope === 'shaped' ? 'awaiting_custody' : 'requires_review',
      cursorCounts: { imap: 0, native: 0, unknown: 0 }, messages: 0 });
  });
  return accounts;
}

const accountIndex = `accounts AS MATERIALIZED (
  SELECT id, ${uuid('id')} AS valid, row_number() OVER(ORDER BY id COLLATE BINARY) AS ordinal
  FROM main.email_accounts
)`;
const ordinalAccount = (row, accounts) => row.account_ordinal === null ? null : accounts[Number(row.account_ordinal) - 1];

function readCursors(database, schema, accounts, diagnose) {
  if (!schema) return [];
  const cursors = [];
  const numbers = "typeof(last_uid)='integer' AND last_uid BETWEEN 0 AND 4294967295 AND typeof(backfill_before)='integer' AND backfill_before BETWEEN 0 AND 9007199254740991";
  scan(database, schema, `WITH ${accountIndex}
    SELECT a.ordinal AS account_ordinal,
      CASE WHEN ${boundedText('c.folder', 16384)} AND
          ((${knownValidity('c.uidvalidity')}) OR c.uidvalidity COLLATE BINARY='unknown') THEN 'imap'
        WHEN c.folder COLLATE BINARY='$native' THEN 'native'
        WHEN ${boundedText('c.folder', 16384)} THEN 'imap' ELSE 'unknown' END AS kind,
      CASE WHEN c.folder COLLATE BINARY='$native' AND ${boundedText('c.uidvalidity', 256 * 1024)} AND json_valid(c.uidvalidity)
        THEN CASE WHEN json_type(c.uidvalidity)='object' AND json_type(c.uidvalidity,'$.initialized')='true'
          AND ${withoutDuplicateKeys('c.uidvalidity', ['initialized', 'nextCursor'])}
          THEN CASE WHEN COALESCE(json_type(c.uidvalidity,'$.nextCursor'),'null')='null' THEN 'caught_up'
            WHEN json_type(c.uidvalidity,'$.nextCursor')='text' AND ${boundedText("json_extract(c.uidvalidity,'$.nextCursor')", 256 * 1024)}
              THEN 'pending' ELSE 'unknown' END
          ELSE 'unknown' END
        ELSE 'unknown' END AS native_backfill,
      (${knownValidity('c.uidvalidity')}) AS validity_known,
      (c.uidvalidity COLLATE BINARY='unknown') AS validity_missing,
      (${numbers}) AS numeric_valid, (c.last_uid=0 AND c.backfill_before=0) AS native_counters,
      (c.backfill_before>0) AS imap_pending
    FROM main.email_cursors c LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=c.account_id
    ORDER BY c.account_id COLLATE BINARY, c.folder COLLATE BINARY`, (row, ordinal) => {
    const { kind } = row;
    const account = ordinalAccount(row, accounts);
    if (!account) diagnose('cursor_account_unresolved', 'cursors', ordinal);
    else account.cursorCounts[kind] += 1;
    const shape = kind === 'native' && row.native_backfill !== 'unknown' && row.numeric_valid === 1n && row.native_counters === 1n
      || kind === 'imap' && row.validity_known === 1n && row.numeric_valid === 1n ? 'shaped' : 'requires_review';
    if (shape === 'requires_review') {
      const unknown = kind === 'imap' && row.validity_missing === 1n && row.numeric_valid === 1n;
      diagnose(unknown ? 'cursor_uidvalidity_unknown' : 'cursor_shape_invalid', 'cursors', ordinal);
    }
    const backfill = shape === 'requires_review' ? 'requires_review' : kind === 'native' ? row.native_backfill
      : row.imap_pending === 1n ? 'pending' : 'caught_up';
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

function readMessages(database, schema, attachmentTable, accounts, members, leads, diagnose) {
  const totals = { total: 0, directions: countsOf(directions), delivery: countsOf(deliveryStates), content: countsOf(importStates),
    sentCopies: countsOf(sentCopyStates), leadLinks: countsOf(leadStates), authors: countsOf(actorStates),
    origins: countsOf(messageOrigins), replies: countsOf(replyStates), orphanedAccounts: 0, invalidContent: 0,
    remoteCoordinateConflicts: 0, attachmentCountMismatches: 0, sendsToReconcile: 0, sentCopiesToReconcile: 0 };
  if (!schema) return totals;
  const { columns } = schema;
  const content = columns.has('import_status') ? named('m.import_status', ['ready', 'oversized']) : "'unrecorded'";
  const sentCopy = columns.has('sent_copy_status')
    ? `CASE WHEN m.sent_copy_status IS NULL THEN 'none' ELSE ${named('m.sent_copy_status', ['stored', 'failed', 'unavailable', 'pending'])} END`
    : "'unrecorded'";
  const author = columns.has('actor_user_id') ? boundedActor('m.actor_user_id') : 'NULL';
  const noAuthor = columns.has('actor_user_id') ? 'm.actor_user_id IS NULL' : '1';
  const replyRecorded = columns.has('in_reply_to') && columns.has('message_id');
  // A candidate is restricted to the same mailbox and lead. The private values stay in SQLite.
  const joinedReplies = replyRecorded ? `LEFT JOIN reply_index r
    ON r.account_id COLLATE BINARY=m.account_id AND r.lead_id IS m.lead_id AND r.reference COLLATE BINARY=m.in_reply_to` : '';
  const origin = messageOrigin(columns);
  const coordinateConflict = columns.has('uid') ? `m.uid IS NOT NULL AND count(*) OVER (
    PARTITION BY m.account_id COLLATE BINARY, m.folder COLLATE BINARY, m.uidvalidity COLLATE BINARY, m.uid)>1` : '0';
  const attachmentCount = attachmentTable ? 'COALESCE(f.total, 0)' : '0';
  const sameAttachments = columns.has('attachment_count')
    ? `typeof(m.attachment_count)='integer' AND m.attachment_count=${attachmentCount}` : '1';
  const groupedAttachments = attachmentTable
    ? `LEFT JOIN (SELECT message_id COLLATE BINARY AS message_id, count(*) AS total FROM main.email_attachments GROUP BY 1) f
      ON f.message_id COLLATE BINARY=m.id` : '';
  scan(database, schema, `WITH ${accountIndex}${replyRecorded ? `, ${replyIndex}` : ''}
    SELECT ${uuid('m.id')} AS valid_id, a.ordinal AS account_ordinal,
      ${named('m.direction', ['in', 'out'])} AS direction,
      ${named('m.status', deliveryStates.slice(0, -1))} AS delivery, ${content} AS content, ${sentCopy} AS sent_copy,
      ${origin} AS origin, ${replyRecorded ? selectReply : "'unrecorded'"} AS reply, (${coordinateConflict}) AS coordinate_conflict,
      CASE WHEN typeof(m.lead_id)='integer' AND m.lead_id>0 THEN m.lead_id END AS lead, (m.lead_id IS NULL) AS no_lead,
      ${author} AS author, (${noAuthor}) AS no_author, (${sameAttachments}) AS attachments_match,
      (typeof(m.subject)='text' AND length(CAST(m.subject AS BLOB))<=4000 AND
        typeof(m.text)='text' AND length(CAST(m.text AS BLOB))<=800000 AND
        ${['m.from_json', 'm.to_json', 'm.cc_json'].map(recipientsShaped).join(' AND ')}) AS content_shaped,
      CASE WHEN ${boundedText('m.date', 40)} THEN m.date END AS received_at,
      CASE WHEN ${boundedText('m.created_at', 40)} THEN m.created_at END AS recorded_at
    FROM main.email_messages m LEFT JOIN accounts a ON a.valid=1 AND a.id COLLATE BINARY=m.account_id
    ${groupedAttachments} ${joinedReplies} ORDER BY m.id COLLATE BINARY`, (row, ordinal) => {
    const { direction, delivery, content: state, sent_copy: copy, origin } = row;
    const account = ordinalAccount(row, accounts);
    const [lead, leadIssue] = messageLead(row, leads);
    const author = row.no_author === 1n ? 'none' : classifyActor(row.author, members);
    const reply = ['candidate', 'ambiguous'].includes(row.reply) && (!account || (lead !== 'none' && lead !== 'present'))
      ? 'unresolved' : row.reply;
    const note = code => diagnose(code, 'messages', ordinal);
    totals.total += 1;
    totals.directions[direction] += 1;
    totals.delivery[delivery] += 1;
    totals.content[state] += 1;
    totals.sentCopies[copy] += 1;
    totals.leadLinks[lead] += 1;
    totals.authors[author] += 1;
    totals.origins[origin] += 1;
    totals.replies[reply] += 1;
    if (row.valid_id !== 1n) note('message_reference_invalid');
    if (account) account.messages += 1;
    else {
      totals.orphanedAccounts += 1;
      note('message_account_unresolved');
    }
    if (leadIssue) note(leadIssue);
    if (author !== 'active' && author !== 'none') note(`message_author_${author}`);
    if (direction === 'unknown') note('message_direction_invalid');
    if (delivery === 'unknown' || (direction === 'in' && delivery !== 'received') || (direction === 'out' && delivery === 'received')) {
      note('message_delivery_invalid');
    }
    if (state === 'unknown') note('message_import_state_invalid');
    if (copy === 'unknown') note('message_sent_copy_state_invalid');
    if (origin === 'unknown') note('message_origin_invalid');
    if (row.coordinate_conflict === 1n) {
      totals.remoteCoordinateConflicts += 1;
      note('message_remote_coordinate_duplicate');
    }
    if (reply === 'ambiguous' || reply === 'unresolved' || reply === 'unknown') note(`message_reply_${reply}`);
    if (row.content_shaped !== 1n || !datesShaped(row.received_at, row.recorded_at)) {
      totals.invalidContent += 1;
      note('message_content_invalid');
    }
    if (row.attachments_match !== 1n) {
      totals.attachmentCountMismatches += 1;
      note('message_attachment_count_mismatch');
    }
    if (delivery === 'sending' || delivery === 'uncertain') {
      totals.sendsToReconcile += 1;
      note('message_send_requires_reconciliation');
    }
    if (copy === 'pending' || copy === 'failed' || copy === 'unavailable') {
      totals.sentCopiesToReconcile += 1;
      note('message_sent_copy_requires_reconciliation');
    }
  });
  return totals;
}

function readAttachments(database, schema, messageTable, diagnose) {
  const totals = { total: 0, linked: 0, orphaned: 0, invalidPayload: 0, invalidMetadata: 0 };
  if (!schema) return totals;
  const messageMatch = messageTable
    ? `(${uuid('a.message_id')} AND EXISTS(SELECT 1 FROM main.email_messages m WHERE m.id COLLATE BINARY=a.message_id))` : '0';
  scan(database, schema, `SELECT ${uuid('a.id')} AS valid_id, ${messageMatch} AS linked,
    (typeof(a.size)='integer' AND a.size BETWEEN 1 AND ${attachmentMaxBytes}
      AND typeof(a.bytes)='blob' AND length(a.bytes)=a.size) AS valid_payload,
    (${boundedText('a.name', 180)} AND ${boundedText('a.mime', 120)}) AS valid_metadata
    FROM main.email_attachments a ORDER BY a.id COLLATE BINARY`, (row, ordinal) => {
    totals.total += 1;
    if (row.valid_id !== 1n) diagnose('attachment_reference_invalid', 'attachments', ordinal);
    if (row.linked === 1n) totals.linked += 1;
    else {
      totals.orphaned += 1;
      diagnose('attachment_message_unresolved', 'attachments', ordinal);
    }
    if (row.valid_payload !== 1n) {
      totals.invalidPayload += 1;
      diagnose('attachment_payload_invalid', 'attachments', ordinal);
    }
    if (row.valid_metadata !== 1n) {
      totals.invalidMetadata += 1;
      diagnose('attachment_metadata_invalid', 'attachments', ordinal);
    }
  });
  return totals;
}

function project(database, accepted, members, leads) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  const accountsTable = table(database, counts, 'email_accounts', 'id COLLATE BINARY', ['id', 'owner_user_id', 'active', 'shared', 'encrypted']);
  if (!accountsTable) throw invalid();
  const cursorsTable = table(database, counts, 'email_cursors', 'account_id COLLATE BINARY, folder COLLATE BINARY',
    ['account_id', 'folder', 'uidvalidity', 'last_uid', 'backfill_before']);
  const messagesTable = table(database, counts, 'email_messages', 'id COLLATE BINARY',
    ['id', 'account_id', 'lead_id', 'direction', 'status', 'from_json', 'to_json', 'cc_json', 'subject', 'text', 'date', 'created_at']);
  const attachmentsTable = table(database, counts, 'email_attachments', 'id COLLATE BINARY', ['id', 'message_id', 'name', 'mime', 'size', 'bytes']);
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

/** Inventory scoped mail evidence without reading keys, contacting providers or resuming effects. */
export async function planLegacyEmail(directory, acceptedInventory) {
  let manifest;
  try { manifest = structuredClone(acceptedInventory); }
  catch { /* Input details remain outside the diagnostic. */ }
  if (manifest?.formatVersion !== 1) throw new TypeError('Informe o manifesto congelado para o inventário de e-mail.');
  try {
    const { manifestSha256, members, leads } = await reconcileLegacyOperationScope(directory, manifest, invalid);
    const workspaces = [];
    for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
      const accepted = databases.find(source => source.file === file || source.file.endsWith(`/${file}`));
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
