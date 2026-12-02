import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { identityBatchId } from '../import/memberships.js';
import { prepareLegacySavedReplies, validSavedReplyAttachment, validSavedReplyDetails } from '../legacy/saved-replies.js';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'mensagens-salvas';
const digest = /^[0-9a-f]{64}$/;
const columns = `id::text,ordinal,has_attachment AS "hasAttachment",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const hash = value => createHash('sha256').update(value).digest('hex');
const scopeParams = ({ workspaceId, sourceManifestSha256, planSha256 }) =>
  [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(planSha256, 'hex')];
const rootColumns = `pg_catalog.encode(source_manifest_sha256,'hex') AS "sourceManifestSha256",
  pg_catalog.encode(plan_sha256,'hex') AS "planSha256",expected_count AS "expectedCount"`;
const available = `NOT EXISTS (SELECT 1 FROM crm.operation_saved_reply_retirement_state r
  WHERE r.workspace_id=s.workspace_id AND r.reply_id=s.id)`;

function invalid() {
  return Object.assign(new Error('As mensagens salvas divergem dos dados autenticados.'), { code: 'SAVED_REPLY_ARCHIVE_INVALID' });
}

function context(scope, row, attachment) {
  const record = [scope.sourceManifestSha256, scope.planSha256, row.ordinal, row.id, row.hasAttachment];
  if (attachment) record.push(attachment.id, attachment.size, attachment.sha256);
  return { workspaceId: scope.workspaceId, purpose: attachment ? 'saved-reply-archive-attachment' : 'saved-reply-archive',
    recordId: JSON.stringify(record) };
}

async function readRoot(tx, workspaceId) {
  const { rows: [row] } = await tx.query(`SELECT ${rootColumns} FROM crm.saved_reply_archive_roots WHERE workspace_id=$1`, [workspaceId]);
  return row ? { workspaceId, ...row } : null;
}

export async function lockSavedReplyLibrary(tx, workspaceId) {
  await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
    [JSON.stringify(['saved-reply-library',workspaceId])]);
}

async function archiveCounts(tx, scope) {
  const { rows: [counts] } = await tx.query(`SELECT count(*)::integer AS archived,COALESCE(max(ordinal),0) AS "lastOrdinal",
    (SELECT count(*)::integer FROM crm.import_batches WHERE workspace_id=$1 AND manifest_sha256=$3
      AND domain='mensagens-salvas' AND record_count=1) AS checkpoints
    FROM crm.saved_reply_archives WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND plan_sha256=$3`, scopeParams(scope));
  return counts;
}

async function openContents(encryption, scope, row) {
  const value = await encryption.open(context(scope, row), row);
  if (!validSavedReplyDetails(value) || Object.keys(value).length !== 3 || row.hasAttachment !== Boolean(value.attachment)) throw invalid();
  if (value.attachment && (!validSavedReplyAttachment(value.attachment) || !digest.test(value.attachment.sha256)
    || !/^[1-9][0-9]{0,18}$/.test(value.attachment.id))) throw invalid();
  return value;
}

async function openAttachment(tx, encryption, scope, row, attachment) {
  const { rows: [saved] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
    FROM crm.saved_reply_archive_attachments WHERE workspace_id=$1 AND reply_id=$2`, [scope.workspaceId, row.id]);
  if (!saved) throw invalid();
  const bytes = await encryption.openBytes(context(scope, row, attachment), saved);
  if (bytes.length === attachment.size && hash(bytes) === attachment.sha256) return bytes;
  bytes.fill(0);
  throw invalid();
}

async function writeReply(tx, encryption, scope, { ordinal, id, attachment, contents, bytes }) {
  const row = { ordinal, id, hasAttachment: Boolean(attachment) };
  const checkpoint = {
    batchId: deterministicImportBatchId(['follow-leadz.crm.saved-reply', 1, scope.workspaceId, scope.planSha256, ordinal]),
    domain, batchNumber: ordinal, manifestSha256: scope.planSha256, transformVersion: 1, expectedCount: 1
  };
  const details = { ...contents, attachment: attachment ? { ...attachment, sha256: hash(bytes) } : null };
  const params = scopeParams(scope);
  const recorded = await applyImportBatchInTransaction(tx, scope.workspaceId, checkpoint, async tx => {
    const envelope = await encryption.seal(context(scope, row), details);
    await tx.query(`INSERT INTO crm.saved_reply_archives
      (workspace_id,source_manifest_sha256,plan_sha256,ordinal,id,batch_id,has_attachment,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [...params, ordinal, id, checkpoint.batchId, row.hasAttachment, envelope.version, envelope.keyId, envelope.nonce, envelope.tag, envelope.ciphertext]);
    if (details.attachment) {
      const content = await encryption.sealBytes(context(scope, row, details.attachment), bytes);
      await tx.query(`INSERT INTO crm.saved_reply_archive_attachments
        (workspace_id,reply_id,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [scope.workspaceId, id, content.version, content.keyId, content.nonce, content.tag, content.ciphertext]);
    }
    return 1;
  });
  const { rows: [saved] } = await tx.query(`SELECT ${columns} FROM crm.saved_reply_archives
    WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND plan_sha256=$3 AND ordinal=$4 AND id=$5 AND batch_id=$6`,
  [...params, ordinal, id, checkpoint.batchId]);
  if (!saved || !isDeepStrictEqual(await openContents(encryption, scope, saved), details)) throw invalid();
  if (details.attachment) {
    const proof = await openAttachment(tx, encryption, scope, saved, details.attachment);
    try { if (!bytes.equals(proof)) throw invalid(); }
    finally { proof.fill(0); }
  }
  return recorded.replayed;
}

