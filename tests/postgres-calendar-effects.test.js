import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createCalendarEffectOutbox } from '../storage/calendar-effect-outbox.js';
import { createOperationCalendarEvents } from '../storage/operation-calendar-events.js';
import { createOperationCalendarRecords } from '../storage/operation-calendar-records.js';
import { withWorkspaceTransaction } from '../storage/postgres.js';
import { createRecordEncryption } from '../storage/record-encryption.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
function writer(pool, audit) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: discard => client.release(discard),
      async query(sql, args) {
        const result = await client.query(sql, args);
        if (sql === 'BEGIN') await client.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
        audit?.(sql, result);
        return result;
      }
    };
  } };
}

test('calendar publication follows the same transaction, destination and restored revision in PostgreSQL', {
  skip: !password && 'Requer o PostgreSQL do verificador Compose.', timeout: 85000
}, async t => {
  const pool = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime',
    password, connectionTimeoutMillis: 5000, statement_timeout: 15000, max: 4 });
  const source = pool('crm_calendar_effect_fixture'), target = pool('crm_calendar_effect_restore');
  t.after(() => Promise.all([source.end(), target.end()]));
  const primary = writer(source), restored = writer(target);
  const master = randomBytes(32), keyId = 'calendar-effects-fixture';
  t.after(() => master.fill(0));
  const key = ({ workspaceId, purpose }) => createHmac('sha256', master).update(JSON.stringify([workspaceId, purpose])).digest();
  const keys = { getActiveKey: scope => ({ id:keyId,key:key(scope) }), getKey: scope => scope.keyId===keyId ? key(scope) : undefined };
  const encryption = createRecordEncryption(keys);
  const outbox = createCalendarEffectOutbox(keys), events = createOperationCalendarEvents(keys, outbox);
  const calendars = createOperationCalendarRecords(keys);
  const workspace = 'default', other = randomUUID();
  const member = { id:'owner', permissions:['calendar.manage','calendar.view'] };
  const destination = { connectionId:randomUUID(), registrationRevision:randomUUID(), resourceId:'CALENDAR_EFFECT_SYNTHETIC_RESOURCE' };

  const inSource = (id, operation) => withWorkspaceTransaction(primary,id,operation);
  await inSource(workspace, async tx => {
    await tx.query("SELECT pg_catalog.set_config('crm.auth_actor',$1,true)", [member.id]);
    const identity = await encryption.seal({workspaceId:'test',purpose:'auth-user',recordId:'owner'}, {synthetic:true});
    await tx.query(`INSERT INTO crm.auth_identity(id,login_digest,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [member.id,randomBytes(32).toString('hex'),identity.version,identity.keyId,identity.nonce,identity.tag,identity.ciphertext]);
  });
  const calendarByWorkspace = new Map();
  for (const id of [workspace,other]) {
    await inSource(id, async tx => {
      const locked = await encryption.seal({workspaceId:id,purpose:'test-workspace',recordId:member.id},{synthetic:true});
      const values = [locked.version,locked.keyId,locked.nonce,locked.tag,locked.ciphertext];
      await tx.query(`INSERT INTO crm.auth_workspace_catalog(id,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6)`, [id,...values]);
      await tx.query(`INSERT INTO crm.auth_workspace_membership(workspace_id,user_id,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7)`, [id,member.id,...values]);
      const calendar = await calendars.mutateInTransaction(tx,id,member,{commandId:randomUUID(),
        input:{name:'CALENDAR_EFFECT_SYNTHETIC_NAME'}}, () => member);
      calendarByWorkspace.set(id,calendar.id);
    });
  }

  const rights = (tx, id, selected) => ({
    lockCalendars: () => {}, lockLeads: () => {}, canReadLead: () => true,
    canEditEvent: calendar => calendar.writable,
    readCalendar: calendarId => calendars.readInTransaction(tx,id,member,calendarId),
    selectPublication: () => selected
  });
  const mutateIn = (db, id, command, selected) => withWorkspaceTransaction(db,id,
    tx => events.mutateInTransaction(tx,id,member,command,rights(tx,id,selected)));
  const mutate = (id, command, selected) => mutateIn(primary,id,command,selected);
  const draft = id => ({ calendarId:calendarByWorkspace.get(id), title:'CALENDAR_EFFECT_SYNTHETIC_EVENT',
    start:'2027-02-01T12:00:00.000Z', end:'2027-02-01T13:00:00.000Z' });
  const commandId = randomUUID();
  const command = { commandId,input:draft(workspace) };
  const candidates = await Promise.all([mutate(workspace,command,destination),mutate(workspace,command,destination)]);
  assert.deepEqual(candidates[0].event,candidates[1].event);
  const event = candidates[0].event;
  assert.equal(Object.hasOwn(event,'publicationId'),false);
  const update = { id:event.id,commandId:randomUUID(),input:{version:event.version,title:'Revisao sintetica'} };
  await assert.rejects(mutate(workspace,update,{...destination,registrationRevision:randomUUID()}), {status:409});
  await assert.rejects(mutate(workspace,update,null), {status:409});
  const modified = (await mutate(workspace,update,destination)).event;
  assert.equal(modified.version,2);
  const cancelled = (await mutate(workspace,{ id:event.id,commandId:randomUUID(),cancel:true,input:{version:2} },destination)).event;
  assert.equal(cancelled.status,'cancelled');
  assert.equal(cancelled.version,3);
  assert.equal((await mutate(workspace,command,destination)).event.version,3);

  const newDraft = {...draft(workspace),start:'2027-02-02T12:00:00.000Z',end:'2027-02-02T13:00:00.000Z'};
  await assert.rejects(mutate(workspace,{commandId:randomUUID(),input:newDraft},{...destination,resourceId:'https://invalid.example.test'}),
    {code:'CALENDAR_EFFECT_INVALID'});
  const interrupted = writer(source,(sql)=>{
    if (sql.includes('INSERT INTO crm.calendar_effect_outbox')) throw new Error('SYNTHETIC_ENQUEUE_INTERRUPTION');
  });
  await assert.rejects(mutateIn(interrupted,workspace,{commandId:randomUUID(),input:newDraft},destination), /SYNTHETIC_ENQUEUE_INTERRUPTION/);
  await mutate(workspace,{commandId:randomUUID(),input:newDraft},null);
  await mutate(other,{commandId,input:draft(other)},destination);
  const proofRows = (db, id) => withWorkspaceTransaction(db,id,async tx => (await tx.query(
    'SELECT event_status,state FROM crm.calendar_effect_outbox ORDER BY event_revision')).rows);
  assert.deepEqual(await proofRows(primary,workspace), ['scheduled','scheduled','cancelled'].map(event_status=>({event_status,state:'queued'})));
  assert.deepEqual(await proofRows(primary,other), [{event_status:'scheduled',state:'queued'}]);
  const crossCompany = await inSource(other,tx=>tx.query('SELECT 1 FROM crm.calendar_effect_outbox WHERE event_id=$1',[event.id]));
  assert.equal(crossCompany.rowCount,0);

  const listener = await target.connect();
  try {
    await listener.query('LISTEN crm_calendar_effect_copy_complete');
    const copied = once(listener,'notification',{signal:AbortSignal.timeout(50000)});
    console.log('PostgreSQL: publicacao de agenda pronta para copia.');
    await copied;
  } finally { listener.release(); }

  const corrupt = writer(target,(sql,result)=>{
    if (sql.includes('SELECT')&&sql.includes('FROM crm.calendar_effect_outbox')&&result.rows[0]) result.rows[0].tag[0]^=1;
  });
  const prepare = (db,id) => withWorkspaceTransaction(db,id,tx => outbox.pauseRestored(tx,id,events.verifyPublicationRevision));
  await assert.rejects(prepare(corrupt,workspace), {code:'RECORD_ENVELOPE_INVALID'});
  assert.ok((await proofRows(restored,workspace)).every(row=>row.state==='queued'));
  const hidden = writer(target,(sql,result)=>{
    if (!sql.includes('r.publication_id AS')) return;
    const published = result.rows.find(row=>row.publicationId);
    if (published) published.publicationId=null;
  });
  const checkRevisions = db => withWorkspaceTransaction(db,workspace,tx => events.verifyRestoredRevisions(tx,workspace));
  await assert.rejects(checkRevisions(hidden), {code:'RECORD_ENVELOPE_INVALID'});
  const missing = writer(target,(sql,result)=>{
    if (!sql.includes('AS "publicationPresent"')) return;
    const published = result.rows.find(row=>row.publicationId);
    if (published) published.publicationPresent=false;
  });
  await assert.rejects(checkRevisions(missing), {code:'CALENDAR_EVENT_REVISION_INVALID'});
  await checkRevisions(restored);
  assert.equal(await prepare(restored,workspace),3);
  assert.equal(await prepare(restored,other),1);
  assert.equal(await prepare(restored,workspace),0);
  assert.deepEqual(await proofRows(restored,workspace), ['scheduled','scheduled','cancelled'].map(event_status=>({event_status,state:'paused'})));
  const record = await withWorkspaceTransaction(restored,workspace,tx => events.readInTransaction(tx,workspace,event.id,rights(tx,workspace,null)));
  assert.equal(record.status,'cancelled');
  await assert.rejects(mutateIn(restored,workspace,
    { id:event.id,commandId:randomUUID(),input:{version:3,title:'Alteracao em copia pausada'} },destination), {status:409});
});
