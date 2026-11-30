import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../server-utils.js';
import { createCalendarDirectory } from './calendar-directory.js';
import { calendarSettingsPosition, createCalendarSettingsRepository } from './calendar-settings.js';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { isLegacyActorId, matchesImportedActivity } from './import-memberships.js';
import { calendarEventLeadIssues, legacyCalendarEventRecovery, legacyCalendarEventsPlanSha256,
  readLegacyPrivateCalendarEventBatch, readPreparedLegacyCalendarBatch } from './legacy-calendars.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { withWorkspaceTransaction } from './postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption, withPinnedImportKey } from './record-encryption.js';

const domain = 'compromissos-agenda';
const version = 1;
const identityPurpose = 'calendar-event-identity';
const statuses = ['scheduled', 'tentative', 'cancelled'];

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de compromissos de agenda.'), { code: 'IMPORT_CALENDAR_EVENTS_MISMATCH' });
}

export function calendarEventsPosition(selection) {
  const scope = calendarSettingsPosition(selection);
  const { eventsPlanSha256 } = selection;
  if (legacyCalendarEventsPlanSha256(scope.calendarPlanSha256) !== eventsPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.calendar-event-batch', version, scope.workspaceId, eventsPlanSha256, scope.batchNumber]);
  return { ...scope, eventsPlanSha256, batchId };
}

export function calendarEventsCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.eventsPlanSha256, batchNumber: scope.batchNumber,
    transformVersion: version, expectedCount };
}

function coordinates({ ordinal, batchPosition, calendarOrdinal, ownerUserId, linkedLeadId, idDigest, requestDigest, externalDigest,
  startMs, endMs, status, syncStatus, source, recovery, syncPaused }) {
  return { ordinal, batchPosition, calendarOrdinal, ownerUserId, linkedLeadId, idDigest, requestDigest, externalDigest,
    startMs, endMs, status, syncStatus, source, recovery, syncPaused };
}

function context({ workspaceId, sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, identityBatchId, batchId, batchNumber, batchSize }, pin, row) {
  return { workspaceId, purpose: 'calendar-event',
    recordId: JSON.stringify([sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, identityBatchId, batchId, batchNumber, batchSize, pin.id,
      ...Object.values(coordinates(row))]) };
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed();
}

function calendarEventDigest(scope, digest, type, ...values) {
  return digest(['follow-leadz.crm.calendar-event-identity', version, scope.workspaceId,
    scope.sourceManifestSha256, type, ...values]);
}

function originKind({ externalId, payload }) {
  if (typeof payload.icsUid === 'string' && externalId === 'ics:' + payload.icsUid) return 'ics';
  return externalId?.trim() && !externalId.includes('\0') ? 'external' : 'local';
}

function interval(data) {
  try {
    const start = legacyUtcMillis(data.sourceStart);
    const end = legacyUtcMillis(data.sourceEnd);
    if (end <= start || end - start > 31 * 86400000
      || new Date(start).toISOString() !== data.start || new Date(end).toISOString() !== data.end
      || new Date(legacyUtcMillis(data.sourceCreatedAt)).toISOString() !== data.createdAt
      || new Date(legacyUtcMillis(data.sourceUpdatedAt)).toISOString() !== data.updatedAt) throw mismatch();
    if (data.leadId !== null && (typeof data.leadId !== 'string' || legacyId(data.leadId) !== data.leadId)) throw mismatch();
    return { startMs: String(start), endMs: String(end) };
  } catch { throw mismatch(); }
}

