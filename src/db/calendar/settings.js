import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { identityBatchId, isLegacyActorId, matchesImportedActivity } from '../import/memberships.js';
import { legacyCalendarPlanSha256, readLegacyPrivateCalendarSettingsBatch, readPreparedLegacyCalendarBatch } from '../legacy/calendars.js';
import { legacyUtcMillis } from '../legacy/snapshot.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { openImportRecord, sealImportRecord, withBatchRecordEncryption } from '../core/record-encryption.js';
import { createCalendarDirectory } from './directory.js';

const domain = 'config-agendas';
const version = 1;
const digest = /^[0-9a-f]{64}$/;
const oauthStates = ['account_missing', 'candidate_requires_oauth_verification', 'reconnect_required', 'disconnected', 'requires_review'];
const directoryReplayed = Symbol('calendar directory replayed');

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de configurações de agenda.'), { code: 'IMPORT_CALENDAR_SETTINGS_MISMATCH' });
}

export function calendarSettingsPosition({ workspaceId, sourceManifestSha256, calendarPlanSha256, batchSize = 100, batchNumber } = {}) {
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || [sourceManifestSha256, calendarPlanSha256].some(value => typeof value !== 'string' || !digest.test(value))) {
    throw new TypeError('Informe a empresa, a raiz e a página do plano aceito de agendas.');
  }
  if (legacyCalendarPlanSha256(sourceManifestSha256, batchSize) !== calendarPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.calendar-settings-batch', version, workspaceId, calendarPlanSha256, batchNumber]);
  return { workspaceId, sourceManifestSha256, calendarPlanSha256, batchSize, batchNumber, batchId,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256) };
}

export function calendarSettingsCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.calendarPlanSha256, batchNumber: scope.batchNumber,
    transformVersion: version, expectedCount };
}

function coordinates({ ordinal, batchPosition, ownerUserId, shared, active, provider, syncEnabled, writable, oauthState, syncPaused }) {
  return { ordinal, batchPosition, ownerUserId, shared, active, provider, syncEnabled, writable, oauthState, syncPaused };
}

function context({ workspaceId, sourceManifestSha256, calendarPlanSha256, identityBatchId, batchNumber, batchSize, batchId }, row) {
  return { workspaceId, purpose: 'calendar-settings',
    recordId: JSON.stringify([sourceManifestSha256, calendarPlanSha256, identityBatchId, batchId, batchNumber, batchSize,
      ...Object.values(coordinates(row))]) };
}

function validatedDates(data) {
  try {
    return new Date(legacyUtcMillis(data.sourceCreatedAt)).toISOString() === data.createdAt
      && new Date(legacyUtcMillis(data.sourceUpdatedAt)).toISOString() === data.updatedAt;
  } catch { return false; }
}

function prepareCalendars(calendars, { batchSize, batchNumber }, ordinals) {
  if (!Array.isArray(calendars) || !calendars.length || calendars.length > batchSize) throw mismatch();
  const offset = (batchNumber - 1) * batchSize;
  return calendars.map((data, index) => {
    const ordinal = ordinals ? ordinals[index] : offset + index + 1;
    const batchPosition = ordinal - offset;
    if (data?.ordinal !== ordinal) throw mismatch();
    const { id, ownerUserId, ownerActive, shared, active, provider, syncEnabled, writable, oauth, config } = data;
    const oauthState = oauth ?? null;
    const native = provider === 'google' || provider === 'microsoft';
    if (typeof id !== 'string' || !id || !id.isWellFormed() || id.includes('\0')
      || !ownerUserId || !isLegacyActorId(ownerUserId) || !['local', 'connector', 'google', 'microsoft'].includes(provider)
      || [ownerActive, shared, active, syncEnabled].some(value => typeof value !== 'boolean')
      || (writable !== null && typeof writable !== 'boolean') || (native ? !oauthStates.includes(oauthState) : oauthState !== null)
      || data.configuration !== 'verified' || !config || typeof config !== 'object' || Array.isArray(config) || !validatedDates(data)) {
      throw mismatch();
    }
    return { data, row: { ordinal: String(ordinal), batchPosition, ownerUserId, shared, active, provider, syncEnabled, writable, oauthState, syncPaused: true } };
  });
}

