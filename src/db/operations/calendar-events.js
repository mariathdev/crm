import { createHash, randomUUID } from 'node:crypto';
import { parseIcs } from '../../calendar/connectors.js';
import { operationInstant, operationText } from '../../operations/validation.js';
import { RequestError } from '../../http/utils.js';
import { postgresRecordId } from '../core/postgres.js';
import { checkedCalendarEffectDestination } from '../calendar/effect-outbox.js';
import { createRecordEncryption, withBatchRecordEncryption, withPinnedImportKey } from '../core/record-encryption.js';
import { deterministicImportBatchId } from '../import/batches.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const statuses = ['scheduled', 'tentative', 'cancelled'];
const fields = ['calendarId','leadId','title','description','location','attendees','meetingUrl','timezone',
  'start','end','status','recordingRequested','transcriptionRequested','requestId','version'];
const columns = `e.id,e.owner_user_id AS "ownerUserId",r.revision::text,r.command_id AS "commandId",r.actor_user_id AS "actorId",
  r.calendar_id AS "calendarId",r.contact_id::text AS "leadId",r.start_at_ms::text AS "startMs",r.end_at_ms::text AS "endMs",r.status,
  r.ics_identity_key_id AS "icsKeyId",r.publication_id AS "publicationId",r.envelope_version AS version,r.key_id AS "keyId",r.nonce,r.tag,r.ciphertext`;
const joined = `FROM crm.operation_calendar_events e JOIN crm.operation_calendar_event_revisions r
  ON r.workspace_id=e.workspace_id AND r.event_id=e.id`;
const current = `${joined} AND r.revision=e.current_revision`;
const unavailable = () => new RequestError(404, 'Compromisso indisponível para este acesso.');
const conflict = () => Object.assign(new RequestError(409, 'Este horário conflita com outro compromisso da agenda.'),
  { code: 'calendar_conflict' });
const invalid = () => Object.assign(new Error('O compromisso diverge da revisão autenticada.'), { code: 'CALENDAR_EVENT_REVISION_INVALID' });
const archiveLimit = () => new RequestError(409, 'Reduza o período para consultar os compromissos.');

function context(workspaceId, { id, ownerUserId, revision, commandId, actorId, calendarId, leadId, startMs, endMs, status, icsKeyId, publicationId }) {
  return { workspaceId, purpose: 'operation-calendar-event',
    recordId: JSON.stringify([id, ownerUserId, revision, commandId, actorId, calendarId, leadId, startMs, endMs, status,
      ...(icsKeyId ? [{ icsKeyId }] : []), ...(publicationId ? [{ publicationId }] : [])]) };
}

const isIcsUid = text => typeof text === 'string' && text.trim() && text.length <= 300
  && text.isWellFormed() && !/[\x00-\x08\x0b-\x1f\x7f]/.test(text);

function leadKey(value) {
  if (value === undefined || value === null || value === '') return null;
  try {
    const id = postgresRecordId(value);
    if (BigInt(id) > 0n) return id;
  } catch { /* Invalid contact identifiers use the same response. */ }
  throw new RequestError(400, 'Informe um lead válido.');
}

function eventText(value, max, label, fallback = '') {
  const text = operationText(value, max, label, fallback);
  if (!text.isWellFormed()) throw new RequestError(400, `${label}: informe um texto válido.`);
  return text;
}

function meetingUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && url.href.length <= 2048) return url.href;
  } catch { /* All invalid meeting links use the same response. */ }
  throw new RequestError(400, 'Informe um link HTTPS sem credenciais no endereço.');
}

function eventAttendees(values) {
  if (!Array.isArray(values) || values.length > 50) throw new RequestError(400, 'Convide até 50 participantes.');
  const unique = new Map();
  for (const value of values) {
    if (typeof value !== 'string' && (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(field => field !== 'email' && field !== 'name'))) throw new RequestError(400, 'Confira os participantes.');
    const email = eventText(typeof value === 'string' ? value : value.email, 254, 'E-mail').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new RequestError(400, 'Informe e-mails válidos para os participantes.');
    unique.set(email, { name: typeof value === 'string' ? '' : eventText(value.name, 100, 'Participante'), email });
  }
  return [...unique.values()];
}

