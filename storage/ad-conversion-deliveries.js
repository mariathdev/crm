import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../server-utils.js';
import { adConversionConfigPosition } from './ad-conversion-config.js';
import { createAdConversionSalesRepository, openLinkedAdSale } from './ad-conversion-sales.js';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { legacyAdDeliveryPlanSha256, legacyAdDeliveryState, legacyAdSalesPlanSha256, readLegacyAdDeliveryBatch } from './legacy-ad-conversions.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { withBatchRecordEncryption, withPinnedImportKey } from './record-encryption.js';

const domain = 'entregas-conversoes';
const transformVersion = 1;
const maxInt = 2_147_483_647;
const eventKeyPattern = /^[A-Za-z0-9_.:-]{1,180}$/;
const targetPattern = /^(?:meta:[0-9]{3,30}|google:[0-9]{10}:[0-9]{3,30}|webhook:[0-9a-f]{64})$/;
const identityPurpose = 'ad-delivery-identity';

function mismatch() {
  return Object.assign(new Error('O destino diverge da página aceita de entregas de conversões.'), { code: 'IMPORT_AD_DELIVERIES_MISMATCH' });
}

function keyUnavailable() {
  return Object.assign(new Error('A chave de identidade das entregas está indisponível.'), { code: 'RECORD_KEY_UNAVAILABLE' });
}

