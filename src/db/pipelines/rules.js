import { isDeepStrictEqual } from 'node:util';
import { checkedRoutingRules } from '../../pipelines/routing.js';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { readLegacyPipelineRouting } from '../legacy/pipelines.js';
import { createPipelineCatalogRepository } from './catalog.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const transformVersion = 1;
const domain = 'regras-funil';

function rulesMismatch() {
  return Object.assign(new Error('O destino difere das regras de roteamento aceitas.'), { code: 'IMPORT_PIPELINE_RULES_MISMATCH' });
}

function checkedBatchId(workspaceId, planSha256) {
  if (!isPostgresWorkspaceId(workspaceId) || typeof planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(planSha256)) {
    throw new TypeError('Informe a empresa e o plano aceito de roteamento.');
  }
  return deterministicImportBatchId(['follow-leadz.crm.pipeline-rules', transformVersion, workspaceId, planSha256]);
}

export function pipelineRulesCheckpoint(workspaceId, planSha256, expectedCount) {
  return { batchId: checkedBatchId(workspaceId, planSha256), domain, batchNumber: 1, transformVersion, manifestSha256: planSha256, expectedCount };
}

function prepareRules(rules, { catalog, batchId: catalogBatchId }, batchId, planSha256) {
  const pipelines = new Map(catalog.pipelines.map(({ id, active }, index) => [id, { id, active, ordinal: index + 1, stages: [] }]));
  const stageIds = new Map();
  for (const [index, { id, pipelineId }] of catalog.stages.entries()) {
    pipelines.get(pipelineId).stages.push([id]);
    stageIds.set(id, index + 1);
  }
  let normalized;
  try { normalized = checkedRoutingRules(rules, [...pipelines.values()]); }
  catch { throw rulesMismatch(); }
  if (!Array.isArray(rules) || rules.some((rule, index) => rule.id !== normalized[index].id || rule.stageId !== normalized[index].stageId
    || !Number.isSafeInteger(rule.priority) || rule.priority < 0 || typeof rule.enabled !== 'boolean')) throw rulesMismatch();

  // SQLite orders text IDs deterministically when priorities tie. IDs are restricted to ASCII by validation.
  const ordered = rules.toSorted((left, right) => left.priority - right.priority
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  return ordered.map(({ id, name, enabled, priority, pipelineId, stageId, conditions }, index) => ({
    row: {
      ordinal: index + 1, batchId, catalogBatchId, planSha256, pipelineOrdinal: pipelines.get(pipelineId).ordinal,
      stageOrdinal: stageIds.get(stageId), priority: String(priority), enabled
    },
    data: { id, name, enabled, priority, pipelineId, stageId, conditions }
  }));
}

function ruleCoordinates({ ordinal, batchId, catalogBatchId, planSha256, pipelineOrdinal, stageOrdinal, priority, enabled }) {
  return { ordinal, batchId, catalogBatchId, planSha256, pipelineOrdinal, stageOrdinal, priority, enabled };
}

function envelopeContext(workspaceId, row) {
  return {
    workspaceId, purpose: 'pipeline-rule', recordId: JSON.stringify(Object.values(ruleCoordinates(row)))
  };
}

function readRows(tx, workspaceId) {
  return tx.query(`
    SELECT id AS ordinal, batch_id::text AS "batchId", catalog_batch_id::text AS "catalogBatchId",
           pg_catalog.encode(manifest_sha256, 'hex') AS "planSha256", pipeline_id AS "pipelineOrdinal", stage_id AS "stageOrdinal",
           priority::text, enabled, envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce, 'hex') AS nonce,
           pg_catalog.encode(tag, 'hex') AS tag, pg_catalog.encode(ciphertext, 'hex') AS ciphertext
      FROM crm.pipeline_routing_rules WHERE workspace_id = $1 ORDER BY id LIMIT 101
  `, [workspaceId]);
}

async function writeRules(tx, workspaceId, batchId, catalog, planSha256, sealed) {
  await catalog.assertUnchanged(tx);
  const { rowCount } = await tx.query(`
    INSERT INTO crm.pipeline_routing_rules (workspace_id, id, batch_id, catalog_batch_id, manifest_sha256,
      pipeline_id, stage_id, priority, enabled, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1, ordinal, $2, $3, $4, "pipelineOrdinal", "stageOrdinal", priority, enabled, version, "keyId",
      pg_catalog.decode(nonce, 'hex'), pg_catalog.decode(tag, 'hex'), pg_catalog.decode(ciphertext, 'hex')
    FROM pg_catalog.jsonb_to_recordset($5::jsonb) AS data(ordinal integer, "pipelineOrdinal" integer, "stageOrdinal" integer,
      priority bigint, enabled boolean, version smallint, "keyId" text, nonce text, tag text, ciphertext text)
  `, [workspaceId, batchId, catalog.batchId, Buffer.from(planSha256, 'hex'), JSON.stringify(sealed)]);
  const { rows } = await readRows(tx, workspaceId);
  if (!isDeepStrictEqual(rows, sealed)) throw rulesMismatch();
  return rowCount;
}

async function sealRules(encryption, workspaceId, prepared) {
  const sealed = [];
  for (const { row, data } of prepared) {
    const context = envelopeContext(workspaceId, row);
    const envelope = await encryption.seal(context, data);
    if (!isDeepStrictEqual(await encryption.open(context, envelope), data)) throw rulesMismatch();
    const { version, keyId, nonce, tag, ciphertext } = envelope;
    sealed.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return sealed;
}

async function openRules(encryption, workspaceId, rows) {
  const rules = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    const envelope = { version, keyId, nonce: Buffer.from(nonce, 'hex'), tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') };
    rules.push(await encryption.open(envelopeContext(workspaceId, row), envelope));
  }
  return rules;
}

export async function readArchivedPipelineRules(tx, keyProvider, workspaceId, baseline) {
  const { rows: checkpoints } = await tx.query(`SELECT batch_id::text AS "batchId",
      pg_catalog.encode(manifest_sha256,'hex') AS digest,record_count AS count
    FROM crm.import_batches WHERE workspace_id=$1 AND domain=$2 AND batch_number=1 AND transform_version=$3 LIMIT 2`,
  [workspaceId, domain, transformVersion]);
  const { rows } = await readRows(tx, workspaceId);
  if (!checkpoints.length && !rows.length) return null;
  const [checkpoint] = checkpoints;
  if (!baseline || checkpoints.length !== 1 || rows.length > 100 || checkpoint.digest !== baseline.planSha256
    || checkpoint.batchId !== checkedBatchId(workspaceId, checkpoint.digest) || checkpoint.count !== rows.length) throw rulesMismatch();
  const rules = await withBatchRecordEncryption(keyProvider, encryption => openRules(encryption, workspaceId, rows));
  const prepared = prepareRules(rules, baseline, checkpoint.batchId, checkpoint.digest);
  if (!isDeepStrictEqual(rows.map(ruleCoordinates), prepared.map(record => record.row))) throw rulesMismatch();
  return prepared.map(record => record.data);
}

/** Repositório offline. O chamador já autorizou o acesso à empresa e ao plano. */
export function createPipelineRulesRepository({ pool, keyProvider }) {
  const catalogs = createPipelineCatalogRepository({ pool, keyProvider });

  async function readVerifiedRules(workspaceId, planSha256, batchId, catalog) {
    const rows = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await catalog.assertUnchanged(tx);
      const { rows: found } = await readRows(tx, workspaceId);
      const { rows: [checkpoint] } = await tx.query(`
        SELECT record_count FROM crm.import_batches
         WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3 AND manifest_sha256 = $4
           AND transform_version = $5 AND batch_number = 1
      `, [workspaceId, batchId, domain, Buffer.from(planSha256, 'hex'), transformVersion]);
      if (checkpoint?.record_count !== found.length) throw rulesMismatch();
      return found;
    });
    const rules = await withBatchRecordEncryption(keyProvider, encryption => openRules(encryption, workspaceId, rows));
    const prepared = prepareRules(rules, catalog, batchId, planSha256);
    if (!isDeepStrictEqual(rows.map(ruleCoordinates), prepared.map(record => record.row))) throw rulesMismatch();
    return prepared;
  }

  return {
    async readRules(workspaceId, planSha256) {
      const batchId = checkedBatchId(workspaceId, planSha256);
      const catalog = await catalogs.verifyCatalog(workspaceId, planSha256);
      const prepared = await readVerifiedRules(workspaceId, planSha256, batchId, catalog);
      return prepared.map(record => record.data);
    },

    async applyRulesImport(workspaceId, planSha256, source) {
      const batchId = checkedBatchId(workspaceId, planSha256);
      const { catalog: sourceCatalog, rules } = structuredClone(source);
      if (!sourceCatalog) throw rulesMismatch();
      const catalog = await catalogs.verifyCatalog(workspaceId, planSha256, sourceCatalog);
      const prepared = prepareRules(rules, catalog, batchId, planSha256);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealRules(encryption, workspaceId, prepared));
      const batch = pipelineRulesCheckpoint(workspaceId, planSha256, sealed.length);
      const checkpoint = await applyImportBatch(pool, workspaceId, batch,
        tx => writeRules(tx, workspaceId, batchId, catalog, planSha256, sealed));
      if (checkpoint.replayed) {
        const persisted = await readVerifiedRules(workspaceId, planSha256, batchId, catalog);
        if (!isDeepStrictEqual(persisted, prepared)) throw rulesMismatch();
      }
      return checkpoint;
    }
  };
}

export async function importLegacyPipelineRules(repository, directory, inventory, selection) {
  const chosen = { ...selection };
  const source = await readLegacyPipelineRouting(directory, inventory, chosen);
  return repository.applyRulesImport(chosen.workspaceId, chosen.planSha256, source);
}
