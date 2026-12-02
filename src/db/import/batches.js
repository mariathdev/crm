import { createHash } from 'node:crypto';
import { withWorkspaceTransaction } from '../core/postgres.js';

const batchKey = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const domainName = /^[a-z][a-z0-9-]{0,47}$/;
const manifestDigest = /^[0-9a-f]{64}$/;
const maxInt = 2_147_483_647;

export function deterministicImportBatchId(coordinate) {
  const digest = createHash('sha256').update(JSON.stringify(coordinate)).digest().subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return digest.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

function validInteger(value, minimum) {
  return Number.isInteger(value) && value >= minimum && value <= maxInt;
}

function readMetadata(batch) {
  const { batchId, domain, batchNumber, transformVersion, manifestSha256, expectedCount } = batch ?? {};
  if (typeof batchId !== 'string' || !batchKey.test(batchId)
    || typeof domain !== 'string' || !domainName.test(domain)
    || !validInteger(batchNumber, 1) || !validInteger(transformVersion, 1)
    || typeof manifestSha256 !== 'string' || !manifestDigest.test(manifestSha256)
    || !validInteger(expectedCount, 0)) {
    throw new TypeError('Informe os metadados válidos do lote de importação.');
  }
  return { batchId, domain, batchNumber, transformVersion, manifestSha256, expectedCount };
}

/** Apply local database writes only. The callback returns the reconciled count for this batch. */
export async function applyImportBatch(pool, workspaceId, batch, applyRecords) {
  const metadata = checkedOperation(batch, applyRecords);
  return withWorkspaceTransaction(pool, workspaceId, tx => writeBatch(tx, workspaceId, metadata, applyRecords));
}

/** Use the existing workspace transaction when the batch depends on authenticated rows from the same connection. */
export async function applyImportBatchInTransaction(tx, workspaceId, batch, applyRecords) {
  return writeBatch(tx, workspaceId, checkedOperation(batch, applyRecords), applyRecords);
}

function checkedOperation(batch, applyRecords) {
  const metadata = readMetadata(batch);
  if (typeof applyRecords !== 'function') throw new TypeError('Informe a operação transacional de importação.');
  return metadata;
}

async function writeBatch(tx, workspaceId, metadata, applyRecords) {
  const { batchId, domain, batchNumber, transformVersion, manifestSha256, expectedCount } = metadata;
  const digest = Buffer.from(manifestSha256, 'hex');

  const { rows: [inserted] } = await tx.query(`
    INSERT INTO crm.import_batches (workspace_id, batch_id, domain, batch_number, transform_version, manifest_sha256, record_count)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    ON CONFLICT DO NOTHING
    RETURNING recorded_at
  `, [workspaceId, batchId, domain, batchNumber, transformVersion, digest, expectedCount]);
  if (inserted) {
    if (await applyRecords(tx) !== expectedCount) {
      throw Object.assign(new Error('A quantidade reconciliada diverge do manifesto do lote.'), { code: 'IMPORT_BATCH_COUNT' });
    }
    return { ...metadata, recordedAt: inserted.recorded_at.toISOString(), replayed: false };
  }

  // Em READ COMMITTED, outra instrução enxerga o vencedor após resolver o conflito do INSERT.
  const { rows: [saved] } = await tx.query(`
    SELECT domain, batch_number, transform_version, manifest_sha256, record_count, recorded_at
    FROM crm.import_batches WHERE workspace_id = $1 AND batch_id = $2
  `, [workspaceId, batchId]);
  if (!saved || saved.domain !== domain || saved.batch_number !== batchNumber
    || saved.transform_version !== transformVersion || !saved.manifest_sha256.equals(digest)
    || saved.record_count !== expectedCount) {
    throw Object.assign(new Error('O lote de importação diverge do checkpoint existente.'), { code: 'IMPORT_BATCH_CONFLICT' });
  }
  return { ...metadata, recordedAt: saved.recorded_at.toISOString(), replayed: true };
}
