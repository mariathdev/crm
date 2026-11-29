import { isDeepStrictEqual } from 'node:util';
import { checkpointProjection, withWorkflowImportAudit } from './import-audit.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from './import-batches.js';
import { hasImportedActors, identityBatchId } from './import-memberships.js';
import { legacyWorkflowDefinitionMetadata, legacyWorkflowDefinitionPlanSha256, maxWorkflowDefinitionBytes,
  prepareLegacyWorkflowDefinitionSource } from './legacy-workflows.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from './postgres.js';
import { archiveEnvelopeProof, withBatchRecordEncryption } from './record-encryption.js';

const domain = 'definicoes-automacao';
const purpose = 'workflow-definition';
const version = 1;
const pause = Object.freeze({ triggersPaused: true, effectsPaused: true });
const digest = /^[0-9a-f]{64}$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const validReasons = new Set(['WORKFLOW_ARCHIVE_MISMATCH', 'WORKFLOW_IMPORT_PORTS_REQUIRED', 'WORKFLOW_IMPORT_IDENTITY_MISMATCH',
  'WORKFLOW_IMPORT_AUDIT_REQUIRED', 'WORKFLOW_IMPORT_WRITER_REQUIRED', 'WORKFLOW_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'WORKFLOW_IMPORT_AUDIT_SESSION_LOST', 'LEGACY_WORKFLOW_INVALID', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_PATH_INVALID',
  'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING',
  'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'RECORD_KEY_UNAVAILABLE', 'RECORD_ENVELOPE_INVALID', '42501', '23503', '23505', '23514']);

function failure(code = 'WORKFLOW_ARCHIVE_MISMATCH') {
  return Object.assign(new Error('O arquivo de definições de automação diverge da origem aceita.'), { code });
}

function boundary() {
  const reported = new WeakSet();
  return async (position, use) => {
    try { return await use(); }
    catch (error) {
      if (reported.has(error)) throw error;
      let reason = 'WORKFLOW_ARCHIVE_FAILED';
      try {
        const code = error?.code;
        if (validReasons.has(code)) reason = code;
      } catch { /* Port failures can contain private data. */ }
      const safe = Object.freeze(Object.assign(failure('WORKFLOW_ARCHIVE_FAILED'), { position: Object.freeze(position), reason }));
      reported.add(safe);
      throw safe;
    }
  };
}

export function workflowDefinitionPosition({ workspaceId, sourceManifestSha256, workflowPlanSha256, ordinal } = {}) {
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647
    || ![sourceManifestSha256, workflowPlanSha256].every(value => typeof value === 'string' && value.length === 64 && digest.test(value))
    || workflowPlanSha256 !== legacyWorkflowDefinitionPlanSha256(sourceManifestSha256)) throw failure();
  return { workspaceId, sourceManifestSha256, workflowPlanSha256, ordinal,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256),
    batchId: deterministicImportBatchId(['follow-leadz.crm.workflow-definition-batch', version, workspaceId, workflowPlanSha256, ordinal]) };
}

function checkpoint(scope) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.workflowPlanSha256, transformVersion: version,
    batchNumber: scope.ordinal, expectedCount: 1 };
}

const metadata = ({ historicalEnabled, graphState, webhookBinding, triggersPaused, effectsPaused }) =>
  ({ historicalEnabled, graphState, webhookBinding, triggersPaused, effectsPaused });

function encryptionContext(scope, row) {
  const { workspaceId, sourceManifestSha256, workflowPlanSha256, identityBatchId, batchId, ordinal } = scope;
  return { workspaceId, purpose, recordId: JSON.stringify([version, sourceManifestSha256, workflowPlanSha256, identityBatchId,
    batchId, ordinal, ...Object.values(metadata(row))]) };
}

function keys(scope) {
  return [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'), Buffer.from(scope.workflowPlanSha256, 'hex'),
    scope.ordinal, scope.identityBatchId, scope.batchId];
}

async function verifyIdentity(tx, scope) {
  if (!await hasImportedActors(tx, scope, [])) throw failure('WORKFLOW_IMPORT_IDENTITY_MISMATCH');
}

