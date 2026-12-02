import { isDeepStrictEqual } from 'node:util';
import { checkpointProjection, withWorkflowImportAudit } from '../import/audit.js';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { hasImportedActors, identityBatchId } from '../import/memberships.js';
import { legacyWorkflowDefinitionPlanSha256 } from '../legacy/workflows.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { archiveEnvelopeProof, withBatchRecordEncryption } from '../core/record-encryption.js';

const version = 1;
const digest = /^[0-9a-f]{64}$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const workflowPlan = { key: 'workflowPlanSha256', column: 'workflow_plan_sha256', digest: legacyWorkflowDefinitionPlanSha256 };
const archivePlan = archive => archive.plan ?? workflowPlan;
const planDigest = (archive, scope) => scope[archivePlan(archive).key];
const validReasons = new Set(['WORKFLOW_ARCHIVE_MISMATCH', 'WORKFLOW_IMPORT_PORTS_REQUIRED', 'WORKFLOW_IMPORT_IDENTITY_MISMATCH',
  'WORKFLOW_IMPORT_AUDIT_REQUIRED', 'WORKFLOW_IMPORT_WRITER_REQUIRED', 'WORKFLOW_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'WORKFLOW_IMPORT_AUDIT_SESSION_LOST', 'LEGACY_WORKFLOW_INVALID', 'LEGACY_WHATSAPP_INVALID', 'LEGACY_AI_INVALID',
  'LEGACY_AI_ACTION_INVALID', 'LEGACY_AI_ACTION_HISTORY_INVALID', 'LEGACY_AI_PROVIDER_INVALID',
  'LEGACY_INVENTORY_MISMATCH', 'LEGACY_PATH_INVALID',
  'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING',
  'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'RECORD_KEY_UNAVAILABLE', 'RECORD_ENVELOPE_INVALID', '42501', '23503', '23505', '23514']);

export function workflowArchiveFailure(code = 'WORKFLOW_ARCHIVE_MISMATCH') {
  return Object.assign(new Error('O arquivo de automação diverge da origem aceita.'), { code });
}

function boundary(archive) {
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
      const failure = archive.failure ?? (() => workflowArchiveFailure('WORKFLOW_ARCHIVE_FAILED'));
      const safe = Object.freeze(Object.assign(failure(), { position: Object.freeze(position), reason }));
      reported.add(safe);
      throw safe;
    }
  };
}

export function ordinalArchivePosition(archive, selection = {}) {
  const { workspaceId, sourceManifestSha256 } = selection;
  const ordinal = archive.fixedOrdinal ?? selection.ordinal;
  const plan = archivePlan(archive);
  const planSha256 = selection[plan.key];
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647
    || (archive.fixedOrdinal !== undefined && selection.ordinal !== undefined && selection.ordinal !== ordinal)
    || ![sourceManifestSha256, planSha256].every(value => typeof value === 'string' && value.length === 64 && digest.test(value))
    || planSha256 !== plan.digest(sourceManifestSha256)) throw workflowArchiveFailure();
  return { workspaceId, sourceManifestSha256, [plan.key]: planSha256, ordinal,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256),
    batchId: deterministicImportBatchId([`follow-leadz.crm.${archive.purpose}-batch`, version, workspaceId, planSha256, ordinal]) };
}

export function workflowArchivePosition(purpose, selection) {
  return ordinalArchivePosition({ purpose }, selection);
}

function checkpoint(archive, scope) {
  return { batchId: scope.batchId, domain: archive.domain, manifestSha256: planDigest(archive, scope),
    transformVersion: version, batchNumber: scope.ordinal, expectedCount: 1 };
}

const flagsFor = (archive, row) => Object.fromEntries(Object.keys(archive.columns).map(key => [key, row[key]]));

function encryptionContext(archive, scope, row) {
  const { workspaceId, sourceManifestSha256, identityBatchId, batchId, ordinal } = scope;
  return { workspaceId, purpose: archive.purpose, recordId: JSON.stringify([version, sourceManifestSha256, planDigest(archive, scope),
    identityBatchId, batchId, ordinal, ...Object.values(flagsFor(archive, row))]) };
}

function keys(archive, scope) {
  return [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'), Buffer.from(planDigest(archive, scope), 'hex'),
    scope.ordinal, scope.identityBatchId, scope.batchId];
}

async function verifyIdentity(tx, scope) {
  if (!await hasImportedActors(tx, scope, [])) throw workflowArchiveFailure('WORKFLOW_IMPORT_IDENTITY_MISMATCH');
}

