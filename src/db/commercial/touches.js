import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { commercialTouchFields, legacyCommercialPlanSha256, readLegacyCommercialTouchBatch } from '../legacy/commercial-events.js';
import { legacyPipelinePlanSha256 } from '../legacy/pipelines.js';
import { legacyId, legacyUtcMillis } from '../legacy/snapshot.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'toques-comerciais';
const transformVersion = 1;
const sha256Pattern = /^[0-9a-f]{64}$/;

function touchesMismatch() {
  return Object.assign(new Error('O destino diverge do lote aceito de toques da empresa.'), { code: 'IMPORT_COMMERCIAL_TOUCHES_MISMATCH' });
}

function position(workspaceId, selection) {
  const { catalogPlanSha256, commercialPlanSha256, sourceManifestSha256, batchNumber, batchSize = 100 } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || [catalogPlanSha256, commercialPlanSha256, sourceManifestSha256].some(digest => typeof digest !== 'string' || !sha256Pattern.test(digest))) {
    throw new TypeError('Informe a empresa, a raiz e a posição no plano aceito dos toques.');
  }
  if (legacyPipelinePlanSha256(sourceManifestSha256) !== catalogPlanSha256
    || legacyCommercialPlanSha256(catalogPlanSha256, batchSize) !== commercialPlanSha256) throw touchesMismatch();
  const { batchId } = commercialTouchCheckpoint(workspaceId, commercialPlanSha256, batchNumber);
  return { workspaceId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchNumber, batchId };
}

export function commercialTouchCheckpoint(workspaceId, manifestSha256, batchNumber, expectedCount) {
  const batchId = deterministicImportBatchId(['follow-leadz.crm.touch-batch', transformVersion, workspaceId, manifestSha256, batchNumber]);
  return { batchId, batchNumber, manifestSha256, domain, transformVersion, expectedCount };
}

function prepareTouches(touches, scope) {
  if (!Array.isArray(touches) || !touches.length || touches.length > scope.batchSize) throw touchesMismatch();
  const seen = new Set();
  let previousTime = -Infinity;
  let previousId = 0n;
  const { batchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize } = scope;
  return touches.map((touch, index) => {
    const { id, leadId, at, sourceOccurredAt, signals } = touch;
    let time;
    try {
      if (typeof id !== 'string' || typeof leadId !== 'string') throw touchesMismatch();
      legacyId(id);
      legacyId(leadId);
      time = legacyUtcMillis(sourceOccurredAt);
    } catch { throw touchesMismatch(); }
    const numericId = BigInt(id);
    if (seen.has(id) || time < previousTime || (time === previousTime && numericId <= previousId) || new Date(time).toISOString() !== at
      || !signals || Object.keys(signals).length !== commercialTouchFields.length
      || commercialTouchFields.some(field => !Object.hasOwn(signals, field) || (signals[field] !== null && typeof signals[field] !== 'string'))) {
      throw touchesMismatch();
    }
    seen.add(id);
    previousTime = time;
    previousId = numericId;
    return {
      row: { id, leadId, atMs: String(time), batchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256,
        batchSize, batchPosition: index + 1 },
      data: { id, leadId, at, sourceOccurredAt, signals }
    };
  });
}

function coordinates({ id, leadId, atMs, batchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchPosition }) {
  return { id, leadId, atMs, batchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize, batchPosition };
}

function envelopeContext(workspaceId, row) {
  return { workspaceId, purpose: 'commercial-touch', recordId: JSON.stringify(Object.values(coordinates(row))) };
}

const touchColumns = `touch_id::text AS id, contact_id::text AS "leadId", occurred_at_ms::text AS "atMs", batch_id::text AS "batchId",
           pg_catalog.encode(source_manifest_sha256, 'hex') AS "sourceManifestSha256",
           pg_catalog.encode(catalog_plan_sha256, 'hex') AS "catalogPlanSha256",
           pg_catalog.encode(history_plan_sha256, 'hex') AS "commercialPlanSha256", batch_size AS "batchSize", batch_position AS "batchPosition",
           envelope_version AS version, key_id AS "keyId", pg_catalog.encode(nonce, 'hex') AS nonce, pg_catalog.encode(tag, 'hex') AS tag,
           pg_catalog.encode(ciphertext, 'hex') AS ciphertext`;

function readRows(tx, { workspaceId, batchId }) {
  return tx.query(`SELECT ${touchColumns}
      FROM crm.commercial_touches WHERE workspace_id = $1 AND batch_id = $2 ORDER BY batch_position
  `, [workspaceId, batchId]);
}

async function writeTouches(tx, scope, sealed) {
  const { workspaceId, batchId, sourceManifestSha256, catalogPlanSha256, commercialPlanSha256, batchSize } = scope;
  const sourceDigest = Buffer.from(sourceManifestSha256, 'hex');
  const leadIds = [...new Set(sealed.map(row => row.leadId))];
  const { rowCount: leads } = await tx.query(`SELECT 1 FROM crm.lead_pipeline_links
    WHERE workspace_id = $1 AND source_manifest_sha256 = $2 AND contact_id = ANY($3::bigint[])
  `, [workspaceId, sourceDigest, leadIds]);
  if (leads !== leadIds.length) throw touchesMismatch();
  const { rowCount } = await tx.query(`
    INSERT INTO crm.commercial_touches (workspace_id, touch_id, contact_id, occurred_at_ms, batch_id, source_manifest_sha256,
      catalog_plan_sha256, history_plan_sha256, batch_size, batch_position, envelope_version, key_id, nonce, tag, ciphertext)
    SELECT $1, id, "leadId", "atMs", $2, $3, $4, $5, $6, "batchPosition", version, "keyId",
      pg_catalog.decode(nonce, 'hex'), pg_catalog.decode(tag, 'hex'), pg_catalog.decode(ciphertext, 'hex')
    FROM pg_catalog.jsonb_to_recordset($7::jsonb) AS data(id bigint, "leadId" bigint, "atMs" bigint, "batchPosition" integer,
      version smallint, "keyId" text, nonce text, tag text, ciphertext text)
  `, [workspaceId, batchId, sourceDigest, Buffer.from(catalogPlanSha256, 'hex'), Buffer.from(commercialPlanSha256, 'hex'),
    batchSize, JSON.stringify(sealed)]);
  const { rows } = await readRows(tx, scope);
  if (!isDeepStrictEqual(rows, sealed)) throw touchesMismatch();
  return rowCount;
}