function eventDraft(input, previous, calendar, cancel) {
  const title = eventText(input.title, 200, 'Título', previous?.title ?? '');
  const timezone = eventText(input.timezone, 100, 'Fuso', previous?.timezone ?? calendar.timezone);
  try { new Intl.DateTimeFormat('pt-BR', { timeZone: timezone }); }
  catch { throw new RequestError(400, 'Informe um fuso horário válido.'); }
  const start = input.start === undefined ? previous?.start : operationInstant(input.start, 'Início');
  const end = input.end === undefined ? previous?.end : operationInstant(input.end, 'Término');
  const startMs = Date.parse(start), endMs = Date.parse(end);
  if (!title || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || endMs-startMs > 31*86400000) {
    throw new RequestError(400, 'Informe o título, início e término do compromisso com duração de até 31 dias.');
  }
  const status = cancel ? 'cancelled' : input.status ?? previous?.status ?? 'scheduled';
  if (!statuses.includes(status)) throw new RequestError(400, 'Informe um status de compromisso válido.');
  const leadId = leadKey(input.leadId === undefined ? previous?.leadId : input.leadId);
  return { row: { calendarId: calendar.id, leadId, startMs: String(startMs), endMs: String(endMs), status }, data: {
    title, timezone, description: eventText(input.description, 10000, 'Descrição', previous?.description ?? ''),
    location: eventText(input.location, 500, 'Local', previous?.location ?? ''),
    attendees: eventAttendees(input.attendees ?? previous?.attendees ?? []),
    meetingUrl: meetingUrl(eventText(input.meetingUrl, 2048, 'Link', previous?.meetingUrl ?? '')),
    recordingRequested: input.recordingRequested ?? previous?.recordingRequested ?? false,
    transcriptionRequested: input.transcriptionRequested ?? previous?.transcriptionRequested ?? true
  } };
}

function publicEvent(row, { fingerprint: _fingerprint, icsSource, ...data }, includeIcsUid = false) {
  const version = Number(row.revision), lead = Number(row.leadId);
  const leadId = row.leadId === null ? null : Number.isSafeInteger(lead) ? lead : row.leadId;
  return { ...data, ...(includeIcsUid && icsSource && { icsUid:icsSource.uid }),
    id: row.id, ownerUserId: row.ownerUserId, calendarId: row.calendarId, leadId, status: row.status,
    start: new Date(Number(row.startMs)).toISOString(), end: new Date(Number(row.endMs)).toISOString(),
    syncStatus: 'local', version: Number.isSafeInteger(version) ? version : row.revision };
}

function validateCommand({ id, input, commandId, cancel }) {
  if (id && !uuid.test(id)) throw unavailable();
  if (typeof commandId !== 'string' || !uuid.test(commandId)) throw new RequestError(400, 'Informe uma chave da operação de agenda válida.');
  if (!input || Object.keys(input).some(key => !fields.includes(key) || (cancel && key !== 'version'))
    || ['recordingRequested','transcriptionRequested'].some(key => Object.hasOwn(input,key) && typeof input[key] !== 'boolean')
    || (input.requestId !== undefined && input.requestId !== commandId)) throw new RequestError(400, 'Confira os campos do compromisso.');
  if (id && !(Number.isSafeInteger(input.version) && input.version > 0
    || typeof input.version === 'string' && /^[1-9][0-9]{0,18}$/.test(input.version))) {
    throw new RequestError(400, 'Informe a versão atual do compromisso.');
  }
}

