import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { hasImportedActors, identityBatchId, isLegacyActorId } from '../import/memberships.js';
import { commercialEventCatalog, legacyCommercialPlanSha256, readLegacyHandlingSessionBatch } from '../legacy/commercial-events.js';
import { legacyPipelinePlanSha256 } from '../legacy/pipelines.js';
import { legacyId, legacyUtcMillis } from '../legacy/snapshot.js';
import { createPipelineCatalogRepository } from '../pipelines/catalog.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'sessoes-atendimento';
const transformVersion = 1;
const sha256Pattern = /^[0-9a-f]{64}$/;

function mismatch() {
  return Object.assign(new Error('O destino diverge do lote aceito de sessões de atendimento.'), { code: 'IMPORT_HANDLING_SESSIONS_MISMATCH' });
}

function position(workspaceId, selection) {
  const { sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchNumber, batchSize = 100 } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || [sourceManifestSha256, catalogPlanSha256, commercialPlanSha256].some(digest => typeof digest !== 'string' || !sha256Pattern.test(digest))) {
    throw new TypeError('Informe a empresa, a raiz e a posição no plano aceito de atendimento.');
  }
  if (legacyPipelinePlanSha256(sourceManifestSha256) !== catalogPlanSha256
    || legacyCommercialPlanSha256(catalogPlanSha256, batchSize) !== commercialPlanSha256) throw mismatch();
  const { batchId } = handlingSessionCheckpoint(workspaceId, commercialPlanSha256, batchNumber);
  return { workspaceId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchNumber, batchId,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256) };
}

export function handlingSessionCheckpoint(workspaceId, manifestSha256, batchNumber, expectedCount) {
  const batchId = deterministicImportBatchId(['follow-leadz.crm.handling-session-batch', transformVersion, workspaceId, manifestSha256, batchNumber]);
  return { batchId, batchNumber, manifestSha256, domain, transformVersion, expectedCount };
}

function positionFields({ id, leadId, startedMs, endedMs, pipelineOrdinal, batchId, catalogBatchId, identityBatchId,
  sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchPosition }) {
  return { id, leadId, startedMs, endedMs, pipelineOrdinal, batchId, catalogBatchId, identityBatchId,
    sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchPosition };
}

function context(workspaceId, row) {
  return { workspaceId, purpose: 'handling-session', recordId: JSON.stringify(Object.values(positionFields(row))) };
}

function prepareSessions(sessions, scope, catalog) {
  if (!Array.isArray(sessions) || !sessions.length || sessions.length > scope.batchSize) throw mismatch();
  const { pipelines } = commercialEventCatalog(catalog.catalog);
  const seen = new Set();
  let previousTime = -Infinity;
  let previousId = 0n;
  const { batchId, identityBatchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize } = scope;
  return sessions.map((session, index) => {
    const { id, leadId, at, endedAt, sourceStartedAt, sourceEndedAt, pipelineId, pipelineOrdinal, userId, userName, channelId } = session;
    let start, end;
    try {
      if ([id, leadId].some(value => typeof value !== 'string' || legacyId(value) !== value)) throw mismatch();
      start = legacyUtcMillis(sourceStartedAt);
      end = sourceEndedAt === null ? null : legacyUtcMillis(sourceEndedAt);
    } catch { throw mismatch(); }
    const numericId = BigInt(id);
    if (seen.has(id) || start < previousTime || (start === previousTime && numericId <= previousId) || new Date(start).toISOString() !== at
      || (end === null ? null : new Date(end).toISOString()) !== endedAt || !pipelines.has(pipelineId) || pipelines.get(pipelineId) !== pipelineOrdinal
      || !isLegacyActorId(userId) || [userName, channelId].some(value => value !== null && typeof value !== 'string')) throw mismatch();
    seen.add(id);
    previousTime = start;
    previousId = numericId;
    return {
      row: { id, leadId, startedMs: String(start), endedMs: end === null ? null : String(end), pipelineOrdinal, batchId,
        catalogBatchId: catalog.batchId, identityBatchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchPosition: index + 1 },
      data: { id, leadId, at, endedAt, pipelineOrdinal, sourceStartedAt, sourceEndedAt, pipelineId, userId, userName, channelId }
    };
  });
}

function readRows(tx, { workspaceId, batchId }) {
  return tx.query(`SELECT session_id::text AS id, contact_id::text AS "leadId", started_at_ms::text AS "startedMs", ended_at_ms::text AS "endedMs",
    pipeline_id AS "pipelineOrdinal", batch_id::text AS "batchId", catalog_batch_id::text AS "catalogBatchId", identity_batch_id::text AS "identityBatchId",
    pg_catalog.encode(source_manifest_sha256, 'hex') AS "sourceManifestSha256", pg_catalog.encode(catalog_plan_sha256, 'hex') AS "catalogPlanSha256",
    pg_catalog.encode(history_plan_sha256, 'hex') AS "commercialPlanSha256", batch_size AS "batchSize", batch_position AS "batchPosition",
    envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce, 'hex') AS nonce, pg_catalog.encode(tag, 'hex') AS tag,
    pg_catalog.encode(ciphertext, 'hex') AS ciphertext FROM crm.handling_sessions WHERE workspace_id = $1 AND batch_id = $2 ORDER BY batch_position
  `, [workspaceId, batchId]);
}

