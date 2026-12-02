import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { identityBatchId } from '../import/memberships.js';
import { legacyCompanyMaterialMaxBytes, legacyCompanyProfilePlanSha256, readLegacyPrivateCompanyMaterial,
  withPreparedLegacyCompanyMaterial } from '../legacy/company-profile.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { importEnvelopeProof, withBatchRecordEncryption } from '../core/record-encryption.js';
import { createCompanyMaterialDirectory } from './material-directory.js';

const domain = 'materiais-empresa';
const version = 1;
const expectedCount = 1;
const digest = /^[0-9a-f]{64}$/;
const headerBytes = 4;
const maxMetadataBytes = 1_250_000;
const roles = { document: ['document'], logo: ['selected_logo', 'retained_logo', 'unresolved_logo'] };

function mismatch() {
  return Object.assign(new Error('O material cifrado diverge da empresa, do manifesto ou do ordinal aceito.'),
    { code: 'IMPORT_COMPANY_MATERIAL_MISMATCH' });
}

export function companyMaterialPosition({ workspaceId, sourceManifestSha256, companyProfilePlanSha256, ordinal } = {}) {
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647
    || [sourceManifestSha256, companyProfilePlanSha256].some(value => typeof value !== 'string' || !digest.test(value))) {
    throw new TypeError('Informe a empresa, o plano aceito e o ordinal do material.');
  }
  if (companyProfilePlanSha256 !== legacyCompanyProfilePlanSha256(sourceManifestSha256)) throw mismatch();
  return { workspaceId, sourceManifestSha256, companyProfilePlanSha256, ordinal,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256),
    batchId: deterministicImportBatchId(['follow-leadz.crm.company-material-batch', version, workspaceId, companyProfilePlanSha256, ordinal]) };
}

function context(scope, publicationPaused) {
  return { workspaceId: scope.workspaceId, purpose: 'company-material',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.companyProfilePlanSha256, scope.identityBatchId,
      scope.batchId, scope.ordinal, expectedCount, publicationPaused]) };
}

export function companyMaterialCheckpoint(scope) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.companyProfilePlanSha256, batchNumber: scope.ordinal, transformVersion: version, expectedCount };
}

function encode({ bytes, ...metadata }) {
  const encoded = Buffer.from(JSON.stringify(metadata));
  try {
    if (encoded.length > maxMetadataBytes || !bytes.length || bytes.length > legacyCompanyMaterialMaxBytes) throw mismatch();
    const header = Buffer.alloc(headerBytes);
    header.writeUInt32BE(encoded.length);
    return Buffer.concat([header, encoded, bytes]);
  } finally { encoded.fill(0); }
}

function decode(plaintext, ordinal) {
  if (plaintext.length <= headerBytes) throw mismatch();
  const size = plaintext.readUInt32BE();
  const limit = headerBytes + size;
  const bytes = plaintext.subarray(limit);
  if (!size || size > maxMetadataBytes || !bytes.length || bytes.length > legacyCompanyMaterialMaxBytes) throw mismatch();
  let metadata;
  try { metadata = JSON.parse(plaintext.toString('utf8', headerBytes, limit)); }
  catch { throw mismatch(); }
  if (metadata?.ordinal !== ordinal || metadata.size !== bytes.length
    || !Object.hasOwn(roles, metadata.kind) || !roles[metadata.kind].includes(metadata.role)
    || metadata.hash !== createHash('sha256').update(bytes).digest('hex')) throw mismatch();
  return { ...metadata, bytes: Buffer.from(bytes), publicationPaused: true };
}

const scopeParameters = scope => [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'),
  Buffer.from(scope.companyProfilePlanSha256, 'hex'), scope.ordinal, scope.identityBatchId, scope.batchId];

async function snapshot(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT m.publication_paused AS "publicationPaused", m.envelope_version AS version,
    m.key_id AS "keyId", m.nonce, m.tag, m.ciphertext
    FROM crm.company_materials m JOIN crm.import_batches b ON b.workspace_id=m.workspace_id AND b.batch_id=m.batch_id
      AND b.domain=m.domain AND b.manifest_sha256=m.company_profile_plan_sha256
      AND b.batch_number=m.file_ordinal AND b.transform_version=m.transform_version
    WHERE m.workspace_id=$1 AND m.source_manifest_sha256=$2 AND m.company_profile_plan_sha256=$3
      AND m.file_ordinal=$4 AND m.identity_batch_id=$5 AND m.batch_id=$6 AND b.record_count=1`, scopeParameters(scope));
  if (!row) throw mismatch();
  return row;
}

async function writeMaterial(tx, scope, sealed) {
  const { publicationPaused, version: envelopeVersion, keyId, nonce, tag, ciphertext } = sealed;
  const { rowCount } = await tx.query(`INSERT INTO crm.company_materials (workspace_id, source_manifest_sha256, company_profile_plan_sha256,
    file_ordinal, identity_batch_id, batch_id, publication_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
  [...scopeParameters(scope), publicationPaused, envelopeVersion, keyId, nonce, tag, ciphertext]);
  if (!isDeepStrictEqual(await snapshot(tx, scope), sealed)) throw mismatch();
  return rowCount;
}