const rootParameters = ({ workspaceId, sourceManifestSha256, calendarPlanSha256, batchSize, identityBatchId }) =>
  [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(calendarPlanSha256, 'hex'), batchSize, identityBatchId];

async function checkAcceptedSource(tx, scope) {
  const { rows: [source] } = await tx.query(`SELECT 1 FROM crm.calendar_import_sources
    WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND calendar_plan_sha256=$3 AND batch_size=$4 AND identity_batch_id=$5`,
  rootParameters(scope));
  if (!source) throw mismatch();
}

const calendarPageFilter = `FROM crm.calendar_settings WHERE workspace_id=$1 AND source_manifest_sha256=$2 AND calendar_plan_sha256=$3
  AND batch_size=$4 AND identity_batch_id=$5 AND batch_id=$6 AND batch_number=$7`;

const pageParameters = scope => [...rootParameters(scope), scope.batchId, scope.batchNumber];

function readRows(tx, scope, ordinals = null) {
  return tx.query(`SELECT calendar_ordinal::text AS ordinal, batch_position AS "batchPosition", owner_user_id AS "ownerUserId",
    shared, original_active AS active, provider, original_sync_enabled AS "syncEnabled", original_writable AS writable, oauth_state AS "oauthState",
    sync_paused AS "syncPaused", envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce,'hex') AS nonce,
    pg_catalog.encode(tag,'hex') AS tag, pg_catalog.encode(ciphertext,'hex') AS ciphertext
    ${calendarPageFilter} AND ($8::bigint[] IS NULL OR calendar_ordinal=ANY($8::bigint[])) ORDER BY batch_position`,
  [...pageParameters(scope), ordinals]);
}

async function checkOwners(tx, scope, entries) {
  if (!await matchesImportedActivity(tx, scope, entries.map(({ data }) => [data.ownerUserId, data.ownerActive]))) throw mismatch();
}

async function writeCalendars(tx, scope, entries, sealed) {
  await checkOwners(tx, scope, entries);
  await tx.query(`INSERT INTO crm.calendar_import_sources (workspace_id, source_manifest_sha256, calendar_plan_sha256, batch_size, identity_batch_id)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (workspace_id, source_manifest_sha256) DO NOTHING`, rootParameters(scope));
  await checkAcceptedSource(tx, scope);
  const { rowCount } = await tx.query(`INSERT INTO crm.calendar_settings (workspace_id, source_manifest_sha256, calendar_plan_sha256,
    batch_size, identity_batch_id, batch_id, batch_number, batch_position, calendar_ordinal, owner_user_id, shared, original_active, provider,
    original_sync_enabled, original_writable, oauth_state, sync_paused, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,$3,$4,$5,$6,$7,"batchPosition",ordinal,"ownerUserId",shared,active,provider,"syncEnabled",writable,"oauthState","syncPaused",
      version,"keyId",pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($8::jsonb) AS row("batchPosition" integer, ordinal bigint, "ownerUserId" text, shared boolean,
      active boolean, provider text, "syncEnabled" boolean, writable boolean, "oauthState" text, "syncPaused" boolean,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text)`,
  [...rootParameters(scope), scope.batchId, scope.batchNumber, JSON.stringify(sealed)]);
  if (!isDeepStrictEqual((await readRows(tx, scope)).rows, sealed)) throw mismatch();
  return rowCount;
}

async function sealCalendars(encryption, scope, entries) {
  const rows = [];
  for (const { row, data } of entries) rows.push({ ...row, ...await sealImportRecord(encryption, context(scope, row), data) });
  return rows;
}

async function openCalendars(encryption, scope, rows) {
  const calendars = [];
  for (const row of rows) calendars.push(await openImportRecord(encryption, context(scope, row), row));
  return calendars;
}

