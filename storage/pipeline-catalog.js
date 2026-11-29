import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from './import-batches.js';
import { readLegacyPipelineCatalog } from './legacy-pipelines.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from './postgres.js';
import { withBatchRecordEncryption } from './record-encryption.js';

const transformVersion = 1;
const domain = 'catalogo-funis';

function catalogMismatch() {
  return Object.assign(new Error('O destino difere do catálogo de funis aceito.'), { code: 'IMPORT_PIPELINE_CATALOG_MISMATCH' });
}

function catalogBatchId(workspaceId, planSha256) {
  return deterministicImportBatchId(['follow-leadz.crm.pipeline-catalog', transformVersion, workspaceId, planSha256]);
}

export function pipelineCatalogCheckpoint(workspaceId, planSha256, expectedCount) {
  return { batchId: catalogBatchId(workspaceId, planSha256), domain, batchNumber: 1, transformVersion, manifestSha256: planSha256, expectedCount };
}

function checkedBatchId(workspaceId, planSha256) {
  if (!isPostgresWorkspaceId(workspaceId) || typeof planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(planSha256)) {
    throw new TypeError('Informe a empresa e o plano aceito do catálogo de funis.');
  }
  return catalogBatchId(workspaceId, planSha256);
}

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && !value.includes('\0');
}

function isIsoDate(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function prepareCatalog(catalog, batchId) {
  const { pipelines, stages } = catalog ?? {};
  if (!Array.isArray(pipelines) || !pipelines.length || !Array.isArray(stages) || !stages.length) throw catalogMismatch();
  const byPipeline = new Map();
  const pipelineRecords = pipelines.map((pipeline, index) => {
    const { id, name, description, color, createdAt, updatedAt, active, isDefault, synthesized = false } = pipeline;
    const validDates = synthesized ? createdAt === null && updatedAt === null : isIsoDate(createdAt) && isIsoDate(updatedAt);
    if (!isId(id) || typeof name !== 'string' || !name.length || typeof description !== 'string'
      || typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color) || !validDates || typeof synthesized !== 'boolean'
      || typeof active !== 'boolean' || typeof isDefault !== 'boolean' || (isDefault && !active) || byPipeline.has(id)) {
      throw catalogMismatch();
    }
    const rowId = index + 1;
    byPipeline.set(id, rowId);
    return {
      row: { kind: 'pipeline', rowId, pipelineRowId: null, batchId, position: null, outcome: null, active, isDefault },
      data: { id, name, description, color, createdAt, updatedAt, active, isDefault, synthesized }
    };
  });
  const stageIds = new Set();
  const positions = new Set();
  const coveredPipelines = new Set();
  const stageRecords = stages.map((stage, index) => {
    const { id, pipelineId, name, position, outcome, synthesized = false } = stage;
    const pipelineRowId = byPipeline.get(pipelineId);
    const coordinate = `${pipelineRowId}:${position}`;
    if (!isId(id) || !pipelineRowId || typeof name !== 'string' || !name.length || typeof synthesized !== 'boolean'
      || !Number.isSafeInteger(position) || position < 0 || ![null, 'won', 'lost'].includes(outcome)
      || stageIds.has(id) || positions.has(coordinate)) throw catalogMismatch();
    stageIds.add(id);
    positions.add(coordinate);
    coveredPipelines.add(pipelineRowId);
    return {
      row: { kind: 'stage', rowId: index + 1, pipelineRowId, batchId, position: String(position), outcome, active: null, isDefault: null },
      data: { id, pipelineId, name, position, outcome, synthesized }
    };
  });
  if (coveredPipelines.size !== pipelines.length || !byPipeline.has('default')
    || pipelineRecords.filter(({ data }) => data.isDefault).length !== 1) throw catalogMismatch();
  return [...pipelineRecords, ...stageRecords];
}

// SQLite allows user-supplied stage IDs. Keep them in ciphertext and use local ordinals for relational keys.
function envelopeContext(workspaceId, row) {
  const { kind, rowId, pipelineRowId, batchId, position, outcome, active, isDefault } = row;
  return {
    workspaceId, purpose: kind === 'pipeline' ? 'pipeline-catalog' : 'pipeline-stage',
    recordId: JSON.stringify([batchId, rowId, pipelineRowId, position, outcome, active, isDefault])
  };
}

function catalogCoordinates({ kind, rowId, pipelineRowId, batchId, position, outcome, active, isDefault }) {
  return { kind, rowId, pipelineRowId, batchId, position, outcome, active, isDefault };
}

