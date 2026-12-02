import { createHash, randomUUID } from 'node:crypto';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const leaseSeconds = 30;
const digestPattern = /^[a-f0-9]{64}$/;
const referencePattern = /^[A-Za-z0-9_.:-]{1,160}$/;
const columns = `id,publication_id AS "publicationId",state,started_at AS "startedAt",ended_at AS "endedAt",
  envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const invalid = () => Object.assign(new Error('A tentativa de agenda diverge do comprovante.'), { code: 'CALENDAR_ATTEMPT_INVALID' });
const coordinates = (workspaceId,row) => ({ workspaceId,purpose:'calendar-publication-attempt',
  recordId:JSON.stringify([row.id,row.publicationId,row.state,row.startedAt.toISOString(),row.endedAt?.toISOString()??null]) });
const values = data => [data.version,data.keyId,data.nonce,data.tag,data.ciphertext];
const fingerprint = request => createHash('sha256').update(JSON.stringify(request)).digest('hex');
const providerReference = value => typeof value==='string'&&referencePattern.test(value);

async function openAttempt(encryption, workspaceId, row) {
  const proof = await encryption.open(coordinates(workspaceId,row),row);
  if (!proof || Object.keys(proof).length!==2 || (proof.digest===null ? row.state!=='cancelled' : !digestPattern.test(proof.digest)) ||
    (row.state==='confirmed' ? !providerReference(proof.reference) : proof.reference!==null)) throw invalid();
  return proof;
}

async function finish(tx, encryption, workspaceId, row, proof, state, reference = null) {
  const { rows: [{ time }] } = await tx.query("SELECT GREATEST(date_trunc('milliseconds',clock_timestamp()),$1::timestamptz) AS time",
    [row.startedAt]);
  const sealed = await encryption.seal(coordinates(workspaceId,{...row,state,endedAt:time}),{ digest:proof.digest,reference });
  const outcome = await tx.query(`UPDATE crm.calendar_effect_attempts SET
    state=$4,ended_at=$5,envelope_version=$6,key_id=$7,nonce=$8,tag=$9,ciphertext=$10
    WHERE workspace_id=$1 AND publication_id=$2 AND id=$3 AND state='started'`,
  [workspaceId,row.publicationId,row.id,state,time,...values(sealed)]);
  return outcome.rowCount===1;
}

function confirmedReference(receipt, request, { workspaceId, attemptId }) {
  if (receipt?.accepted!==true || receipt.publicationId!==request.id || receipt.eventId!==request.eventId ||
    receipt.revision!==request.revision || receipt.connectionId!==request.target.connectionId ||
    receipt.resourceId!==request.target.resourceId || receipt.registrationRevision!==request.target.registrationRevision ||
    receipt.workspaceId!==workspaceId || receipt.attemptId!==attemptId || !providerReference(receipt.providerReference) ||
    (request.previousReference!==null && receipt.providerReference!==request.previousReference)) return null;
  return receipt.providerReference;
}

export function createCalendarEffectDispatch({ pool,keyProvider,outbox,transportTimeoutMs=8000 }) {
  if (!Number.isInteger(transportTimeoutMs) || transportTimeoutMs<1 || transportTimeoutMs>10000) throw new TypeError('Prazo de agenda inv?lido.');
  const transaction = (workspaceId, operation) => withWorkspaceTransaction(pool,workspaceId,operation);

  async function reserve(workspaceId, authorize) {
    return transaction(workspaceId,async tx => {
      const { rows: [candidate] } = await tx.query(`SELECT job.id,job.event_id AS "eventId",job.event_revision::text AS revision
        FROM crm.calendar_effect_outbox job
        WHERE job.workspace_id=$1 AND job.state='queued' AND NOT EXISTS (
          SELECT 1 FROM crm.calendar_effect_attempts attempt WHERE attempt.workspace_id=job.workspace_id AND attempt.publication_id=job.id
        ) AND NOT EXISTS (
          SELECT 1 FROM crm.calendar_effect_outbox prior WHERE prior.workspace_id=job.workspace_id AND prior.event_id=job.event_id
            AND prior.event_revision<job.event_revision AND NOT EXISTS (
              SELECT 1 FROM crm.calendar_effect_attempts attempt
              WHERE attempt.workspace_id=prior.workspace_id AND attempt.publication_id=prior.id AND attempt.state='confirmed'
            )
        ) ORDER BY job.created_at,job.id LIMIT 1`, [workspaceId]);
      if (!candidate) return null;
      return withBatchRecordEncryption(keyProvider,async encryption => {
        const { rows: [previous] } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_attempts
          WHERE workspace_id=$1 AND publication_id=(
            SELECT id FROM crm.calendar_effect_outbox WHERE workspace_id=$1 AND event_id=$2 AND event_revision<$3
            ORDER BY event_revision DESC LIMIT 1
          )`, [workspaceId,candidate.eventId,candidate.revision]);
        if (previous && previous.state!=='confirmed') return null;
        const previousReference = previous ? (await openAttempt(encryption,workspaceId,previous)).reference : null;
        const material = await outbox.readForDispatch(tx,workspaceId,candidate.id,authorize);
        const request = material ? { ...material,previousReference } : null;
        const { rows: [{ time }] } = await tx.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS time");
        const row = { id:randomUUID(),publicationId:candidate.id,state:request?'started':'cancelled',startedAt:time,endedAt:request?null:time };
        const proof = { digest:request?fingerprint(request):null,reference:null };
        const sealed = await encryption.seal(coordinates(workspaceId,row),proof);
        if (!await outbox.pinAttempt(tx,workspaceId,row.publicationId,row.id)) return null;
        const saved = await tx.query(`INSERT INTO crm.calendar_effect_attempts (workspace_id,publication_id,id,state,
          started_at,ended_at,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (workspace_id,publication_id) DO NOTHING`,
        [workspaceId,row.publicationId,row.id,row.state,row.startedAt,row.endedAt,...values(sealed)]);
        return saved.rowCount===1 ? { row,request,proof } : null;
      });
    });
  }

  async function maySend(workspaceId, reservation, authorize) {
    return transaction(workspaceId,async tx => {
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_attempts
        WHERE workspace_id=$1 AND publication_id=$2 AND id=$3 AND state='started'`,
      [workspaceId,reservation.row.publicationId,reservation.row.id]);
      if (!row) return false;
      const proof = await withBatchRecordEncryption(keyProvider,encryption=>openAttempt(encryption,workspaceId,row));
      const request = await outbox.readForDispatch(tx,workspaceId,row.publicationId,authorize);
      if (!request || proof.digest!==reservation.proof.digest ||
        proof.digest!==fingerprint({ ...request,previousReference:reservation.request.previousReference })) return false;
      const { rows: [{ eligible }] } = await tx.query(
        'SELECT clock_timestamp() <= $1::timestamptz+make_interval(secs=>$2) AS eligible',[row.startedAt,leaseSeconds]);
      return eligible;
    });
  }

  async function dispatch(workspaceId, authorize, send) {
    const reserved = await reserve(workspaceId,authorize);
    if (!reserved) return null;
    const { row,request,proof } = reserved;
    if (!request) return { publicationId:row.publicationId,state:'cancelled' };
    const scope=Object.freeze({workspaceId,attemptId:row.id});
    const event=structuredClone(request.event);
    if(event.attendees)event.attendees=Object.freeze(event.attendees.map(person=>Object.freeze(person)));
    const command=Object.freeze({...request,...scope,event:Object.freeze(event)});
    let checked=false, approved=false, denied=false, reference=null, timer;
    const controller=new AbortController();
    const closed=new Promise(resolve=>{
      timer=setTimeout(()=>{ resolve(null); controller.abort(); },transportTimeoutMs);
    });
    const authorizeTransport = async () => {
      if (checked || controller.signal.aborted) return false;
      checked=true;
      const allowed=await maySend(workspaceId,reserved,authorize);
      if (controller.signal.aborted) return false;
      approved=allowed;
      denied=!approved;
      return approved;
    };
    try {
      const reply = await Promise.race([send(command,authorizeTransport,controller.signal),closed]);
      if (approved && !controller.signal.aborted) reference=confirmedReference(reply,request,scope);
    } catch { /* The receiver can complete a publication before losing its reply. */ }
    finally { clearTimeout(timer); }
    const state = reference?'confirmed':denied?'cancelled':'uncertain';
    const changed = await transaction(workspaceId,tx => withBatchRecordEncryption(keyProvider,
      encryption => finish(tx,encryption,workspaceId,row,proof,state,reference)));
    return changed ? { publicationId:row.publicationId,state } : null;
  }

  async function readState(tx,workspaceId,publicationId,attemptId) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_attempts
      WHERE workspace_id=$1 AND publication_id=$2 AND id=$3`,[workspaceId,publicationId,attemptId]);
    if (!row) throw invalid();
    await withBatchRecordEncryption(keyProvider,encryption=>openAttempt(encryption,workspaceId,row));
    return row.state;
  }

  async function reconcile(tx, workspaceId, restored = false) {
    return withBatchRecordEncryption(keyProvider,async encryption => {
      let after=null, reconciled=0;
      for (;;) {
        const { rows } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_attempts
          WHERE workspace_id=$1 AND ($2::uuid IS NULL OR id>$2) AND
            ($3::boolean OR (state='started' AND started_at<clock_timestamp()-make_interval(secs=>$4)))
          ORDER BY id LIMIT 32`,[workspaceId,after,restored,leaseSeconds]);
        for (const row of rows) {
          const proof = await openAttempt(encryption,workspaceId,row);
          if (row.state==='started' && await finish(tx,encryption,workspaceId,row,proof,'uncertain')) reconciled++;
        }
        if (rows.length<32) return reconciled;
        after=rows.at(-1).id;
      }
    });
  }

  return { dispatch,readState,reconcile };
}
