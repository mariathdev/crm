import { RequestError } from '../../http/utils.js';
import { isLegacyActorId } from '../import/memberships.js';
import { postgresRecordId } from '../core/postgres.js';
import { createRecordEncryption, withBatchRecordEncryption } from '../core/record-encryption.js';

const columns = `session.sequence,pg_catalog.to_char(session.opened_day,'YYYY-MM-DD') AS "openedDay",
  pg_catalog.to_char(session.closed_day,'YYYY-MM-DD') AS "closedDay",
  session.opened_key_id AS "openedKeyId",
  session.opened_nonce AS "openedNonce",session.opened_tag AS "openedTag",session.opened_ciphertext AS "openedCiphertext",
  session.closed_key_id AS "closedKeyId",session.closed_nonce AS "closedNonce",session.closed_tag AS "closedTag",
  session.closed_ciphertext AS "closedCiphertext"`;
const joined = `FROM crm.inbox_native_handling_heads head JOIN crm.inbox_native_handling_sessions session
  ON session.workspace_id=head.workspace_id AND session.contact_id=head.contact_id`;
const invalid = () => Object.assign(new Error('O histórico da sessão de atendimento é inválido.'), { code: 'NATIVE_HANDLING_INVALID' });
const scope = (workspaceId, contactId, sequence, phase, day) => ({ workspaceId, purpose:`inbox-native-handling-${phase}`,
  recordId:JSON.stringify([contactId,String(sequence),day]) });

function time(value) {
  const instant = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(instant) || new Date(instant).toISOString() !== value) throw invalid();
  return instant;
}

function opener(record) {
  const { userId, userName, pipelineId, startedAt } = record;
  if (!userId || !isLegacyActorId(userId) || typeof userName !== 'string' || !userName.length || userName.length > 256
    || !userName.isWellFormed() || typeof pipelineId !== 'string' || !pipelineId.length || pipelineId.length > 100
    || !pipelineId.isWellFormed()) throw invalid();
  time(startedAt);
  return { userId, userName, pipelineId, startedAt };
}

