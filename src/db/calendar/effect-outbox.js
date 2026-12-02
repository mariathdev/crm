import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const columns = `id,event_id AS "eventId",event_revision::text AS revision,actor_id AS "actorId",calendar_id AS "calendarId",
  event_status AS "eventStatus",attempt_id AS "attemptId",state,created_at AS "createdAt",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const invalid = () => Object.assign(new Error('A intenção de agenda diverge do comprovante.'), { code: 'CALENDAR_EFFECT_INVALID' });
const unavailable = () => new RequestError(409, 'A publicação vinculada está indisponível.');
const context = (workspaceId, row) => ({ workspaceId, purpose: 'calendar-publication-intent',
  recordId: JSON.stringify([row.id,row.eventId,row.revision,row.actorId,row.calendarId,row.eventStatus,row.state,row.createdAt.toISOString(),...(row.attemptId?[row.attemptId]:[])]) });
const envelope = sealed => [sealed.version,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext];

export function checkedCalendarEffectDestination(input) {
  const { connectionId, registrationRevision, resourceId } = input ?? {};
  if (typeof connectionId !== 'string' || !uuid.test(connectionId) || typeof registrationRevision !== 'string' ||
    !uuid.test(registrationRevision) || typeof resourceId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(resourceId) ||
    Object.keys(input).length !== 3) throw invalid();
  return Object.freeze({ connectionId, registrationRevision, resourceId });
}

async function open(encryption, workspaceId, row) {
  return checkedCalendarEffectDestination(await encryption.open(context(workspaceId,row),row));
}

export function createCalendarEffectOutbox(keyProvider) {
  async function enqueue(tx, workspaceId, revision, destination) {
    const target = checkedCalendarEffectDestination(destination);
    const { rows: [{ time }] } = await tx.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS time");
    const row = { id:revision.publicationId, eventId:revision.id, revision:revision.revision, actorId:revision.actorId,
      calendarId:revision.calendarId, eventStatus:revision.status, state:'queued', createdAt:time };
    const sealed = await withBatchRecordEncryption(keyProvider, encryption => encryption.seal(context(workspaceId,row),target));
    await tx.query(`INSERT INTO crm.calendar_effect_outbox
      (workspace_id,id,event_id,event_revision,actor_id,calendar_id,event_status,state,created_at,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [workspaceId,row.id,row.eventId,row.revision,row.actorId,row.calendarId,row.eventStatus,row.state,row.createdAt,...envelope(sealed)]);
  }

  async function requireSameDestination(tx, workspaceId, id, expected) {
    if (!expected) throw unavailable();
    const destination = checkedCalendarEffectDestination(expected);
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_outbox WHERE workspace_id=$1 AND id=$2`, [workspaceId,id]);
    if (!row) throw invalid();
    const target = await withBatchRecordEncryption(keyProvider, encryption => open(encryption,workspaceId,row));
    if (row.state!=='queued' || !isDeepStrictEqual(target,destination)) throw unavailable();
  }

  async function readForDispatch(tx, workspaceId, id, authorize) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_outbox
      WHERE workspace_id=$1 AND id=$2 AND state='queued'`, [workspaceId,id]);
    if (!row) return null;
    const { id:publicationId,eventId,revision,actorId,calendarId,eventStatus } = row;
    const scope = Object.freeze({ id:publicationId,eventId,revision,actorId,calendarId,eventStatus });
    const allowed = await authorize(tx,workspaceId,scope);
    if (!allowed?.event || !allowed.destination) return null;
    const destination = checkedCalendarEffectDestination(allowed.destination);
    const target = await withBatchRecordEncryption(keyProvider, encryption => open(encryption,workspaceId,row));
    return isDeepStrictEqual(target,destination) ? { ...scope, target, event:allowed.event } : null;
  }

  async function readStatus(tx,workspaceId,id) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_outbox
      WHERE workspace_id=$1 AND id=$2`, [workspaceId,id]);
    if (!row) throw invalid();
    await withBatchRecordEncryption(keyProvider,encryption=>open(encryption,workspaceId,row));
    return { state:row.state,attemptId:row.attemptId };
  }

  async function readBlockingPublication(tx,workspaceId,id) {
    const { rows:[prior] }=await tx.query(`SELECT prior.id
      FROM crm.calendar_effect_outbox head
      JOIN crm.calendar_effect_outbox prior ON prior.workspace_id=head.workspace_id AND prior.event_id=head.event_id
        AND prior.event_revision<head.event_revision
      LEFT JOIN crm.calendar_effect_attempts attempt ON attempt.workspace_id=prior.workspace_id
        AND attempt.publication_id=prior.id AND attempt.id=prior.attempt_id
      WHERE head.workspace_id=$1 AND head.id=$2 AND attempt.state IS DISTINCT FROM 'confirmed'
      ORDER BY prior.event_revision LIMIT 1`,[workspaceId,id]);
    return prior?.id;
  }

  async function pinAttempt(tx, workspaceId, id, attemptId) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_outbox
      WHERE workspace_id=$1 AND id=$2 AND state='queued' AND attempt_id IS NULL FOR UPDATE`, [workspaceId,id]);
    if (!row) return false;
    return withBatchRecordEncryption(keyProvider, async encryption => {
      const target = await open(encryption,workspaceId,row);
      const sealed = await encryption.seal(context(workspaceId,{...row,attemptId}),target);
      const change = await tx.query(`UPDATE crm.calendar_effect_outbox SET
        attempt_id=$3,envelope_version=$4,key_id=$5,nonce=$6,tag=$7,ciphertext=$8
        WHERE workspace_id=$1 AND id=$2 AND attempt_id IS NULL AND state='queued'`, [workspaceId,id,attemptId,...envelope(sealed)]);
      return change.rowCount===1;
    });
  }

  async function pauseRestored(tx, workspaceId, verifyRevision) {
    return withBatchRecordEncryption(keyProvider, async encryption => {
      let after = null, paused = 0;
      for (;;) {
        const { rows } = await tx.query(`SELECT ${columns} FROM crm.calendar_effect_outbox
          WHERE workspace_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 32`, [workspaceId,after]);
        for (const row of rows) {
          const target = await open(encryption,workspaceId,row);
          await verifyRevision(tx,workspaceId,row);
          if (row.attemptId) {
            const attempt = await tx.query('SELECT 1 FROM crm.calendar_effect_attempts WHERE workspace_id=$1 AND publication_id=$2 AND id=$3',
              [workspaceId,row.id,row.attemptId]);
            if (attempt.rowCount!==1) throw invalid();
            continue;
          }
          if (row.state === 'paused') continue;
          const sealed = await encryption.seal(context(workspaceId,{...row,state:'paused'}),target);
          const changed = await tx.query(`UPDATE crm.calendar_effect_outbox
            SET state='paused',envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7
            WHERE workspace_id=$1 AND id=$2 AND state='queued'`, [workspaceId,row.id,...envelope(sealed)]);
          if (changed.rowCount !== 1) throw invalid();
          paused++;
        }
        if (rows.length < 32) return paused;
        after = rows.at(-1).id;
      }
    });
  }

  return { enqueue, requireSameDestination, readForDispatch, readStatus, readBlockingPublication, pinAttempt, pauseRestored };
}