async function readEnvelope(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT w.historical_enabled AS "historicalEnabled", w.graph_state AS "graphState",
    w.webhook_binding AS "webhookBinding", w.triggers_paused AS "triggersPaused", w.effects_paused AS "effectsPaused",
    w.envelope_version AS version, w.key_id AS "keyId", w.nonce, w.tag, w.ciphertext
    FROM crm.workflow_definitions w JOIN crm.import_batches b ON b.workspace_id=w.workspace_id AND b.batch_id=w.batch_id
      AND b.domain=w.domain AND b.manifest_sha256=w.workflow_plan_sha256 AND b.batch_number=w.ordinal
      AND b.transform_version=w.transform_version AND b.record_count=1
    WHERE w.workspace_id=$1 AND w.source_manifest_sha256=$2 AND w.workflow_plan_sha256=$3 AND w.ordinal=$4
      AND w.identity_batch_id=$5 AND w.batch_id=$6`, keys(scope));
  if (!row) throw failure();
  await verifyIdentity(tx, scope);
  return row;
}

async function insertDefinition(tx, scope, flags, envelope) {
  const { version, keyId, nonce, tag, ciphertext } = envelope;
  const { rowCount } = await tx.query(`INSERT INTO crm.workflow_definitions (workspace_id, source_manifest_sha256,
    workflow_plan_sha256, ordinal, identity_batch_id, batch_id, historical_enabled, graph_state, webhook_binding,
    triggers_paused, effects_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
  [...keys(scope), ...Object.values(metadata(flags)), version, keyId, nonce, tag, ciphertext]);
  if (!isDeepStrictEqual(await readEnvelope(tx, scope), { ...flags, ...envelope })) throw failure();
  return rowCount;
}

async function openDefinition(encryption, scope, row, use) {
  const bytes = await encryption.openBytes(encryptionContext(scope, row), row);
  try {
    if (bytes.length > maxWorkflowDefinitionBytes) throw failure();
    let payload;
    try { payload = JSON.parse(decoder.decode(bytes)); }
    catch { throw failure(); }
    if (!isDeepStrictEqual(legacyWorkflowDefinitionMetadata(payload, row.historicalEnabled), metadata(row))) throw failure();
    return await use(bytes);
  } finally { bytes.fill(0); }
}

const technicalRow = (scope, flags, envelope) => [scope.ordinal, scope.batchId, scope.identityBatchId, scope.sourceManifestSha256,
  scope.workflowPlanSha256, ...Object.values(metadata(flags)), envelope];

const projection = `jsonb_build_object(
  'records', ARRAY(SELECT jsonb_build_array(ordinal, batch_id, identity_batch_id, pg_catalog.encode(source_manifest_sha256,'hex'),
    pg_catalog.encode(workflow_plan_sha256,'hex'), historical_enabled, graph_state, webhook_binding, triggers_paused, effects_paused,
    jsonb_build_array(envelope_version, key_id, pg_catalog.encode(pg_catalog.sha256(nonce || tag || ciphertext),'hex')))
    FROM crm.workflow_definitions WHERE workspace_id=$1 ORDER BY ordinal, batch_id),
  'checkpoints', ARRAY(SELECT jsonb_build_array(batch_id, domain, batch_number, transform_version,
    pg_catalog.encode(manifest_sha256,'hex'), record_count) FROM crm.import_batches
    WHERE workspace_id=$1 AND domain='definicoes-automacao' ORDER BY batch_id)
)`;

function verifyAudit({ records, checkpoints }, planned, complete) {
  if (records.length !== checkpoints.length || (complete && records.length !== planned.size)) throw failure();
  const byBatch = new Map(checkpoints.map(row => [row[0], row]));
  const seen = new Set();
  for (const row of records) {
    const [ordinal, batchId] = row;
    const expected = planned.get(ordinal);
    if (!expected || seen.has(ordinal) || !isDeepStrictEqual(row, expected.row)
      || !isDeepStrictEqual(byBatch.get(batchId), checkpointProjection(checkpoint(expected.scope)))) throw failure();
    seen.add(ordinal);
  }
}

async function useExisting(pool, encryption, scope, source, expected) {
  const row = await withWorkspaceTransaction(pool, scope.workspaceId, tx => readEnvelope(tx, scope));
  if (!isDeepStrictEqual(technicalRow(scope, row, archiveEnvelopeProof(row)), expected)) throw failure();
  await openDefinition(encryption, scope, row, bytes => {
    if (!bytes.equals(source)) throw failure();
  });
}

async function archiveNew(pool, encryption, scope, flags, bytes) {
  const envelope = await encryption.sealBytes(encryptionContext(scope, flags), bytes);
  await openDefinition(encryption, scope, { ...flags, ...envelope }, opened => {
    if (!opened.equals(bytes)) throw failure();
  });
  const { saved, existing } = await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
    const saved = await applyImportBatchInTransaction(tx, scope.workspaceId, checkpoint(scope),
      tx => insertDefinition(tx, scope, flags, envelope));
    return { saved, existing: saved.replayed ? await readEnvelope(tx, scope) : null };
  });
  if (!existing) return { envelope: archiveEnvelopeProof(envelope), replayed: false };
  await openDefinition(encryption, scope, existing, opened => {
    if (!isDeepStrictEqual(metadata(existing), flags) || !opened.equals(bytes)) throw failure();
  });
  return { envelope: archiveEnvelopeProof(existing), replayed: true };
}