function prepareEvents(events, scope, references, digest, ordinals) {
  if (!Array.isArray(events) || !events.length || events.length > scope.batchSize) throw mismatch();
  const { batchSize, batchNumber } = scope;
  const identityDigest = (type, ...values) => calendarEventDigest(scope, digest, type, ...values);
  return events.map((data, index) => {
    const offset = (batchNumber - 1) * batchSize;
    const ordinal = ordinals ? ordinals[index] : offset + index + 1;
    const batchPosition = ordinal - offset;
    if (data?.ordinal !== ordinal || batchPosition < 1 || batchPosition > batchSize) throw mismatch();
    const { id, calendarId, calendarOrdinal, ownerUserId, leadId, linkedLeadId, leadIssue, payload, requestId, externalId, status, syncStatus, source } = data;
    const validLead = leadIssue === null ? linkedLeadId === leadId
      : leadId !== null && linkedLeadId === null && calendarEventLeadIssues.includes(leadIssue);
    if (!validLead || !validId(id) || id.includes('\0') || !validId(calendarId) || references.get(calendarOrdinal) !== calendarId
      || !ownerUserId || !isLegacyActorId(ownerUserId) || typeof data.ownerActive !== 'boolean'
      || (requestId !== null && !validId(requestId)) || (externalId !== null && !validId(externalId)) || data.hasRequest !== (requestId !== null)
      || !statuses.includes(status)
      || (syncStatus !== null && !['local', 'synced', 'pending', 'uncertain', 'failed'].includes(syncStatus))
      || !payload || typeof payload !== 'object' || Array.isArray(payload) || (payload.syncStatus ?? null) !== syncStatus
      || (payload.timezone ?? null) !== data.timezone || originKind(data) !== source) throw mismatch();
    const recovery = legacyCalendarEventRecovery(syncStatus, source);
    if (recovery !== data.recovery) throw mismatch();
    const row = { ordinal: String(ordinal), batchPosition, calendarOrdinal: String(calendarOrdinal), ownerUserId, linkedLeadId,
      idDigest: identityDigest('id', id), requestDigest: requestId === null ? null : identityDigest('request', requestId),
      externalDigest: externalId === null ? null : identityDigest('external', calendarOrdinal, externalId),
      ...interval(data), status, syncStatus, source, recovery, syncPaused: true };
    return { row, data };
  });
}

function rootParameters({ workspaceId, sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, batchSize, identityBatchId }) {
  return [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(calendarPlanSha256, 'hex'), Buffer.from(eventsPlanSha256, 'hex'), batchSize, identityBatchId];
}

function pinForScope(pin, { calendarPlanSha256, eventsPlanSha256, batchSize, identityBatchId }) {
  return { ...pin, calendarPlanSha256, eventsPlanSha256, batchSize, identityBatchId };
}

function readPin(tx, scope) {
  return tx.query(`SELECT identity_key_id AS id, pg_catalog.encode(verification_tag,'hex') AS "verificationTag",
    pg_catalog.encode(calendar_plan_sha256,'hex') AS "calendarPlanSha256", pg_catalog.encode(events_plan_sha256,'hex') AS "eventsPlanSha256",
    batch_size AS "batchSize", identity_batch_id::text AS "identityBatchId"
    FROM crm.calendar_event_import_keys WHERE workspace_id=$1 AND source_manifest_sha256=$2`, rootParameters(scope).slice(0, 2))
    .then(({ rows: [pin] }) => pin ?? null);
}

const pageFilter = `FROM crm.calendar_events WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND calendar_plan_sha256=$3
  AND events_plan_sha256=$4 AND batch_size=$5 AND identity_batch_id=$6 AND identity_key_id=$7 AND batch_id=$8 AND batch_number=$9`;
const pageParameters = (scope, pin) => [...rootParameters(scope), pin.id, scope.batchId, scope.batchNumber];

function readRows(tx, scope, pin, ordinals) {
  const filter = ordinals ? 'AND event_ordinal=ANY($10::bigint[])' : '';
  const parameters = pageParameters(scope, pin);
  if (ordinals) parameters.push(ordinals);
  return tx.query(`SELECT event_ordinal::text AS ordinal, batch_position AS "batchPosition", calendar_ordinal::text AS "calendarOrdinal",
    owner_user_id AS "ownerUserId", contact_id::text AS "linkedLeadId", pg_catalog.encode(event_id_digest,'hex') AS "idDigest",
    pg_catalog.encode(request_digest,'hex') AS "requestDigest", pg_catalog.encode(external_digest,'hex') AS "externalDigest",
    start_at_ms::text AS "startMs", end_at_ms::text AS "endMs", original_status AS status, original_sync_status AS "syncStatus",
    origin_kind AS source, recovery, sync_paused AS "syncPaused", envelope_version AS version, key_id AS "keyId",
    pg_catalog.encode(nonce,'hex') AS nonce, pg_catalog.encode(tag,'hex') AS tag, pg_catalog.encode(ciphertext,'hex') AS ciphertext
    ${pageFilter} ${filter} ORDER BY batch_position`, parameters);
}