export function adDeliveryPosition(workspaceId, selection) {
  const config = adConversionConfigPosition(workspaceId, selection);
  const { salesPlanSha256, salesBatchSize = 100, deliveriesPlanSha256, batchNumber, batchSize = 100 } = selection;
  if (![salesBatchSize, batchSize].every(value => Number.isInteger(value) && value >= 1 && value <= 100)
    || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > maxInt) throw new TypeError('Informe a página e os lotes de vendas e entregas.');
  if (legacyAdSalesPlanSha256(config.adPlanSha256, salesBatchSize) !== salesPlanSha256
    || legacyAdDeliveryPlanSha256(salesPlanSha256, batchSize) !== deliveriesPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.ad-delivery-batch', transformVersion, workspaceId, deliveriesPlanSha256, batchNumber]);
  return { ...config, configBatchId: config.batchId, salesPlanSha256, salesBatchSize, deliveriesPlanSha256, batchNumber, batchSize, batchId };
}

export function adDeliveryCheckpoint({ batchId, batchNumber, deliveriesPlanSha256 }, expectedCount) {
  return { batchId, batchNumber, domain, transformVersion, manifestSha256: deliveriesPlanSha256, expectedCount };
}

function textId(value) {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed() && !value.includes('\0');
}

function counter(value) {
  if (value !== '0' && (typeof value !== 'string' || legacyId(value) !== value)) throw mismatch();
  return value;
}

function coordinates({ ordinal, batchPosition, saleOrdinal, connectionOrdinal, eventKeyDigest, identityKeyId, status, resumeStatus, dispatch,
  dispatchPaused, requiresReview, attempts, nextMs, lastMs }) {
  return { ordinal, batchPosition, saleOrdinal, connectionOrdinal, eventKeyDigest, identityKeyId, status, resumeStatus, dispatch,
    dispatchPaused, requiresReview, attempts, nextMs, lastMs };
}

function context({ workspaceId, configBatchId, batchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256,
  salesPlanSha256, salesBatchSize, deliveriesPlanSha256, batchNumber, batchSize }, row) {
  return { workspaceId, purpose: 'ad-conversion-delivery', recordId: JSON.stringify([configBatchId, batchId, sourceManifestSha256,
    catalogPlanSha256, commercialPlanSha256, adPlanSha256, salesPlanSha256, salesBatchSize, deliveriesPlanSha256, batchNumber, batchSize,
    ...Object.values(coordinates(row))]) };
}

function prepareInputs(deliveries, { batchNumber, batchSize }) {
  if (!Array.isArray(deliveries) || !deliveries.length || deliveries.length > batchSize) throw mismatch();
  let previousId;
  return deliveries.map((entry, index) => {
    const { ordinal, id, saleOrdinal, saleId, connectionOrdinal, connectionId, targetKey, eventKey, status, resumeStatus, dispatch,
      attempts, nextAttemptAt, lastAttemptAt, sourceNextAttemptAt, sourceLastAttemptAt, errorCode, message, providerId, createdAt, updatedAt } = entry ?? {};
    const batchPosition = index + 1;
    let state, next, last;
    try {
      state = legacyAdDeliveryState(status);
      counter(attempts);
      next = sourceNextAttemptAt === null ? null : legacyUtcMillis(sourceNextAttemptAt);
      last = sourceLastAttemptAt === null ? null : legacyUtcMillis(sourceLastAttemptAt);
      legacyUtcMillis(createdAt);
      legacyUtcMillis(updatedAt);
    } catch { throw mismatch(); }
    if (ordinal !== (batchNumber - 1) * batchSize + batchPosition || ordinal > maxInt || ![id, saleId, eventKey].every(textId)
      || (previousId && Buffer.compare(Buffer.from(previousId), Buffer.from(id)) >= 0)
      || [saleOrdinal, connectionOrdinal].some(value => value !== null && (!Number.isInteger(value) || value < 1 || value > maxInt))
      || (connectionId !== null && !textId(connectionId)) || (connectionOrdinal !== null && connectionId === null)
      || [targetKey, errorCode, message, providerId].some(value => value !== null && typeof value !== 'string')
      || (next === null ? null : new Date(next).toISOString()) !== nextAttemptAt || (last === null ? null : new Date(last).toISOString()) !== lastAttemptAt
      || resumeStatus !== state.resumeStatus || (dispatch !== state.dispatch && !(status === 'pending' && dispatch === 'requires_operator'))) throw mismatch();
    previousId = id;
    return { batchPosition, nextMs: next === null ? null : String(next), lastMs: last === null ? null : String(last),
      data: { ordinal, id, saleOrdinal, saleId, connectionOrdinal, connectionId, targetKey, eventKey, status, resumeStatus, dispatch,
        attempts, nextAttemptAt, lastAttemptAt, sourceNextAttemptAt, sourceLastAttemptAt, errorCode, message, providerId, createdAt, updatedAt } };
  });
}

function bindDeliveries(entries, { config, sales }, identity) {
  return entries.map(({ batchPosition, nextMs, lastMs, data }) => {
    const { ordinal, saleOrdinal, saleId, connectionOrdinal, connectionId, status, resumeStatus, attempts, targetKey, eventKey } = data;
    const sale = sales.get(saleOrdinal);
    const connection = config.connections.get(connectionOrdinal);
    if ((saleOrdinal !== null && sale?.id !== saleId) || (connectionOrdinal !== null && connection?.id !== connectionId)) throw mismatch();
    const targetMatches = typeof targetKey === 'string' && targetPattern.test(targetKey) && targetKey === connection?.targetKey;
    const incompleteAttempts = (attempts === '0') !== (lastMs === null) || (['sending', 'sent', 'uncertain'].includes(status) && attempts === '0');
    const requiresTarget = attempts !== '0' || ['pending', 'sending', 'sent', 'uncertain'].includes(status);
    const requiresReview = !sale || sale.requiresReview || sale.eventKey !== eventKey || !eventKeyPattern.test(eventKey) || incompleteAttempts
      || (connectionId !== null && !connection) || ((requiresTarget || targetKey !== null) && !targetMatches)
      || (status === 'pending' && (!sale.currentLeadMatches || !connection?.enabled || connection.archived || config.enabled !== true));
    const dispatch = status === 'pending' && requiresReview ? 'requires_operator' : data.dispatch;
    return { data, row: { ordinal, batchPosition, saleOrdinal, connectionOrdinal, identityKeyId: identity.id, eventKeyDigest: identity.digest(eventKey),
      status, resumeStatus, dispatch, dispatchPaused: true, requiresReview, attempts, nextMs, lastMs } };
  });
}

async function readPin(tx, { workspaceId, configBatchId }) {
  const { rows: [row] } = await tx.query(`SELECT config_batch_id::text AS "configBatchId", identity_key_id AS id,
    pg_catalog.encode(verification_tag, 'hex') AS "verificationTag"
    FROM crm.ad_delivery_import_keys WHERE workspace_id = $1`, [workspaceId]);
  if (row && row.configBatchId !== configBatchId) throw mismatch();
  return row ? { id: row.id, verificationTag: row.verificationTag } : null;
}

async function withIdentityKey(pool, keyProvider, scope, allowNew, operation) {
  const stored = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readPin(tx, scope));
  if (!stored && !allowNew) throw mismatch();
  const { workspaceId, configBatchId } = scope;
  return withPinnedImportKey(keyProvider, { workspaceId, purpose: identityPurpose }, stored,
    ['follow-leadz.crm.ad-delivery-key-pin', transformVersion, workspaceId, configBatchId],
    ({ pin, digest }) => operation({ pin, id: pin.id, digest(eventKey) {
      return digest(['follow-leadz.crm.ad-delivery-identity', transformVersion, workspaceId, configBatchId, eventKey]);
    } }));
}