/** Offline archive of bounded materials with one transaction for content and checkpoint. */
export function createCompanyMaterialRepository({ pool, keyProvider }) {
  const directory = createCompanyMaterialDirectory(keyProvider);
  const openStored = (scope,row) => withBatchRecordEncryption(keyProvider,
    encryption => encryption.openBytes(context(scope,row.publicationPaused),row));

  async function withVerifiedMaterial(scope, use) {
    const row = await withWorkspaceTransaction(pool, scope.workspaceId, tx => snapshot(tx, scope));
    const plaintext = await openStored(scope,row);
    const assertUnchanged = async tx => {
      if (row.publicationPaused !== true || !isDeepStrictEqual(await snapshot(tx, scope), row)) throw mismatch();
    };
    try {
      await withWorkspaceTransaction(pool, scope.workspaceId, assertUnchanged);
      return await use(plaintext, row);
    } finally { plaintext.fill(0); }
  }

  async function compareMaterial(scope, material) {
    const expected = encode(material);
    try {
      return await withVerifiedMaterial(scope, (stored, row) => {
        if (!stored.equals(expected)) throw mismatch();
        return importEnvelopeProof(row);
      });
    } finally { expected.fill(0); }
  }

  async function checkDirectory(scope,material,{ existing = true, repair = false } = {}) {
    if(!existing){
      await directory.seal(scope,material);
      return false;
    }
    await compareMaterial(scope,material);
    const read = () => withWorkspaceTransaction(pool,scope.workspaceId,tx=>directory.readInTransaction(tx,scope));
    const saved=await read();
    if(saved){
      await directory.verify(scope,saved,material);
      return false;
    }
    const projection=await directory.seal(scope,material);
    if(!repair)return true;
    await withVerifiedMaterial(scope,async (opened,row)=>{
      const expected=encode(material);
      try{if(!expected.equals(opened))throw mismatch();}
      finally{expected.fill(0);}
      await withWorkspaceTransaction(pool,scope.workspaceId,async tx=>{
        if(!isDeepStrictEqual(await snapshot(tx,scope),row))throw mismatch();
        await directory.recordInTransaction(tx,scope,projection);
      });
    });
    await directory.verify(scope,await read(),material);
    return false;
  }

  async function importResult(scope, { status, ordinal, diagnostics, material }) {
    if (!material) return { status, ordinal, diagnostics, checkpoint: null };
    const publicationPaused = true;
    const checkpoint = companyMaterialCheckpoint(scope);
    const exists = await withWorkspaceTransaction(pool,scope.workspaceId,async tx=>(await tx.query(
      'SELECT 1 FROM crm.company_materials WHERE workspace_id=$1 AND batch_id=$2',[scope.workspaceId,scope.batchId])).rowCount===1);
    if(exists){
      await checkDirectory(scope,material,{repair:true});
      const saved=await applyImportBatch(pool,scope.workspaceId,checkpoint,()=>{throw mismatch();});
      return { status,ordinal,publicationPaused,checkpoint:saved };
    }
    const plaintext = encode(material);
    try {
      const aad = context(scope, publicationPaused);
      const envelope = await withBatchRecordEncryption(keyProvider, async encryption => {
        const sealed = await encryption.sealBytes(aad, plaintext);
        const opened = await encryption.openBytes(aad, sealed);
        try { if (!opened.equals(plaintext)) throw mismatch(); }
        finally { opened.fill(0); }
        return sealed;
      });
      const projection = await directory.seal(scope,material);
      let saved;
      try {
        saved = await applyImportBatch(pool, scope.workspaceId, checkpoint, async tx => {
          const count = await writeMaterial(tx, scope, { publicationPaused, ...envelope });
          if(!await directory.recordInTransaction(tx,scope,projection))throw mismatch();
          return count;
        });
      } catch (error) {
        if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
        throw error;
      }
      if (saved.replayed) await checkDirectory(scope,material,{repair:true});
      return { status, ordinal, publicationPaused, checkpoint: saved };
    } finally { plaintext.fill(0); }
  }

  return {
    async checkMaterialDirectory(selection,material,options) {
      return checkDirectory(companyMaterialPosition(selection),material,options);
    },
    async readMaterialInTransaction(tx,selection) {
      const scope=companyMaterialPosition(selection), row=await snapshot(tx,scope);
      if(row.publicationPaused!==true)throw mismatch();
      const plaintext=await openStored(scope,row);
      try{return decode(plaintext,scope.ordinal);}
      finally{plaintext.fill(0);}
    },
    async importMaterial(directory, inventory, selection, custody) {
      const scope = companyMaterialPosition(selection);
      const result = await readLegacyPrivateCompanyMaterial(directory, inventory, scope, custody);
      try { return await importResult(scope, result); }
      finally { result.material?.bytes.fill(0); }
    },
    async importPreparedMaterial(source, selection) {
      const scope = companyMaterialPosition(selection);
      return withPreparedLegacyCompanyMaterial(source, scope, result => importResult(scope, result));
    },
    async verifyMaterial(selection, expected) {
      return compareMaterial(companyMaterialPosition(selection), expected);
    },
    async readMaterial(selection) {
      const scope = companyMaterialPosition(selection);
      return withVerifiedMaterial(scope, plaintext => decode(plaintext, scope.ordinal));
    }
  };
}
