import { createHash } from 'node:crypto';
import { hasPermission } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';
import { validSavedReplyAttachment, validSavedReplyDetails } from '../legacy/saved-replies.js';
import { postgresRecordId } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';
import { lockSavedReplyLibrary, readArchivedSavedReplyAttachment, readArchivedSavedReplyPage,
  readArchivedSavedReplyReferences, requireCompleteArchive } from './saved-reply-archives.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const columns = `s.id::text,s.command_id AS "commandId",s.actor_user_id AS "actorId",s.has_attachment AS "hasAttachment",
  s.envelope_version AS version,s.key_id AS "keyId",s.nonce,s.tag,s.ciphertext`;
const available = `NOT EXISTS (
  SELECT 1 FROM crm.operation_saved_reply_retirement_state r WHERE r.workspace_id=s.workspace_id AND r.reply_id=s.id)`;
const fingerprint = value => createHash('sha256').update(value).digest('hex');
const deny = () => new RequestError(403, 'Seu acesso não permite editar mensagens salvas.');
const missing = () => new RequestError(404, 'Mensagem salva indisponível para este acesso.');
const conflict = () => new RequestError(409, 'A chave já pertence a outra operação na biblioteca.');
const invalid = () => Object.assign(new Error('A mensagem salva diverge dos dados autenticados.'), { code: 'SAVED_REPLY_INVALID' });

function metadataContext(workspaceId, row, attachment) {
  const { id, commandId, actorId, hasAttachment } = row;
  const identity = [id, commandId, actorId, hasAttachment];
  if (attachment) identity.push(attachment.size, attachment.sha256);
  return { workspaceId, purpose: attachment ? 'operation-saved-reply-attachment' : 'operation-saved-reply',
    recordId: JSON.stringify(identity) };
}

function retirementContext(workspaceId, { id, commandId, actorId, archived }) {
  return { workspaceId, purpose: 'operation-saved-reply-retirement', recordId: JSON.stringify([id, commandId, actorId, archived]) };
}

function requireCommand(member, commandId) {
  if (!hasPermission(member, 'quickReplies.manage')) throw deny();
  if (!uuid.test(commandId ?? '')) throw new RequestError(400, 'Informe uma chave válida para a operação na biblioteca.');
}

function view(row, { title, body, attachment }) {
  const id = Number(row.id);
  return { id, title, body, attachment: attachment && { kind:attachment.kind, name:attachment.name,
    mime:attachment.mime, size:attachment.size, url:'/api/quick-replies/'+id+'/attachment' }, archived:false };
}

async function openDetails(encryption, workspaceId, row) {
  const value = await encryption.open(metadataContext(workspaceId, row), row);
  if (!validSavedReplyDetails(value) || !digest.test(value.fingerprint) || Object.keys(value).length !== 4 ||
    row.hasAttachment !== Boolean(value.attachment) || (value.attachment &&
    (!validSavedReplyAttachment(value.attachment) || !digest.test(value.attachment.sha256)))) throw invalid();
  return value;
}

async function retired(tx, workspaceId, id) {
  return (await tx.query('SELECT 1 FROM crm.operation_saved_reply_retirement_state WHERE workspace_id=$1 AND reply_id=$2',
    [workspaceId, id])).rowCount === 1;
}

async function selectByIds(tx, workspaceId, ids) {
  return (await tx.query(`SELECT ${columns} FROM crm.operation_saved_replies s
    WHERE s.workspace_id=$1 AND s.id=ANY($2::bigint[]) AND ${available}`, [workspaceId, ids.map(postgresRecordId)])).rows;
}

export async function readSavedReplyReceipt(tx, keyProvider, workspaceId, member, commandId, requestFingerprint) {
  requireCommand(member, commandId);
  const { rows: [existing] } = await tx.query(`SELECT ${columns} FROM crm.operation_saved_replies s
    WHERE s.workspace_id=$1 AND s.command_id=$2`, [workspaceId, commandId]);
  if (!existing) return null;
  if (existing.actorId !== member.id) throw conflict();
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const saved = await openDetails(encryption, workspaceId, existing);
    if (saved.fingerprint !== requestFingerprint) throw conflict();
    if (await retired(tx, workspaceId, existing.id)) throw missing();
    return view(existing, saved);
  });
}

export async function readSavedReplyLibrary(tx, keyProvider, workspaceId, after) {
  const archive = await readArchivedSavedReplyPage(tx, keyProvider, workspaceId, after);
  const capacity = 50;
  const { rows } = await tx.query(`SELECT ${columns} FROM crm.operation_saved_replies s
    WHERE s.workspace_id=$1 AND s.id>$2 AND ${available} ORDER BY s.id LIMIT $3`,
  [workspaceId, postgresRecordId(after), capacity + 1]);
  const candidates = [
    ...archive.replies.map(reply => ({ id:BigInt(reply.id), reply })),
    ...rows.map(row => ({ id:BigInt(row.id), row }))
  ].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  if (candidates.some((entry,index)=>index>0&&entry.id===candidates[index-1].id)) throw invalid();
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const replies = [];
    for (const {reply,row} of candidates.slice(0,capacity)) {
      replies.push(reply??view(row,await openDetails(encryption,workspaceId,row)));
    }
    return { replies, nextAfter: candidates.length>capacity||archive.nextAfter ? String(replies.at(-1).id) : null };
  });
}

export async function readSavedReplyReferences(tx, keyProvider, workspaceId, ids) {
  const result = await readArchivedSavedReplyReferences(tx, keyProvider, workspaceId, ids);
  if (!ids.length) return result;
  const rows = await selectByIds(tx, workspaceId, ids);
  return withBatchRecordEncryption(keyProvider, async encryption => {
    for (const row of rows) {
      const { title, body, attachment } = await openDetails(encryption, workspaceId, row);
      const id = Number(row.id);
      if (result.has(id)) throw invalid();
      result.set(id, { id, title, body, audio_id:Boolean(attachment), attachment:attachment && { name:attachment.name } });
    }
    return result;
  });
}

export async function readSavedReplyAttachment(tx, keyProvider, workspaceId, id) {
  if (await retired(tx, workspaceId, id)) return null;
  const [row] = await selectByIds(tx, workspaceId, [id]);
  if (!row) return readArchivedSavedReplyAttachment(tx, keyProvider, workspaceId, id);
  if (!row.hasAttachment) return null;
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const { attachment } = await openDetails(encryption, workspaceId, row);
    const { rows: [saved] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.operation_saved_reply_attachments WHERE workspace_id=$1 AND reply_id=$2`, [workspaceId, id]);
    if (!saved) throw invalid();
    const bytes = await encryption.openBytes(metadataContext(workspaceId, row, attachment), saved);
    if (bytes.length !== attachment.size || fingerprint(bytes) !== attachment.sha256) {
      bytes.fill(0);
      throw invalid();
    }
    return { bytes, name:attachment.name, mime:attachment.mime, kind:attachment.kind };
  });
}

