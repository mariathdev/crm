import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { verifyContactImportBatch } from '../contacts/messages.js';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { legacyContactBatchMetadata } from '../legacy/contact-import.js';
import { legacyInboxPlanSha256 } from '../legacy/inbox-batches.js';
import { legacyPipelinePlanSha256, readLegacyLeadPipelineBatch } from '../legacy/pipelines.js';
import { createPipelineCatalogRepository } from './catalog.js';
import { isPostgresWorkspaceId, postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const transformVersion = 1;
const domain = 'leads-funil';
const sha256Pattern = /^[0-9a-f]{64}$/;

function linksMismatch() {
  return Object.assign(new Error('O destino difere dos vínculos comerciais aceitos.'), { code: 'IMPORT_LEAD_LINKS_MISMATCH' });
}

function position(workspaceId, selection) {
  const { planSha256, catalogPlanSha256, sourceManifestSha256, batchSize, batchNumber } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || typeof planSha256 !== 'string' || !sha256Pattern.test(planSha256)
    || typeof catalogPlanSha256 !== 'string' || !sha256Pattern.test(catalogPlanSha256)
    || typeof sourceManifestSha256 !== 'string' || !sha256Pattern.test(sourceManifestSha256)
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || !Number.isSafeInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647) {
    throw new TypeError('Informe os dois planos e a posição aceita do lote comercial.');
  }
  if (legacyInboxPlanSha256(sourceManifestSha256, batchSize) !== planSha256
    || legacyPipelinePlanSha256(sourceManifestSha256) !== catalogPlanSha256) throw linksMismatch();
  const manifestSha256 = createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.lead-links', transformVersion, planSha256, catalogPlanSha256
  ])).digest('hex');
  const batchId = deterministicImportBatchId(['follow-leadz.crm.lead-links.batch', workspaceId, manifestSha256, batchNumber]);
  return { workspaceId, inboxPlanSha256: planSha256, catalogPlanSha256, sourceManifestSha256, batchSize, batchNumber, manifestSha256, batchId };
}

export function leadPipelineCheckpoint(workspaceId, selection, expectedCount) {
  return checkpointAt(position(workspaceId, selection), expectedCount);
}

function checkpointAt({ batchId, manifestSha256, batchNumber }, expectedCount) {
  return { batchId, manifestSha256, batchNumber, domain, transformVersion, expectedCount };
}

function prepareLinks(links, scope, catalog, contactBatchId) {
  if (!Array.isArray(links) || !links.length || links.length > 100) throw linksMismatch();
  const pipelines = new Map(catalog.catalog.pipelines.map((pipeline, index) => [pipeline.id, { ...pipeline, ordinal: index + 1 }]));
  const stages = new Map(catalog.catalog.stages.map((stage, index) => [stage.id, { ...stage, ordinal: index + 1 }]));
  const { batchId, inboxPlanSha256, catalogPlanSha256, sourceManifestSha256, batchSize, manifestSha256 } = scope;
  let previousId = 0n;
  return links.map(link => {
    const { leadId, pipelineId, stageId, outcome, pinned, routingState, routedRuleId, lostReason, value,
      pipelineSource, pipelineChannelId, pipelineEmailAccountId } = link;
    const pipeline = pipelines.get(pipelineId);
    const stage = stages.get(stageId);
    if (typeof leadId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(leadId) || BigInt(leadId) <= previousId
      || BigInt(leadId) > 9223372036854775807n || !pipeline || stage?.pipelineId !== pipelineId
      || !['open', 'won', 'lost'].includes(outcome) || typeof pinned !== 'boolean'
      || !['legacy', 'pending', 'manual', 'attributed'].includes(routingState)
      || (routedRuleId !== null && (typeof routedRuleId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(routedRuleId)))
      || [lostReason, pipelineSource, pipelineChannelId, pipelineEmailAccountId].some(field => field !== null && typeof field !== 'string')
      || (value !== null && (!Number.isFinite(value) || value < 0 || value > 1e12))) throw linksMismatch();
    previousId = BigInt(leadId);
    return {
      row: { leadId, batchId, contactBatchId, catalogBatchId: catalog.batchId, inboxPlanSha256, catalogPlanSha256, sourceManifestSha256, batchSize,
        manifestSha256, pipelineOrdinal: pipeline.ordinal, stageOrdinal: stage.ordinal },
      data: { leadId, pipelineId, stageId, outcome, pinned, routingState, routedRuleId, lostReason, value,
        pipelineSource, pipelineChannelId, pipelineEmailAccountId },
      archived: !pipeline.active
    };
  });
}

function coordinates({ leadId, batchId, contactBatchId, catalogBatchId, inboxPlanSha256, catalogPlanSha256,
  sourceManifestSha256, batchSize, manifestSha256, pipelineOrdinal, stageOrdinal }) {
  return { leadId, batchId, contactBatchId, catalogBatchId, inboxPlanSha256, catalogPlanSha256,
    sourceManifestSha256, batchSize, manifestSha256, pipelineOrdinal, stageOrdinal };
}