function readRows(tx, { workspaceId, batchId, configBatchId, batchNumber, batchSize }) {
  return tx.query(`SELECT delivery_ordinal AS ordinal, batch_position AS "batchPosition", sale_ordinal AS "saleOrdinal", connection_id AS "connectionOrdinal",
    identity_key_id AS "identityKeyId", pg_catalog.encode(event_key_digest,'hex') AS "eventKeyDigest", original_status AS status,
    resume_status AS "resumeStatus", dispatch, dispatch_paused AS "dispatchPaused", requires_review AS "requiresReview", attempts::text,
    next_attempt_at_ms::text AS "nextMs", last_attempt_at_ms::text AS "lastMs", envelope_version AS version, key_id AS "keyId",
    pg_catalog.encode(nonce,'hex') AS nonce, pg_catalog.encode(tag,'hex') AS tag, pg_catalog.encode(ciphertext,'hex') AS ciphertext
    FROM crm.ad_conversion_deliveries WHERE workspace_id=$1 AND batch_id=$2 AND config_batch_id=$3 AND batch_number=$4 AND batch_size=$5 ORDER BY batch_position`,
  [workspaceId, batchId, configBatchId, batchNumber, batchSize]);
}

async function writeDeliveries(tx, scope, parents, rows, pin) {
  await parents.assertUnchanged(tx);
  const { workspaceId, batchId, configBatchId, sourceManifestSha256, commercialPlanSha256, adPlanSha256, salesPlanSha256, salesBatchSize,
    deliveriesPlanSha256, batchNumber, batchSize } = scope;
  await tx.query(`INSERT INTO crm.ad_delivery_import_keys (workspace_id, config_batch_id, identity_key_id, verification_tag)
    VALUES ($1,$2,$3,pg_catalog.decode($4,'hex')) ON CONFLICT (workspace_id) DO NOTHING`, [workspaceId, configBatchId, pin.id, pin.verificationTag]);
  if (!isDeepStrictEqual(await readPin(tx, scope), pin)) throw keyUnavailable();
  const hashes = [sourceManifestSha256, commercialPlanSha256, adPlanSha256, salesPlanSha256, deliveriesPlanSha256].map(hash => Buffer.from(hash, 'hex'));
  const { rowCount } = await tx.query(`INSERT INTO crm.ad_conversion_deliveries (workspace_id, delivery_ordinal, batch_id, config_batch_id,
    source_manifest_sha256, history_plan_sha256, ad_plan_sha256, sales_plan_sha256, deliveries_plan_sha256, sales_batch_size, batch_number, batch_size,
    batch_position, sale_ordinal, connection_id, identity_key_id, event_key_digest, original_status, dispatch, dispatch_paused, requires_review, attempts,
    next_attempt_at_ms, last_attempt_at_ms, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,ordinal,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,"batchPosition","saleOrdinal","connectionOrdinal",$12,pg_catalog.decode("eventKeyDigest",'hex'),
      status,dispatch,"dispatchPaused","requiresReview",attempts,"nextMs","lastMs",version,"keyId",pg_catalog.decode(nonce,'hex'),
      pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($13::jsonb) AS data(ordinal integer, "batchPosition" integer, "saleOrdinal" integer, "connectionOrdinal" integer,
      "eventKeyDigest" text, status text, dispatch text, "dispatchPaused" boolean, "requiresReview" boolean, attempts bigint, "nextMs" bigint,
      "lastMs" bigint, version smallint, "keyId" text, nonce text, tag text, ciphertext text)`,
  [workspaceId, batchId, configBatchId, ...hashes, salesBatchSize, batchNumber, batchSize, pin.id, JSON.stringify(rows)]);
  if (!isDeepStrictEqual((await readRows(tx, scope)).rows, rows)) throw mismatch();
  return rowCount;
}