export async function createSavedReply(tx, keyProvider, workspaceId, member, { commandId, input, requestFingerprint, media }) {
  requireCommand(member, commandId);
  if (!validSavedReplyDetails(input) || (!input.body.trim() && !media) || !digest.test(requestFingerprint)) {
    throw new RequestError(400, 'Confira o nome e o conteúdo da mensagem salva.');
  }
  const attachment = media && { kind:media.kind, mime:media.mime, name:media.name, size:media.bytes.length,
    sha256:fingerprint(media.bytes) };
  if (attachment && !validSavedReplyAttachment(attachment)) throw new RequestError(400, 'Confira o anexo da mensagem salva.');
  await lockSavedReplyLibrary(tx, workspaceId);
  await requireCompleteArchive(tx, workspaceId);
  const receipt = await readSavedReplyReceipt(tx, keyProvider, workspaceId, member, commandId, requestFingerprint);
  if (receipt) return receipt;
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const { rows: [next] } = await tx.query(`SELECT (greatest(
      coalesce((SELECT max(id) FROM crm.operation_saved_replies WHERE workspace_id=$1),0),
      coalesce((SELECT max(id) FROM crm.saved_reply_archives WHERE workspace_id=$1 AND id<=9007199254740991),0)) + 1)::text AS id`,
    [workspaceId]);
    let id = next.id;
    if (!Number.isSafeInteger(Number(id))) {
      const {rows:[gap]}=await tx.query(`WITH occupied AS MATERIALIZED (
        SELECT id FROM crm.operation_saved_replies WHERE workspace_id=$1
        UNION ALL SELECT id FROM crm.saved_reply_archives WHERE workspace_id=$1 AND id<=9007199254740991
        UNION ALL SELECT 0
      ), ordered AS (
        SELECT id,lead(id,1,9007199254740992) OVER (ORDER BY id) AS next FROM occupied
      ) SELECT (min(id)+1)::text AS id FROM ordered WHERE next-id>1`,[workspaceId]);
      id=gap?.id;
    }
    if (!id) throw new RequestError(409, 'O limite de identificadores da biblioteca foi atingido.');
    const row = { id, commandId, actorId:member.id, hasAttachment:Boolean(attachment) };
    const details = { title:input.title, body:input.body, fingerprint:requestFingerprint, attachment:attachment ?? null };
    const sealed = await encryption.seal(metadataContext(workspaceId, row), details);
    await tx.query(`INSERT INTO crm.operation_saved_replies
      (workspace_id,id,command_id,actor_user_id,has_attachment,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [workspaceId,row.id,commandId,member.id,row.hasAttachment,sealed.version,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext]);
    if (attachment) {
      const saved = await encryption.sealBytes(metadataContext(workspaceId, row, attachment), media.bytes);
      await tx.query(`INSERT INTO crm.operation_saved_reply_attachments
        (workspace_id,reply_id,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [workspaceId,row.id,saved.version,saved.keyId,saved.nonce,saved.tag,saved.ciphertext]);
    }
    return view(row, details);
  });
}

