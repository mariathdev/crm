import { isDeepStrictEqual } from 'node:util';
import { verifyCommercialTouchReferences } from './touches.js';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { hasImportedActors, identityBatchId, isLegacyActorId } from '../import/memberships.js';
import { commercialEventCatalog, commercialEventReferences, isCommercialEventOutcome, legacyCommercialPlanSha256,
  readLegacyCommercialEventBatch } from '../legacy/commercial-events.js';
import { legacyPipelinePlanSha256 } from '../legacy/pipelines.js';
import { legacyId, legacyUtcMillis } from '../legacy/snapshot.js';
import { createPipelineCatalogRepository } from '../pipelines/catalog.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'eventos-comerciais';
const transformVersion = 1;
const sha256Pattern = /^[0-9a-f]{64}$/;

function mismatch() {
  return Object.assign(new Error('O destino diverge do lote aceito de eventos comerciais.'), { code: 'IMPORT_COMMERCIAL_EVENTS_MISMATCH' });
}

function position(workspaceId, selection) {
  const { sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchNumber, batchSize = 100 } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || [sourceManifestSha256, catalogPlanSha256, commercialPlanSha256].some(digest => typeof digest !== 'string' || !sha256Pattern.test(digest))) {
    throw new TypeError('Informe a empresa, a raiz e a posição no plano aceito dos eventos.');
  }
  if (legacyPipelinePlanSha256(sourceManifestSha256) !== catalogPlanSha256
    || legacyCommercialPlanSha256(catalogPlanSha256, batchSize) !== commercialPlanSha256) throw mismatch();
  const { batchId } = commercialEventCheckpoint(workspaceId, commercialPlanSha256, batchNumber);
  return { workspaceId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchNumber, batchId,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256) };
}

export function commercialEventCheckpoint(workspaceId, manifestSha256, batchNumber, expectedCount) {
  const batchId = deterministicImportBatchId(['follow-leadz.crm.event-batch', transformVersion, workspaceId, manifestSha256, batchNumber]);
  return { batchId, batchNumber, manifestSha256, domain, transformVersion, expectedCount };
}

function positionFields({ id, leadId, atMs, batchId, identityBatchId, catalogBatchId, sourceManifestSha256, catalogPlanSha256,
  commercialPlanSha256, batchSize, batchPosition, pipelineOrdinal, previousPipelineOrdinal, fromStagePipelineOrdinal,
  fromStageOrdinal, toStageOrdinal, touchId, canonicalTouchId, conversion }) {
  return { id, leadId, atMs, batchId, identityBatchId, catalogBatchId, sourceManifestSha256, catalogPlanSha256,
    commercialPlanSha256, batchSize, batchPosition, pipelineOrdinal, previousPipelineOrdinal, fromStagePipelineOrdinal,
    fromStageOrdinal, toStageOrdinal, touchId, canonicalTouchId, conversion };
}

function envelopeContext(workspaceId, row) {
  return { workspaceId, purpose: 'commercial-event', recordId: JSON.stringify(Object.values(positionFields(row))) };
}

function prepareEvents(events, scope, catalog) {
  if (!Array.isArray(events) || !events.length || events.length > scope.batchSize) throw mismatch();
  const technicalCatalog = commercialEventCatalog(catalog.catalog);
  const seen = new Set();
  let previousTime = -Infinity;
  let previousId = 0n;
  const { batchId, identityBatchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize } = scope;
  return events.map((event, index) => {
    const { id, leadId, at, sourceOccurredAt, pipelineId, fromStage, toStage, userId, userName, channelId, type, outcome,
      touchId, canonicalTouchId, details } = event;
    let time, edges, attributes;
    try {
      if ([id, leadId].some(value => typeof value !== 'string' || legacyId(value) !== value)
        || [touchId, canonicalTouchId].some(value => value !== null && (typeof value !== 'string' || legacyId(value) !== value))) throw mismatch();
      time = legacyUtcMillis(sourceOccurredAt);
      edges = commercialEventReferences(event, technicalCatalog);
      attributes = JSON.parse(details);
    } catch { throw mismatch(); }
    const actor = type === 'assignment' ? attributes.userId ?? null : null;
    const touchExternalId = type === 'attribution' ? attributes.eventId ?? null : null;
    const touchRef = touchId ?? canonicalTouchId;
    const numericId = BigInt(id);
    if (seen.has(id) || time < previousTime || (time === previousTime && numericId <= previousId) || new Date(time).toISOString() !== at
      || !isCommercialEventOutcome(type, outcome) || !isLegacyActorId(userId) || !isLegacyActorId(actor)
      || [userName, channelId].some(value => value !== null && typeof value !== 'string')
      || (touchExternalId !== null && typeof touchExternalId !== 'string') || (touchExternalId === null) !== (touchRef === null)
      || (touchId !== null && canonicalTouchId !== null) || !isDeepStrictEqual(edges, {
        pipelineOrdinal: event.pipelineOrdinal, previousPipelineOrdinal: event.previousPipelineOrdinal,
        fromStageOrdinal: event.fromStageOrdinal, toStageOrdinal: event.toStageOrdinal
      })) throw mismatch();
    seen.add(id);
    previousTime = time;
    previousId = numericId;
    const fromStagePipelineOrdinal = fromStage === null ? null : technicalCatalog.pipelines.get(technicalCatalog.stages.get(fromStage).pipelineId);
    const row = { id, leadId, atMs: String(time), batchId, identityBatchId, catalogBatchId: catalog.batchId, sourceManifestSha256,
      catalogPlanSha256, commercialPlanSha256, batchSize, batchPosition: index + 1, ...edges, fromStagePipelineOrdinal,
      touchId, canonicalTouchId, conversion: type === 'outcome' && outcome === 'won' };
    const data = { id, leadId, at, type, outcome, ...edges, touchId, canonicalTouchId, sourceOccurredAt, pipelineId, fromStage, toStage,
      userId, userName, channelId, details };
    return { row, data, actors: [userId, actor].filter(Boolean), touchRef, touchExternalId };
  });
}

