import { isDeepStrictEqual } from 'node:util';
import { adConversionConfigPosition, createAdConversionConfigRepository } from './config.js';
import { verifyCommercialEventReferences } from '../commercial/events.js';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { legacyAdSalesPlanSha256, readLegacyAdSaleBatch } from '../legacy/ad-conversions.js';
import { legacyId, legacyUtcMillis } from '../legacy/snapshot.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'vendas-conversoes';
const transformVersion = 1;
const maxInt = 2_147_483_647;

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de vendas de conversões.'), { code: 'IMPORT_AD_SALES_MISMATCH' });
}

export function adSalePosition(workspaceId, selection) {
  const config = adConversionConfigPosition(workspaceId, selection);
  const { salesPlanSha256, batchNumber, batchSize = 100 } = selection;
  if (!Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > maxInt || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new TypeError('Informe a posição da página de vendas de conversões.');
  }
  if (legacyAdSalesPlanSha256(config.adPlanSha256, batchSize) !== salesPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.ad-sale-batch', transformVersion, workspaceId, salesPlanSha256, batchNumber]);
  return { ...config, configBatchId: config.batchId, salesPlanSha256, batchNumber, batchSize, batchId };
}

export function adSaleCheckpoint({ batchId, batchNumber, salesPlanSha256 }, expectedCount) {
  return { batchId, batchNumber, domain, transformVersion, manifestSha256: salesPlanSha256, expectedCount };
}

function textId(value) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed() && !value.includes('\0');
}

function snapshotMatches(snapshot, { leadId, pipelineId, at }) {
  try {
    return legacyId(snapshot.leadId) === leadId && snapshot.pipelineId === pipelineId
      && new Date(legacyUtcMillis(snapshot.occurredAt)).toISOString() === at
      && typeof snapshot.eventId === 'string' && /^[A-Za-z0-9_.:-]{1,180}$/.test(snapshot.eventId);
  } catch { return false; }
}

function coordinates({ ordinal, batchPosition, requiresReview, eventId, eventLeadId, eventPipelineOrdinal, eventAtMs }) {
  return { ordinal, batchPosition, requiresReview, eventId, eventLeadId, eventPipelineOrdinal, eventAtMs };
}

function context(scope, row) {
  const { workspaceId, batchId, configBatchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256,
    adPlanSha256, salesPlanSha256, batchSize, batchNumber } = scope;
  return { workspaceId, purpose: 'ad-conversion-sale', recordId: JSON.stringify([batchId, configBatchId, sourceManifestSha256,
    catalogPlanSha256, commercialPlanSha256, adPlanSha256, salesPlanSha256, batchSize, batchNumber, ...Object.values(coordinates(row))]) };
}

