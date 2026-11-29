import { createHash } from 'node:crypto';
import { inspectAcceptedLegacyOperations } from './legacy-inventory.js';
import { hasOperationTable, isOperationsFile, legacyTextFitsSql, legacyTrimCharactersSql, legacyUtf8TextFitsSql,
  operationsVaultMarker, reconcileLegacyOperationScope } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';

const maxFileBytes = 8 * 1024 * 1024;
const maxExtractedUnits = 200000;
const documentMimes = new Set(['text/plain', 'text/csv', 'application/json', 'application/pdf', 'image/png', 'image/jpeg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
const logoMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const storedHashSql = "typeof(hash) = 'text' AND length(hash) = 64 AND instr(hash, char(0)) = 0 AND hash NOT GLOB '*[^0-9a-f]*'";

function invalid() {
  return Object.assign(new Error('A cópia contém estrutura ou contagens incompatíveis com o inventário de perfis e materiais.'),
    { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
}

function technicalId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 && value.isWellFormed() && !value.includes('\0');
}

function instant(value, note, code) {
  try { return new Date(legacyUtcMillis(value)).toISOString(); }
  catch { note(code); return null; }
}

function byteCount(value) {
  return typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

function readFiles(database, hasFiles, diagnose) {
  const files = [];
  const ids = new Map();
  if (!hasFiles) return { files, ids };
  const extractedFits = database.prepare('PRAGMA main.encoding').get().encoding === 'UTF-8'
    ? legacyUtf8TextFitsSql('extracted', maxExtractedUnits)
    : `length(CAST(extracted AS BLOB)) <= ${2 * maxExtractedUnits}`;
  // Emit only metadata about the file. Compare signatures and group stored hashes inside SQLite.
  const statement = database.prepare(`WITH metadata AS (
    SELECT id,kind,mime,size,created_at,typeof(bytes) AS storage_type,
      CASE WHEN typeof(bytes) = 'blob' THEN length(bytes) END AS stored_size,
      CASE WHEN typeof(bytes) = 'blob' THEN
        CASE WHEN substr(bytes,1,8) = X'89504e470d0a1a0a' THEN 'image/png'
          WHEN substr(bytes,1,3) = X'ffd8ff' THEN 'image/jpeg'
          WHEN substr(bytes,1,4) = X'52494646' AND substr(bytes,9,4) = X'57454250' THEN 'image/webp' END
        END AS image_signature,
      typeof(name) = 'text' AND length(name) > 0 AND instr(name,char(0)) = 0
        AND name COLLATE BINARY = trim(name,${legacyTrimCharactersSql})
        AND name NOT GLOB ('*[' || char(1) || '-' || char(31,47,92,127) || ']*')
        AND ${legacyTextFitsSql('name', 240)} AS valid_name,
      CASE WHEN typeof(extracted) = 'text' THEN length(CAST(extracted AS BLOB)) > 0 END AS extracted_present,
      CASE WHEN typeof(extracted) = 'text' AND (${extractedFits}) THEN 1 ELSE 0 END AS extracted_valid,
      CASE WHEN ${storedHashSql} THEN 1 ELSE 0 END AS valid_hash,
      count(*) OVER (PARTITION BY kind COLLATE BINARY, hash COLLATE BINARY) AS same_hash_and_kind
    FROM main.op_company_files
  ) SELECT id,kind,mime,size,created_at,stored_size,storage_type,image_signature,valid_name,extracted_present,extracted_valid,valid_hash,same_hash_and_kind
    FROM metadata ORDER BY created_at, id COLLATE BINARY`);
  statement.setReadBigInts(true);
  for (const row of statement.iterate()) {
    const ordinal = files.length + 1;
    const issues = [];
    const note = code => { issues.push(code); diagnose(code, 'files', ordinal); };
    if (!technicalId(row.id) || ids.has(row.id)) throw invalid();
    const kind = ['logo', 'document'].includes(row.kind) ? row.kind : 'unknown';
    if (kind === 'unknown') note('file_kind_unknown');
    const matchesMime = kind === 'logo' ? logoMimes.has(row.mime) : kind === 'document' && documentMimes.has(row.mime);
    const mime = matchesMime ? row.mime : 'other';
    if (mime === 'other') note('file_mime_unrecognized');
    if (row.valid_name !== 1n) note('file_name_invalid');
    const declaredBytes = byteCount(row.size);
    const storedBytes = byteCount(row.stored_size);
    if (row.storage_type !== 'blob') note('file_storage_invalid');
    if (declaredBytes === null || declaredBytes < 1 || declaredBytes > maxFileBytes || (storedBytes !== null && storedBytes > maxFileBytes)) {
      note('file_size_outside_runtime');
    }
    if (storedBytes !== null && declaredBytes !== storedBytes) note('file_size_mismatch');
    if (row.valid_hash !== 1n) note('file_hash_invalid');
    else if (row.same_hash_and_kind > 1n) note('file_hash_duplicate');
    const hasExtractedText = row.extracted_present === null ? null : row.extracted_present === 1n;
    if (row.extracted_valid !== 1n || ((kind === 'logo' || mime.startsWith('image/')) && hasExtractedText)) note('file_extraction_invalid');
    if (kind === 'logo' && (row.image_signature === null || row.image_signature !== row.mime)) note('file_logo_signature_mismatch');
    if (kind === 'document' && mime.startsWith('image/') && row.image_signature !== mime) note('file_document_signature_mismatch');
    const createdAt = instant(row.created_at, note, 'file_creation_invalid');
    const file = { ordinal, kind, mime, declaredBytes, storedBytes, hasExtractedText, createdAt,
      role: kind === 'logo' ? 'retained_logo' : kind === 'document' ? 'document' : 'unknown',
      recovery: issues.length ? 'requires_review' : 'metadata_consistent' };
    files.push(file);
    ids.set(row.id, file);
  }
  return { files, ids };
}

function readProfile(database, hasProfile, ids, members, diagnose) {
  if (!hasProfile) return null;
  const statement = database.prepare(`WITH profile AS (
    SELECT id,updated_at,CASE WHEN typeof(payload) = 'text' AND json_valid(payload) THEN payload END AS valid_json
      FROM main.op_company
  ) SELECT id,updated_at,json_type(valid_json) AS payload_type,
    EXISTS (SELECT 1 FROM json_each(valid_json) WHERE key IN ('shareWithAgents','logoId','updatedBy')
      GROUP BY key COLLATE BINARY HAVING count(*) > 1) AS governance_duplicate,
    json_type(valid_json,'$.shareWithAgents') AS sharing_type,
    json_type(valid_json,'$.updatedBy') AS author_type,
    CASE WHEN json_type(valid_json,'$.updatedBy') = 'text' AND length(json_extract(valid_json,'$.updatedBy')) <= 1024
      AND instr(json_extract(valid_json,'$.updatedBy'),char(0)) = 0
      THEN json_extract(valid_json,'$.updatedBy') END AS author_id,
    json_type(valid_json,'$.logoId') AS logo_type,
    CASE WHEN json_type(valid_json,'$.logoId') = 'text' AND length(json_extract(valid_json,'$.logoId')) <= 1024
      AND instr(json_extract(valid_json,'$.logoId'),char(0)) = 0
      THEN json_extract(valid_json,'$.logoId') END AS logo_id,
    CASE WHEN json_type(valid_json,'$.logoId') IN ('integer','real') THEN json_extract(valid_json,'$.logoId') = 0 END AS zero_logo
    FROM profile LIMIT 2`);
  statement.setReadBigInts(true);
  const found = statement.all();
  if (!found.length) return null;
  if (found.length !== 1 || found[0].id !== 1n) throw invalid();
  const [row] = found;
  const note = code => diagnose(code, 'profile', 1);
  const updatedAt = instant(row.updated_at, note, 'profile_update_invalid');
  if (row.payload_type !== 'object' || row.governance_duplicate !== 0n) {
    note(row.payload_type !== 'object' ? 'profile_payload_invalid' : 'profile_governance_duplicate');
    return { ordinal: 1, updatedAt, shareWithAgents: null, sharing: 'requires_review', author: 'unknown', logo: 'requires_review', logoOrdinal: null };
  }

  const sharing = row.sharing_type === null ? 'default_private' : ['true', 'false'].includes(row.sharing_type) ? 'explicit' : 'requires_review';
  const shareWithAgents = sharing === 'requires_review' ? null : row.sharing_type === 'true';
  if (sharing === 'requires_review') note('profile_sharing_invalid');
  let author = 'unattributed';
  if (row.author_type !== null && row.author_type !== 'null') {
    if (row.author_type !== 'text' || !technicalId(row.author_id)) {
      author = 'unknown';
      note('profile_author_invalid');
    } else if (!members.has(row.author_id)) {
      author = 'outside_scope';
      note('profile_author_outside_scope');
    } else author = members.get(row.author_id) ? 'active' : 'inactive';
  }

  let logo = 'none';
  let logoOrdinal = null;
  const noLogo = row.logo_type === null || ['null', 'false'].includes(row.logo_type) || row.logo_id === '' || row.zero_logo === 1n;
  if (!noLogo) {
    const idValid = row.logo_type === 'text' && technicalId(row.logo_id);
    const file = idValid ? ids.get(row.logo_id) : null;
    if (!idValid) note('profile_logo_reference_invalid');
    else if (!file) note('profile_logo_missing');
    else if (file.kind !== 'logo') note('profile_logo_wrong_kind');
    else if (file.recovery !== 'metadata_consistent') note('profile_logo_requires_review');
    else if (updatedAt === null || Date.parse(file.createdAt) > Date.parse(updatedAt)) note('profile_logo_chronology_unverified');
    else {
      file.role = 'selected_logo';
      logoOrdinal = file.ordinal;
    }
    logo = logoOrdinal !== null ? 'linked' : 'requires_review';
  }
  return { ordinal: 1, updatedAt, shareWithAgents, sharing, author, logo, logoOrdinal };
}

function projectWorkspace(database, accepted, members) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  const tables = new Set(counts.keys());
  const hasProfile = hasOperationTable(database, tables, 'op_company', invalid);
  const hasFiles = hasOperationTable(database, tables, 'op_company_files', invalid);
  if (!hasProfile && !hasFiles) return { status: 'absent' };
  const diagnostics = [];
  const diagnose = (code, domain, ordinal) => diagnostics.push({ code, domain, ordinal });
  const { files, ids } = readFiles(database, hasFiles, diagnose);
  const profile = readProfile(database, hasProfile, ids, members, diagnose);
  if (!profile) {
    for (const file of files) {
      if (file.kind !== 'logo') continue;
      diagnose('file_logo_without_profile', 'files', file.ordinal);
      file.recovery = 'requires_review';
    }
  }
  if (files.length > 20) diagnostics.push({ code: 'files_exceed_runtime_limit', domain: 'files' });
  const totals = { profiles: Number(profile !== null), files: files.length, logos: files.filter(file => file.kind === 'logo').length,
    documents: files.filter(file => file.kind === 'document').length };
  if ((counts.get('op_company') ?? '0') !== String(totals.profiles) || (counts.get('op_company_files') ?? '0') !== String(totals.files)) throw invalid();
  const origin = operationsVaultMarker(database, tables, invalid) ? 'custody_required' : 'marker_absent';
  return { status: 'ready', origin, totals, profile, files, diagnostics };
}

export function legacyCompanyProfilePlanSha256(sourceManifestSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.company-profile', 1, sourceManifestSha256])).digest('hex');
}

/** Plan the profile and material migration from checked snapshots without returning private payload or file data. */
export async function planLegacyCompanyProfile(directory, acceptedInventory) {
  const manifest = structuredClone(acceptedInventory);
  const { manifestSha256, members } = await reconcileLegacyOperationScope(directory, manifest, invalid, { includeLeads: false });
  const workspaces = [];
  for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
    const accepted = databases.find(({ file }) => isOperationsFile(file));
    if (!provisioned || accepted?.status !== 'present') {
      workspaces.push({ workspaceId, status: provisioned ? 'absent' : 'unprovisioned' });
      continue;
    }
    const projection = await inspectAcceptedLegacyOperations(directory, workspaceId, accepted, database => {
      try { return projectWorkspace(database, accepted, members.get(workspaceId)); }
      catch { throw invalid(); }
    });
    workspaces.push({ workspaceId, ...projection });
  }
  return { formatVersion: 1, manifestSha256, planSha256: legacyCompanyProfilePlanSha256(manifestSha256), workspaces };
}