function envelopeContext(workspaceId, row) {
  return { workspaceId, purpose: 'lead-pipeline', recordId: JSON.stringify(Object.values(coordinates(row))) };
}

function readLinkRows(tx, { workspaceId, batchId = null, leadId = null }) {
  const checkpointNumber = leadId === null ? '' : `,
    (SELECT b.batch_number FROM crm.import_batches b
     WHERE b.workspace_id=lead_pipeline_links.workspace_id AND b.batch_id=lead_pipeline_links.batch_id
       AND b.domain=lead_pipeline_links.domain AND b.manifest_sha256=lead_pipeline_links.manifest_sha256
       AND b.transform_version=1 AND b.record_count=(SELECT count(*) FROM crm.lead_pipeline_links member
         WHERE member.workspace_id=b.workspace_id AND member.batch_id=b.batch_id)) AS "batchNumber"`;
  return tx.query(`
    SELECT contact_id::text AS "leadId", batch_id::text AS "batchId", contact_batch_id::text AS "contactBatchId",
           catalog_batch_id::text AS "catalogBatchId", pg_catalog.encode(inbox_plan_sha256, 'hex') AS "inboxPlanSha256",
           pg_catalog.encode(catalog_plan_sha256, 'hex') AS "catalogPlanSha256",
           pg_catalog.encode(source_manifest_sha256, 'hex') AS "sourceManifestSha256", inbox_batch_size AS "batchSize",
           pg_catalog.encode(manifest_sha256, 'hex') AS "manifestSha256", pipeline_id AS "pipelineOrdinal", stage_id AS "stageOrdinal",
           envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce, 'hex') AS nonce, pg_catalog.encode(tag, 'hex') AS tag,
           pg_catalog.encode(ciphertext, 'hex') AS ciphertext${checkpointNumber}
      FROM crm.lead_pipeline_links WHERE workspace_id=$1 AND ($2::uuid IS NULL OR batch_id=$2)
        AND ($3::bigint IS NULL OR contact_id=$3) ORDER BY contact_id
  `, [workspaceId, batchId, leadId]);
}

async function writeLinks(tx, scope, contactBatchId, catalog, contacts, sealed) {
  await contacts.assertUnchanged(tx);
  await catalog.assertUnchanged(tx);
  const { workspaceId, batchId, inboxPlanSha256, catalogPlanSha256, sourceManifestSha256, batchSize, manifestSha256 } = scope;
  const digest = hex => Buffer.from(hex, 'hex');
  const { rowCount } = await tx.query(`
    INSERT INTO crm.lead_pipeline_links (workspace_id, contact_id, batch_id, contact_batch_id, catalog_batch_id,
      inbox_plan_sha256, catalog_plan_sha256, manifest_sha256, source_manifest_sha256, inbox_batch_size,
      pipeline_id, stage_id, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1, "leadId", $2, $3, $4, $5, $6, $7, $8, $9, "pipelineOrdinal", "stageOrdinal", version, "keyId",
      pg_catalog.decode(nonce, 'hex'), pg_catalog.decode(tag, 'hex'), pg_catalog.decode(ciphertext, 'hex')
    FROM pg_catalog.jsonb_to_recordset($10::jsonb) AS data("leadId" bigint, "pipelineOrdinal" integer, "stageOrdinal" integer,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text)
  `, [workspaceId, batchId, contactBatchId, catalog.batchId, digest(inboxPlanSha256), digest(catalogPlanSha256),
    digest(manifestSha256), digest(sourceManifestSha256), batchSize, JSON.stringify(sealed)]);
  const { rows } = await readLinkRows(tx, scope);
  if (!isDeepStrictEqual(rows, sealed)) throw linksMismatch();
  return rowCount;
}