/** Offline persistence and authorized recovery for immutable imported calendar settings. */
export function createCalendarSettingsRepository({ pool, keyProvider }) {
  const directory = createCalendarDirectory(keyProvider);
  async function snapshot(tx, scope, ordinals) {
    const { workspaceId, batchId, calendarPlanSha256, batchNumber } = scope;
    const { rows: [checkpoint] } = await tx.query(`SELECT record_count FROM crm.import_batches
      WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
    [workspaceId, batchId, domain, Buffer.from(calendarPlanSha256, 'hex'), version, batchNumber]);
    const { rows } = await readRows(tx, scope, ordinals);
    let count = rows.length;
    if (ordinals) {
      if (rows.length !== ordinals.length) throw mismatch();
      const { rows: [total] } = await tx.query(`SELECT count(*)::int AS count ${calendarPageFilter}`, pageParameters(scope));
      count = total.count;
    }
    if (!rows.length || checkpoint?.record_count !== count) throw mismatch();
    return rows;
  }

  async function authenticatedPage(scope, ordinals) {
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => snapshot(tx, scope, ordinals));
    const data = await withBatchRecordEncryption(keyProvider, encryption => openCalendars(encryption, scope, rows));
    if (!isDeepStrictEqual(rows.map(coordinates), prepareCalendars(data, scope, ordinals).map(({ row }) => row))) throw mismatch();
    return { rows, data, scope, ordinals };
  }

  async function assertPagesUnchanged(tx, scope, pages) {
    await checkAcceptedSource(tx, scope);
    if (!await matchesImportedActivity(tx, scope, pages.flatMap(page => page.owners))) throw mismatch();
    for (const page of pages) {
      if (!isDeepStrictEqual(await snapshot(tx, page.scope, page.ordinals), page.rows)) throw mismatch();
    }
  }

  async function readVerified(scope) {
    const page = await authenticatedPage(scope);
    const owners = page.data.map(({ ownerUserId, ownerActive }) => [ownerUserId, ownerActive]);
    await withWorkspaceTransaction(pool, scope.workspaceId, tx => assertPagesUnchanged(tx, scope, [{ ...page, owners }]));
    return page.data;
  }

  async function prepareDirectory(scope, calendars, { allowBackfill }) {
    const page = await authenticatedPage(scope);
    if (!isDeepStrictEqual(page.data, calendars)) throw mismatch();
    const owners = page.data.map(({ ownerUserId, ownerActive }) => [ownerUserId, ownerActive]);
    const entries = prepareCalendars(page.data, scope);
    const lookup = tx => Promise.all(entries.map(({ row }) => directory.readInTransaction(tx, scope, row.ordinal)));
    const trustedRows = await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
      await assertPagesUnchanged(tx, scope, [{ ...page, owners }]);
      return lookup(tx);
    });
    const missing = [];
    for (const [index, { row, data }] of entries.entries()) {
      if (trustedRows[index]) await directory.verify(scope, trustedRows[index], data);
      else if (allowBackfill) missing.push(await directory.seal(scope, row, data));
      else throw mismatch();
    }
    return { page: { ...page, owners }, lookup, trustedRows, missing };
  }

  async function backfillDirectory(scope, calendars, initial) {
    let pending = initial;
    // A concurrent transaction can fill some or all of the same projection. Re-open the winning records.
    while (pending.missing.length) {
      const { page, lookup, trustedRows, missing } = pending;
      const applied = await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
        await assertPagesUnchanged(tx, scope, [page]);
        if (!isDeepStrictEqual(await lookup(tx), trustedRows)) throw directoryReplayed;
        for (const envelope of missing) {
          if (!await directory.recordInTransaction(tx, scope, envelope)) throw directoryReplayed;
        }
        return true;
      }).catch(error => {
        if (error !== directoryReplayed) throw error;
        return false;
      });
      if (applied) return;
      pending = await prepareDirectory(scope, calendars, { allowBackfill: true });
      if (pending.missing.length >= missing.length) throw mismatch();
    }
  }

  async function reconcileDirectory(scope, calendars) {
    return backfillDirectory(scope, calendars, await prepareDirectory(scope, calendars, { allowBackfill: true }));
  }

  async function sealDirectory(scope, entries) {
    const envelopes = [];
    for (const { row, data } of entries) envelopes.push(await directory.seal(scope, row, data));
    return envelopes;
  }

  async function importPage(chosen, { sourceManifestSha256, calendars }) {
    const scope = calendarSettingsPosition({ ...chosen, sourceManifestSha256 });
    const entries = prepareCalendars(calendars, scope);
    const candidates = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readRows(tx, scope));
    if (candidates.rowCount) {
      await reconcileDirectory(scope, calendars);
      return applyImportBatch(pool, scope.workspaceId, calendarSettingsCheckpoint(scope, entries.length), () => { throw mismatch(); });
    }
    const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealCalendars(encryption, scope, entries));
    const directoryEnvelopes = await sealDirectory(scope, entries);
    let saved;
    try {
      saved = await applyImportBatch(pool, scope.workspaceId, calendarSettingsCheckpoint(scope, entries.length), async tx => {
        const count = await writeCalendars(tx, scope, entries, sealed);
        for (const envelope of directoryEnvelopes) {
          if (!await directory.recordInTransaction(tx, scope, envelope)) throw mismatch();
        }
        return count;
      });
    } catch (error) {
      if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
      throw error;
    }
    if (saved.replayed) await reconcileDirectory(scope, calendars);
    return saved;
  }

  return {
    async preflightPreparedDirectory(source, selection) {
      const { sourceManifestSha256, calendars } = readPreparedLegacyCalendarBatch(source, selection, 'calendars');
      const scope = calendarSettingsPosition({ ...selection, sourceManifestSha256 });
      await sealDirectory(scope, prepareCalendars(calendars, scope));
    },
    async checkPreparedDirectory(source, selection, { allowBackfill, repair = false }) {
      const { sourceManifestSha256, calendars } = readPreparedLegacyCalendarBatch(source, selection, 'calendars');
      const scope = calendarSettingsPosition({ ...selection, sourceManifestSha256 });
      const prepared = await prepareDirectory(scope, calendars, { allowBackfill });
      if (repair) await backfillDirectory(scope, calendars, prepared);
      return prepared.missing.length > 0;
    },
    async readBatch(selection) {
      const calendars = await readVerified(calendarSettingsPosition(selection));
      return calendars.map(calendar => ({ ...calendar, syncPaused: true }));
    },
    async verifyCalendarReferences(selection, ordinals) {
      const scope = calendarSettingsPosition(selection);
      const requested = new Set(ordinals);
      if (!requested.size || requested.size > 100 || [...requested].some(ordinal => !Number.isSafeInteger(ordinal) || ordinal < 1)) throw mismatch();
      const grouped = new Map();
      for (const ordinal of [...requested].sort((first, second) => first - second)) {
        const batchNumber = Math.ceil(ordinal / scope.batchSize);
        if (!grouped.has(batchNumber)) grouped.set(batchNumber, []);
        grouped.get(batchNumber).push(ordinal);
      }
      const calendars = new Map();
      const pages = [];
      for (const [batchNumber, ids] of grouped) {
        const { data, ...page } = await authenticatedPage(calendarSettingsPosition({ ...scope, batchNumber }), ids);
        for (const { ordinal, id } of data) calendars.set(ordinal, id);
        pages.push({ ...page, owners: data.map(({ ownerUserId, ownerActive }) => [ownerUserId, ownerActive]) });
      }
      return { calendars, assertUnchanged: tx => assertPagesUnchanged(tx, scope, pages) };
    },
    async importBatch(directory, inventory, selection, custody) {
      const chosen = { ...selection };
      return importPage(chosen, await readLegacyPrivateCalendarSettingsBatch(directory, inventory, chosen, custody));
    },
    async importPreparedBatch(source, selection) {
      const chosen = { ...selection };
      return importPage(chosen, readPreparedLegacyCalendarBatch(source, chosen, 'calendars'));
    }
  };
}