export function createOperationCalendarEvents(keyProvider, publication) {
  const encryption = createRecordEncryption(keyProvider);
  const open = async (workspaceId,row,records=encryption) => {
    const data = await records.open(context(workspaceId,row),row);
    const source = data?.icsSource;
    if (!data || Boolean(row.icsKeyId) !== Boolean(source)
      || (source && (!isIcsUid(source.uid) || !/^[a-f0-9]{64}$/.test(source.digest) || source.keyId !== row.icsKeyId))) throw invalid();
    return data;
  };
  const read = async (tx,workspaceId,id) => (await tx.query(`SELECT ${columns} ${current}
    WHERE e.workspace_id=$1 AND e.id=$2`, [workspaceId,id])).rows[0];
  const decode = async (workspaceId,row,includeIcsUid) => publicEvent(row,await open(workspaceId,row),includeIcsUid);

  async function readPublication(tx,workspaceId,proof) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} ${joined}
      WHERE e.workspace_id=$1 AND e.id=$2 AND r.revision=$3`, [workspaceId,proof.eventId,proof.revision]);
    if (!row || row.publicationId!==proof.id || row.calendarId!==proof.calendarId ||
      row.actorId!==proof.actorId || row.status!==proof.eventStatus) throw invalid();
    return row;
  }

  async function authorize(row, rights, edit = false) {
    if (!row || (row.leadId && !await rights.canReadLead(row.leadId))) return null;
    const calendar = await rights.readCalendar(row.calendarId);
    return calendar && (!edit || rights.canEditEvent(calendar,row)) ? calendar : null;
  }

  async function replay(tx,workspaceId,member,command,rights,fingerprint) {
    const { rows: [saved] } = await tx.query(`SELECT ${columns} ${joined}
      WHERE e.workspace_id=$1 AND r.command_id=$2`, [workspaceId,command.commandId]);
    if (!saved) return null;
    const conflictCommand = () => new RequestError(409, 'A chave já pertence a outra operação de compromisso.');
    if (saved.actorId !== member.id || (command.id && saved.id !== command.id)) throw conflictCommand();
    const row = await read(tx,workspaceId,saved.id);
    if (!await authorize(row,rights,true) || !await authorize(saved,rights,true)) throw unavailable();
    if ((await open(workspaceId,saved)).fingerprint !== fingerprint) throw conflictCommand();
    return { ...await decode(workspaceId,row), writable: true };
  }

  async function hasOverlap(tx,workspaceId,row) {
    if (row.status === 'cancelled') return false;
    const { rows: [result] } = await tx.query(`SELECT EXISTS (SELECT 1 ${current} WHERE e.workspace_id=$1
      AND r.calendar_id=$2 AND r.start_at_ms<$3 AND r.end_at_ms>$4 AND e.id<>$5 AND r.status<>'cancelled') AS conflict`,
    [workspaceId,row.calendarId,row.endMs,row.startMs,row.id]);
    return result.conflict;
  }

  const repository = {
    async verifyRestoredRevisions(tx, workspaceId) {
      return withBatchRecordEncryption(keyProvider, async records => {
        let afterId=null, afterRevision=null;
        for (;;) {
          const { rows } = await tx.query(`SELECT ${columns}, (r.publication_id IS NULL OR EXISTS (
            SELECT 1 FROM crm.calendar_effect_outbox p WHERE p.workspace_id=r.workspace_id AND p.id=r.publication_id
              AND p.event_id=r.event_id AND p.event_revision=r.revision AND p.actor_id=r.actor_user_id
              AND p.calendar_id=r.calendar_id AND p.event_status=r.status)) AS "publicationPresent" ${joined}
            WHERE e.workspace_id=$1 AND ($2::uuid IS NULL OR (e.id,r.revision)>($2::uuid,$3::bigint))
            ORDER BY e.id,r.revision LIMIT 64`, [workspaceId,afterId,afterRevision]);
          for (const row of rows) {
            if (!row.publicationPresent) throw invalid();
            await open(workspaceId,row,records);
          }
          if (rows.length<64) return;
          afterId=rows.at(-1).id;
          afterRevision=rows.at(-1).revision;
        }
      });
    },
    async verifyPublicationRevision(tx,workspaceId,proof) {
      await open(workspaceId,await readPublication(tx,workspaceId,proof));
    },
    async readPublicationForDispatch(tx,workspaceId,proof,rights) {
      const row = await readPublication(tx,workspaceId,proof);
      const currentRow = await read(tx,workspaceId,proof.eventId);
      const calendar = await authorize(currentRow,rights,true);
      if (!calendar || (!calendar.active && proof.eventStatus!=='cancelled') || !await authorize(row,rights,true)) return null;
      return decode(workspaceId,row);
    },
    async availabilityInTransaction(tx,workspaceId,calendarId,{ start,end,excludeId = null },rights) {
      if (!uuid.test(calendarId)||!await rights.readCalendar(calendarId)) throw unavailable();
      if (excludeId!==null&&(typeof excludeId!=='string'||!uuid.test(excludeId))) throw new RequestError(400,'Informe um compromisso válido.');
      if (excludeId!==null) {
        const excluded = await read(tx,workspaceId,excludeId);
        if (excluded?.calendarId!==calendarId||!await authorize(excluded,rights,true)) throw unavailable();
      }
      const from=Date.parse(operationInstant(start,'Início')),to=Date.parse(operationInstant(end,'Término'));
      if (to<=from||to-from>31*86400000) throw new RequestError(400,'Confira o intervalo de disponibilidade.');
      const { rows }=await tx.query(`SELECT e.id,r.contact_id::text AS "leadId",
        r.start_at_ms::text AS "startMs",r.end_at_ms::text AS "endMs" ${current}
        WHERE e.workspace_id=$1 AND r.calendar_id=$2 AND r.start_at_ms<$3 AND r.end_at_ms>$4
          AND ($5::uuid IS NULL OR e.id<>$5) AND r.status<>'cancelled'
        ORDER BY r.start_at_ms,e.id LIMIT 501`,[workspaceId,calendarId,to,from,excludeId]);
      if(rows.length>500)throw archiveLimit();
      const conflicts=[];
      for(const row of rows) {
        const range={ start:new Date(Number(row.startMs)).toISOString(),end:new Date(Number(row.endMs)).toISOString(),title:'Ocupado' };
        const visible=!row.leadId||await rights.canReadLead(row.leadId);
        conflicts.push(visible?{ ...range,id:row.id }:range);
      }
      return { available:conflicts.length===0,conflicts };
    },
    async readInTransaction(tx,workspaceId,id,rights,{ includeIcsUid = false,readPublicationState } = {}) {
      if (!uuid.test(id)) return null;
      const row = await read(tx,workspaceId,id);
      const calendar = await authorize(row,rights);
      if (!calendar) return null;
      const event = await decode(workspaceId,row,includeIcsUid);
      const publication = row.publicationId && readPublicationState && { state:await readPublicationState(tx,row.publicationId) };
      return { ...event, writable:rights.canEditEvent(calendar,row), ...(publication && { publication }) };
    },
    async listInTransaction(tx,workspaceId,{ calendarId, leadId, from, to, status },rights,{ includeIcsUid = false, complete = false } = {}) {
      const lead = leadKey(leadId);
      if (lead && !await rights.canReadLead(lead)) throw unavailable();
      const start = from ? Date.parse(from) : null,end = to ? Date.parse(to) : null;
      if ((start !== null && !Number.isFinite(start)) || (end !== null && !Number.isFinite(end))
        || (start !== null && end !== null && end<=start) || (status && !statuses.includes(status))) {
        throw new RequestError(400,'Confira os filtros da agenda.');
      }
      const calendars = new Map((await rights.listCalendars()).filter(calendar=>!calendarId||calendarId===calendar.id)
        .map(calendar=>[calendar.id,calendar]));
      const calendarIds = [...calendars.keys()];
      if (!calendarIds.length) return [];
      const { rows } = await tx.query(`SELECT e.id,r.revision::text,r.contact_id::text AS "leadId",
        pg_catalog.octet_length(r.ciphertext) AS bytes ${current}
        WHERE e.workspace_id=$1 AND r.calendar_id=ANY($2::uuid[])
          AND ($3::bigint IS NULL OR r.contact_id=$3) AND ($4::bigint IS NULL OR r.end_at_ms>$4)
          AND ($5::bigint IS NULL OR r.start_at_ms<$5) AND ($6::text IS NULL OR r.status=$6)
        ORDER BY r.start_at_ms,e.id LIMIT 2001`,[workspaceId,calendarIds,lead,start,end,status||null]);
      if (rows.length>2000) throw archiveLimit();
      const authorized = [], seen = new Map();
      let bytes = 0;
      for (const row of rows) {
        if (row.leadId && !seen.has(row.leadId)) seen.set(row.leadId,await rights.canReadLead(row.leadId));
        if (row.leadId && !seen.get(row.leadId)) continue;
        bytes += row.bytes;
        if (bytes>8*1024*1024) throw archiveLimit();
        authorized.push(row);
        if (complete && authorized.length>1000) throw archiveLimit();
        if (!complete && authorized.length===1000) break;
      }
      if (!authorized.length) return [];
      const { rows: records } = await tx.query(`SELECT ${columns} ${current}
        JOIN ROWS FROM (pg_catalog.unnest($2::uuid[]),pg_catalog.unnest($3::bigint[])) AS selection(id,revision)
          ON selection.id=e.id AND selection.revision=r.revision
        WHERE e.workspace_id=$1 ORDER BY r.start_at_ms,e.id`,[workspaceId,authorized.map(row=>row.id),authorized.map(row=>row.revision)]);
      if (records.length!==authorized.length) throw new RequestError(409,'A agenda mudou durante a consulta. Atualize o painel.');
      const events = [];
      for (const row of records) events.push({ ...await decode(workspaceId,row,includeIcsUid), writable: rights.canEditEvent(calendars.get(row.calendarId),row) });
      return events;
    },
    async mutateInTransaction(tx,workspaceId,member,command,rights,imported) {
      const { id=null,input,commandId,cancel=false } = command;
      validateCommand({id,input,commandId,cancel});
      const fingerprint = createHash('sha256').update(JSON.stringify([id,member.id,cancel,
        fields.map(field=>[field,Object.hasOwn(input,field),input[field]??null]), ...(imported ? [imported] : [])])).digest('hex');
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-event-command',workspaceId,commandId])]);
      const repeated = await replay(tx,workspaceId,member,command,rights,fingerprint);
      if (repeated) return { event: repeated, visibilityChanged: false };
      if (id) await tx.query('SELECT 1 FROM crm.operation_calendar_events WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[workspaceId,id]);
      const previous = id ? await read(tx,workspaceId,id) : null;
      if (id && !previous) throw unavailable();
      const calendarId = previous?.calendarId ?? input.calendarId;
      if (typeof calendarId!=='string'||!uuid.test(calendarId)) throw new RequestError(400,'Escolha uma agenda local.');
      await rights.lockCalendars([calendarId]);
      const leadId = leadKey(input.leadId === undefined ? previous?.leadId : input.leadId);
      await rights.lockLeads([leadId,previous?.leadId].filter(Boolean));
      if (previous && !await authorize(previous,rights,true)) throw unavailable();
      if (previous && String(input.version)!==previous.revision) throw new RequestError(409,'O compromisso foi alterado. Atualize a lista.');
      if (previous && input.calendarId!==undefined && input.calendarId!==calendarId) {
        throw new RequestError(400,'O compromisso deve permanecer na agenda original.');
      }
      const calendar = await rights.readCalendar(calendarId);
      if (!calendar?.writable) throw unavailable();
      const cancelling = Boolean(previous) && (cancel ||
        input.status==='cancelled' && Object.keys(input).every(key=>key==='status'||key==='version'));
      if (!calendar.active && !cancelling) throw new RequestError(409,'Esta agenda está inativa.');
      const previousData = previous && await open(workspaceId,previous);
      const old = previousData && publicEvent(previous,previousData);
      const icsSource = imported?.source ?? previousData?.icsSource;
      const draft = eventDraft(input,old,calendar,cancel);
      const revision = BigInt(previous?.revision??0)+1n;
      if (revision>9223372036854775807n) throw new RequestError(409,'O compromisso atingiu o limite de revisões.');
      const row = { id:id??imported?.eventId??randomUUID(),ownerUserId:previous?.ownerUserId??member.id,
        revision:String(revision),commandId,actorId:member.id,...draft.row,icsKeyId:icsSource?.keyId??null };
      if (row.leadId && !await rights.canReadLead(row.leadId)) throw unavailable();
      if (await hasOverlap(tx,workspaceId,row)) throw conflict();
      const mayPublish = previous ? Boolean(previous.publicationId) : row.status!=='cancelled';
      const selected = mayPublish
        ? await rights.selectPublication?.(Object.freeze({ id:row.id,calendarId:row.calendarId,actorId:row.actorId,status:row.status })) : null;
      const destination = selected ? checkedCalendarEffectDestination(selected) : null;
      if (previous?.publicationId) await publication.requireSameDestination(tx, workspaceId, previous.publicationId, destination);
      if (destination) row.publicationId=commandId;
      const timestamp = new Date().toISOString();
      const sealed = await encryption.seal(context(workspaceId,row),{ ...draft.data,fingerprint,
        createdAt:old?.createdAt??timestamp,updatedAt:timestamp,...(icsSource&&{icsSource}) });
      if (!previous) await tx.query(`INSERT INTO crm.operation_calendar_events(workspace_id,id,owner_user_id,current_revision)
        VALUES ($1,$2,$3,$4)`,[workspaceId,row.id,row.ownerUserId,row.revision]);
      await tx.query(`INSERT INTO crm.operation_calendar_event_revisions
        (workspace_id,event_id,revision,command_id,actor_user_id,calendar_id,contact_id,start_at_ms,end_at_ms,status,envelope_version,key_id,nonce,tag,ciphertext,ics_identity_key_id,publication_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [workspaceId,row.id,row.revision,row.commandId,row.actorId,row.calendarId,row.leadId,row.startMs,row.endMs,row.status,
        sealed.version,sealed.keyId,sealed.nonce,sealed.tag,sealed.ciphertext,row.icsKeyId,row.publicationId??null]);
      if (destination) await publication.enqueue(tx, workspaceId, row, destination);
      if (previous && (await tx.query(`UPDATE crm.operation_calendar_events SET current_revision=$3
        WHERE workspace_id=$1 AND id=$2 AND current_revision=$4`,[workspaceId,row.id,row.revision,previous.revision])).rowCount!==1) throw invalid();
      const event = { ...await decode(workspaceId,await read(tx,workspaceId,row.id)), writable: true };
      const visibilityChanged = Boolean(previous && row.leadId!==previous.leadId);
      return { event, visibilityChanged };
    },
    async importIcsInTransaction(tx,workspaceId,member,calendarId,content,rights) {
      if (!uuid.test(calendarId)) throw unavailable();
      await rights.lockCalendars([calendarId]);
      const calendar = await rights.readCalendar(calendarId);
      if (!calendar?.writable) throw unavailable();
      if (!calendar.active) throw new RequestError(409,'Esta agenda está inativa.');
      const parsed = parseIcs(content,{timezone:calendar.timezone,strict:true});
      if (parsed.errors.length || !parsed.events.length || parsed.events.length>100) {
        throw new RequestError(422,parsed.errors[0]||'Use um arquivo com um a 100 compromissos.');
      }
      const uids = parsed.events.map(event=>event.icsUid);
      if (!uids.every(isIcsUid)||new Set(uids).size!==uids.length) throw new RequestError(422,'Confira os identificadores únicos dos compromissos.');
      const { rows:[stored] } = await tx.query(`SELECT key_id AS id,pg_catalog.encode(verification_tag,'hex') AS "verificationTag"
        FROM crm.operation_calendar_ics_keys WHERE workspace_id=$1 AND calendar_id=$2`, [workspaceId,calendarId]);
      return withPinnedImportKey(keyProvider,{workspaceId,purpose:'operation-calendar-ics-index'},stored,
        ['operation-calendar-ics-index',workspaceId,calendarId],async ({pin,digest})=>{
          if (!stored) await tx.query(`INSERT INTO crm.operation_calendar_ics_keys (workspace_id,calendar_id,key_id,verification_tag)
            VALUES ($1,$2,$3,pg_catalog.decode($4,'hex'))`, [workspaceId,calendarId,pin.id,pin.verificationTag]);
          const events=[];
          let imported=0;
          for (const {icsUid:uid,...entry} of parsed.events) {
            const eventId=deterministicImportBatchId(['operation-calendar-ics-event',workspaceId,calendarId,digest([uid])]);
            const source={uid,keyId:pin.id,digest:digest([uid,entry])};
            const previous=await read(tx,workspaceId,eventId);
            if (previous) {
              if (!await authorize(previous,rights,true)) throw unavailable();
              const data=await open(workspaceId,previous);
              if (previous.calendarId!==calendarId || data.icsSource?.uid!==uid || previous.icsKeyId!==pin.id) throw invalid();
              if (data.icsSource.digest===source.digest) {
                events.push({...publicEvent(previous,data),writable:true});
                continue;
              }
            }
            const input={calendarId,description:'',location:'',meetingUrl:'',status:'scheduled',...entry,
              ...(previous&&{version:previous.revision})};
            const commandId=deterministicImportBatchId(['operation-calendar-ics-command',workspaceId,member.id,
              eventId,previous?.revision??'0',source.digest]);
            const result=await repository.mutateInTransaction(tx,workspaceId,member,
              {id:previous?eventId:null,input,commandId},rights,{eventId,source});
            events.push(result.event);
            imported++;
          }
          return {events,imported,unchanged:events.length-imported};
        });
    }
  };
  return repository;
}