export async function retireSavedReply(tx, keyProvider, workspaceId, member, id, commandId) {
  requireCommand(member, commandId);
  id = postgresRecordId(id);
  await lockSavedReplyLibrary(tx, workspaceId);
  await requireCompleteArchive(tx, workspaceId);
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const { rows: [receipt] } = await tx.query(`SELECT reply_id::text AS id,command_id AS "commandId",actor_user_id AS "actorId",
      archived,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.operation_saved_reply_retirements WHERE workspace_id=$1 AND command_id=$2`, [workspaceId, commandId]);
    if (receipt) {
      if (receipt.actorId !== member.id || receipt.id !== id) throw conflict();
      if (!(await encryption.open(retirementContext(workspaceId, receipt), receipt)).retired) throw invalid();
      return { deleted:true };
    }
    if (await retired(tx, workspaceId, id)) throw missing();
    const { rows: [exists] } = await tx.query(`SELECT
      EXISTS(SELECT 1 FROM crm.saved_reply_archives WHERE workspace_id=$1 AND id=$2) AS archived,
      EXISTS(SELECT 1 FROM crm.operation_saved_replies WHERE workspace_id=$1 AND id=$2) AS native`, [workspaceId, id]);
    if (exists.archived && exists.native) throw invalid();
    if (!exists.archived && !exists.native) throw missing();
    const row = { id, commandId, actorId:member.id, archived:exists.archived };
    const sealed = await encryption.seal(retirementContext(workspaceId, row), { retired:true, at:new Date().toISOString() });
    await tx.query(`INSERT INTO crm.operation_saved_reply_retirements
      (workspace_id,reply_id,archived,command_id,actor_user_id,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [workspaceId,id,row.archived,commandId,member.id,sealed.version,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext]);
    await tx.query(`INSERT INTO crm.operation_saved_reply_retirement_state (workspace_id,reply_id,command_id) VALUES ($1,$2,$3)`,
      [workspaceId, id, commandId]);
    return { deleted:true };
  });
}
