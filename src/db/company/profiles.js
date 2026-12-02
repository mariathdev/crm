import { isDeepStrictEqual } from 'node:util';
import { applyImportBatch, deterministicImportBatchId } from '../import/batches.js';
import { hasImportedActors, identityBatchId, isLegacyActorId, matchesImportedActivity } from '../import/memberships.js';
import { legacyCompanyProfilePlanSha256, readLegacyPrivateCompanyProfile, readPreparedLegacyCompanyProfile } from '../legacy/company-profile.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { importEnvelopeProof, openImportRecord, sealImportRecord, withBatchRecordEncryption } from '../core/record-encryption.js';

const domain = 'perfis-empresa';
const version = 1;
const batchNumber = 1;
const expectedCount = 1;
const digest = /^[0-9a-f]{64}$/;
const insertKeys = scope => [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'),
  Buffer.from(scope.companyProfilePlanSha256, 'hex'), scope.identityBatchId, scope.batchId];

function mismatch() {
  return Object.assign(new Error('O perfil cifrado diverge da empresa, da identidade ou do manifesto aceito.'),
    { code: 'IMPORT_COMPANY_PROFILE_MISMATCH' });
}

export function companyProfilePosition({ workspaceId, sourceManifestSha256, companyProfilePlanSha256 } = {}) {
  if (!isPostgresWorkspaceId(workspaceId)
    || [sourceManifestSha256, companyProfilePlanSha256].some(value => typeof value !== 'string' || !digest.test(value))) {
    throw new TypeError('Informe a empresa e o plano aceito de perfis.');
  }
  if (companyProfilePlanSha256 !== legacyCompanyProfilePlanSha256(sourceManifestSha256)) throw mismatch();
  return { workspaceId, sourceManifestSha256, companyProfilePlanSha256,
    identityBatchId: identityBatchId(workspaceId, sourceManifestSha256),
    batchId: deterministicImportBatchId(['follow-leadz.crm.company-profile-batch', version, workspaceId, companyProfilePlanSha256]) };
}

export function companyProfileCheckpoint(scope) {
  return { batchId: scope.batchId, domain, manifestSha256: scope.companyProfilePlanSha256, batchNumber, transformVersion: version, expectedCount };
}

function context(scope, publicationPaused) {
  return { workspaceId: scope.workspaceId, purpose: 'company-profile',
    recordId: JSON.stringify([version, scope.sourceManifestSha256, scope.companyProfilePlanSha256, scope.identityBatchId,
      scope.batchId, batchNumber, expectedCount, publicationPaused]) };
}

async function verifyAuthor(tx, scope, { authorId, author }) {
  const verified = author === 'active' || author === 'inactive';
  if (verified ? (!authorId || !isLegacyActorId(authorId)) : authorId !== null) throw mismatch();
  if (!await hasImportedActors(tx, scope, verified ? [authorId] : [])
    || (verified && !await matchesImportedActivity(tx, scope, [[authorId, author === 'active']]))) throw mismatch();
}