async function sealLinks(encryption, workspaceId, prepared) {
  const sealed = [];
  for (const { row, data } of prepared) {
    const context = envelopeContext(workspaceId, row);
    const envelope = await encryption.seal(context, data);
    if (!isDeepStrictEqual(await encryption.open(context, envelope), data)) throw linksMismatch();
    const { version, keyId, nonce, tag, ciphertext } = envelope;
    sealed.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return sealed;
}

async function openLinks(encryption, workspaceId, rows) {
  const links = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    const envelope = { version, keyId, nonce: Buffer.from(nonce, 'hex'), tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') };
    links.push(await encryption.open(envelopeContext(workspaceId, row), envelope));
  }
  return links;
}

/** O chamador offline seleciona a empresa em um manifesto autorizado. */
export function createLeadPipelineLinkRepository({ pool, keyProvider }) {
  const catalogs = createPipelineCatalogRepository({ pool, keyProvider });

  function verifyContacts(scope, ids, expected) {
    const { workspaceId, inboxPlanSha256, batchNumber } = scope;
    const batch = legacyContactBatchMetadata(workspaceId, inboxPlanSha256, batchNumber, ids.length);
    return verifyContactImportBatch({ pool, keyProvider }, workspaceId, batch, ids, expected);
  }

  async function readVerified(scope, ids, catalog, contactBatchId, contacts) {
    const { workspaceId, batchId, manifestSha256, batchNumber } = scope;
    const rows = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await contacts.assertUnchanged(tx);
      await catalog.assertUnchanged(tx);
      const { rows: found } = await readLinkRows(tx, scope);
      const { rows: [checkpoint] } = await tx.query(`
        SELECT record_count FROM crm.import_batches WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3
          AND manifest_sha256 = $4 AND transform_version = $5 AND batch_number = $6
      `, [workspaceId, batchId, domain, Buffer.from(manifestSha256, 'hex'), transformVersion, batchNumber]);
      if (checkpoint?.record_count !== ids.length || !isDeepStrictEqual(found.map(row => row.leadId), ids)) throw linksMismatch();
      return found;
    });
    const decoded = await withBatchRecordEncryption(keyProvider, encryption => openLinks(encryption, workspaceId, rows));
    const prepared = prepareLinks(decoded, scope, catalog, contactBatchId);
    if (!isDeepStrictEqual(rows.map(coordinates), prepared.map(record => record.row))) throw linksMismatch();
    return prepared;
  }

  return {
    async readContactInTransaction(tx, workspaceId, id, catalog) {
      const leadId = postgresRecordId(id);
      const { rows: [row] } = await readLinkRows(tx, { workspaceId, leadId });
      if (!row) return null;
      if (!catalog || row.catalogPlanSha256 !== catalog.planSha256 || row.catalogBatchId !== catalog.batchId
        || !Number.isInteger(row.batchNumber) || row.batchNumber < 1) throw linksMismatch();
      const scope = position(workspaceId, { planSha256: row.inboxPlanSha256, catalogPlanSha256: row.catalogPlanSha256,
        sourceManifestSha256: row.sourceManifestSha256, batchSize: row.batchSize, batchNumber: row.batchNumber });
      const { batchId: contactBatchId } = legacyContactBatchMetadata(workspaceId, scope.inboxPlanSha256, scope.batchNumber);
      if (scope.batchId !== row.batchId || contactBatchId !== row.contactBatchId) throw linksMismatch();
      const [link] = await withBatchRecordEncryption(keyProvider, encryption => openLinks(encryption, workspaceId, [row]));
      const [prepared] = prepareLinks([link], scope, catalog, contactBatchId);
      if (!isDeepStrictEqual(prepared.row, coordinates(row))) throw linksMismatch();
      return prepared.data;
    },
    async readBatch(workspaceId, selection) {
      const scope = position(workspaceId, selection);
      const { rows } = await withWorkspaceTransaction(pool, workspaceId, tx => readLinkRows(tx, scope));
      if (!rows.length) throw linksMismatch();
      const ids = rows.map(row => row.leadId);
      const { batchId } = legacyContactBatchMetadata(workspaceId, scope.inboxPlanSha256, scope.batchNumber, ids.length);
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256);
      const contacts = await verifyContacts(scope, ids);
      const prepared = await readVerified(scope, ids, catalog, batchId, contacts);
      return { links: prepared.map(record => record.data), archivedLeadCount: prepared.filter(record => record.archived).length };
    },
    async applyLinkImport(workspaceId, selection, source) {
      const scope = position(workspaceId, selection);
      const { catalog: expectedCatalog, contacts: expectedContacts, links } = structuredClone(source);
      if (!expectedCatalog || !Array.isArray(expectedContacts)) throw linksMismatch();
      const catalog = await catalogs.verifyCatalog(workspaceId, scope.catalogPlanSha256, expectedCatalog);
      const { batchId: contactBatchId } = legacyContactBatchMetadata(workspaceId, scope.inboxPlanSha256, scope.batchNumber, expectedContacts.length);
      const prepared = prepareLinks(links, scope, catalog, contactBatchId);
      const ids = prepared.map(record => record.row.leadId);
      const contacts = await verifyContacts(scope, ids, expectedContacts);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealLinks(encryption, workspaceId, prepared));
      const checkpoint = await applyImportBatch(pool, workspaceId, checkpointAt(scope, sealed.length),
        tx => writeLinks(tx, scope, contactBatchId, catalog, contacts, sealed));
      if (checkpoint.replayed) {
        const persisted = await readVerified(scope, ids, catalog, contactBatchId, contacts);
        if (!isDeepStrictEqual(persisted, prepared)) throw linksMismatch();
      }
      return { checkpoint, archivedLeadCount: prepared.filter(record => record.archived).length };
    }
  };
}

export async function importLegacyLeadPipelineLinks(repository, directory, inventory, selection) {
  const { batchSize = 100, ...rest } = selection ?? {};
  const chosen = { ...rest, batchSize };
  const { sourceManifestSha256, ...source } = await readLegacyLeadPipelineBatch(directory, inventory, chosen);
  return repository.applyLinkImport(chosen.workspaceId, { ...chosen, sourceManifestSha256 }, source);
}