export function createInboxNativeHandling(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function open(workspaceId, contactId, row, keys = encryption) {
    const start = opener(await keys.open(scope(workspaceId, contactId, row.sequence, 'start', row.openedDay), {
      version:1, keyId:row.openedKeyId, nonce:row.openedNonce, tag:row.openedTag, ciphertext:row.openedCiphertext
    }));
    if (start.startedAt.slice(0,10) !== row.openedDay) throw invalid();
    if (!row.closedKeyId) return { ...start, endedAt:null };
    const { endedAt } = await keys.open(scope(workspaceId, contactId, row.sequence, 'end', row.closedDay), {
      version:1, keyId:row.closedKeyId, nonce:row.closedNonce, tag:row.closedTag, ciphertext:row.closedCiphertext
    });
    if (time(endedAt) < time(start.startedAt) || endedAt.slice(0,10) !== row.closedDay) throw invalid();
    return { ...start, endedAt };
  }

  async function latest(tx, workspaceId, contactId) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} ${joined}
      WHERE head.workspace_id=$1 AND head.contact_id=$2 AND session.sequence=head.last_session`, [workspaceId,contactId]);
    return row ? { sequence:row.sequence, ...(await open(workspaceId,contactId,row)) } : null;
  }

  async function close(tx, workspaceId, contactId, active, at) {
    const endedAt = new Date(Math.max(time(at),time(active.startedAt))).toISOString();
    const day = endedAt.slice(0,10);
    const sealed = await encryption.seal(scope(workspaceId,contactId,active.sequence,'end',day), { endedAt });
    const updated = await tx.query(`UPDATE crm.inbox_native_handling_sessions SET closed_key_id=$4,
        closed_nonce=$5,closed_tag=$6,closed_ciphertext=$7,closed_day=$8
      WHERE workspace_id=$1 AND contact_id=$2 AND sequence=$3 AND closed_key_id IS NULL`,
    [workspaceId,contactId,active.sequence,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext,day]);
    if (updated.rowCount !== 1) throw invalid();
    return endedAt;
  }

  async function begin(tx, workspaceId, contactId, previous, operator, at) {
    const active = previous && !previous.endedAt;
    if (active && previous.userId === operator.userId && previous.pipelineId === operator.pipelineId) return;
    let after = previous?.endedAt;
    if (active) after = await close(tx,workspaceId,contactId,previous,at);
    const startedAt = new Date(Math.max(time(at),after ? time(after) : 0)).toISOString();
    const sequence = String(BigInt(previous?.sequence ?? 0) + 1n);
    const day = startedAt.slice(0,10);
    const userName = typeof operator.userName === 'string' && operator.userName.trim()
      ? operator.userName.trim().slice(0,256).toWellFormed() : operator.userId;
    const sealed = await encryption.seal(scope(workspaceId,contactId,sequence,'start',day), opener({ ...operator, userName, startedAt }));
    const advanced = await tx.query(`INSERT INTO crm.inbox_native_handling_heads AS head (workspace_id,contact_id,last_session)
        VALUES ($1,$2,$3) ON CONFLICT (workspace_id,contact_id) DO UPDATE SET last_session=EXCLUDED.last_session
        WHERE head.last_session=$3-1`, [workspaceId,contactId,sequence]);
    if (advanced.rowCount !== 1) throw invalid();
    await tx.query(`INSERT INTO crm.inbox_native_handling_sessions
      (workspace_id,contact_id,sequence,opened_key_id,opened_nonce,opened_tag,opened_ciphertext,opened_day) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [workspaceId,contactId,sequence,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext,day]);
  }

  return {
    async start(tx, workspaceId, id, operator, at) {
      const contactId = postgresRecordId(id);
      return begin(tx,workspaceId,contactId,await latest(tx,workspaceId,contactId),operator,at);
    },
    async stop(tx, workspaceId, id, at) {
      const contactId = postgresRecordId(id);
      const previous = await latest(tx,workspaceId,contactId);
      if (previous && !previous.endedAt) await close(tx,workspaceId,contactId,previous,at);
    },
    async transfer(tx, workspaceId, id, pipelineId, at) {
      const contactId = postgresRecordId(id);
      const previous = await latest(tx,workspaceId,contactId);
      if (previous && !previous.endedAt) await begin(tx,workspaceId,contactId,previous,{ ...previous,pipelineId },at);
    },
    async list(tx, workspaceId, id, { after, before }, budget) {
      const contactId = postgresRecordId(id);
      const limit = Math.min(256,budget?.rows ?? 256);
      const { rows } = await tx.query(`SELECT ${columns} ${joined}
        WHERE head.workspace_id=$1 AND head.contact_id=$2 AND session.opened_day<=$4::date
          AND (session.closed_day IS NULL OR session.closed_day>=$5::date) ORDER BY session.sequence LIMIT $3`,
      [workspaceId,contactId,limit+1,before.slice(0,10),after.slice(0,10)]);
      if (rows.length > limit) throw new RequestError(422, 'O histórico de atendimento excede o limite deste relatório.');
      if (budget) {
        const bytes = rows.reduce((total,row) => total + row.openedCiphertext.length + (row.closedCiphertext?.length ?? 0),0);
        if (bytes > budget.bytes) throw new RequestError(422, 'O histórico de atendimento excede o limite deste relatório.');
        budget.bytes -= bytes;
        budget.rows -= rows.length;
      }
      return withBatchRecordEncryption(keyProvider,async keys=>{
        const sessions=[];
        let preceding;
        for(const row of rows){
          const record=await open(workspaceId,contactId,row,keys);
          if(preceding&&(!preceding.endedAt||time(preceding.endedAt)>time(record.startedAt)))throw invalid();
          sessions.push({lead_id:Number(contactId),user_id:record.userId,user_name:record.userName,pipeline_id:record.pipelineId,
            channel_id:'demo',started_at:record.startedAt,ended_at:record.endedAt});
          preceding=record;
        }
        return sessions;
      });
    }
  };
}
