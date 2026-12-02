import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { canonicalEmail } from '../inbox/canonical-email.js';
import { isReplyHeader } from './imap-history.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const coordinates = 'id,command_id,contact_id,account_id,mailbox_account_id,reply_context_id,state,started_at';
const envelope = 'envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext';
const context = (workspaceId, row) => ({ workspaceId, purpose: 'email-outbound',
  recordId: JSON.stringify([row.id, row.command_id, String(row.contact_id), row.account_id,
    ...(row.mailbox_account_id ? [row.mailbox_account_id] : []), ...(row.reply_context_id ? [{replyContext:row.reply_context_id}] : [])]) });
const validRevision=value=>typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const invalidMailbox = () => Object.assign(new Error('O envio diverge da caixa provisionada.'), {code:'EMAIL_OUTBOUND_MAILBOX_INVALID'});
const messageId = id => '<' + id + '@crm.example.test>';
const badMessage = () => new RequestError(400, 'Confira a caixa, o contato, o assunto e o texto do e-mail.');
const unavailable = () => new RequestError(404, 'E-mail ou caixa indisponível para este acesso.');
const textField = (value, maximum) => typeof value === 'string' && value.isWellFormed() && value.length <= maximum ? value.trim() : '';
export const syntheticEmailMailbox = Object.freeze({ id: 'cf3aaaf3-8536-4863-973b-aebf2fca4845', name: 'Caixa de validação',
  email: 'crm@crm.example.test', shared: true, active: true, native: false, provider: 'custom', syntheticOutbound: true });

export function syntheticOutboundAddress(value) {
  if (typeof value !== 'string') return null;
  const address = canonicalEmail(value);
  return address?.endsWith('.test') ? address : null;
}

export function validateEmailOutbound(input, commandId) {
  const { accountId, leadId, to, subject, text, attachments, inReplyTo } = input;
  const subjectText = textField(subject, 300).replace(/^(?:\[CRM\]\s*)+/i, '').trim();
  const body = textField(text, 50000);
  const toAddress = syntheticOutboundAddress(to);
  if (typeof commandId !== 'string' || !uuid.test(commandId) || typeof accountId !== 'string' || !uuid.test(accountId)
    || !Number.isSafeInteger(leadId) || leadId <= 0 || !toAddress || !subjectText || !body
    || /[\u0000-\u001f\u007f]/.test(subject) || body.includes('\u0000')
    || (inReplyTo!==undefined && (typeof inReplyTo!=='string' || !uuid.test(inReplyTo)))) throw badMessage();
  if (attachments !== undefined && (!Array.isArray(attachments) || attachments.length)) {
    throw new RequestError(409, 'Esta caixa de validação aceita mensagens de texto.');
  }
  return { commandId, accountId, leadId, to: toAddress, subject:subjectText,text:body,...(inReplyTo && {inReplyTo}) };
}

function present(row, { fromAddress,to,subject,text,replyMessageId }, detail) {
  return { id: row.id, accountId: row.account_id, leadId: Number(row.contact_id), direction: 'out',
    messageId: messageId(row.id), date: row.started_at.toISOString(), status: row.state === 'started' ? 'sending' : row.state,
    ...(replyMessageId && {inReplyTo:replyMessageId}),
    from: [{ address: fromAddress }], to: [{ address: to }], subject: '[CRM] ' + subject,
    textSnippet: text.slice(0, 200), ...(detail && { text }), attachments: [], outbound: true };
}

const unavailableMessage = { subject: 'Conteúdo do e-mail indisponível', text: '', fromAddress: null, to: null };

