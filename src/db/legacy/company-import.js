import { isDeepStrictEqual } from 'node:util';
import { companyMaterialCheckpoint, companyMaterialPosition, createCompanyMaterialRepository } from '../company/materials.js';
import { companyProfileCheckpoint, companyProfilePosition, createCompanyProfileRepository } from '../company/profiles.js';
import { checkpointProjection, readImportAudit } from '../import/audit.js';
import { hasImportedActors, identityBatchId } from '../import/memberships.js';
import { prepareLegacyCompanyImport, readPreparedLegacyCompanyLogoId, readPreparedLegacyCompanyProfile,
  withPreparedLegacyCompanyMaterial } from './company-profile.js';
import { withWorkspaceTransaction } from '../core/postgres.js';

const domains = ['perfis-empresa', 'materiais-empresa'];
const reasons = new Set([
  'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_INBOX_INVALID', 'LEGACY_COMPANY_PROFILE_INVALID',
  'LEGACY_OPERATION_KEY_UNAVAILABLE', 'COMPANY_IMPORT_AUDIT_REQUIRED', 'COMPANY_IMPORT_AUDIT_DESTINATION_MISMATCH',
  'COMPANY_IMPORT_DESTINATION_MISMATCH', 'IMPORT_COMPANY_PROFILE_MISMATCH', 'IMPORT_COMPANY_MATERIAL_MISMATCH',
  'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE',
  'EACCES', 'ENOSPC', 'ENOENT', '23503', '23505', '23514', '40001', '40P01', '42501', '57014'
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function mismatch() {
  return failure('COMPANY_IMPORT_DESTINATION_MISMATCH', 'A carga de perfis e materiais diverge do manifesto aceito.');
}

function companyPositions() {
  const reported = new WeakSet();
  return async function atPosition(position, operation, originWorkspace) {
    try { return await operation(); }
    catch (error) {
      if (reported.has(error)) throw error;
      let reason = 'IMPORT_FAILED';
      try {
        const candidate = error?.code;
        if (reasons.has(candidate)) reason = candidate;
      }
      catch { /* Dependency errors remain outside the technical report. */ }
      const workspaceId = originWorkspace?.(error);
      const coordinate = Object.freeze(workspaceId ? { ...position, workspaceId } : { ...position });
      const result = Object.freeze(Object.assign(failure('LEGACY_COMPANY_IMPORT_FAILED',
        'A migração de perfis e materiais foi interrompida na posição registrada.'), { position: coordinate, reason }));
      reported.add(result);
      throw result;
    }
  };
}

async function auditDestination({ pool, auditPool }, workspaceIds) {
  const audit = await readImportAudit(pool, auditPool, workspaceIds[0], `jsonb_build_object(
    'records', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, kind,
      pg_catalog.encode(source_manifest_sha256,'hex'), pg_catalog.encode(company_profile_plan_sha256,'hex'),
      identity_batch_id::text, ordinal, publication_paused))
      FROM (SELECT workspace_id, source_manifest_sha256, company_profile_plan_sha256, identity_batch_id, batch_id,
              'profile' AS kind, 1 AS ordinal, publication_paused FROM crm.company_profiles
        UNION ALL SELECT workspace_id, source_manifest_sha256, company_profile_plan_sha256, identity_batch_id, batch_id,
              'materials', file_ordinal, publication_paused FROM crm.company_materials) AS archived), '[]'::jsonb),
    'checkpoints', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, domain, batch_number,
      transform_version, pg_catalog.encode(manifest_sha256,'hex'), record_count))
      FROM crm.import_batches WHERE domain=ANY($2::text[])), '[]'::jsonb),
    'links', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, pg_catalog.encode(source_manifest_sha256,'hex'), material_ordinal))
      FROM crm.company_logo_links), '[]'::jsonb)
  )`, [domains]);
  if (!audit?.backup) throw failure('COMPANY_IMPORT_AUDIT_REQUIRED', 'A conciliação de perfis e materiais requer o papel de backup.');
  if (!audit.same_database) throw failure('COMPANY_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A auditoria e a carga de perfis apontam para bases distintas.');
  const found = new Map(workspaceIds.map(id => [id, { records: new Map(), checkpoints: new Map(), links: [] }]));
  for (const kind of ['records', 'checkpoints', 'links']) {
    for (const [workspaceId, ...record] of audit.workspaces[kind]) {
      const company = found.get(workspaceId);
      if (!company) throw mismatch();
      if (kind === 'links') company.links.push(record);
      else {
        if (company[kind].has(record[0])) throw mismatch();
        company[kind].set(record[0], kind === 'checkpoints' ? record : record.slice(1));
      }
    }
  }
  return found;
}

function planWorkspace(workspace, base) {
  const { workspaceId } = workspace;
  const sourceTotals = workspace.totals ?? { profiles: 0, files: 0, logos: 0, documents: 0 };
  const active = sourceTotals.profiles > 0 || sourceTotals.files > 0;
  const status = active && workspace.origin === 'marker_absent' ? 'awaiting_origin' : workspace.status;
  const diagnostics = [...workspace.diagnostics ?? []];
  if (status === 'awaiting_origin') diagnostics.push({ code: 'company_source_marker_absent', domain: 'source' });
  return {
    workspaceId, status, selection: { ...base, workspaceId }, sourceTotals, diagnostics, active: active && status === 'ready',
    ordinals: (workspace.files ?? []).map(file => file.ordinal), pending: [], expected: new Map(), replayed: 0,
    profile: status === 'awaiting_origin' && sourceTotals.profiles ? 'awaiting_origin' : 'absent',
    logo: status === 'awaiting_origin' ? 'awaiting_origin' : 'absent', logoOrdinal: null
  };
}

function record(workspace, kind, ordinal) {
  const selection = kind === 'profile' ? workspace.selection : { ...workspace.selection, ordinal };
  const scope = kind === 'profile' ? companyProfilePosition(selection) : companyMaterialPosition(selection);
  const checkpoint = checkpointProjection(kind === 'profile' ? companyProfileCheckpoint(scope) : companyMaterialCheckpoint(scope));
  const row = [kind, scope.sourceManifestSha256, scope.companyProfilePlanSha256, scope.identityBatchId, ordinal, true];
  const position = { workspaceId: scope.workspaceId, stage: kind, ordinal };
  const result = { kind, selection, checkpoint, row, position };
  workspace.expected.set(scope.batchId, result);
  return result;
}

function verifyAudit(actual, workspace, complete) {
  const expectedRows = new Map();
  for (const [id, checkpoint] of actual.checkpoints) {
    const page = workspace.expected.get(id);
    if (!page || !isDeepStrictEqual(checkpoint, page.checkpoint)) throw mismatch();
    expectedRows.set(id, page.row);
  }
  const links = workspace.logoOrdinal !== null && (complete || actual.links.length)
    ? [[workspace.selection.sourceManifestSha256, workspace.logoOrdinal]] : [];
  if ((complete && expectedRows.size !== workspace.expected.size) || !isDeepStrictEqual(expectedRows, actual.records)
    || !isDeepStrictEqual(links, actual.links)) throw mismatch();
}

async function preflightWorkspace(ports, repositories, source, workspace, existing, atPosition) {
  const { workspaceId, selection } = workspace;
  const { profile, status } = await atPosition({ workspaceId, stage: 'profile', ordinal: 1 }, async () => {
    const imported = readPreparedLegacyCompanyProfile(source, selection);
    if (imported.profile) {
      await repositories.profiles.verifySourceAuthor(selection, imported.profile);
      const page = record(workspace, 'profile', 1);
      if (existing.checkpoints.has(page.checkpoint[0])) await repositories.profiles.verifyProfile(selection, imported.profile);
    } else {
      const identity = { ...selection, identityBatchId: identityBatchId(workspaceId, selection.sourceManifestSha256) };
      const found = await withWorkspaceTransaction(ports.pool, workspaceId, tx => hasImportedActors(tx, identity, []));
      if (!found) throw mismatch();
    }
    return imported;
  });
  workspace.profile = status;
  workspace.logo = profile?.logo === 'linked' ? 'requires_review' : profile?.logo ?? 'absent';
  for (const ordinal of workspace.ordinals) {
    const materialSelection = { ...selection, ordinal };
    await atPosition({ workspaceId, stage: 'materials', ordinal }, () =>
      withPreparedLegacyCompanyMaterial(source, materialSelection, async ({ material, diagnostics }) => {
        for (const issue of diagnostics) {
          if (!workspace.diagnostics.some(saved => isDeepStrictEqual(saved, issue))) workspace.diagnostics.push(issue);
        }
        if (!material) {
          workspace.pending.push(ordinal);
          return;
        }
        const page = record(workspace, 'materials', ordinal);
        const alreadyImported=existing.checkpoints.has(page.checkpoint[0]);
        if(await repositories.materials.checkMaterialDirectory(materialSelection,material,{ existing:alreadyImported })){
          workspace.directoryRepairs ??= new Set();
          workspace.directoryRepairs.add(page.checkpoint[0]);
        }
        if (material.role === 'selected_logo') {
          if (workspace.logoOrdinal !== null || profile?.logo !== 'linked' || profile.logoOrdinal !== ordinal) throw mismatch();
          if (material.id === readPreparedLegacyCompanyLogoId(source, selection)) {
            workspace.logoOrdinal = ordinal;
            workspace.logo = 'linked';
          } else {
            workspace.diagnostics.push({ code: 'profile_logo_reference_unverified', domain: 'profile', ordinal: 1 });
          }
        }
      }));
  }
}

async function reconcileLogo(pool, repositories, source, workspace) {
  const { selection, workspaceId, logoOrdinal } = workspace;
  const { profile } = readPreparedLegacyCompanyProfile(source, selection);
  const verifiedProfile = await repositories.profiles.verifyProfile(selection, profile);
  const chosen = { ...selection, ordinal: logoOrdinal };
  return withPreparedLegacyCompanyMaterial(source, chosen, async ({ material }) => {
    if (profile?.logoOrdinal !== logoOrdinal || material?.role !== 'selected_logo'
      || material.id !== readPreparedLegacyCompanyLogoId(source, selection)) throw mismatch();
    const materialProof = await repositories.materials.verifyMaterial(chosen, material);
    const root = Buffer.from(selection.sourceManifestSha256, 'hex');
    await withWorkspaceTransaction(pool, workspaceId, async tx => {
      await verifiedProfile.assertUnchanged(tx);
      const { rows: [written] } = await tx.query(`WITH verified AS MATERIALIZED (
        SELECT p.workspace_id, p.source_manifest_sha256, m.file_ordinal
        FROM crm.company_profiles p JOIN crm.company_materials m USING (workspace_id, source_manifest_sha256)
        WHERE p.workspace_id=$1 AND p.source_manifest_sha256=$2 AND m.file_ordinal=$3
          AND p.publication_paused AND p.envelope_version=$4 AND p.key_id=$5 AND p.nonce=$6 AND p.tag=$7
          AND pg_catalog.sha256(p.ciphertext)=$8
          AND m.publication_paused AND m.envelope_version=$9 AND m.key_id=$10 AND m.nonce=$11 AND m.tag=$12
          AND pg_catalog.sha256(m.ciphertext)=$13
      ), written AS (
        INSERT INTO crm.company_logo_links (workspace_id, source_manifest_sha256, material_ordinal)
          SELECT workspace_id, source_manifest_sha256, file_ordinal FROM verified WHERE true
          ON CONFLICT (workspace_id, source_manifest_sha256) DO NOTHING
      ) SELECT EXISTS (SELECT FROM verified) AS verified`, [workspaceId, root, logoOrdinal, ...verifiedProfile.proof, ...materialProof]);
      if (!written?.verified) throw mismatch();
      const { rows: [link] } = await tx.query(`SELECT material_ordinal FROM crm.company_logo_links
        WHERE workspace_id=$1 AND source_manifest_sha256=$2`, [workspaceId, root]);
      if (link?.material_ordinal !== logoOrdinal) throw mismatch();
    });
  });
}

/** Coordinate the offline company archive and reconcile all installed workspaces. */
export async function importLegacyCompanies(ports, directory, acceptedInventory) {
  const atPosition = companyPositions();
  const prepared = await atPosition({ stage: 'source' }, () => prepareLegacyCompanyImport(directory, acceptedInventory));
  const { manifestSha256, planSha256: companyProfilePlanSha256 } = prepared.plan;
  const workspaces = prepared.plan.workspaces.map(workspace =>
    planWorkspace(workspace, { sourceManifestSha256: manifestSha256, companyProfilePlanSha256 }));
  const dependencies = await atPosition({ stage: 'destination' }, () => {
    const { pool, auditPool, keyProvider, legacyCustody } = ports;
    return Object.freeze({ pool, auditPool, keyProvider, legacyCustody });
  });
  const repository = { profiles: createCompanyProfileRepository(dependencies), materials: createCompanyMaterialRepository(dependencies) };
  const audit = () => atPosition({ stage: 'destination' }, () => auditDestination(dependencies, workspaces.map(item => item.workspaceId)));
  const initial = await audit();
  const active = workspaces.filter(workspace => workspace.active);
  await atPosition({ stage: 'origin' }, () => prepared.authorize(active.map(workspace => workspace.workspaceId), dependencies.legacyCustody, async open => {
    for (const workspace of workspaces) {
      const { workspaceId } = workspace;
      const found = initial.get(workspaceId);
      if (workspace.active) await atPosition({ workspaceId, stage: 'source' },
        () => open(workspaceId, source => preflightWorkspace(dependencies, repository, source, workspace, found, atPosition)));
      await atPosition({ workspaceId, stage: 'preflight' }, () => verifyAudit(found, workspace, false));
      workspace.replayed = found.checkpoints.size;
    }
    for (const workspace of active) {
      const { workspaceId, expected, logoOrdinal } = workspace;
      const { checkpoints, links } = initial.get(workspaceId);
      const linkNeeded = logoOrdinal !== null && !links.length;
      if (checkpoints.size === expected.size && !linkNeeded && !workspace.directoryRepairs?.size) continue;
      await atPosition({ workspaceId, stage: 'source' }, () => open(workspaceId, async source => {
        for (const [id, page] of expected) {
          if (checkpoints.has(id) && !workspace.directoryRepairs?.has(id)) continue;
          await atPosition(page.position, async () => {
            const result = page.kind === 'profile' ? await repository.profiles.importPreparedProfile(source, page.selection)
              : await repository.materials.importPreparedMaterial(source, page.selection);
            if (result.publicationPaused !== true || !result.checkpoint
              || !isDeepStrictEqual(checkpointProjection(result.checkpoint), page.checkpoint)) throw mismatch();
            if (result.checkpoint.replayed && !checkpoints.has(id)) workspace.replayed += 1;
          });
        }
        if (linkNeeded) await atPosition({ workspaceId, stage: 'logo', ordinal: logoOrdinal },
          () => reconcileLogo(dependencies.pool, repository, source, workspace));
      }));
    }
  }), prepared.reportedOriginWorkspace);

  const final = await audit();
  const report = [];
  for (const workspace of workspaces) {
    const { workspaceId, status, sourceTotals, diagnostics, expected, pending, profile, logo, logoOrdinal, replayed } = workspace;
    await atPosition({ workspaceId, stage: 'reconcile' }, () => verifyAudit(final.get(workspaceId), workspace, true));
    const profiles = Number(profile === 'ready' || profile === 'requires_review');
    const totals = { profiles, materials: expected.size - profiles, logoLinks: Number(logoOrdinal !== null), checkpoints: expected.size };
    report.push({ workspaceId, status, sourceTotals, totals, profile, logo, logoOrdinal, pending, diagnostics, replayed });
  }
  return { manifestSha256, companyProfilePlanSha256, publicationPaused: true, workspaces: report };
}