async function reconcile(source, scan, pool, audit, encryption, at) {
  const { selection, status, count: sourceCount } = source;
  const { workspaceId, sourceManifestSha256 } = selection;
  const read = async () => (await audit(projection, [workspaceId])).rows[0].workspaces;
  const initial = await at({ workspaceId, stage: 'preflight' }, read);
  const audited = new Map(initial.records.map(row => [row[0], row]));
  const planned = new Map();
  const pending = [];
  let replayed = 0;
  await scan(({ ordinal, metadata: flags, bytes, code }) => at({ workspaceId, stage: 'definition', ordinal }, async () => {
    if (!bytes) {
      pending.push({ ordinal, code });
      return;
    }
    const scope = workflowDefinitionPosition({ ...selection, ordinal });
    const previous = audited.get(ordinal);
    const row = technicalRow(scope, flags, previous?.at(-1) ?? null);
    if (previous) {
      if (!isDeepStrictEqual(previous, row)) throw failure();
      await useExisting(pool, encryption, scope, bytes, row);
      replayed += 1;
    }
    planned.set(ordinal, { scope, row, flags });
  }));
  await at({ workspaceId, stage: 'preflight' }, async () => {
    verifyAudit(initial, planned, false);
    if (planned.size) await withWorkspaceTransaction(pool, workspaceId,
      tx => verifyIdentity(tx, { workspaceId, sourceManifestSha256, identityBatchId: identityBatchId(workspaceId, sourceManifestSha256) }));
  });
  if (replayed < planned.size) {
    await scan(({ ordinal, metadata: flags, bytes }) => at({ workspaceId, stage: 'definition', ordinal }, async () => {
      const plan = planned.get(ordinal);
      if (!plan || audited.has(ordinal)) return;
      if (!bytes || !isDeepStrictEqual(flags, plan.flags)) throw failure();
      const saved = await archiveNew(pool, encryption, plan.scope, flags, bytes);
      plan.row = technicalRow(plan.scope, flags, saved.envelope);
      replayed += Number(saved.replayed);
    }));
  }
  await at({ workspaceId, stage: 'reconcile' }, async () => verifyAudit(await read(), planned, true));
  const archived = [...planned.values()].map(({ scope, flags }) => ({ ordinal: scope.ordinal, ...flags }));
  return { ...selection, status, sourceCount, archived, pending, replayed, ...pause };
}

/** Archive the accepted definitions of one workspace while leaving triggers and workers paused. */
export async function importLegacyWorkflowDefinitions(ports, directory, inventory, options) {
  const at = boundary();
  const source = await at({ stage: 'source' }, () => prepareLegacyWorkflowDefinitionSource(directory, inventory, options?.workspaceId));
  const { workspaceId } = source.selection;
  return at({ workspaceId, stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider } = ports ?? {};
    if (!pool || !auditPool || pool === auditPool || !keyProvider) throw failure('WORKFLOW_IMPORT_PORTS_REQUIRED');
    return withWorkflowImportAudit({ pool, auditPool }, ({ pool: bound, audit }) =>
      withBatchRecordEncryption(keyProvider, encryption => {
        const readSource = scan => reconcile(source, scan, bound, audit, encryption, at);
        return source.status === 'ready' ? source.withDefinitions(readSource) : readSource(async () => {});
      }));
  });
}

/** Borrow authenticated definition bytes for a trusted offline recovery operation. */
export async function withArchivedWorkflowDefinition(ports, selection, use) {
  const at = boundary();
  const scope = await at({ stage: 'selection' }, () => workflowDefinitionPosition(selection));
  const { workspaceId, ordinal } = scope;
  if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado da definição.');
  return at({ workspaceId, stage: 'definition', ordinal }, () => {
    const { pool, keyProvider } = ports ?? {};
    if (!pool || !keyProvider) throw failure('WORKFLOW_IMPORT_PORTS_REQUIRED');
    return withBatchRecordEncryption(keyProvider, async encryption => {
      const read = () => withWorkspaceTransaction(pool, workspaceId, tx => readEnvelope(tx, scope));
      const row = await read();
      return openDefinition(encryption, scope, row, async bytes => {
        if (!isDeepStrictEqual(row, await read())) throw failure();
        return use({ workspaceId, ordinal, ...metadata(row), bytes });
      });
    });
  });
}