function readCatalogRows(tx, workspaceId) {
  return tx.query(`
    SELECT 'pipeline' AS kind, id AS "rowId", NULL::integer AS "pipelineRowId", batch_id::text AS "batchId",
      NULL::text AS position, NULL::text AS outcome, active, is_default AS "isDefault",
      envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce, 'hex') AS nonce,
      pg_catalog.encode(tag, 'hex') AS tag, pg_catalog.encode(ciphertext, 'hex') AS ciphertext
    FROM crm.pipeline_catalog WHERE workspace_id = $1
    UNION ALL
    SELECT 'stage', id, pipeline_id, batch_id::text, position::text, outcome, NULL::boolean, NULL::boolean,
      envelope_version, key_id, pg_catalog.encode(nonce, 'hex'), pg_catalog.encode(tag, 'hex'), pg_catalog.encode(ciphertext, 'hex')
    FROM crm.pipeline_catalog_stages WHERE workspace_id = $1
    ORDER BY kind, "rowId"
  `, [workspaceId]);
}

async function readCatalogSnapshot(tx, workspaceId, batchId, planSha256) {
  const { rows } = await readCatalogRows(tx, workspaceId);
  const { rows: [checkpoint] } = await tx.query(`
    SELECT record_count FROM crm.import_batches
     WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3 AND manifest_sha256 = $4
       AND transform_version = $5 AND batch_number = 1
  `, [workspaceId, batchId, domain, Buffer.from(planSha256, 'hex'), transformVersion]);
  if (!rows.length || rows.some(row => row.batchId !== batchId) || checkpoint?.record_count !== rows.length) throw catalogMismatch();
  return rows;
}

async function writeCatalog(tx, workspaceId, batchId, sealed) {
  const pipeline = await tx.query(`
    INSERT INTO crm.pipeline_catalog (workspace_id, id, batch_id, active, is_default,
      envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1, "rowId", $2, active, "isDefault", version, "keyId",
      pg_catalog.decode(nonce, 'hex'), pg_catalog.decode(tag, 'hex'), pg_catalog.decode(ciphertext, 'hex')
    FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS data("rowId" integer, active boolean, "isDefault" boolean,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text)
  `, [workspaceId, batchId, JSON.stringify(sealed.filter(row => row.kind === 'pipeline'))]);
  const stages = await tx.query(`
    INSERT INTO crm.pipeline_catalog_stages (workspace_id, id, pipeline_id, batch_id, position, outcome,
      envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1, "rowId", "pipelineRowId", $2, position, outcome, version, "keyId",
      pg_catalog.decode(nonce, 'hex'), pg_catalog.decode(tag, 'hex'), pg_catalog.decode(ciphertext, 'hex')
    FROM pg_catalog.jsonb_to_recordset($3::jsonb) AS data("rowId" integer, "pipelineRowId" integer, position bigint,
      outcome text, version smallint, "keyId" text, nonce text, tag text, ciphertext text)
  `, [workspaceId, batchId, JSON.stringify(sealed.filter(row => row.kind === 'stage'))]);
  const { rows } = await readCatalogRows(tx, workspaceId);
  if (!isDeepStrictEqual(rows, sealed)) throw catalogMismatch();
  return pipeline.rowCount + stages.rowCount;
}