async function snapshot(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT p.publication_paused AS "publicationPaused", p.envelope_version AS version,
    p.key_id AS "keyId", pg_catalog.encode(p.nonce,'hex') AS nonce, pg_catalog.encode(p.tag,'hex') AS tag,
    pg_catalog.encode(p.ciphertext,'hex') AS ciphertext
    FROM crm.company_profiles p JOIN crm.import_batches b ON b.workspace_id=p.workspace_id AND b.batch_id=p.batch_id
      AND b.domain=p.domain AND b.manifest_sha256=p.company_profile_plan_sha256
      AND b.batch_number=p.batch_number AND b.transform_version=p.transform_version
    WHERE p.workspace_id=$1 AND p.source_manifest_sha256=$2 AND p.company_profile_plan_sha256=$3
      AND p.identity_batch_id=$4 AND p.batch_id=$5 AND b.record_count=1`, insertKeys(scope));
  if (!row) throw mismatch();
  return row;
}

async function writeProfile(tx, scope, profile, sealed) {
  await verifyAuthor(tx, scope, profile);
  const { publicationPaused, version, keyId, nonce, tag, ciphertext } = sealed;
  const { rowCount } = await tx.query(`INSERT INTO crm.company_profiles (workspace_id, source_manifest_sha256, company_profile_plan_sha256,
    identity_batch_id, batch_id, publication_paused, envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,pg_catalog.decode($9,'hex'),pg_catalog.decode($10,'hex'),pg_catalog.decode($11,'hex'))`,
  [...insertKeys(scope), publicationPaused, version, keyId, nonce, tag, ciphertext]);
  if (!isDeepStrictEqual(await snapshot(tx, scope), sealed)) throw mismatch();
  return rowCount;
}

/** Offline archive and custody-based recovery of the company profile for a verified source root. */
export function createCompanyProfileRepository({ pool, keyProvider }) {
  async function openStored(scope,row) {
    const profile = await withBatchRecordEncryption(keyProvider,
      encryption => openImportRecord(encryption, context(scope,row.publicationPaused),row));
    if (!profile || profile.ordinal !== 1 || row.publicationPaused !== true) throw mismatch();
    return profile;
  }

  async function authenticate(scope) {
    const row = await withWorkspaceTransaction(pool, scope.workspaceId, tx => snapshot(tx, scope));
    const profile = await openStored(scope,row);
    const assertUnchanged = async tx => {
      if (!isDeepStrictEqual(await snapshot(tx, scope), row)) throw mismatch();
      await verifyAuthor(tx, scope, profile);
    };
    await withWorkspaceTransaction(pool, scope.workspaceId, assertUnchanged);
    return { profile, assertUnchanged, row };
  }

  async function importResult(scope, { profile, status }) {
    if (!profile) return { status, checkpoint: null };
    const publicationPaused = true;
    const envelope = await withBatchRecordEncryption(keyProvider,
      encryption => sealImportRecord(encryption, context(scope, publicationPaused), profile));
    let saved;
    try {
      saved = await applyImportBatch(pool, scope.workspaceId, companyProfileCheckpoint(scope),
        tx => writeProfile(tx, scope, profile, { publicationPaused, ...envelope }));
    } catch (error) {
      if (['23503', '23505', '23514'].includes(error.code)) throw mismatch();
      throw error;
    }
    if (saved.replayed && !isDeepStrictEqual((await authenticate(scope)).profile, profile)) throw mismatch();
    return { status, publicationPaused, checkpoint: saved };
  }

  return {
    async readProfileInTransaction(tx,selection) {
      const scope=companyProfilePosition(selection);
      const profile=await openStored(scope,await snapshot(tx,scope));
      await verifyAuthor(tx,scope,profile);
      return profile;
    },
    async importProfile(directory, inventory, selection, custody) {
      const scope = companyProfilePosition(selection);
      return importResult(scope, await readLegacyPrivateCompanyProfile(directory, inventory, scope, custody));
    },
    async importPreparedProfile(source, selection) {
      const scope = companyProfilePosition(selection);
      return importResult(scope, readPreparedLegacyCompanyProfile(source, scope));
    },
    async verifySourceAuthor(selection, profile) {
      const scope = companyProfilePosition(selection);
      return withWorkspaceTransaction(pool, scope.workspaceId, tx => verifyAuthor(tx, scope, profile));
    },
    async verifyProfile(selection, expected) {
      const { profile, assertUnchanged, row } = await authenticate(companyProfilePosition(selection));
      if (!isDeepStrictEqual(profile, expected)) throw mismatch();
      return { assertUnchanged, proof: importEnvelopeProof(row) };
    },
    async readProfile(selection) {
      const { profile } = await authenticate(companyProfilePosition(selection));
      return { ...profile, publicationPaused: true };
    }
  };
}
