import { isDeepStrictEqual } from 'node:util';
import { isStoredAdRuleConditions } from '../ads-rule-conditions.js';
import { adsTargetKey } from '../ads-target.js';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { legacyAdConversionPlanSha256, readLegacyAdConversionConfig } from './legacy-ad-conversions.js';
import { legacyCommercialPlanSha256 } from './legacy-commercial-events.js';
import { legacyPipelinePlanSha256 } from './legacy-pipelines.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { createPipelineCatalogRepository } from './pipeline-catalog.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from './postgres.js';
import { withBatchRecordEncryption } from './record-encryption.js';

const domain = 'config-conversoes';
const transformVersion = 1;
const digestPattern = /^[0-9a-f]{64}$/;
const purposes = { config: 'ad-conversion-config', connection: 'ad-conversion-connection', rule: 'ad-conversion-rule' };

function mismatch() {
  return Object.assign(new Error('O destino diverge da configuração aceita de conversões.'), { code: 'IMPORT_AD_CONVERSION_CONFIG_MISMATCH' });
}

export function adConversionConfigPosition(workspaceId, selection) {
  const { sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256, historyBatchSize = 100 } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(historyBatchSize) || historyBatchSize < 1 || historyBatchSize > 100
    || [sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256].some(value => typeof value !== 'string' || !digestPattern.test(value))) {
    throw new TypeError('Informe a empresa e os planos aceitos da configuração de conversões.');
  }
  if (legacyPipelinePlanSha256(sourceManifestSha256) !== catalogPlanSha256
    || legacyCommercialPlanSha256(catalogPlanSha256, historyBatchSize) !== commercialPlanSha256
    || legacyAdConversionPlanSha256(commercialPlanSha256) !== adPlanSha256) throw mismatch();
  const batchId = deterministicImportBatchId(['follow-leadz.crm.ad-conversion-config', transformVersion, workspaceId, adPlanSha256]);
  return { workspaceId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256, historyBatchSize, batchId };
}

export function adConversionConfigCheckpoint(scope, expectedCount) {
  return { batchId: scope.batchId, domain, transformVersion, manifestSha256: scope.adPlanSha256, batchNumber: 1, expectedCount };
}

function isCounter(value) {
  if (typeof value !== 'string') return false;
  if (value === '0') return true;
  try { return legacyId(value) === value; }
  catch { return false; }
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value);
}

function isTimestamp(value) {
  try { return Number.isFinite(legacyUtcMillis(value)); }
  catch { return false; }
}

function coordinates({ kind, ordinal, connectionOrdinal, number, maximumEventId, enabled, archived, present, dispatchPaused }) {
  return { kind, ordinal, connectionOrdinal, number, maximumEventId, enabled, archived, present, dispatchPaused };
}

function record(kind, ordinal, values, data) {
  return { row: coordinates({ kind, ordinal, connectionOrdinal: null, number: null, maximumEventId: null, enabled: null,
    archived: null, present: null, dispatchPaused: null, ...values }), data };
}

function prepare(source) {
  const { present, cursor, maximumEventId, enabled, automaticRouting, currency, dispatchPaused, connections, rules } = source ?? {};
  const settingsAbsent = enabled === null && automaticRouting === null && currency === null;
  const settingsPresent = typeof enabled === 'boolean' && typeof automaticRouting === 'boolean' && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency);
  if (typeof present !== 'boolean' || dispatchPaused !== true || !Array.isArray(connections) || !Array.isArray(rules)
    || (!settingsAbsent && !settingsPresent) || (cursor !== null && !isCounter(cursor))
    || (present ? !isCounter(maximumEventId) : maximumEventId !== null || cursor !== null || !settingsAbsent || connections.length || rules.length)) throw mismatch();
  const config = record('config', 1, { number: cursor, maximumEventId, enabled, present, dispatchPaused },
    { present, cursor, maximumEventId, enabled, automaticRouting, currency, dispatchPaused });

  let priorConnectionId = '';
  const connectionRecords = connections.map((connection, index) => {
    const { ordinal, id, name, provider, enabled, archived, activeAfterEventId, createdAt, updatedAt, configuration } = connection ?? {};
    if (ordinal !== index + 1 || !isId(id) || id <= priorConnectionId || typeof name !== 'string' || !name
      || !['meta', 'google', 'webhook'].includes(provider) || typeof enabled !== 'boolean' || typeof archived !== 'boolean'
      || !isCounter(activeAfterEventId) || !isTimestamp(createdAt) || !isTimestamp(updatedAt) || !isObject(configuration)
      || configuration.provider !== provider || (!archived && (configuration.name !== name || configuration.enabled !== enabled))) throw mismatch();
    priorConnectionId = id;
    return record('connection', ordinal, { number: activeAfterEventId, enabled, archived },
      { ordinal, id, name, provider, enabled, archived, activeAfterEventId, createdAt, updatedAt, configuration });
  });

  let previousPriority = -1n;
  let previousRuleId = '';
  const ruleIds = new Set();
  const ruleRecords = rules.map((rule, index) => {
    const { ordinal, id, name, connectionOrdinal, connectionId, enabled, priority, conditions } = rule ?? {};
    if (ordinal !== index + 1 || !isId(id) || ruleIds.has(id) || typeof name !== 'string' || !name
      || !isId(connectionId) || !Number.isInteger(connectionOrdinal) || connections[connectionOrdinal - 1]?.id !== connectionId
      || typeof enabled !== 'boolean' || !isCounter(priority) || !isStoredAdRuleConditions(conditions)) throw mismatch();
    const numericPriority = BigInt(priority);
    if (numericPriority < previousPriority || (numericPriority === previousPriority && id <= previousRuleId)) throw mismatch();
    previousPriority = numericPriority;
    previousRuleId = id;
    ruleIds.add(id);
    return record('rule', ordinal, { connectionOrdinal, number: priority, enabled },
      { ordinal, id, name, connectionOrdinal, connectionId, enabled, priority, conditions });
  });
  return [config, ...connectionRecords, ...ruleRecords];
}