async function checkParents(tx, scope, references, entries) {
  await references.assertUnchanged(tx);
  if (!await matchesImportedActivity(tx, scope, entries.map(({ data }) => [data.ownerUserId, data.ownerActive]))) throw mismatch();
}

async function writeEvents(tx, scope, pin, references, entries, sealed) {
  await checkParents(tx, scope, references, entries);
  const parameters = [...rootParameters(scope), pin.id];
  await tx.query(`INSERT INTO crm.calendar_event_import_keys (workspace_id, source_manifest_sha256, calendar_plan_sha256, events_plan_sha256,
    batch_size, identity_batch_id, identity_key_id, verification_tag) VALUES ($1,$2,$3,$4,$5,$6,$7,pg_catalog.decode($8,'hex'))
    ON CONFLICT (workspace_id, source_manifest_sha256) DO NOTHING`, [...parameters, pin.verificationTag]);
  if (!isDeepStrictEqual(await readPin(tx, scope), pinForScope(pin, scope))) throw mismatch();
  const { rowCount } = await tx.query(`INSERT INTO crm.calendar_events (workspace_id, source_manifest_sha256, calendar_plan_sha256, events_plan_sha256,
    batch_size, identity_batch_id, identity_key_id, batch_id, batch_number, batch_position, event_ordinal, calendar_ordinal, owner_user_id, contact_id,
    event_id_digest, request_digest, external_digest, start_at_ms, end_at_ms, original_status, original_sync_status, origin_kind, sync_paused,
    envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,"batchPosition",ordinal,"calendarOrdinal","ownerUserId","linkedLeadId",pg_catalog.decode("idDigest",'hex'),
      pg_catalog.decode("requestDigest",'hex'),pg_catalog.decode("externalDigest",'hex'),"startMs","endMs",status,"syncStatus",source,"syncPaused",version,
      "keyId",pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($10::jsonb) AS data("batchPosition" integer, ordinal bigint, "calendarOrdinal" bigint, "ownerUserId" text,
      "linkedLeadId" bigint, "idDigest" text, "requestDigest" text, "externalDigest" text, "startMs" bigint, "endMs" bigint, status text,
      "syncStatus" text, source text, "syncPaused" boolean, version smallint, "keyId" text, nonce text, tag text, ciphertext text)`,
  [...parameters, scope.batchId, scope.batchNumber, JSON.stringify(sealed)]);
  if (!isDeepStrictEqual((await readRows(tx, scope, pin)).rows, sealed)) throw mismatch();
  return rowCount;
}

async function sealEvents(encryption, scope, pin, entries) {
  const sealed = [];
  for (const { row, data } of entries) sealed.push({ ...row, ...await sealImportRecord(encryption, context(scope, pin, row), data) });
  return sealed;
}

async function openEvents(encryption, scope, pin, rows) {
  const events = [];
  for (const row of rows) events.push(await openImportRecord(encryption, context(scope, pin, row), row));
  return events;
}

function readFilters({ id = null, calendarId = null, leadId = null, from, to, status = null }) {
  const start = from ? Date.parse(from) : null;
  const end = to ? Date.parse(to) : null;
  let lead = null;
  if (leadId !== null && leadId !== '') {
    try { lead = legacyId(leadId); }
    catch { throw new RequestError(400, 'Informe um lead válido.'); }
  }
  if ([id, calendarId].some(value => value && (!validId(value) || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)))
    || (start !== null && !Number.isFinite(start)) || (end !== null && !Number.isFinite(end))
    || (start !== null && end !== null && end <= start) || (status && !statuses.includes(status))) {
    throw new RequestError(400, 'Confira os filtros da agenda.');
  }
  return { id, calendarId, lead, start, end, status: status || null };
}

function readableMeetingUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch { /* An archived event can be used without a meeting link. */ }
  return '';
}

function publicEvent(data, calendar, includeIcsUid) {
  const { id, calendarId, ownerUserId, linkedLeadId, start, end, timezone, status, syncStatus, createdAt, updatedAt, payload } = data;
  const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';
  const attendees = Array.isArray(payload.attendees) ? payload.attendees.slice(0, 50).flatMap(attendee =>
    typeof attendee?.email === 'string' ? [{ name: text(attendee.name, 100), email: text(attendee.email, 320) }] : []) : [];
  return { id, calendarId, ownerUserId, leadId: linkedLeadId, start, end, timezone: timezone ?? calendar.timezone,
    status, syncStatus, createdAt, updatedAt, title: text(payload.title, 200) || 'Compromisso arquivado',
    description: text(payload.description, 10000), location: text(payload.location, 500), attendees,
    meetingUrl: readableMeetingUrl(text(payload.meetingUrl, 2048)), archived: true,
    ...(includeIcsUid && typeof payload.icsUid === 'string' && { icsUid:payload.icsUid }) };
}