// Archive descriptors are static module-owned configuration. Scope and record values use parameters.
export async function readOrdinalEnvelope(tx, archive, scope, { optional = false } = {}) {
  const flags = Object.entries(archive.columns).map(([key, column]) => `w.${column} AS "${key}"`).join(', ');
  const { column } = archivePlan(archive);
  const { rows: [row] } = await tx.query(`SELECT ${flags}, w.envelope_version AS version, w.key_id AS "keyId", w.nonce, w.tag, w.ciphertext
    FROM crm.${archive.table} w JOIN crm.import_batches b ON b.workspace_id=w.workspace_id AND b.batch_id=w.batch_id
      AND b.domain=w.domain AND b.manifest_sha256=w.${column} AND b.batch_number=w.ordinal
      AND b.transform_version=w.transform_version AND b.record_count=1
    WHERE w.workspace_id=$1 AND w.source_manifest_sha256=$2 AND w.${column}=$3 AND w.ordinal=$4
      AND w.identity_batch_id=$5 AND w.batch_id=$6`, keys(archive, scope));
  if (!row && optional) return null;
  if (!row) throw workflowArchiveFailure();
  await verifyIdentity(tx, scope);
  return row;
}

async function insertRecord(tx, archive, scope, flags, envelope) {
  const { version, keyId, nonce, tag, ciphertext } = envelope;
  const values = [...keys(archive, scope), ...Object.values(flagsFor(archive, flags)), version, keyId, nonce, tag, ciphertext];
  const { rowCount } = await tx.query(`INSERT INTO crm.${archive.table} (workspace_id, source_manifest_sha256,
    ${archivePlan(archive).column}, ordinal, identity_batch_id, batch_id, ${Object.values(archive.columns).join(', ')},
    envelope_version, key_id, nonce, tag, ciphertext)
    VALUES (${values.map((_, index) => '$' + (index + 1)).join(',')})`, values);
  if (!isDeepStrictEqual(await readOrdinalEnvelope(tx, archive, scope), { ...flags, ...envelope })) throw workflowArchiveFailure();
  return rowCount;
}

export async function openOrdinalEnvelope(encryption, archive, scope, row, use) {
  const bytes = await encryption.openBytes(encryptionContext(archive, scope, row), row);
  try {
    if (bytes.length > archive.maxBytes) throw workflowArchiveFailure();
    let payload;
    try { payload = JSON.parse(decoder.decode(bytes)); }
    catch { throw workflowArchiveFailure(); }
  if (!archive.validate(payload, flagsFor(archive, row), scope)) throw workflowArchiveFailure();
    return await use(bytes, payload);
  } finally { bytes.fill(0); }
}

const technicalRow = (archive, scope, flags, envelope) => [scope.ordinal, scope.batchId, scope.identityBatchId, scope.sourceManifestSha256,
  planDigest(archive, scope), ...Object.values(flagsFor(archive, flags)), envelope];

function projection(archive) {
  return `jsonb_build_object(
    'records', ARRAY(SELECT jsonb_build_array(ordinal, batch_id, identity_batch_id, pg_catalog.encode(source_manifest_sha256,'hex'),
      pg_catalog.encode(${archivePlan(archive).column},'hex'), ${Object.values(archive.columns).join(', ')},
      jsonb_build_array(envelope_version, key_id, pg_catalog.encode(pg_catalog.sha256(nonce || tag || ciphertext),'hex')))
      FROM crm.${archive.table} WHERE workspace_id=$1 ORDER BY ordinal, batch_id),
    'checkpoints', ARRAY(SELECT jsonb_build_array(batch_id, domain, batch_number, transform_version,
      pg_catalog.encode(manifest_sha256,'hex'), record_count) FROM crm.import_batches
      WHERE workspace_id=$1 AND domain=$2 ORDER BY batch_id)
  )`;
}

function verifyAudit(archive, { records, checkpoints }, planned, complete) {
  if (records.length !== checkpoints.length || (complete && records.length !== planned.size)) throw workflowArchiveFailure();
  const byBatch = new Map(checkpoints.map(row => [row[0], row]));
  const seen = new Set();
  for (const row of records) {
    const [ordinal, batchId] = row;
    const expected = planned.get(ordinal);
    if (!expected || seen.has(ordinal) || !isDeepStrictEqual(row, expected.row)
      || !isDeepStrictEqual(byBatch.get(batchId), checkpointProjection(checkpoint(archive, expected.scope)))) throw workflowArchiveFailure();
    seen.add(ordinal);
  }
}

async function useExisting(pool, encryption, archive, plan, source) {
  const { scope, parent, row: expected } = plan;
  const row = await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
    await parent?.assertUnchanged(tx);
    return readOrdinalEnvelope(tx, archive, scope);
  });
  if (!isDeepStrictEqual(technicalRow(archive, scope, row, archiveEnvelopeProof(row)), expected)) throw workflowArchiveFailure();
  return openOrdinalEnvelope(encryption, archive, scope, row, async (bytes, payload) => {
    parent?.verifyPayload(payload);
    if (!bytes.equals(source)) throw workflowArchiveFailure();
    if (!archive.directory) return false;
    const existing = await withWorkspaceTransaction(pool, scope.workspaceId, tx => archive.directory.read(tx, scope));
    if (existing) await archive.directory.verify(encryption, scope, existing, payload);
    else await archive.directory.seal(encryption, scope, row, payload);
    return !existing;
  });
}