function context({ workspaceId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256, historyBatchSize, batchId },
  catalogBatchId, row) {
  return { workspaceId, purpose: purposes[row.kind], recordId: JSON.stringify([sourceManifestSha256, catalogPlanSha256,
    commercialPlanSha256, adPlanSha256, historyBatchSize, batchId, catalogBatchId, ...Object.values(coordinates(row))]) };
}

function readRows(tx, { workspaceId, batchId }, catalogBatchId) {
  return tx.query(`WITH records AS (
    SELECT 'config' AS kind, 1 AS ordinal, NULL::integer AS "connectionOrdinal", cursor_event_id::text AS number,
      maximum_event_id::text AS "maximumEventId", source_enabled AS enabled, NULL::boolean AS archived, source_present AS present,
      dispatch_paused AS "dispatchPaused", envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext
    FROM crm.ad_conversion_configs WHERE workspace_id = $1 AND batch_id = $2 AND catalog_batch_id = $3
    UNION ALL
    SELECT 'connection', id, NULL, active_after_event_id::text, NULL, enabled, archived, NULL, NULL, envelope_version, key_id, nonce, tag, ciphertext
    FROM crm.ad_conversion_connections WHERE workspace_id = $1 AND config_batch_id = $2
    UNION ALL
    SELECT 'rule', id, connection_id, priority::text, NULL, enabled, NULL, NULL, NULL, envelope_version, key_id, nonce, tag, ciphertext
    FROM crm.ad_conversion_rules WHERE workspace_id = $1 AND config_batch_id = $2
  ) SELECT kind, ordinal, "connectionOrdinal", number, "maximumEventId", enabled, archived, present, "dispatchPaused", version, "keyId",
    pg_catalog.encode(nonce, 'hex') AS nonce, pg_catalog.encode(tag, 'hex') AS tag, pg_catalog.encode(ciphertext, 'hex') AS ciphertext
    FROM records ORDER BY kind COLLATE "C", ordinal`, [workspaceId, batchId, catalogBatchId]);
}

async function writeConfig(tx, scope, catalog, rows) {
  await catalog.assertUnchanged(tx);
  const { workspaceId, batchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256, historyBatchSize } = scope;
  const [meta, ...children] = rows;
  const hashes = [sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256].map(value => Buffer.from(value, 'hex'));
  const { rowCount: root } = await tx.query(`INSERT INTO crm.ad_conversion_configs (
      workspace_id, batch_id, catalog_batch_id, source_manifest_sha256, catalog_plan_sha256, history_plan_sha256, ad_plan_sha256, history_batch_size,
      source_present, dispatch_paused, cursor_event_id, maximum_event_id, source_enabled, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,pg_catalog.decode($16,'hex'),pg_catalog.decode($17,'hex'),pg_catalog.decode($18,'hex'))`,
  [workspaceId, batchId, catalog.batchId, ...hashes, historyBatchSize, meta.present, meta.dispatchPaused, meta.number, meta.maximumEventId,
    meta.enabled, meta.version, meta.keyId, meta.nonce, meta.tag, meta.ciphertext]);
  const childParameters = [workspaceId, batchId, JSON.stringify(children)];
  const { rowCount: connections } = await tx.query(`INSERT INTO crm.ad_conversion_connections (
      workspace_id, config_batch_id, id, active_after_event_id, enabled, archived, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,ordinal,number,enabled,archived,version,"keyId",pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS data(kind text, ordinal integer, number bigint, enabled boolean, archived boolean,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text) WHERE kind = 'connection'`, childParameters);
  const { rowCount: rules } = await tx.query(`INSERT INTO crm.ad_conversion_rules (
      workspace_id, config_batch_id, id, connection_id, priority, enabled, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1,$2,ordinal,"connectionOrdinal",number,enabled,version,"keyId",pg_catalog.decode(nonce,'hex'),pg_catalog.decode(tag,'hex'),pg_catalog.decode(ciphertext,'hex')
    FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS data(kind text, ordinal integer, "connectionOrdinal" integer, number bigint, enabled boolean,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text) WHERE kind = 'rule'`, childParameters);
  if (!isDeepStrictEqual((await readRows(tx, scope, catalog.batchId)).rows, rows)) throw mismatch();
  return root + connections + rules;
}