/** Offline persistence for appointments, with immutable paused synchronization. */
export function createCalendarEventRepository({ pool, keyProvider }) {
  const calendars = createCalendarSettingsRepository({ pool, keyProvider });
  const directory = createCalendarDirectory(keyProvider);
  const referencesFor = (scope, events) => calendars.verifyCalendarReferences(scope, events.map(event => event.calendarOrdinal));

  function withStoredIdentity(scope, stored, allowNew, operation) {
    if (stored ? !isDeepStrictEqual(stored, pinForScope({ id: stored.id, verificationTag: stored.verificationTag }, scope)) : !allowNew) throw mismatch();
    const { workspaceId, sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, identityBatchId } = scope;
    return withPinnedImportKey(keyProvider, { workspaceId, purpose: identityPurpose }, stored,
      ['follow-leadz.crm.calendar-event-key-pin', version, workspaceId, sourceManifestSha256, calendarPlanSha256, eventsPlanSha256, identityBatchId], operation);
  }

  async function withIdentity(scope, allowNew, operation) {
    const stored = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readPin(tx, scope));
    return withStoredIdentity(scope, stored, allowNew, operation);
  }

  async function snapshot(tx, scope, pin, ordinals) {
    const { workspaceId, batchId, eventsPlanSha256, batchNumber } = scope;
    const { rows: [saved] } = await tx.query(`SELECT record_count FROM crm.import_batches
      WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
    [workspaceId, batchId, domain, Buffer.from(eventsPlanSha256, 'hex'), version, batchNumber]);
    const { rows } = await readRows(tx, scope, pin, ordinals);
    let count = rows.length;
    if (ordinals) {
      if (rows.length !== ordinals.length) throw mismatch();
      const { rows: [total] } = await tx.query(`SELECT count(*)::int AS count ${pageFilter}`, pageParameters(scope, pin));
      count = total.count;
    }
    if (!rows.length || saved?.record_count !== count) throw mismatch();
    return rows;
  }

  async function authenticatedPage(scope, { pin, digest }, ordinals) {
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => snapshot(tx, scope, pin, ordinals));
    const events = await withBatchRecordEncryption(keyProvider, encryption => openEvents(encryption, scope, pin, rows));
    const references = await referencesFor(scope, events);
    const entries = prepareEvents(events, scope, references.calendars, digest, ordinals);
    if (!isDeepStrictEqual(rows.map(coordinates), entries.map(({ row }) => row))) throw mismatch();
    return { events, scope, rows, ordinals, references, entries };
  }

  async function assertPagesUnchanged(tx, scope, pin, pages) {
    if (!isDeepStrictEqual(await readPin(tx, scope), pinForScope(pin, scope))) throw mismatch();
    for (const page of pages) {
      await checkParents(tx, page.scope, page.references, page.entries);
      if (!isDeepStrictEqual(await snapshot(tx, page.scope, pin, page.ordinals), page.rows)) throw mismatch();
    }
  }

  async function readVerified(scope, identity) {
    const page = await authenticatedPage(scope, identity);
    await withWorkspaceTransaction(pool, scope.workspaceId, tx => assertPagesUnchanged(tx, scope, identity.pin, [page]));
    const { events } = page;
    return events;
  }

  async function importPage(chosen, { sourceManifestSha256, events }) {
    const scope = calendarEventsPosition({ ...chosen, sourceManifestSha256 });
    const references = await referencesFor(scope, events);
    return withIdentity(scope, true, async identity => {
      const entries = prepareEvents(events, scope, references.calendars, identity.digest);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealEvents(encryption, scope, identity.pin, entries));
      let saved;
      try {
        saved = await applyImportBatch(pool, scope.workspaceId, calendarEventsCheckpoint(scope, entries.length),
          tx => writeEvents(tx, scope, identity.pin, references, entries, sealed));
      } catch (error) {
        if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
        throw error;
      }
      if (saved.replayed && !isDeepStrictEqual(await readVerified(scope, identity), events)) throw mismatch();
      return saved;
    });
  }

  async function archivedScope(tx, workspaceId) {
    const { rows } = await tx.query(`SELECT pg_catalog.encode(source_manifest_sha256,'hex') AS "sourceManifestSha256",
      pg_catalog.encode(calendar_plan_sha256,'hex') AS "calendarPlanSha256",batch_size AS "batchSize"
      FROM crm.calendar_import_sources WHERE workspace_id=$1 LIMIT 2`, [workspaceId]);
    if (rows.length > 1) throw new RequestError(409, 'A origem das agendas precisa ser reconciliada.');
    if (!rows.length) return null;
    const { calendarPlanSha256 } = rows[0];
    return calendarEventsPosition({ workspaceId, ...rows[0], batchNumber: 1,
      eventsPlanSha256: legacyCalendarEventsPlanSha256(calendarPlanSha256) });
  }

  async function readAuthorizedEvents(tx, scope, directoryEntries, filters, canReadLead, requestedOrdinals = null, { includeIcsUid = false, complete = false } = {}) {
    const references = new Map([...directoryEntries].filter(([, calendar]) => !filters.calendarId || calendar.id === filters.calendarId));
    if (!references.size) return new Map();
    const stored = await readPin(tx, scope);
    if (!stored) return new Map();
    return withStoredIdentity(scope, stored, false, async ({ pin, digest }) => {
      const idDigest = filters.id ? Buffer.from(calendarEventDigest(scope, digest, 'id', filters.id), 'hex') : null;
      const { rows } = await tx.query(`SELECT event_ordinal::text AS ordinal,batch_number AS "batchNumber",
        contact_id::text AS "leadId",pg_catalog.octet_length(ciphertext) AS bytes
        FROM crm.calendar_events WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND calendar_plan_sha256=$3
          AND events_plan_sha256=$4 AND batch_size=$5 AND identity_batch_id=$6 AND identity_key_id=$7
          AND calendar_ordinal=ANY($8::bigint[])
          AND ($9::bytea IS NULL OR event_id_digest=$9) AND ($10::bigint IS NULL OR contact_id=$10)
          AND ($11::bigint IS NULL OR end_at_ms>$11) AND ($12::bigint IS NULL OR start_at_ms<$12)
          AND ($13::text IS NULL OR original_status=$13)
          AND ($14::bigint[] IS NULL OR event_ordinal=ANY($14::bigint[]))
        ORDER BY start_at_ms,event_ordinal LIMIT 2001`, [...rootParameters(scope), pin.id, [...references.keys()], idDigest,
        filters.lead, filters.start, filters.end, filters.status, requestedOrdinals]);
      if (rows.length > 2000) throw new RequestError(409, 'Reduza o período para consultar os compromissos arquivados.');
      const pages = new Map(), leadAccess = new Map(), result = new Map();
      let bytes = 0;
      for (const row of rows) {
        if (row.leadId && !leadAccess.has(row.leadId)) leadAccess.set(row.leadId, await canReadLead(row.leadId));
        if (row.leadId && !leadAccess.get(row.leadId)) continue;
        bytes += row.bytes;
        if (bytes > 8 * 1024 * 1024) throw new RequestError(409, 'Reduza o período para consultar os compromissos arquivados.');
        if (!pages.has(row.batchNumber)) pages.set(row.batchNumber, []);
        pages.get(row.batchNumber).push(Number(row.ordinal));
      }
      const calendarIds = new Map([...references].map(([ordinal, calendar]) => [ordinal, calendar.id]));
      await withBatchRecordEncryption(keyProvider, async encryption => {
        for (const [batchNumber, ids] of pages) {
          const page = calendarEventsPosition({ ...scope, batchNumber });
          const ordinals = ids.sort((first, second) => first - second);
          const envelopes = await snapshot(tx, page, pin, ordinals);
          const events = await openEvents(encryption, page, pin, envelopes);
          const entries = prepareEvents(events, page, calendarIds, digest, ordinals);
          if (!isDeepStrictEqual(envelopes.map(coordinates), entries.map(({ row }) => row))
            || !await matchesImportedActivity(tx, page, events.map(({ ownerUserId, ownerActive }) => [ownerUserId, ownerActive]))) throw mismatch();
          for (const data of events) {
            if (data.leadIssue || (data.linkedLeadId && !leadAccess.get(data.linkedLeadId))) continue;
            if (filters.id && data.id !== filters.id) throw mismatch();
            result.set(String(data.ordinal), publicEvent(data, references.get(data.calendarOrdinal), includeIcsUid));
          }
        }
      });
      if (complete && result.size > 1000) throw new RequestError(422, 'Os compromissos arquivados excedem o limite da exportação.');
      return new Map(rows.filter(({ ordinal }) => result.has(ordinal)).slice(0,1000)
        .map(({ ordinal }) => [Number(ordinal), result.get(ordinal)]));
    });
  }

  return {
    async listCalendarsInTransaction(tx, workspaceId, member) {
      const scope = await archivedScope(tx, workspaceId);
      return scope ? [...(await directory.listInTransaction(tx, scope, member)).values()] : [];
    },
    async readArchivedInTransaction(tx, workspaceId, member, input, canReadLead, { includeIcsUid = false, complete = false } = {}) {
      const filters = readFilters(input);
      if (filters.lead && !await canReadLead(filters.lead)) throw new RequestError(404, 'Lead indisponível para este acesso.');
      const scope = await archivedScope(tx, workspaceId);
      if (!scope) return [];
      const events = await readAuthorizedEvents(tx, scope, await directory.listInTransaction(tx, scope, member), filters, canReadLead, null, { includeIcsUid, complete });
      return [...events.values()];
    },
    async visibleArchiveCalendarOrdinals(tx, selection, member) {
      const scope = await archivedScope(tx, selection.workspaceId);
      if (!scope || !isDeepStrictEqual(scope, calendarEventsPosition(selection))) return [];
      return [...(await directory.listInTransaction(tx, scope, member)).keys()];
    },
    async readArchiveReferences(tx, selection, member, { eventId = null, ordinals = null }, canReadLead) {
      const scope = await archivedScope(tx, selection.workspaceId);
      if (!scope || !isDeepStrictEqual(scope, calendarEventsPosition(selection))) return new Map();
      if (!eventId && (!Array.isArray(ordinals) || !ordinals.length || ordinals.length > 800
        || ordinals.some(value => !Number.isSafeInteger(value) || value < 1))) throw mismatch();
      const filters = readFilters({ id: eventId });
      return readAuthorizedEvents(tx, scope, await directory.listInTransaction(tx, scope, member), filters, canReadLead, ordinals);
    },
    /** Authenticate just the appointments cited by the dependent batch. */
    async verifyCalendarEventReferences(selection, ordinals) {
      const scope = calendarEventsPosition(selection);
      const requested = [...new Set(ordinals)].sort((first, second) => first - second);
      if (!requested.length || requested.length > 100 || requested.some(ordinal => !Number.isSafeInteger(ordinal) || ordinal < 1)) throw mismatch();
      return withIdentity(scope, false, async identity => {
        const grouped = new Map();
        for (const ordinal of requested) {
          const batchNumber = Math.ceil(ordinal / scope.batchSize);
          if (!grouped.has(batchNumber)) grouped.set(batchNumber, []);
          grouped.get(batchNumber).push(ordinal);
        }
        const events = new Map();
        const pages = [];
        for (const [batchNumber, ids] of grouped) {
          const page = await authenticatedPage(calendarEventsPosition({ ...scope, batchNumber }), identity, ids);
          for (const { ordinal, id, linkedLeadId } of page.events) events.set(ordinal, { id, linkedLeadId });
          pages.push(page);
        }
        return { events, assertUnchanged: tx => assertPagesUnchanged(tx, scope, identity.pin, pages) };
      });
    },
    async readBatch(selection) {
      const scope = calendarEventsPosition(selection);
      const events = await withIdentity(scope, false, identity => readVerified(scope, identity));
      return events.map(event => ({ ...event, syncPaused: true }));
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection };
      return importPage(chosen, await readLegacyPrivateCalendarEventBatch(directory, inventory, chosen, custody));
    },
    async importPreparedBatch(source, selection) {
      const chosen = { ...selection };
      return importPage(chosen, readPreparedLegacyCalendarBatch(source, chosen, 'events'));
    }
  };
}
