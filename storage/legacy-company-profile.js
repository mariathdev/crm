import { createHash } from 'node:crypto';
import { inspectAcceptedLegacyOperations } from './legacy-inventory.js';
import { hasOperationTable, isOperationsFile, legacyTextFitsSql, legacyTrimCharactersSql, legacyUtf8TextFitsSql,
  operationsVaultMarker, reconcileLegacyOperationScope, withLegacyOperationKey } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

export const legacyCompanyMaterialMaxBytes = 8 * 1024 * 1024;
const maxExtractedUnits = 200000;
const maxFiles = 20;
const maxProfileBytes = 1024 * 1024;
const maxSourceTimestampBytes = 1024;
const documentMimes = new Set(['text/plain', 'text/csv', 'application/json', 'application/pdf', 'image/png', 'image/jpeg',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document']);
const logoMimes = new Set(['image/png', 'image/jpeg', 'image/webp']);
const storedHashSql = "typeof(hash) = 'text' AND length(hash) = 64 AND instr(hash, char(0)) = 0 AND hash NOT GLOB '*[^0-9a-f]*'";
const preparedSources = new WeakMap();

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
    if (declaredBytes === null || declaredBytes < 1 || declaredBytes > legacyCompanyMaterialMaxBytes
      || (storedBytes !== null && storedBytes > legacyCompanyMaterialMaxBytes)) {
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
  if (!hasProfile) return { profile: null, authorId: null };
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
  if (!found.length) return { profile: null, authorId: null };
  if (found.length !== 1 || found[0].id !== 1n) throw invalid();
  const [row] = found;
  const note = code => diagnose(code, 'profile', 1);
  const updatedAt = instant(row.updated_at, note, 'profile_update_invalid');
  if (row.payload_type !== 'object' || row.governance_duplicate !== 0n) {
    note(row.payload_type !== 'object' ? 'profile_payload_invalid' : 'profile_governance_duplicate');
    return { authorId: null, profile: { ordinal: 1, updatedAt, shareWithAgents: null, sharing: 'requires_review',
      author: 'unknown', logo: 'requires_review', logoOrdinal: null } };
  }

  const sharing = row.sharing_type === null ? 'default_private' : ['true', 'false'].includes(row.sharing_type) ? 'explicit' : 'requires_review';
  const shareWithAgents = sharing === 'requires_review' ? null : row.sharing_type === 'true';
  if (sharing === 'requires_review') note('profile_sharing_invalid');
  let author = 'unattributed';
  let authorId = null;
  if (row.author_type !== null && row.author_type !== 'null') {
    if (row.author_type !== 'text' || !technicalId(row.author_id)) {
      author = 'unknown';
      note('profile_author_invalid');
    } else if (!members.has(row.author_id)) {
      author = 'outside_scope';
      note('profile_author_outside_scope');
    } else {
      authorId = row.author_id;
      author = members.get(authorId) ? 'active' : 'inactive';
    }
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
  return { authorId, profile: { ordinal: 1, updatedAt, shareWithAgents, sharing, author, logo, logoOrdinal } };
}

function projectWorkspace(database, accepted, members) {
  const counts = new Map(accepted.tables.map(({ name, rows }) => [name, rows]));
  const tables = new Set(counts.keys());
  const hasProfile = hasOperationTable(database, tables, 'op_company', invalid);
  const hasFiles = hasOperationTable(database, tables, 'op_company_files', invalid);
  if (!hasProfile && !hasFiles) return { projection: { status: 'absent' }, authorId: null, ids: new Map() };
  const diagnostics = [];
  const diagnose = (code, domain, ordinal) => diagnostics.push({ code, domain, ordinal });
  const { files, ids } = readFiles(database, hasFiles, diagnose);
  const { profile, authorId } = readProfile(database, hasProfile, ids, members, diagnose);
  if (!profile) {
    for (const file of files) {
      if (file.kind !== 'logo') continue;
      diagnose('file_logo_without_profile', 'files', file.ordinal);
      file.recovery = 'requires_review';
    }
  }
  if (files.length > maxFiles) diagnostics.push({ code: 'files_exceed_runtime_limit', domain: 'files' });
  const totals = { profiles: Number(profile !== null), files: files.length, logos: files.filter(file => file.kind === 'logo').length,
    documents: files.filter(file => file.kind === 'document').length };
  if ((counts.get('op_company') ?? '0') !== String(totals.profiles) || (counts.get('op_company_files') ?? '0') !== String(totals.files)) throw invalid();
  const origin = operationsVaultMarker(database, tables, invalid) ? 'custody_required' : 'marker_absent';
  return { projection: { status: 'ready', origin, totals, profile, files, diagnostics }, authorId, ids };
}

export function legacyCompanyProfilePlanSha256(sourceManifestSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.company-profile', 1, sourceManifestSha256])).digest('hex');
}

async function inspectCompanyPlan(directory, acceptedInventory, includeMarkers = false) {
  const manifest = structuredClone(acceptedInventory);
  const { manifestSha256, members } = await reconcileLegacyOperationScope(directory, manifest, invalid, { includeLeads: false });
  const workspaces = [];
  const sources = new Map();
  for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
    const accepted = databases.find(({ file }) => isOperationsFile(file));
    if (!provisioned || accepted?.status !== 'present') {
      workspaces.push({ workspaceId, status: provisioned ? 'absent' : 'unprovisioned' });
      continue;
    }
    const projection = await inspectAcceptedLegacyOperations(directory, workspaceId, accepted, database => {
      try {
        const { projection } = projectWorkspace(database, accepted, members.get(workspaceId));
        if (includeMarkers && projection.origin === 'custody_required' && (projection.totals.profiles || projection.totals.files)) {
          const tables = new Set(accepted.tables.map(({ name }) => name));
          sources.set(workspaceId, { accepted, marker: operationsVaultMarker(database, tables, invalid, { includeValue: true }) });
        }
        return projection;
      } catch { throw invalid(); }
    });
    workspaces.push({ workspaceId, ...projection });
  }
  return { plan: { formatVersion: 1, manifestSha256, planSha256: legacyCompanyProfilePlanSha256(manifestSha256), workspaces }, sources, members };
}

/** Plan the profile and material migration from checked snapshots without returning private payload or file data. */
export async function planLegacyCompanyProfile(directory, acceptedInventory) {
  return (await inspectCompanyPlan(directory, acceptedInventory)).plan;
}

function privateSource(database) {
  const { encoding } = database.prepare('PRAGMA main.encoding').get();
  const row = database.prepare(`SELECT typeof(payload) AS payload_type, typeof(updated_at) AS updated_type,
    CASE WHEN length(CAST(payload AS BLOB)) <= ? THEN CAST(payload AS BLOB) END AS payload_bytes,
    CASE WHEN length(CAST(updated_at AS BLOB)) <= ? THEN CAST(updated_at AS BLOB) END AS updated_bytes
    FROM main.op_company WHERE id = 1`).get(maxProfileBytes, maxSourceTimestampBytes);
  function encode(bytes, type) {
    if (type === 'null') return { type, base64: null };
    if (!(bytes instanceof Uint8Array)) throw invalid();
    try { return { type, base64: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64') }; }
    finally { bytes.fill(0); }
  }
  if (!row) throw invalid();
  return { encoding, payload: encode(row.payload_bytes, row.payload_type), updatedAt: encode(row.updated_bytes, row.updated_type) };
}

async function inspectPrivateCompanySource(directory, acceptedInventory, selection, table, getLegacyKey, read) {
  const { workspaceId, sourceManifestSha256, companyProfilePlanSha256 } = selection ?? {};
  if (!isPostgresWorkspaceId(workspaceId)) throw new TypeError('Informe a empresa do perfil legado.');
  const manifest = structuredClone(acceptedInventory);
  const { manifestSha256, members } = await reconcileLegacyOperationScope(directory, manifest, invalid, { includeLeads: false });
  const workspace = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!workspace || sourceManifestSha256 !== manifestSha256
    || companyProfilePlanSha256 !== legacyCompanyProfilePlanSha256(manifestSha256)) throw invalid();
  const scope = { workspaceId, sourceManifestSha256: manifestSha256 };
  if (!workspace.provisioned) return { status: 'unprovisioned' };
  const accepted = workspace.databases.find(({ file }) => isOperationsFile(file));
  if (accepted?.status !== 'present') return { status: 'absent' };
  return inspectAcceptedLegacyOperations(directory, workspaceId, accepted, async database => {
    let marker;
    try {
      const tables = new Set(accepted.tables.map(({ name }) => name));
      if (!hasOperationTable(database, tables, table, invalid)) return { status: 'absent' };
      const count = accepted.tables.find(({ name }) => name === table).rows;
      if (count === '0') return { status: 'absent' };
      if (table === 'op_company' && count !== '1') throw invalid();
      marker = operationsVaultMarker(database, tables, invalid, { includeValue: true });
    } catch { throw invalid(); }
    return withLegacyOperationKey(marker, scope, getLegacyKey, invalid, () => {
      try { return read(database, projectWorkspace(database, accepted, members.get(workspaceId))); }
      catch { throw invalid(); }
    });
  });
}

function readProfileSource(database, { projection, authorId }) {
  if (!projection.profile) return { status: 'absent', profile: null };
  const diagnostics = projection.diagnostics.filter(({ domain }) => domain === 'profile').map(issue => ({ ...issue }));
  const status = diagnostics.length ? 'requires_review' : 'ready';
  return { status, profile: { ...projection.profile, authorId, diagnostics, source: privateSource(database) } };
}

/** Read a single workspace profile, preserving malformed legacy data only after checking custody. */
export async function readLegacyPrivateCompanyProfile(directory, inventory, selection, { getLegacyKey } = {}) {
  const result = await inspectPrivateCompanySource(directory, inventory, selection, 'op_company', getLegacyKey, readProfileSource);
  return { profile: null, ...result };
}

function readMaterial(database, { projection, ids }, ordinal) {
  const file = projection.files[ordinal - 1];
  if (!file) throw invalid();
  const diagnostics = projection.diagnostics.filter(issue => issue.domain === 'files' && issue.ordinal === ordinal).map(issue => ({ ...issue }));
  const note = code => diagnostics.push({ code, domain: 'files', ordinal });
  if (ordinal > maxFiles) note('file_ordinal_outside_runtime');
  const pending = { status: 'requires_review', diagnostics };
  if (diagnostics.length) return pending;

  const id = [...ids.keys()][ordinal - 1];
  const row = database.prepare(`SELECT bytes, CAST(name AS BLOB) AS name, CAST(extracted AS BLOB) AS extracted,
    hash, created_at FROM main.op_company_files WHERE id COLLATE BINARY = ?`).get(id);
  if (!(row?.bytes instanceof Uint8Array) || row.bytes.length !== file.declaredBytes) throw invalid();
  const bytes = Buffer.from(row.bytes.buffer, row.bytes.byteOffset, row.bytes.byteLength);
  let transferred = false;
  try {
    if (createHash('sha256').update(bytes).digest('hex') !== row.hash) {
      note('file_hash_mismatch');
      return pending;
    }
    let name, extracted;
    try {
      const { encoding } = database.prepare('PRAGMA main.encoding').get();
      const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
      name = decoder.decode(row.name);
      extracted = decoder.decode(row.extracted);
    } catch {
      note('file_text_encoding_invalid');
      return pending;
    }
    const role = file.kind === 'logo' && projection.profile?.logo === 'requires_review' ? 'unresolved_logo' : file.role;
    transferred = true;
    return { status: 'ready', diagnostics: [], material: { ordinal, id, name, mime: file.mime, kind: file.kind,
      role, size: file.declaredBytes, hash: row.hash, createdAt: file.createdAt, sourceCreatedAt: row.created_at, extracted, bytes } };
  } finally {
    row.name?.fill(0);
    row.extracted?.fill(0);
    if (!transferred) bytes.fill(0);
  }
}

function materialOrdinal(ordinal) {
  if (!Number.isInteger(ordinal) || ordinal < 1 || ordinal > 2_147_483_647) throw new TypeError('Informe o ordinal do material legado.');
  return ordinal;
}

/** Verify one material and its digest under custody. The authorized caller owns the returned byte buffer. */
export async function readLegacyPrivateCompanyMaterial(directory, inventory, selection, { getLegacyKey } = {}) {
  const chosen = { ...selection };
  const ordinal = materialOrdinal(chosen.ordinal);
  const result = await inspectPrivateCompanySource(directory, inventory, chosen, 'op_company_files', getLegacyKey,
    (database, projection) => readMaterial(database, projection, ordinal));
  return { ordinal, material: null, diagnostics: [], ...result };
}

function preparedSource(source, selection) {
  const current = preparedSources.get(source);
  if (!current?.isActive() || current.workspaceId !== selection?.workspaceId || current.plan.manifestSha256 !== selection.sourceManifestSha256
    || current.plan.planSha256 !== selection.companyProfilePlanSha256) throw invalid();
  return current;
}

export function readPreparedLegacyCompanyProfile(source, selection) {
  const { database, projection } = preparedSource(source, selection);
  try { return readProfileSource(database, projection); }
  catch { throw invalid(); }
}

/** Read the original logo reference independently from unrelated profile fields. */
export function readPreparedLegacyCompanyLogoId(source, selection) {
  const { database, projection } = preparedSource(source, selection);
  if (projection.projection.profile?.logo !== 'linked') return null;
  let original;
  try {
    const { encoding } = database.prepare('PRAGMA main.encoding').get();
    ({ original } = database.prepare(`SELECT CAST(json_extract(payload,'$.logoId') AS BLOB) AS original
      FROM main.op_company WHERE id=1`).get());
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(original);
  } catch { return null; }
  finally { original?.fill(0); }
}

/** Limit the plaintext bytes to the callback and the authorized workspace. */
export async function withPreparedLegacyCompanyMaterial(source, selection, use) {
  const current = preparedSource(source, selection);
  if (current.clearMaterial) throw invalid();
  const { database, projection } = current;
  const ordinal = materialOrdinal(selection.ordinal);
  let result;
  try { result = readMaterial(database, projection, ordinal); }
  catch { throw invalid(); }
  const bytes = result.material?.bytes;
  current.clearMaterial = () => bytes?.fill(0);
  try { return await use({ ordinal, material: null, diagnostics: [], ...result }); }
  finally {
    current.clearMaterial();
    current.clearMaterial = null;
  }
}

/** Authenticate all selected origins before opening any workspace for import. */
export async function prepareLegacyCompanyImport(directory, inventory) {
  const { plan, sources, members } = await inspectCompanyPlan(directory, inventory, true);
  const originFailures = new WeakMap();
  return {
    plan: structuredClone(plan),
    reportedOriginWorkspace(error) { return originFailures.get(error); },
    async authorize(workspaceIds, { getLegacyKey } = {}, run) {
      const authorized = new Set(workspaceIds);
      for (const workspaceId of authorized) {
        const origin = sources.get(workspaceId);
        if (!origin) throw invalid();
        const scope = { workspaceId, sourceManifestSha256: plan.manifestSha256 };
        try { await withLegacyOperationKey(origin.marker, scope, getLegacyKey, invalid, () => {}); }
        catch (error) { originFailures.set(error, workspaceId); throw error; }
      }
      let active = true;
      let opened = false;
      let current;
      try {
        return await run(async (workspaceId, use) => {
          if (!active || opened || !authorized.has(workspaceId)) throw invalid();
          opened = true;
          const { accepted, marker } = sources.get(workspaceId);
          try {
            return await inspectAcceptedLegacyOperations(directory, workspaceId, accepted, async database => {
              if (!active) throw invalid();
              let projection;
              try {
                const tables = new Set(accepted.tables.map(({ name }) => name));
                if (operationsVaultMarker(database, tables, invalid, { includeValue: true })?.value !== marker.value) throw invalid();
                projection = projectWorkspace(database, accepted, members.get(workspaceId));
              } catch { throw invalid(); }
              const source = Object.freeze({});
              current = { workspaceId, database, projection, plan, isActive: () => active, clearMaterial: null };
              preparedSources.set(source, current);
              try { return await use(source); }
              finally {
                current.clearMaterial?.();
                current = null;
                preparedSources.delete(source);
              }
            });
          } finally { opened = false; }
        });
      } finally {
        active = false;
        current?.clearMaterial?.();
      }
    }
  };
}