const eventColumns = `event_id::text AS id, contact_id::text AS "leadId", occurred_at_ms::text AS "atMs", batch_id::text AS "batchId",
    identity_batch_id::text AS "identityBatchId", catalog_batch_id::text AS "catalogBatchId",
    pg_catalog.encode(source_manifest_sha256, 'hex') AS "sourceManifestSha256", pg_catalog.encode(catalog_plan_sha256, 'hex') AS "catalogPlanSha256",
    pg_catalog.encode(history_plan_sha256, 'hex') AS "commercialPlanSha256", batch_size AS "batchSize", batch_position AS "batchPosition",
    pipeline_id AS "pipelineOrdinal", previous_pipeline_id AS "previousPipelineOrdinal", from_stage_pipeline_id AS "fromStagePipelineOrdinal",
    from_stage_id AS "fromStageOrdinal", to_stage_id AS "toStageOrdinal", touch_id::text AS "touchId", canonical_touch_id::text AS "canonicalTouchId",
    conversion, envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce, 'hex') AS nonce, pg_catalog.encode(tag, 'hex') AS tag,
    pg_catalog.encode(ciphertext, 'hex') AS ciphertext`;

function readRows(tx, { workspaceId, batchId }) {
  return tx.query(`SELECT ${eventColumns} FROM crm.commercial_events WHERE workspace_id = $1 AND batch_id = $2 ORDER BY batch_position`, [workspaceId, batchId]);
}

async function checkActors(tx, scope, prepared) {
  if (!await hasImportedActors(tx, scope, prepared.flatMap(event => event.actors))) throw mismatch();
}

async function writeEvents(tx, scope, catalog, touches, prepared, sealed) {
  await catalog.assertUnchanged(tx);
  await touches.assertUnchanged(tx);
  await checkActors(tx, scope, prepared);
  const { workspaceId, batchId, identityBatchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize } = scope;
  const { rowCount } = await tx.query(`INSERT INTO crm.commercial_events (workspace_id, event_id, contact_id, occurred_at_ms,
      batch_id, identity_batch_id, catalog_batch_id, source_manifest_sha256, catalog_plan_sha256, history_plan_sha256, batch_size, batch_position,
      pipeline_id, previous_pipeline_id, from_stage_pipeline_id, from_stage_id, to_stage_id, touch_id, canonical_touch_id, conversion,
      envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1, id, "leadId", "atMs", $2, $3, $4, $5, $6, $7, $8, "batchPosition", "pipelineOrdinal", "previousPipelineOrdinal",
      "fromStagePipelineOrdinal", "fromStageOrdinal", "toStageOrdinal", "touchId", "canonicalTouchId", conversion, version, "keyId",
      pg_catalog.decode(nonce, 'hex'), pg_catalog.decode(tag, 'hex'), pg_catalog.decode(ciphertext, 'hex')
    FROM pg_catalog.jsonb_to_recordset($9::jsonb) AS data(id bigint, "leadId" bigint, "atMs" bigint, "batchPosition" integer,
      "pipelineOrdinal" integer, "previousPipelineOrdinal" integer, "fromStagePipelineOrdinal" integer, "fromStageOrdinal" integer,
      "toStageOrdinal" integer, "touchId" bigint, "canonicalTouchId" bigint, conversion boolean, version smallint, "keyId" text,
      nonce text, tag text, ciphertext text)
  `, [workspaceId, batchId, identityBatchId, catalog.batchId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(catalogPlanSha256, 'hex'),
    Buffer.from(commercialPlanSha256, 'hex'), batchSize, JSON.stringify(sealed)]);
  if (!isDeepStrictEqual((await readRows(tx, scope)).rows, sealed)) throw mismatch();
  return rowCount;
}