export function createEmailOutbound({ pool, keyProvider, relay }) {
  const encryption = createRecordEncryption(keyProvider);
  const transaction = (workspaceId, operation) => withWorkspaceTransaction(pool, workspaceId, operation);
  const decrypt = async (workspaceId, row) => {
    const record=await encryption.open(context(workspaceId, row), row);
    if (row.mailbox_account_id ? !validRevision(record?.mailboxRevision) : Object.hasOwn(record,'mailboxRevision')) {
      throw invalidMailbox();
    }
    if (row.reply_context_id ? record.inReplyTo!==row.reply_context_id || !isReplyHeader(record.replyMessageId) :
      Object.hasOwn(record,'inReplyTo') || Object.hasOwn(record,'replyMessageId')) throw invalidMailbox();
    return record;
  };
  async function openPresentEnvelope(workspaceId, row) {
    try { return await decrypt(workspaceId, row); }
    catch (error) {
      if (!['RECORD_ENVELOPE_INVALID','EMAIL_OUTBOUND_MAILBOX_INVALID'].includes(error?.code)) throw error;
      return null;
    }
  }

  const authorizationInput=(row,record)=>({ accountId:row.account_id,leadId:Number(row.contact_id),
    to:record.to,fromAddress:record.fromAddress,actorId:record.actorId,mailboxRevision:record.mailboxRevision,inReplyTo:record.inReplyTo,replyMessageId:record.replyMessageId });

  return {
    async hasHistory(tx, workspaceId, accountId) {
      const { rowCount } = await tx.query('SELECT 1 FROM crm.email_outbound_attempts WHERE workspace_id=$1 AND account_id=$2 LIMIT 1',
        [workspaceId, accountId]);
      return rowCount !== 0;
    },
    async enqueue(workspaceId, command, authorize) {
      if (!relay) throw unavailable();
      const { accountId, leadId, commandId, ...payload } = command;
      return transaction(workspaceId, async tx => {
        const { actorId,fromAddress,mailboxRevision,replyMessageId } = await authorize(tx,command);
        if (mailboxRevision !== undefined && !validRevision(mailboxRevision)) throw invalidMailbox();
        if (payload.inReplyTo && (!mailboxRevision || !isReplyHeader(replyMessageId)) ||
          !payload.inReplyTo && replyMessageId!==undefined) throw invalidMailbox();
        const record = { actorId,fromAddress,...payload,...(mailboxRevision && {mailboxRevision}),...(replyMessageId && {replyMessageId}) };
        const { rows: [prior] } = await tx.query(`SELECT ${coordinates},${envelope} FROM crm.email_outbound_attempts
          WHERE workspace_id=$1 AND command_id=$2`, [workspaceId, commandId]);
        if (prior) {
          if (prior.account_id !== accountId || prior.contact_id !== String(leadId)
            || !isDeepStrictEqual(await decrypt(workspaceId, prior), record)) {
            throw new RequestError(409, 'Este comando já pertence a outro envio.');
          }
          return { message: present(prior, record, true), replayed: true };
        }
        const row = { id: randomUUID(), command_id: commandId, contact_id: leadId, account_id: accountId, mailbox_account_id:mailboxRevision ? accountId : null,reply_context_id:record.inReplyTo??null };
        const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(context(workspaceId, row), record);
        const { rows: [created] } = await tx.query(`INSERT INTO crm.email_outbound_attempts
          (workspace_id,id,command_id,contact_id,account_id,mailbox_account_id,reply_context_id,state,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'queued',$8,$9,$10,$11,$12) RETURNING id,contact_id,account_id,state,started_at`,
        [workspaceId, row.id, commandId, leadId, accountId, row.mailbox_account_id, row.reply_context_id, version, keyId, nonce, tag, ciphertext]);
        return { message: present(created, record, true), replayed: false };
      });
    },

    async dispatch(workspaceId, authorize) {
      if (!relay) return false;
      const pending = await transaction(workspaceId, async tx => {
        const { rows: [row] } = await tx.query(`SELECT ${coordinates},${envelope} FROM crm.email_outbound_attempts
          WHERE workspace_id=$1 AND state='queued' ORDER BY started_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`, [workspaceId]);
        if (!row) return null;
        const record = await openPresentEnvelope(workspaceId, row);
        const allowed = record && await authorize(tx, authorizationInput(row,record));
        const { rowCount } = await tx.query(allowed
          ? `UPDATE crm.email_outbound_attempts SET state='started',
              reserved_at=GREATEST(started_at,pg_catalog.clock_timestamp()) WHERE workspace_id=$1 AND id=$2 AND state='queued'`
          : `UPDATE crm.email_outbound_attempts SET state=$3,
              ended_at=GREATEST(started_at,pg_catalog.clock_timestamp()) WHERE workspace_id=$1 AND id=$2 AND state='queued'`,
        allowed ? [workspaceId, row.id] : [workspaceId, row.id, record ? 'blocked' : 'invalid']);
        return rowCount === 1 ? { id: row.id, accountId:row.account_id, record: allowed ? record : null } : null;
      });
      if (!pending) return false;
      if (!pending.record) return true;
      const { fromAddress, to, subject, text } = pending.record;
      const expectedId = messageId(pending.id);
      let state='uncertain',checked=false,approved=false,denied=false;
      const provisioned=Boolean(pending.record.mailboxRevision);
      const beforeSmtp=async()=>{
        if(!provisioned || checked)return false;
        checked=true;
        approved=await transaction(workspaceId,async tx=>{
          const {rows:[row]}=await tx.query(`SELECT ${coordinates},${envelope} FROM crm.email_outbound_attempts
            WHERE workspace_id=$1 AND id=$2 AND state='started' AND reserved_at>=clock_timestamp()-interval '25 seconds'`,
            [workspaceId,pending.id]);
          if(!row)return false;
          const proof=await decrypt(workspaceId,row);
          return isDeepStrictEqual(proof,pending.record) && await authorize(tx,authorizationInput(row,proof));
        });
        denied=!approved;
        return approved;
      };
      try {
        const result=await relay({workspaceId,accountId:pending.accountId,fromAddress,to,subject,text,messageId:expectedId,
          mailboxRevision:pending.record.mailboxRevision,replyMessageId:pending.record.replyMessageId},beforeSmtp);
        if((!provisioned || approved) && result?.accepted===true && result.messageId===expectedId)state='accepted';
      } catch { /* O SMTP pode aceitar a mensagem antes de perder a confirmação. */ }
      if(denied)state='blocked';
      await transaction(workspaceId, tx => tx.query(`UPDATE crm.email_outbound_attempts
        SET state=$3,ended_at=GREATEST(reserved_at,pg_catalog.clock_timestamp())
        WHERE workspace_id=$1 AND id=$2 AND state='started'`, [workspaceId, pending.id, state]));
      return true;
    },

    async read(tx, workspaceId, { accountId, leadId = null, id = null, search }, canReadLead,
      { exportMaximumBytes, checkAccess } = {}) {
      const exporting = exportMaximumBytes !== undefined;
      if (exporting && (!Number.isSafeInteger(leadId) || leadId < 1 || !Number.isSafeInteger(exportMaximumBytes)
        || exportMaximumBytes < 0 || typeof checkAccess !== 'function' || id || search)) {
        throw new TypeError('Informe o contato e o limite da exportação SMTP.');
      }
      if (id && !uuid.test(id)) return null;
      const byteLimit = exporting ? Math.min(exportMaximumBytes, 8 * 1024 * 1024) : 8 * 1024 * 1024;
      const term = typeof search === 'string' ? search.slice(0, 200).trim().toLowerCase() : '';
      const messages = [];
      let scanned = 0, bytes = 0;
      let cursorDate = null;
      let cursorId = null;
      const access = new Map();
      for (;;) {
        if (exporting) await checkAccess();
        const { rows } = await tx.query(`SELECT ${coordinates},started_at::text AS cursor_date,
            pg_catalog.octet_length(ciphertext) AS envelope_bytes FROM crm.email_outbound_attempts
          WHERE workspace_id=$1 AND account_id=$2 AND ($3::bigint IS NULL OR contact_id=$3)
            AND ($4::uuid IS NULL OR id=$4)
            AND ($5::timestamptz IS NULL OR (started_at,id)<($5,$6::uuid))
            AND (NOT $7::boolean OR state='accepted')
          ORDER BY started_at DESC,id DESC LIMIT 40`, [workspaceId, accountId, leadId, id, cursorDate, cursorId, exporting]);
        for (const row of rows) {
          scanned += 1;
          if (scanned > 400) throw new RequestError(422, 'Escolha um contato para reduzir o histórico consultado.');
          if (!access.has(row.contact_id)) access.set(row.contact_id, await canReadLead(Number(row.contact_id)));
          if (!access.get(row.contact_id)) continue;
          let record;
          if (row.state !== 'invalid') {
            bytes += row.envelope_bytes;
            if (bytes > byteLimit) throw new RequestError(422, 'Escolha um contato para reduzir o histórico consultado.');
            const { rows: [sealed] } = await tx.query(`SELECT ${envelope} FROM crm.email_outbound_attempts
              WHERE workspace_id=$1 AND id=$2`, [workspaceId, row.id]);
            record = await openPresentEnvelope(workspaceId, { ...row, ...sealed });
          }
          if (!record) {
            if (exporting) throw new RequestError(409, 'O envio confirmado não pôde ser autenticado.');
            const opaque = present({ ...row, state: 'invalid' }, unavailableMessage, Boolean(id));
            if (id) return opaque;
            if (!term) messages.push(opaque);
            continue;
          }
          if (term && ![record.to, record.fromAddress, record.subject, record.text].some(value => value.toLowerCase().includes(term))) continue;
          if (id) return present(row, record, true);
          messages.push(present(row, record, exporting));
        }
        if (rows.length < 40) break;
        ({ cursor_date: cursorDate, id: cursorId } = rows.at(-1));
      }
      return id ? null : messages;
    },

    reconcile(workspaceId, { startup = true } = {}) {
      return transaction(workspaceId, tx => tx.query(`UPDATE crm.email_outbound_attempts
        SET state='uncertain',ended_at=GREATEST(COALESCE(reserved_at,started_at),pg_catalog.clock_timestamp())
        WHERE workspace_id=$1 AND state='started'
          AND ($2::boolean OR COALESCE(reserved_at,started_at) < pg_catalog.statement_timestamp() - INTERVAL '2 minutes')`,
      [workspaceId, startup]));
    },

    async prepareRestore(tx, workspaceId, readMailbox, proveReply) {
      let cursor=null;
      for (;;) {
        const {rows}=await tx.query(`SELECT ${coordinates},${envelope} FROM crm.email_outbound_attempts
          WHERE workspace_id=$1 AND mailbox_account_id IS NOT NULL AND ($2::uuid IS NULL OR id>$2)
          ORDER BY id LIMIT 32`,[workspaceId,cursor]);
        for(const row of rows){
          const mailbox=await readMailbox(tx,workspaceId,row.mailbox_account_id);
          const record=await decrypt(workspaceId,row);
          if(!mailbox || mailbox.id!==row.account_id || mailbox.email!==record.fromAddress)throw invalidMailbox();
          if(row.reply_context_id && record.replyMessageId!==await proveReply(tx,workspaceId,row.account_id,
            {id:row.reply_context_id,leadId:row.contact_id,to:record.to}))throw invalidMailbox();
        }
        if(rows.length<32)break;
        cursor=rows.at(-1).id;
      }
      const { rowCount } = await tx.query(`UPDATE crm.email_outbound_attempts
        SET state=CASE WHEN state='queued' THEN 'paused' ELSE 'uncertain' END,
          ended_at=GREATEST(COALESCE(reserved_at,started_at),pg_catalog.clock_timestamp())
        WHERE workspace_id=$1 AND state IN ('queued','started')`, [workspaceId]);
      return rowCount;
    }
  };
}