export async function importLegacySavedReplies({ pool, keyProvider }, directory, inventory, workspaceId) {
  const source = await prepareLegacySavedReplies(directory, inventory, workspaceId);
  await withWorkspaceTransaction(pool, workspaceId, async tx => {
    await lockSavedReplyLibrary(tx, workspaceId);
    if (source.count && !(await readRoot(tx, workspaceId))
      && (await tx.query('SELECT 1 FROM crm.operation_saved_replies WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount) {
      throw invalid();
    }
    await tx.query(`INSERT INTO crm.saved_reply_archive_roots
      (workspace_id,source_manifest_sha256,plan_sha256,identity_batch_id,expected_count)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
    [...scopeParams(source), identityBatchId(workspaceId, source.sourceManifestSha256), source.count]);
    const stored = await readRoot(tx, workspaceId);
    if (stored?.sourceManifestSha256 !== source.sourceManifestSha256 || stored.planSha256 !== source.planSha256
      || stored.expectedCount !== source.count) throw invalid();
  });
  let archived = 0, replayed = 0;
  const pending = [];
  await withBatchRecordEncryption(keyProvider, encryption => source.withReplies(async item => {
    if (item.issue) { pending.push({ ordinal: item.ordinal, issue: item.issue }); return; }
    replayed += Number(await withWorkspaceTransaction(pool, workspaceId, tx => writeReply(tx, encryption, source, item)));
    archived++;
  }));
  const reconciled = await withWorkspaceTransaction(pool, workspaceId, tx => archiveCounts(tx, source));
  if (reconciled.archived !== archived || reconciled.checkpoints !== archived || reconciled.lastOrdinal > source.count
    || archived + pending.length !== source.count) throw invalid();
  return { workspaceId, archived, replayed, pending };
}

export async function requireCompleteArchive(tx, workspaceId) {
  const scope = await readRoot(tx, workspaceId);
  if (!scope) return null;
  const { archived, checkpoints, lastOrdinal } = await archiveCounts(tx, scope);
  if (archived !== scope.expectedCount || checkpoints !== archived || lastOrdinal !== archived) {
    throw new RequestError(409, 'A migração das mensagens salvas desta empresa está pendente.');
  }
  return scope;
}

const publicId = id => Number.isSafeInteger(Number(id)) ? Number(id) : id;

export async function readArchivedSavedReplyPage(tx, keyProvider, workspaceId, after = '0') {
  const scope = await requireCompleteArchive(tx, workspaceId);
  if (!scope) return { replies: [], nextAfter: null };
  const size = 50;
  const { rows } = await tx.query(`SELECT ${columns} FROM crm.saved_reply_archives s
    WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND plan_sha256=$3 AND id>$4 AND ${available} ORDER BY s.id LIMIT $5`,
  [...scopeParams(scope), postgresRecordId(after), size + 1]);
  const page = rows.slice(0, size);
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const replies = [];
    for (const row of page) {
      const { title, body, attachment } = await openContents(encryption, scope, row);
      const id = publicId(row.id);
      const media = attachment && { kind: attachment.kind, name: attachment.name, mime: attachment.mime, size: attachment.size,
        url: '/api/quick-replies/' + id + '/attachment' };
      replies.push({ id, title, body, attachment: media, archived: true });
    }
    return { replies, nextAfter: rows.length > size ? page.at(-1).id : null };
  });
}

export async function readArchivedSavedReplyAttachment(tx, keyProvider, workspaceId, id) {
  const scope = await requireCompleteArchive(tx, workspaceId);
  if (!scope) return null;
  const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.saved_reply_archives s
    WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND plan_sha256=$3 AND id=$4 AND has_attachment AND ${available}`,
  [...scopeParams(scope), postgresRecordId(id)]);
  if (!row) return null;
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const { attachment } = await openContents(encryption, scope, row);
    const bytes = await openAttachment(tx, encryption, scope, row, attachment);
    return { bytes, name: attachment.name, mime: attachment.mime, kind: attachment.kind };
  });
}

export async function readArchivedSavedReplyReferences(tx, keyProvider, workspaceId, ids) {
  const result = new Map();
  if (!ids.length) return result;
  const scope = await requireCompleteArchive(tx, workspaceId);
  if (!scope) return result;
  const { rows } = await tx.query(`SELECT ${columns} FROM crm.saved_reply_archives s
    WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND plan_sha256=$3 AND id=ANY($4::bigint[]) AND ${available}`,
  [...scopeParams(scope), ids.map(postgresRecordId)]);
  return withBatchRecordEncryption(keyProvider, async encryption => {
    for (const row of rows) {
      const { title, body, attachment } = await openContents(encryption, scope, row);
      const id = Number(row.id);
      result.set(id, { id, title, body, audio_id:Boolean(attachment), attachment:attachment && {name:attachment.name} });
    }
    return result;
  });
}