async function sealTouches(encryption, workspaceId, prepared) {
  const sealed = [];
  for (const { row, data } of prepared) {
    const context = envelopeContext(workspaceId, row);
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(context, data);
    const verified = await encryption.open(context, { version, keyId, nonce, tag, ciphertext });
    if (!isDeepStrictEqual(verified, data)) throw touchesMismatch();
    sealed.push({ ...row, version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') });
  }
  return sealed;
}

async function openTouches(encryption, workspaceId, rows) {
  const decoded = [];
  for (const row of rows) {
    const { version, keyId, nonce, tag, ciphertext } = row;
    decoded.push(await encryption.open(envelopeContext(workspaceId, row), {
      version, keyId, nonce: Buffer.from(nonce, 'hex'), tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex')
    }));
  }
  return decoded;
}

/** Verifica referências de uma página dependente sem buscar chaves na transação de escrita. */
export async function verifyCommercialTouchReferences({ pool, keyProvider }, workspaceId, sourceManifestSha256, ids) {
  if (!ids.length) return { touches: new Map(), async assertUnchanged() {} };
  const selected = [...ids];
  async function snapshot(tx) {
    const { rows } = await tx.query(`SELECT ${touchColumns} FROM crm.commercial_touches
      WHERE workspace_id = $1 AND source_manifest_sha256 = $2 AND touch_id = ANY($3::bigint[]) ORDER BY touch_id
    `, [workspaceId, Buffer.from(sourceManifestSha256, 'hex'), selected]);
    if (rows.length !== selected.length) throw touchesMismatch();
    return rows;
  }
  const rows = await withWorkspaceTransaction(pool, workspaceId, snapshot);
  const data = await withBatchRecordEncryption(keyProvider, encryption => openTouches(encryption, workspaceId, rows));
  const touches = new Map(data.map((touch, index) => {
    const row = rows[index];
    if (touch.id !== row.id || touch.leadId !== row.leadId || String(Date.parse(touch.at)) !== row.atMs) throw touchesMismatch();
    return [row.id, touch];
  }));
  return { touches, async assertUnchanged(tx) { if (!isDeepStrictEqual(await snapshot(tx), rows)) throw touchesMismatch(); } };
}

/** O chamador offline seleciona a empresa e o manifesto autorizado. */
export function createCommercialTouchRepository({ pool, keyProvider }) {
  async function readVerified(scope) {
    const { workspaceId, batchId, batchNumber, commercialPlanSha256 } = scope;
    const rows = await withWorkspaceTransaction(pool, workspaceId, async tx => {
      const { rows: found } = await readRows(tx, scope);
      const { rows: [checkpoint] } = await tx.query(`SELECT record_count FROM crm.import_batches
        WHERE workspace_id = $1 AND batch_id = $2 AND domain = $3 AND manifest_sha256 = $4
          AND transform_version = $5 AND batch_number = $6
      `, [workspaceId, batchId, domain, Buffer.from(commercialPlanSha256, 'hex'), transformVersion, batchNumber]);
      if (!found.length || checkpoint?.record_count !== found.length) throw touchesMismatch();
      return found;
    });
    const decoded = await withBatchRecordEncryption(keyProvider, encryption => openTouches(encryption, workspaceId, rows));
    const prepared = prepareTouches(decoded, scope);
    if (!isDeepStrictEqual(rows.map(coordinates), prepared.map(record => record.row))) throw touchesMismatch();
    return prepared;
  }
  return {
    async readBatch(workspaceId, selection) {
      return (await readVerified(position(workspaceId, selection))).map(record => record.data);
    },
    async applyTouchImport(workspaceId, selection, touches) {
      const scope = position(workspaceId, selection);
      const prepared = prepareTouches(structuredClone(touches), scope);
      const sealed = await withBatchRecordEncryption(keyProvider, encryption => sealTouches(encryption, workspaceId, prepared));
      const { batchNumber, commercialPlanSha256: manifestSha256 } = scope;
      const checkpoint = await applyImportBatch(pool, workspaceId,
        commercialTouchCheckpoint(workspaceId, manifestSha256, batchNumber, sealed.length), tx => writeTouches(tx, scope, sealed));
      if (checkpoint.replayed && !isDeepStrictEqual(await readVerified(scope), prepared)) throw touchesMismatch();
      return checkpoint;
    }
  };
}

export async function importLegacyCommercialTouches(repository, directory, inventory, selection) {
  const chosen = { ...selection };
  const { touches, sourceManifestSha256 } = await readLegacyCommercialTouchBatch(directory, inventory, chosen);
  return repository.applyTouchImport(chosen.workspaceId, { ...chosen, sourceManifestSha256 }, touches);
}