async function restoreArchiveDirectory(pool,encryption,archive,scope,row,payload) {
  const readCurrent=async tx=>{
    if(!isDeepStrictEqual(await readOrdinalEnvelope(tx,archive,scope),row))throw workflowArchiveFailure();
    return archive.directory.read(tx,scope);
  };
  const stored=await withWorkspaceTransaction(pool,scope.workspaceId,readCurrent);
  if(stored)return archive.directory.verify(encryption,scope,stored,payload);
  const projection=await archive.directory.seal(encryption,scope,row,payload);
  const winner=await withWorkspaceTransaction(pool,scope.workspaceId,async tx=>{
    const existing=await readCurrent(tx);
    if(existing)return existing;
    await archive.directory.write(tx,scope,projection);
    return archive.directory.read(tx,scope);
  });
  await archive.directory.verify(encryption,scope,winner,payload);
}

async function archiveNew(pool, encryption, archive, plan, bytes) {
  const { scope, flags, parent } = plan;
  const envelope = await encryption.sealBytes(encryptionContext(archive, scope, flags), bytes);
  const projection = await openOrdinalEnvelope(encryption, archive, scope, { ...flags, ...envelope }, async (opened, payload) => {
    parent?.verifyPayload(payload);
    if (!opened.equals(bytes)) throw workflowArchiveFailure();
    return archive.directory?.seal(encryption,scope,{...flags,...envelope},payload);
  });
  const { saved, existing } = await withWorkspaceTransaction(pool, scope.workspaceId, async tx => {
    await parent?.assertUnchanged(tx);
    const saved = await applyImportBatchInTransaction(tx, scope.workspaceId, checkpoint(archive, scope), async tx=>{
      const count=await insertRecord(tx,archive,scope,flags,envelope);
      if(projection&&!await archive.directory.write(tx,scope,projection))throw workflowArchiveFailure();
      return count;
    });
    return { saved, existing: saved.replayed ? await readOrdinalEnvelope(tx, archive, scope) : null };
  });
  if (!existing) return { envelope: archiveEnvelopeProof(envelope), replayed: false };
  await openOrdinalEnvelope(encryption, archive, scope, existing, async (opened, payload) => {
    parent?.verifyPayload(payload);
    if (!isDeepStrictEqual(flagsFor(archive, existing), flags) || !opened.equals(bytes)) throw workflowArchiveFailure();
    if(archive.directory)await restoreArchiveDirectory(pool,encryption,archive,scope,existing,payload);
  });
  return { envelope: archiveEnvelopeProof(existing), replayed: true };
}