async function sealCatalog(encryption, workspaceId, prepared) {
  const sealed = [];
  for (const { row, data } of prepared) {
    const context = envelopeContext(workspaceId, row);
    const envelope = await encryption.seal(context, data);
    // Prove that the key for new writes is also available through the read catalog.
    if (!isDeepStrictEqual(await encryption.open(context, envelope), data)) throw catalogMismatch();
    const { version, keyId, nonce, tag, ciphertext } = envelope;
    sealed.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return sealed;
}

async function openCatalog(encryption, workspaceId, rows) {
  const catalog = { pipelines: [], stages: [] };
  const parentIds = new Map();
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    const envelope = { version, keyId, nonce: Buffer.from(nonce, 'hex'), tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') };
    const data = await encryption.open(envelopeContext(workspaceId, row), envelope);
    if (row.kind === 'pipeline') {
      if (!data || data.active !== row.active || data.isDefault !== row.isDefault) throw catalogMismatch();
      parentIds.set(row.rowId, data.id);
      catalog.pipelines.push(data);
    } else {
      if (!data || parentIds.get(row.pipelineRowId) !== data.pipelineId || String(data.position) !== row.position
        || data.outcome !== row.outcome) throw catalogMismatch();
      catalog.stages.push(data);
    }
  }
  return catalog;
}

/** O chamador já autorizou a empresa. O repositório é usado pelos ensaios offline de migração e restauro. */
export function createPipelineCatalogRepository({ pool, keyProvider }) {
  async function readCatalog(workspaceId, expectedBatchId, expectedRecords) {
    const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx => readCatalogRows(tx, workspaceId));
    if (expectedBatchId !== undefined && (!rows.length || rows.some(row => row.batchId !== expectedBatchId))) throw catalogMismatch();
    if (expectedRecords && !isDeepStrictEqual(rows.map(catalogCoordinates), expectedRecords.map(record => record.row))) {
      throw catalogMismatch();
    }
    return withBatchRecordEncryption(keyProvider, encryption => openCatalog(encryption, workspaceId, rows));
  }

  return {
    readCatalog(workspaceId, expectedBatchId) { return readCatalog(workspaceId, expectedBatchId); },
    async readOperationalCatalog(workspaceId) {
      const snapshot = await withWorkspaceTransaction(pool, workspaceId, async tx => {
        const { rows: checkpoints } = await tx.query(`SELECT batch_id::text,pg_catalog.encode(manifest_sha256,'hex') AS digest,record_count
          FROM crm.import_batches WHERE workspace_id=$1 AND domain=$2 AND batch_number=1 AND transform_version=$3
          LIMIT 2`, [workspaceId, domain, transformVersion]);
        if (!checkpoints.length) {
          const { rows } = await readCatalogRows(tx, workspaceId);
          if (rows.length) throw catalogMismatch();
          return null;
        }
        if (checkpoints.length !== 1) throw catalogMismatch();
        const { batch_id: batchId, digest } = checkpoints[0];
        if (checkedBatchId(workspaceId, digest) !== batchId) throw catalogMismatch();
        return { batchId, planSha256: digest, rows: await readCatalogSnapshot(tx, workspaceId, batchId, digest) };
      });
      if (!snapshot) return null;
      const { batchId, planSha256, rows } = snapshot;
      const catalog = await withBatchRecordEncryption(keyProvider, encryption => openCatalog(encryption, workspaceId, rows));
      const prepared = prepareCatalog(catalog, batchId);
      if (!isDeepStrictEqual(rows.map(catalogCoordinates), prepared.map(record => record.row))) throw catalogMismatch();
      return { batchId, planSha256, catalog };
    },
    async verifyCatalog(workspaceId, planSha256, expected) {
      const batchId = checkedBatchId(workspaceId, planSha256);
      const rows = await withWorkspaceTransaction(pool, workspaceId, tx => readCatalogSnapshot(tx, workspaceId, batchId, planSha256));
      const catalog = await withBatchRecordEncryption(keyProvider, encryption => openCatalog(encryption, workspaceId, rows));
      const prepared = prepareCatalog(catalog, batchId);
      if (!isDeepStrictEqual(rows.map(catalogCoordinates), prepared.map(record => record.row))
        || (expected !== undefined && !isDeepStrictEqual(prepared, prepareCatalog(expected, batchId)))) throw catalogMismatch();
      return {
        batchId, catalog,
        async assertUnchanged(tx) {
          if (!isDeepStrictEqual(await readCatalogSnapshot(tx, workspaceId, batchId, planSha256), rows)) throw catalogMismatch();
        }
      };
    },
    async applyCatalogImport(workspaceId, planSha256, catalog) {
      const batchId = checkedBatchId(workspaceId, planSha256);
      const prepared = prepareCatalog(catalog, batchId);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealCatalog(encryption, workspaceId, prepared));
      const batch = pipelineCatalogCheckpoint(workspaceId, planSha256, prepared.length);
      const checkpoint = await applyImportBatch(pool, workspaceId, batch, tx => writeCatalog(tx, workspaceId, batchId, sealed));
      if (checkpoint.replayed) {
        const persisted = prepareCatalog(await readCatalog(workspaceId, batchId, prepared), batchId);
        if (!isDeepStrictEqual(persisted, prepared)) throw catalogMismatch();
      }
      return checkpoint;
    }
  };
}

/** Conecta o catálogo selecionado na cópia congelada ao repositório cifrado. */
export async function importLegacyPipelineCatalog(repository, directory, inventory, selection) {
  const selected = { ...selection };
  const { workspaceId, planSha256 } = selected;
  const catalog = await readLegacyPipelineCatalog(directory, inventory, selected);
  return repository.applyCatalogImport(workspaceId, planSha256, catalog);
}
