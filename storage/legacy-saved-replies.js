import { createHash } from 'node:crypto';
import { inspectAcceptedLegacyInbox } from './legacy-inventory.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { legacyId } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

export const maximumSavedReplyAttachmentBytes = 24 * 1024 * 1024;
const format = 1;
const allowedMime = new Map([
  ['audio', new Set(['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/webm'])],
  ['image', new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])],
  ['video', new Set(['video/mp4', 'video/webm'])]
]);
const mimePattern = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i;

function invalid() {
  return Object.assign(new Error('A origem de mensagens salvas diverge do manifesto aceito.'), { code: 'LEGACY_SAVED_REPLIES_INVALID' });
}

function hasTable(database, name) {
  return Boolean(database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(name));
}

function text(value, maximum) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0') && value.length <= maximum;
}

export function validSavedReplyDetails(value) {
  return text(value?.title, 160) && Boolean(value.title.trim()) && text(value.body, 16_000);
}

export function validSavedReplyAttachment(value) {
  return text(value?.name, 255) && /^[^/\\\r\n\x00-\x1f\x7f]+$/.test(value.name)
    && (value.kind === 'document' ? text(value.mime, 120) && mimePattern.test(value.mime)
      : allowedMime.get(value.kind)?.has(value.mime) === true)
    && Number.isInteger(value.size) && value.size > 0 && value.size <= maximumSavedReplyAttachmentBytes;
}

function selectRows(database) {
  const hasReference = database.prepare('PRAGMA main.table_info(quick_replies)').all().some(column => column.name === 'audio_id');
  const withBytes = hasReference && hasTable(database, 'audio_clips');
  const withDetails = withBytes && hasTable(database, 'attachment_details');
  const blobText = (field, max) =>
    `CASE WHEN typeof(${field})='text' AND length(CAST(${field} AS BLOB))<=${max} THEN CAST(${field} AS BLOB) END`;
  const statement = database.prepare(`SELECT q.id,
    ${blobText('q.title',640)} AS title,${blobText('q.body',64000)} AS body,
    ${hasReference ? 'q.audio_id' : 'NULL'} AS audio_id,
    ${withBytes ? "CASE WHEN typeof(a.bytes)='blob' AND length(a.bytes) BETWEEN 1 AND ? THEN a.bytes END" : '? AND NULL'} AS bytes,
    ${withDetails ? `d.id IS NOT NULL AS has_details,${blobText('d.kind',64)} AS kind,${blobText('d.name',1020)} AS name,
      ${blobText('d.mime',480)} AS mime` : '0 AS has_details,NULL AS kind,NULL AS name,NULL AS mime'}
    FROM main.quick_replies q
    ${withBytes ? 'LEFT JOIN main.audio_clips a ON a.id=q.audio_id' : ''}
    ${withDetails ? 'LEFT JOIN main.attachment_details d ON d.id=q.audio_id' : ''}
    ORDER BY q.id`);
  statement.setReadBigInts(true);
  return statement.iterate(maximumSavedReplyAttachmentBytes);
}

function decodeText(decoder, bytes) {
  if (!(bytes instanceof Uint8Array)) return null;
  try { return decoder.decode(bytes); }
  catch { return null; }
  finally { bytes.fill(0); }
}

export async function prepareLegacySavedReplies(directory, inventory, workspaceId) {
  if (!isPostgresWorkspaceId(workspaceId)) throw invalid();
  const accepted = structuredClone(inventory);
  const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, accepted);
  const workspace = accepted.workspaces.find(item => item.id === workspaceId);
  if (!workspace) throw invalid();
  const inbox = workspace.databases.find(({ file }) => file === 'inbox.sqlite' || file.endsWith('/inbox.sqlite'));
  const table = inbox?.tables?.find(item => item.name === 'quick_replies');
  const count = Number(table?.rows ?? 0);
  if (!Number.isInteger(count) || count < 0 || count > 2_147_483_647) throw invalid();
  const planSha256 = createHash('sha256').update(JSON.stringify(['follow-leadz.crm.saved-replies', format, sourceManifestSha256])).digest('hex');
  return {
    workspaceId, sourceManifestSha256, planSha256, count,
    async withReplies(consume) {
      if (typeof consume !== 'function') throw invalid();
      if (inbox?.status !== 'present') return;
      return inspectAcceptedLegacyInbox(directory, workspaceId, inbox, async database => {
        if (hasTable(database, 'quick_replies') !== Boolean(table)) throw invalid();
        if (!table) return;
        const decoder = new TextDecoder(database.prepare('PRAGMA main.encoding').get().encoding, { fatal: true, ignoreBOM: true });
        let ordinal = 0;
        for (const row of selectRows(database)) {
          ordinal++;
          const contents = { title: decodeText(decoder, row.title), body: decodeText(decoder, row.body) };
          const storedDetails = { kind: decodeText(decoder, row.kind), name: decodeText(decoder, row.name), mime: decodeText(decoder, row.mime) };
          let bytes;
          try {
            if (!validSavedReplyDetails(contents) || (row.audio_id === null && !contents.body.trim())) {
              await consume({ ordinal, issue: 'saved_reply_content_invalid' });
              continue;
            }
            if (typeof row.id !== 'bigint' || row.id < 1n || (row.audio_id !== null
              && (typeof row.audio_id !== 'bigint' || row.audio_id < 1n))) {
              await consume({ ordinal, issue: 'saved_reply_identity_invalid' });
              continue;
            }
            const id = legacyId(row.id);
            if (row.audio_id === null) {
              await consume({ ordinal, id, contents, attachment: null });
              continue;
            }
            const attachment = { ...(row.has_details === 1n ? storedDetails : { kind:'audio',name:'Áudio.ogg',mime:'audio/ogg' }),
              size: row.bytes?.byteLength };
            if (!validSavedReplyAttachment(attachment)) {
              await consume({ ordinal, issue: 'saved_reply_attachment_unverified' });
              continue;
            }
            const mediaId = legacyId(row.audio_id);
            bytes = Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
            await consume({ ordinal, id, contents, attachment: { ...attachment, id: mediaId }, bytes });
          } finally {
            if (row.bytes instanceof Uint8Array) row.bytes.fill(0);
            bytes?.fill(0);
          }
        }
        if (ordinal !== count) throw invalid();
      });
    }
  };
}