async function reconcile(archive, source, scan, pool, audit, encryption, at) {
  const { selection, status, count: sourceCount } = source;
  const { workspaceId, sourceManifestSha256 } = selection;
  const read = async () => (await audit(projection(archive), [workspaceId, archive.domain])).rows[0].workspaces;
  const initial = await at({ workspaceId, stage: 'preflight' }, read);
  const audited = new Map(initial.records.map(row => [row[0], row]));
  const planned = new Map(), pending = [];
  const resolveParent = archive.planParent?.(pool, encryption);
  let replayed = 0;
  await scan(item => at({ workspaceId, stage: archive.stage, ordinal: item.ordinal }, async () => {
    const { ordinal, metadata, bytes, code } = item;
    const scope = ordinalArchivePosition(archive, { ...selection, ordinal });
    const needsParent = resolveParent && (archive.parentRequired?.(item) ?? true);
    const parent = bytes && needsParent ? await resolveParent(scope, item) : null;
    if (!bytes || (needsParent && !parent)) {
      pending.push(archive.pending(item, code ?? archive.missingParentCode ?? 'workflow_definition_archive_missing'));
      return;
    }
    const flags = { ...metadata, ...(parent?.flags ?? archive.emptyParent) };
    const previous = audited.get(ordinal);
    const row = technicalRow(archive, scope, flags, previous?.at(-1) ?? null);
    const plan = { scope, row, flags, parent, report: archive.report(ordinal, flags, item) };
    if (previous) {
      if (!isDeepStrictEqual(previous, row)) throw workflowArchiveFailure();
      plan.needsDirectory=await useExisting(pool, encryption, archive, plan, bytes);
      replayed += 1;
    } else if(archive.directory) {
      await archive.directory.seal(encryption,scope,flags,JSON.parse(decoder.decode(bytes)));
    }
    planned.set(ordinal, plan);
  }));
  await at({ workspaceId, stage: 'preflight' }, async () => {
    verifyAudit(archive, initial, planned, false);
    if (planned.size) await withWorkspaceTransaction(pool, workspaceId,
      tx => verifyIdentity(tx, { workspaceId, sourceManifestSha256, identityBatchId: identityBatchId(workspaceId, sourceManifestSha256) }));
  });
  if (replayed < planned.size || [...planned.values()].some(plan=>plan.needsDirectory)) {
    await scan(({ ordinal, metadata, bytes }) => at({ workspaceId, stage: archive.stage, ordinal }, async () => {
      const plan = planned.get(ordinal);
      if (!plan || (audited.has(ordinal)&&!plan.needsDirectory)) return;
      if (!bytes || !isDeepStrictEqual({ ...metadata, ...(plan.parent?.flags ?? archive.emptyParent) }, plan.flags)) throw workflowArchiveFailure();
      if(plan.needsDirectory){
        const saved=await withWorkspaceTransaction(pool,workspaceId,tx=>readOrdinalEnvelope(tx,archive,plan.scope));
        if(!isDeepStrictEqual(technicalRow(archive,plan.scope,saved,archiveEnvelopeProof(saved)),plan.row))throw workflowArchiveFailure();
        await openOrdinalEnvelope(encryption,archive,plan.scope,saved,(opened,payload)=>{
          if(!opened.equals(bytes))throw workflowArchiveFailure();
          return restoreArchiveDirectory(pool,encryption,archive,plan.scope,saved,payload);
        });
        return;
      }
      const saved = await archiveNew(pool, encryption, archive, plan, bytes);
      plan.row = technicalRow(archive, plan.scope, plan.flags, saved.envelope);
      replayed += Number(saved.replayed);
    }));
  }
  await at({ workspaceId, stage: 'reconcile' }, async () => verifyAudit(archive, await read(), planned, true));
  return { ...selection, status, sourceCount, archived: [...planned.values()].map(plan => plan.report), pending, replayed, ...archive.paused };
}

export async function importOrdinalArchives(archives, ports, prepare) {
  const at = boundary(archives[0]);
  const sources = await at({ stage: 'source' }, prepare);
  const { workspaceId } = sources[0].selection;
  return at({ workspaceId, stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider } = ports ?? {};
    if (!pool || !auditPool || pool === auditPool || !keyProvider) throw workflowArchiveFailure('WORKFLOW_IMPORT_PORTS_REQUIRED');
    return withWorkflowImportAudit({ pool, auditPool }, ({ pool: bound, audit }) =>
      withBatchRecordEncryption(keyProvider, async encryption => {
        const results = [];
        for (const [index, archive] of archives.entries()) {
          const source = sources[index];
          if (source.selection.workspaceId !== workspaceId) throw workflowArchiveFailure();
          const use = scan => reconcile(archive, source, scan, bound, audit, encryption, at);
          results.push(await (['ready', 'unrecorded'].includes(source.status) ? source[archive.scan](use) : use(async () => {})));
        }
        return results;
      }));
  });
}

export async function importOrdinalArchive(archive, ports, prepare) {
  const [result] = await importOrdinalArchives([archive], ports, async () => [await prepare()]);
  return result;
}

export async function withOrdinalArchive(archive, ports, selection, use) {
  const at = boundary(archive);
  const scope = await at({ stage: 'selection' }, () => ordinalArchivePosition(archive, selection));
  const { workspaceId, ordinal } = scope;
  if (typeof use !== 'function') throw new TypeError('Informe o consumidor autorizado do arquivo.');
  return at({ workspaceId, stage: archive.stage, ordinal }, () => {
    const { pool, keyProvider } = ports ?? {};
    if (!pool || !keyProvider) throw workflowArchiveFailure('WORKFLOW_IMPORT_PORTS_REQUIRED');
    return withBatchRecordEncryption(keyProvider, async encryption => {
      const read = () => withWorkspaceTransaction(pool, workspaceId, tx => readOrdinalEnvelope(tx, archive, scope));
      const row = await read();
      const parent = await archive.readParent?.(pool, encryption, scope, row);
      return openOrdinalEnvelope(encryption, archive, scope, row, async (bytes, payload) => {
        parent?.verifyPayload(payload);
        await withWorkspaceTransaction(pool, workspaceId, async tx => {
          await parent?.assertUnchanged(tx);
          if (!isDeepStrictEqual(row, await readOrdinalEnvelope(tx, archive, scope))) throw workflowArchiveFailure();
        });
        return use({ workspaceId, ...archive.report(ordinal, flagsFor(archive, row), payload), bytes });
      });
    });
  });
}

export { importOrdinalArchive as importWorkflowArchive, withOrdinalArchive as withWorkflowArchive,
  readOrdinalEnvelope as readWorkflowEnvelope, openOrdinalEnvelope as openWorkflowEnvelope };