async function sealDeliveries(encryption, scope, prepared) {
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

async function openDeliveries(encryption, scope, rows) {
  const entries = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    entries.push(await encryption.open(context(scope, row), { version, keyId, nonce: Buffer.from(nonce, 'hex'),
      tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') }));
  }
  return entries;
}

function linkedRows(tx, workspaceId, contactId, limit, bytes) {
  return tx.query(`WITH linked AS MATERIALIZED (
    SELECT d.*, c.catalog_plan_sha256, c.history_batch_size, b.record_count, sb.record_count AS sale_record_count,
      s.batch_number AS sale_batch_number, s.batch_id AS sale_batch_id, s.batch_position AS sale_batch_position,
      s.event_id, s.event_contact_id, s.event_pipeline_id, s.event_at_ms, s.requires_review AS sale_requires_review,
      s.envelope_version AS sale_version, s.key_id AS sale_key_id, s.nonce AS sale_nonce, s.tag AS sale_tag, s.ciphertext AS sale_ciphertext
    FROM crm.ad_conversion_sales s
    JOIN crm.ad_conversion_deliveries d USING (workspace_id,sale_ordinal,config_batch_id,sales_plan_sha256)
    JOIN crm.ad_conversion_configs c ON c.workspace_id=d.workspace_id AND c.batch_id=d.config_batch_id
    LEFT JOIN crm.import_batches b ON b.workspace_id=d.workspace_id AND b.batch_id=d.batch_id AND b.domain=d.domain
      AND b.manifest_sha256=d.deliveries_plan_sha256 AND b.batch_number=d.batch_number AND b.transform_version=1
    LEFT JOIN crm.import_batches sb ON sb.workspace_id=s.workspace_id AND sb.batch_id=s.batch_id AND sb.domain=s.domain
      AND sb.manifest_sha256=s.sales_plan_sha256 AND sb.batch_number=s.batch_number AND sb.transform_version=1
    WHERE s.workspace_id=$1 AND s.event_contact_id=$2 AND s.event_id IS NOT NULL AND NOT s.requires_review
    ORDER BY d.delivery_ordinal LIMIT $3
  ), bounded AS (
    SELECT linked.*, sum(pg_catalog.octet_length(ciphertext)::bigint+pg_catalog.octet_length(sale_ciphertext)) OVER () <= $4 AS allowed
    FROM linked
  ) SELECT delivery_ordinal AS ordinal, batch_position AS "batchPosition", sale_ordinal AS "saleOrdinal", connection_id AS "connectionOrdinal",
    batch_id AS "batchId", config_batch_id AS "configBatchId", batch_number AS "batchNumber", batch_size AS "batchSize",
    pg_catalog.encode(source_manifest_sha256,'hex') AS "sourceManifestSha256", pg_catalog.encode(catalog_plan_sha256,'hex') AS "catalogPlanSha256",
    pg_catalog.encode(history_plan_sha256,'hex') AS "commercialPlanSha256", history_batch_size AS "historyBatchSize",
    pg_catalog.encode(ad_plan_sha256,'hex') AS "adPlanSha256", sales_batch_size AS "salesBatchSize",
    pg_catalog.encode(sales_plan_sha256,'hex') AS "salesPlanSha256", pg_catalog.encode(deliveries_plan_sha256,'hex') AS "deliveriesPlanSha256",
    identity_key_id AS "identityKeyId", pg_catalog.encode(event_key_digest,'hex') AS "eventKeyDigest", original_status AS status,
    resume_status AS "resumeStatus", dispatch, dispatch_paused AS "dispatchPaused", requires_review AS "requiresReview", attempts::text,
    next_attempt_at_ms::text AS "nextMs", last_attempt_at_ms::text AS "lastMs", envelope_version AS version,key_id AS "keyId",
    pg_catalog.encode(nonce,'hex') AS nonce, pg_catalog.encode(tag,'hex') AS tag,
    CASE WHEN allowed THEN pg_catalog.encode(ciphertext,'hex') END AS ciphertext,
    record_count AS "expectedCount", (
      SELECT count(*)::integer FROM crm.ad_conversion_deliveries d
      WHERE d.workspace_id=$1 AND d.batch_id=bounded.batch_id
    ) AS "batchCount",
    sale_record_count AS "saleExpectedCount", (
      SELECT count(*)::integer FROM crm.ad_conversion_sales s
      WHERE s.workspace_id=$1 AND s.batch_id=bounded.sale_batch_id
    ) AS "saleBatchCount",
    CASE WHEN allowed THEN pg_catalog.jsonb_build_object(
      'ordinal',sale_ordinal,'batchNumber',sale_batch_number,'batchId',sale_batch_id,'batchPosition',sale_batch_position,
      'requiresReview',sale_requires_review,'eventId',event_id::text,'eventLeadId',event_contact_id::text,
      'eventPipelineOrdinal',event_pipeline_id,'eventAtMs',event_at_ms::text,
      'version',sale_version,'keyId',sale_key_id,'nonce',pg_catalog.encode(sale_nonce,'hex'),'tag',pg_catalog.encode(sale_tag,'hex'),
      'ciphertext',pg_catalog.encode(sale_ciphertext,'hex')
    ) END AS sale FROM bounded ORDER BY delivery_ordinal`, [workspaceId, contactId, limit, bytes]);
}

export async function readLinkedAdDeliveries(tx, keyProvider, workspaceId, id) {
  const contactId = postgresRecordId(id);
  const maximumRows = 100;
  const { rows } = await linkedRows(tx, workspaceId, contactId, maximumRows + 1, 2 * 1024 * 1024);
  if (!rows.length) return [];
  if (rows.length > maximumRows || rows.some(row => row.ciphertext === null)) {
    throw new RequestError(422, 'As entregas deste contato excedem o limite da consulta.');
  }
  const pinScope = adDeliveryPosition(workspaceId, rows[0]);
  const pin = await readPin(tx, pinScope);
  if (!pin) throw mismatch();
  return withPinnedImportKey(keyProvider, { workspaceId, purpose:identityPurpose }, pin,
    ['follow-leadz.crm.ad-delivery-key-pin', transformVersion, workspaceId, pinScope.configBatchId],
    ({ digest }) => withBatchRecordEncryption(keyProvider, async encryption => {
      const deliveries = [];
      for (const row of rows) {
        const scope = adDeliveryPosition(workspaceId, row);
        if (row.configBatchId !== pinScope.configBatchId || row.configBatchId !== scope.configBatchId || row.batchId !== scope.batchId
          || row.expectedCount !== row.batchCount || row.saleExpectedCount !== row.saleBatchCount
          || row.identityKeyId !== pin.id || !row.dispatchPaused) throw mismatch();
        const linked = await openLinkedAdSale(encryption, scope, contactId, row.sale);
        const [delivery] = await openDeliveries(encryption, scope, [row]);
        if (delivery?.ordinal !== row.ordinal || delivery.saleOrdinal !== row.saleOrdinal || delivery.saleId !== linked.id
          || delivery.status !== row.status || delivery.resumeStatus !== row.resumeStatus || delivery.attempts !== row.attempts
          || !textId(delivery.eventKey) || digest(['follow-leadz.crm.ad-delivery-identity', transformVersion, workspaceId,
            scope.configBatchId, delivery.eventKey]) !== row.eventKeyDigest) throw mismatch();
        deliveries.push({ status:row.status, occurredAt:linked.occurredAt, attempts:row.attempts,
          lastAttemptAt:row.lastMs === null ? null : new Date(Number(row.lastMs)).toISOString(),
          requiresReview:row.requiresReview || row.dispatch === 'requires_reconciliation' });
      }
      return deliveries;
    }));
}

/** Offline records for reconciliation. All imported deliveries remain paused. */
export function createAdConversionDeliveriesRepository({ pool, keyProvider }) {
  const sales = createAdConversionSalesRepository({ pool, keyProvider });
  const parentsFor = (scope, entries) => sales.verifySaleReferences(scope.workspaceId, scope,
    entries.map(({ data }) => data.saleOrdinal).filter(ordinal => ordinal !== null));

  async function readVerified(scope, identity) {
    const { workspaceId, batchId, batchNumber, deliveriesPlanSha256 } = scope;
    const rows = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      const { rows: found } = await readRows(tx, scope);
      const { rows: [checkpoint] } = await tx.query(`SELECT record_count FROM crm.import_batches
        WHERE workspace_id=$1 AND batch_id=$2 AND domain=$3 AND manifest_sha256=$4 AND transform_version=$5 AND batch_number=$6`,
      [workspaceId, batchId, domain, Buffer.from(deliveriesPlanSha256, 'hex'), transformVersion, batchNumber]);
      if (!found.length || checkpoint?.record_count !== found.length) throw mismatch();
      return found;
    });
    const data = await withBatchRecordEncryption(keyProvider, encryption => openDeliveries(encryption, scope, rows));
    const entries = prepareInputs(data, scope);
    const parents = await parentsFor(scope, entries);
    const prepared = bindDeliveries(entries, parents, identity);
    if (!isDeepStrictEqual(rows.map(coordinates), prepared.map(({ row }) => row))) throw mismatch();
    await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await parents.assertUnchanged(tx);
      if (!isDeepStrictEqual(await readPin(tx, scope), identity.pin)) throw mismatch();
    });
    return prepared;
  }

  return {
    async readBatch(workspaceId, selection) {
      const scope = adDeliveryPosition(workspaceId, selection);
      return withIdentityKey(pool, keyProvider, scope, false, async identity => (await readVerified(scope, identity))
        .map(({ data, row }) => ({ ...data, sourceDispatch: data.dispatch, dispatch: row.dispatch, dispatchPaused: true, requiresReview: row.requiresReview })));
    },
    async applyDeliveryImport(workspaceId, selection, deliveries) {
      const scope = adDeliveryPosition(workspaceId, selection);
      const entries = prepareInputs(structuredClone(deliveries), scope);
      const parents = await parentsFor(scope, entries);
      return withIdentityKey(pool, keyProvider, scope, true, async identity => {
        const prepared = bindDeliveries(entries, parents, identity);
        const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealDeliveries(encryption, scope, prepared));
        const checkpoint = await applyImportBatch(pool, workspaceId, adDeliveryCheckpoint(scope, sealed.length),
          tx => writeDeliveries(tx, scope, parents, sealed, identity.pin));
        if (checkpoint.replayed && !isDeepStrictEqual(await readVerified(scope, identity), prepared)) throw mismatch();
        return checkpoint;
      });
    }
  };
}

export async function importLegacyAdDeliveries(repository, directory, inventory, selection) {
  const chosen = { ...selection };
  const { sourceManifestSha256, deliveries } = await readLegacyAdDeliveryBatch(directory, inventory, chosen);
  return repository.applyDeliveryImport(chosen.workspaceId, { ...chosen, sourceManifestSha256 }, deliveries);
}