async function sealEvents(encryption, workspaceId, prepared) {
  const results = [];
  for (const { row, data } of prepared) {
    const context = envelopeContext(workspaceId, row);
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(context, data);
    if (!isDeepStrictEqual(await encryption.open(context, { version, keyId, nonce, tag, ciphertext }), data)) throw mismatch();
    results.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return results;
}

async function openEvents(encryption, workspaceId, rows) {
  const events = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    events.push(await encryption.open(envelopeContext(workspaceId, row), { version, keyId, nonce: Buffer.from(nonce, 'hex'),
      tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') }));
  }
  return events;
}

/** Read the historical events used to reconcile another domain without exposing their private details. */
export async function verifyCommercialEventReferences({ pool, keyProvider }, { workspaceId, sourceManifestSha256, commercialPlanSha256 }, ids) {
  async function find(tx) {
    const { rows } = await tx.query(`SELECT ${eventColumns} FROM crm.commercial_events WHERE workspace_id = $1
      AND source_manifest_sha256 = $2 AND history_plan_sha256 = $3 AND event_id = ANY($4::bigint[]) ORDER BY event_id`,
    [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), Buffer.from(commercialPlanSha256, 'hex'), ids]);
    return rows;
  }
  const rows = await withWorkspaceTransaction(pool, workspaceId, find);
  const decoded = await withBatchRecordEncryption(keyProvider, encryption => openEvents(encryption, workspaceId, rows));
  const events = new Map(rows.map((row, index) => {
    const { id, leadId, pipelineId, pipelineOrdinal, at, sourceOccurredAt, type, outcome } = decoded[index];
    if (row.id !== id || row.leadId !== leadId || row.pipelineOrdinal !== pipelineOrdinal || row.atMs !== String(legacyUtcMillis(sourceOccurredAt))
      || new Date(Number(row.atMs)).toISOString() !== at || !isCommercialEventOutcome(type, outcome)
      || row.conversion !== (type === 'outcome' && outcome === 'won')) throw mismatch();
    return [id, { leadId, pipelineId, pipelineOrdinal, at, conversion: row.conversion }];
  }));
  return { events, async assertUnchanged(tx) {
    if (!isDeepStrictEqual(await find(tx), rows)) throw mismatch();
  } };
}

/** Porta offline para um plano aprovado e uma empresa já autorizada. */
export function createCommercialEventRepository({ pool, keyProvider }) {
  const catalogs = createPipelineCatalogRepository({ pool, keyProvider });

  async function verifyTouches(scope, prepared) {
    const ids = [...new Set(prepared.map(event => event.touchRef).filter(Boolean))];
    const verified = await verifyCommercialTouchReferences({ pool, keyProvider }, scope.workspaceId, scope.sourceManifestSha256, ids);
    for (const { row, data, touchRef, touchExternalId } of prepared) {
      if (!touchRef) continue;
      const touch = verified.touches.get(touchRef);
      if (!touch || touch.leadId !== row.leadId || touch.signals?.event_id !== touchExternalId || (row.touchId && touch.at !== data.at)) {
        throw mismatch();
      }
    }
    return verified;
  }

  async function readVerified(scope, catalog) {
    const { workspaceId, batchId, batchNumber, commercialPlanSha256 } = scope;
    const rows = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      const { rows: found } = await readRows(tx, scope);
      const { rows: [checkpoint] } = await tx.query(`SELECT record_count FROM crm.import_batches
        WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3 AND manifest_sha256 = $4
          AND transform_version = $5 AND batch_number = $6
      `, [workspaceId, batchId, domain, Buffer.from(commercialPlanSha256, 'hex'), transformVersion, batchNumber]);
      if (!found.length || checkpoint?.record_count !== found.length) throw mismatch();
      return found;
    });
    const decoded = await withBatchRecordEncryption(keyProvider, encryption => openEvents(encryption, workspaceId, rows));
    const prepared = prepareEvents(decoded, scope, catalog);
    if (!isDeepStrictEqual(rows.map(positionFields), prepared.map(record => record.row))) throw mismatch();
    const touches = await verifyTouches(scope, prepared);
    await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await catalog.assertUnchanged(tx);
      await touches.assertUnchanged(tx);
      await checkActors(tx, scope, prepared);
    });
    return prepared;
  }

  return {
    async readBatch(workspaceId, selection) {
      const scope = position(workspaceId, selection);
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      return (await readVerified(scope, catalog)).map(record => record.data);
    },
    async applyEventImport(workspaceId, selection, events) {
      const scope = position(workspaceId, selection);
      const source = structuredClone(events);
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      const prepared = prepareEvents(source, scope, catalog);
      const touches = await verifyTouches(scope, prepared);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealEvents(encryption, workspaceId, prepared));
      const { batchNumber, commercialPlanSha256: manifestSha256 } = scope;
      const checkpoint = await applyImportBatch(pool, workspaceId,
        commercialEventCheckpoint(workspaceId, manifestSha256, batchNumber, sealed.length),
        tx => writeEvents(tx, scope, catalog, touches, prepared, sealed));
      if (checkpoint.replayed && !isDeepStrictEqual(await readVerified(scope, catalog), prepared)) throw mismatch();
      return checkpoint;
    }
  };
}

export async function importLegacyCommercialEvents(repository, directory, inventory, selection) {
  const chosen = { ...selection };
  const { events, sourceManifestSha256 } = await readLegacyCommercialEventBatch(directory, inventory, chosen);
  return repository.applyEventImport(chosen.workspaceId, { ...chosen, sourceManifestSha256 }, events);
}