async function sealRecords(encryption, scope, catalogBatchId, records) {
  const rows = [];
  for (const { row, data } of records) {
    const aad = context(scope, catalogBatchId, row);
    const envelope = await encryption.seal(aad, data);
    if (!isDeepStrictEqual(await encryption.open(aad, envelope), data)) throw mismatch();
    const { version, keyId, nonce, tag, ciphertext } = envelope;
    rows.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return rows;
}

async function openRecords(encryption, scope, catalogBatchId, rows) {
  let meta;
  const connections = [];
  const rules = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    const content = await encryption.open(context(scope, catalogBatchId, row), { version, keyId, nonce: Buffer.from(nonce, 'hex'),
      tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') });
    if (row.kind === 'config') meta = content;
    else if (row.kind === 'connection') connections.push(content);
    else rules.push(content);
  }
  return { ...meta, connections, rules };
}

/** Offline configuration storage. The caller authorizes the workspace before opening the repository. */
export function createAdConversionConfigRepository({ pool, keyProvider }) {
  const catalogs = createPipelineCatalogRepository({ pool, keyProvider });

  async function readSnapshot(tx, scope, catalog) {
    const { workspaceId, batchId, adPlanSha256 } = scope;
    await catalog.assertUnchanged(tx);
    const { rows } = await readRows(tx, scope, catalog.batchId);
    const { rows: [checkpoint] } = await tx.query(`SELECT record_count FROM crm.import_batches
      WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3 AND manifest_sha256 = $4 AND transform_version = $5 AND batch_number = 1`,
    [workspaceId, batchId, domain, Buffer.from(adPlanSha256, 'hex'), transformVersion]);
    if (rows[0]?.kind !== 'config' || checkpoint?.record_count !== rows.length) throw mismatch();
    return rows;
  }

  async function readVerified(scope, catalog) {
    const rows = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readSnapshot(tx, scope, catalog));
    const decoded = await withBatchRecordEncryption(keyProvider, encryption => openRecords(encryption, scope, catalog.batchId, rows));
    const prepared = prepare(decoded);
    if (!isDeepStrictEqual(rows.map(coordinates), prepared.map(({ row }) => row))) throw mismatch();
    return { decoded, prepared, rows };
  }

  return {
    async readConfig(workspaceId, selection) {
      const scope = adConversionConfigPosition(workspaceId, selection);
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      return (await readVerified(scope, catalog)).decoded;
    },
    async verifyPausedConfig(workspaceId, selection) {
      const scope = adConversionConfigPosition(workspaceId, selection);
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      const { decoded, rows } = await readVerified(scope, catalog);
      if (!decoded.present || decoded.dispatchPaused !== true) throw mismatch();
      return { batchId: scope.batchId, cursor: decoded.cursor, catalogBatchId: catalog.batchId,
        enabled: decoded.enabled, connections: new Map(decoded.connections.map(({ ordinal, id, enabled, archived, configuration }) =>
          [ordinal, { id, enabled, archived, targetKey: archived ? null : adsTargetKey(configuration) }])),
        async assertUnchanged(tx) {
          if (!isDeepStrictEqual(await readSnapshot(tx, scope, catalog), rows)) throw mismatch();
        }
      };
    },
    async applyConfigImport(workspaceId, selection, config) {
      const scope = adConversionConfigPosition(workspaceId, selection);
      const records = prepare(structuredClone(config));
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealRecords(encryption, scope, catalog.batchId, records));
      const batch = adConversionConfigCheckpoint(scope, records.length);
      const checkpoint = await applyImportBatch(pool, workspaceId, batch, tx => writeConfig(tx, scope, catalog, sealed));
      if (checkpoint.replayed && !isDeepStrictEqual((await readVerified(scope, catalog)).prepared, records)) throw mismatch();
      return checkpoint;
    }
  };
}

export async function importLegacyAdConversionConfig(repository, directory, inventory, selection, legacyCustody) {
  const chosen = { ...selection };
  const { sourceManifestSha256, config } = await readLegacyAdConversionConfig(directory, inventory, chosen, legacyCustody);
  return repository.applyConfigImport(chosen.workspaceId, { ...chosen, sourceManifestSha256 }, config);
}