async function verifyParents(tx, scope, catalog, prepared) {
  await catalog.assertUnchanged(tx);
  if (!await hasImportedActors(tx, scope, prepared.map(({ data }) => data.userId))) throw mismatch();
}

async function writeSessions(tx, scope, catalog, prepared, sealed) {
  await verifyParents(tx, scope, catalog, prepared);
  const { workspaceId, batchId, identityBatchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize } = scope;
  const { rowCount } = await tx.query(`INSERT INTO crm.handling_sessions (workspace_id, session_id, contact_id, started_at_ms, ended_at_ms,
      pipeline_id, batch_id, catalog_batch_id, identity_batch_id, source_manifest_sha256, catalog_plan_sha256, history_plan_sha256, batch_size, batch_position,
      envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1, id, "leadId", "startedMs", "endedMs", "pipelineOrdinal", $2, $3, $4, $5, $6, $7, $8, "batchPosition", version, "keyId",
      pg_catalog.decode(nonce, 'hex'), pg_catalog.decode(tag, 'hex'), pg_catalog.decode(ciphertext, 'hex')
    FROM pg_catalog.jsonb_to_recordset($9::jsonb) AS data(id bigint, "leadId" bigint, "startedMs" bigint, "endedMs" bigint,
      "pipelineOrdinal" integer, "batchPosition" integer, version smallint, "keyId" text, nonce text, tag text, ciphertext text)
  `, [workspaceId, batchId, catalog.batchId, identityBatchId, Buffer.from(sourceManifestSha256, 'hex'),
    Buffer.from(catalogPlanSha256, 'hex'), Buffer.from(commercialPlanSha256, 'hex'), batchSize, JSON.stringify(sealed)]);
  if (!isDeepStrictEqual((await readRows(tx, scope)).rows, sealed)) throw mismatch();
  return rowCount;
}

async function sealSessions(encryption, workspaceId, prepared) {
  const rows = [];
  for (const { row, data } of prepared) {
    const aad = context(workspaceId, row);
    const envelope = await encryption.seal(aad, data);
    if (!isDeepStrictEqual(await encryption.open(aad, envelope), data)) throw mismatch();
    const { version, keyId, nonce, tag, ciphertext } = envelope;
    rows.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return rows;
}

async function openSessions(encryption, workspaceId, rows) {
  const sessions = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    sessions.push(await encryption.open(context(workspaceId, row), { version, keyId, nonce: Buffer.from(nonce, 'hex'),
      tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') }));
  }
  return sessions;
}

/** Porta offline para a carga de sessões de uma empresa já autorizada. */
export function createHandlingSessionRepository({ pool, keyProvider }) {
  const catalogs = createPipelineCatalogRepository({ pool, keyProvider });

  async function readVerified(scope, catalog) {
    const { workspaceId, batchId, batchNumber, commercialPlanSha256 } = scope;
    const rows = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      const { rows: found } = await readRows(tx, scope);
      const { rows: [checkpoint] } = await tx.query(`SELECT record_count FROM crm.import_batches
        WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3 AND manifest_sha256 = $4 AND transform_version = $5 AND batch_number = $6
      `, [workspaceId, batchId, domain, Buffer.from(commercialPlanSha256, 'hex'), transformVersion, batchNumber]);
      if (!found.length || checkpoint?.record_count !== found.length) throw mismatch();
      return found;
    });
    const decoded = await withBatchRecordEncryption(keyProvider, encryption => openSessions(encryption, workspaceId, rows));
    const prepared = prepareSessions(decoded, scope, catalog);
    if (!isDeepStrictEqual(rows.map(positionFields), prepared.map(({ row }) => row))) throw mismatch();
    await withWorkspaceTransaction(pool, workspaceId, tx => verifyParents(tx, scope, catalog, prepared));
    return prepared;
  }

  return {
    async readBatch(workspaceId, selection) {
      const scope = position(workspaceId, selection);
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      return (await readVerified(scope, catalog)).map(({ data }) => data);
    },
    async applySessionImport(workspaceId, selection, sessions) {
      const scope = position(workspaceId, selection);
      const source = structuredClone(sessions);
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      const prepared = prepareSessions(source, scope, catalog);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealSessions(encryption, workspaceId, prepared));
      const { batchNumber, commercialPlanSha256: manifestSha256 } = scope;
      const checkpoint = await applyImportBatch(pool, workspaceId,
        handlingSessionCheckpoint(workspaceId, manifestSha256, batchNumber, sealed.length),
        tx => writeSessions(tx, scope, catalog, prepared, sealed));
      if (checkpoint.replayed && !isDeepStrictEqual(await readVerified(scope, catalog), prepared)) throw mismatch();
      return checkpoint;
    }
  };
}

export async function importLegacyHandlingSessions(repository, directory, inventory, selection) {
  const chosen = { ...selection };
  const { sessions, sourceManifestSha256 } = await readLegacyHandlingSessionBatch(directory, inventory, chosen);
  return repository.applySessionImport(chosen.workspaceId, { ...chosen, sourceManifestSha256 }, sessions);
}