function readSaleInput(sales, { batchSize, batchNumber }) {
  if (!Array.isArray(sales) || sales.length < 1 || sales.length > batchSize) throw mismatch();
  let previousId;
  return sales.map((sale, index) => {
    const { ordinal, id, leadId, pipelineId, pipelineOrdinal, sourceEventId, at, sourceOccurredAt, createdAt, sourceEventPresent,
      historicalEventLeadId, currentLeadMatches, matchesHistory, snapshot } = sale ?? {};
    const batchPosition = index + 1;
    const atOrdinal = (batchNumber - 1) * batchSize + batchPosition;
    let instant;
    try {
      const ids = historicalEventLeadId === null ? [leadId, sourceEventId] : [leadId, sourceEventId, historicalEventLeadId];
      if (ids.some(value => typeof value !== 'string' || legacyId(value) !== value)) throw mismatch();
      instant = legacyUtcMillis(sourceOccurredAt);
      legacyUtcMillis(createdAt);
    } catch { throw mismatch(); }
    if (ordinal !== atOrdinal || ordinal > maxInt || !textId(id) || (previousId && Buffer.compare(Buffer.from(previousId), Buffer.from(id)) >= 0)
      || !textId(pipelineId) || (pipelineOrdinal !== null && (!Number.isInteger(pipelineOrdinal) || pipelineOrdinal < 1 || pipelineOrdinal > maxInt))
      || at !== new Date(instant).toISOString() || ![sourceEventPresent, currentLeadMatches, matchesHistory].every(value => typeof value === 'boolean')
      || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw mismatch();
    previousId = id;
    return { batchPosition, instant, data: { ordinal, id, leadId, pipelineId, pipelineOrdinal, sourceEventId, at, sourceOccurredAt, createdAt,
      sourceEventPresent, historicalEventLeadId, currentLeadMatches, matchesHistory, snapshot } };
  });
}

function bindSales(entries, config, events) {
  return entries.map(({ batchPosition, instant, data }) => {
    const event = events.get(data.sourceEventId);
    const matchingWin = event?.conversion && event.pipelineId === data.pipelineId && event.pipelineOrdinal === data.pipelineOrdinal && event.at === data.at;
    const historicalEventLeadId = matchingWin ? event.leadId : null;
    const matchesHistory = matchingWin === true && event.leadId === data.leadId;
    if (data.sourceEventPresent !== !!event || data.historicalEventLeadId !== historicalEventLeadId || data.matchesHistory !== matchesHistory) throw mismatch();
    const requiresReview = !matchesHistory || !snapshotMatches(data.snapshot, data) || config.cursor === null || BigInt(data.sourceEventId) > BigInt(config.cursor);
    return { data, row: { ordinal: data.ordinal, batchPosition, requiresReview, eventId: requiresReview ? null : data.sourceEventId,
      eventLeadId: requiresReview ? null : historicalEventLeadId, eventPipelineOrdinal: requiresReview ? null : event.pipelineOrdinal,
      eventAtMs: requiresReview ? null : String(instant) } };
  });
}

function readRows(tx, scope) {
  const { workspaceId, batchId, configBatchId, batchNumber, batchSize } = scope;
  return tx.query(`SELECT sale_ordinal AS ordinal, batch_position AS "batchPosition", requires_review AS "requiresReview",
    event_id::text AS "eventId", event_contact_id::text AS "eventLeadId", event_pipeline_id AS "eventPipelineOrdinal", event_at_ms::text AS "eventAtMs",
    envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce,'hex') AS nonce, pg_catalog.encode(tag,'hex') AS tag,
    pg_catalog.encode(ciphertext,'hex') AS ciphertext FROM crm.ad_conversion_sales
    WHERE workspace_id = $1 AND batch_id = $2 AND config_batch_id = $3 AND batch_number = $4 AND batch_size = $5 ORDER BY batch_position`,
  [workspaceId, batchId, configBatchId, batchNumber, batchSize]);
}

async function writeSales(tx, scope, config, references, rows) {
  await config.assertUnchanged(tx);
  await references.assertUnchanged(tx);
  const { workspaceId, batchId, configBatchId, sourceManifestSha256, commercialPlanSha256, adPlanSha256, salesPlanSha256, batchNumber, batchSize } = scope;
  const hashes = [sourceManifestSha256, commercialPlanSha256, adPlanSha256, salesPlanSha256].map(hash => Buffer.from(hash, 'hex'));
  const { rowCount } = await tx.query(`INSERT INTO crm.ad_conversion_sales (workspace_id, sale_ordinal, batch_id, config_batch_id,
    source_manifest_sha256, history_plan_sha256, ad_plan_sha256, sales_plan_sha256, batch_number, batch_size, batch_position, requires_review,
    event_id, event_contact_id, event_pipeline_id, event_at_ms, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,ordinal,$2,$3,$4,$5,$6,$7,$8,$9,"batchPosition","requiresReview","eventId","eventLeadId","eventPipelineOrdinal","eventAtMs",
      version,"keyId",pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($10::jsonb) AS data(ordinal integer, "batchPosition" integer, "requiresReview" boolean, "eventId" bigint,
      "eventLeadId" bigint, "eventPipelineOrdinal" integer, "eventAtMs" bigint, version smallint, "keyId" text, nonce text, tag text, ciphertext text)`,
  [workspaceId, batchId, configBatchId, ...hashes, batchNumber, batchSize, JSON.stringify(rows)]);
  if (!isDeepStrictEqual((await readRows(tx, scope)).rows, rows)) throw mismatch();
  return rowCount;
}

async function sealSales(encryption, scope, prepared) {
  const rows = [];
  for (const { row, data } of prepared) {
    const aad = context(scope, row);
    const envelope = await encryption.seal(aad, data);
    if (!isDeepStrictEqual(await encryption.open(aad, envelope), data)) throw mismatch();
    const { version, keyId, nonce, tag, ciphertext } = envelope;
    rows.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return rows;
}

async function openSales(encryption, scope, rows) {
  const sales = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    sales.push(await encryption.open(context(scope, row), { version, keyId, nonce: Buffer.from(nonce, 'hex'),
      tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') }));
  }
  return sales;
}

export async function openLinkedAdSale(encryption, deliveryScope, contactId, row) {
  const scope = adSalePosition(deliveryScope.workspaceId, { ...deliveryScope, batchNumber:row.batchNumber,
    batchSize:deliveryScope.salesBatchSize });
  if (row.requiresReview || row.eventLeadId !== contactId || row.batchId !== scope.batchId) throw mismatch();
  const [sale] = await openSales(encryption, scope, [row]);
  if (sale?.ordinal !== row.ordinal || sale.leadId !== contactId || sale.sourceEventId !== row.eventId
    || sale.pipelineOrdinal !== row.eventPipelineOrdinal || Date.parse(sale.at) !== Number(row.eventAtMs)
    || !textId(sale.id) || !snapshotMatches(sale.snapshot, sale)) throw mismatch();
  return { id:sale.id, occurredAt:new Date(Number(row.eventAtMs)).toISOString() };
}

/** Offline sales storage. It preserves review cases without creating an executable delivery. */
export function createAdConversionSalesRepository({ pool, keyProvider }) {
  const configs = createAdConversionConfigRepository({ pool, keyProvider });
  const verifyEvents = (scope, entries) => verifyCommercialEventReferences({ pool, keyProvider }, scope,
    [...new Set(entries.map(({ data }) => data.sourceEventId))]);

  async function readSnapshot(tx, scope) {
    const { workspaceId, batchId, batchNumber, salesPlanSha256 } = scope;
    const { rows } = await readRows(tx, scope);
    const { rows: [checkpoint] } = await tx.query(`SELECT record_count FROM crm.import_batches
      WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3 AND manifest_sha256 = $4 AND transform_version = $5 AND batch_number = $6`,
    [workspaceId, batchId, domain, Buffer.from(salesPlanSha256, 'hex'), transformVersion, batchNumber]);
    if (!rows.length || checkpoint?.record_count !== rows.length) throw mismatch();
    return rows;
  }

  async function readVerified(scope, config) {
    const { workspaceId } = scope;
    const rows = await withWorkspaceTransaction(pool, workspaceId, tx => readSnapshot(tx, scope));
    const decoded = await withBatchRecordEncryption(keyProvider, encryption => openSales(encryption, scope, rows));
    const entries = readSaleInput(decoded, scope);
    const references = await verifyEvents(scope, entries);
    const prepared = bindSales(entries, config, references.events);
    if (!isDeepStrictEqual(rows.map(coordinates), prepared.map(({ row }) => row))) throw mismatch();
    return { prepared, async assertUnchanged(tx) {
      if (!isDeepStrictEqual(await readSnapshot(tx, scope), rows)) throw mismatch();
      await references.assertUnchanged(tx);
    } };
  }

  async function checkedPage(scope, config) {
    const snapshot = await readVerified(scope, config);
    await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
      await config.assertUnchanged(tx);
      await snapshot.assertUnchanged(tx);
    });
    return snapshot.prepared;
  }

  return {
    async readBatch(workspaceId, selection) {
      const scope = adSalePosition(workspaceId, selection);
      const config = await configs.verifyPausedConfig(workspaceId, scope);
      const sales = await checkedPage(scope, config);
      return sales.map(({ data, row }) => ({ ...data, requiresReview: row.requiresReview }));
    },
    async verifySaleReferences(workspaceId, selection, ordinals) {
      const reference = { ...selection, batchSize: selection.salesBatchSize ?? 100 };
      const config = await configs.verifyPausedConfig(workspaceId, reference);
      const byPage = new Map();
      for (const ordinal of new Set(ordinals)) {
        if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > maxInt) throw mismatch();
        const batchNumber = Math.ceil(ordinal / reference.batchSize);
        const ids = byPage.get(batchNumber) ?? new Set();
        ids.add(ordinal);
        byPage.set(batchNumber, ids);
      }
      const snapshots = [];
      const sales = new Map();
      for (const [batchNumber, ids] of byPage) {
        const snapshot = await readVerified(adSalePosition(workspaceId, { ...reference, batchNumber }), config);
        snapshots.push(snapshot);
        for (const { data, row } of snapshot.prepared) {
          if (ids.has(data.ordinal)) sales.set(data.ordinal, { id: data.id, eventKey: data.snapshot.eventId,
            requiresReview: row.requiresReview, currentLeadMatches: data.currentLeadMatches });
        }
      }
      if (sales.size !== new Set(ordinals).size) throw mismatch();
      return { config, sales, async assertUnchanged(tx) {
        await config.assertUnchanged(tx);
        for (const snapshot of snapshots) await snapshot.assertUnchanged(tx);
      } };
    },
    async applySaleImport(workspaceId, selection, sales) {
      const scope = adSalePosition(workspaceId, selection);
      const entries = readSaleInput(structuredClone(sales), scope);
      const config = await configs.verifyPausedConfig(workspaceId, scope);
      const references = await verifyEvents(scope, entries);
      const prepared = bindSales(entries, config, references.events);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealSales(encryption, scope, prepared));
      const checkpoint = await applyImportBatch(pool, workspaceId, adSaleCheckpoint(scope, sealed.length),
        tx => writeSales(tx, scope, config, references, sealed));
      if (checkpoint.replayed && !isDeepStrictEqual(await checkedPage(scope, config), prepared)) throw mismatch();
      return checkpoint;
    }
  };
}

export async function importLegacyAdSales(repository, directory, inventory, selection, legacyCustody) {
  const chosen = { ...selection };
  const { sourceManifestSha256, sales } = await readLegacyAdSaleBatch(directory, inventory, chosen, legacyCustody);
  return repository.applySaleImport(chosen.workspaceId, { ...chosen, sourceManifestSha256 }, sales);
}
