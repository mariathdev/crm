import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { authenticateLegacyOperationRecord } from '../operations-vault.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inventoryLegacyCopy } from './legacy-inventory.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';

export const isOperationsFile = file => file === 'operations.sqlite' || file.endsWith('/operations.sqlite');
// The characters removed by String.prototype.trim() in the legacy runtime.
export const legacyTrimCharactersSql = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)';

/** Trusted SQL expressions only. JavaScript limits strings in UTF-16 units. */
export function legacyTextFitsSql(expression, limit) {
  return `CASE WHEN length(${expression}) <= ${Math.floor(limit / 2)} THEN 1
    WHEN length(${expression}) > ${limit} THEN 0
    ELSE (WITH RECURSIVE code_units(position, units) AS (
      VALUES (1, 0)
      UNION ALL
      SELECT position + 1, units + 1 + (unicode(substr(${expression}, position, 1)) > 65535)
      FROM code_units WHERE position <= length(${expression}) AND units <= ${limit}
    ) SELECT position > length(${expression}) AND units <= ${limit} FROM code_units ORDER BY position DESC LIMIT 1) END`;
}

/** Count UTF-16 units in large SQLite UTF-8 values without projecting the text. */
export function legacyUtf8TextFitsSql(expression, limit) {
  const bytes = `CAST(${expression} AS BLOB)`;
  const size = `length(${bytes})`;
  const points = `length(${expression})`;
  const firstByte = `substr(${bytes}, position, 1)`;
  // With no NUL, n code points and b bytes bound the number of supplementary points
  // between b - 3*n (BMP can take up to 3 bytes) and (b - n)/3 (each costs 3 extra bytes).
  const scan = `(WITH RECURSIVE utf16(position, units) AS (
    VALUES (1, 0)
    UNION ALL
    SELECT position + CASE WHEN ${firstByte} < X'C0' THEN 1 WHEN ${firstByte} < X'E0' THEN 2
      WHEN ${firstByte} < X'F0' THEN 3 ELSE 4 END,
      units + 1 + (${firstByte} >= X'F0')
    FROM utf16 WHERE position <= ${size} AND units <= ${limit}
  ) SELECT units <= ${limit} FROM utf16 WHERE position > ${size} OR units > ${limit} LIMIT 1)`;
  return `CASE WHEN ${size} <= ${limit} THEN 1
    WHEN ${size} > ${3 * limit} OR ${points} > ${limit} THEN 0
    WHEN instr(${expression}, char(0)) <> 0 THEN ${scan}
    WHEN ${size} - 2 * ${points} > ${limit} THEN 0
    WHEN ${points} <= ${Math.floor(limit / 2)} OR (${size} + 2 * ${points}) / 3 <= ${limit}
      OR ${expression} NOT GLOB ('*[' || char(65536) || '-' || char(1114111) || ']*') THEN 1
    ELSE ${scan} END`;
}

export function hasOperationTable(database, tables, name, invalid) {
  if (tables.has(name)) return true;
  if (database.prepare("SELECT 1 FROM main.sqlite_schema WHERE lower(name) = ? AND type IN ('table', 'view')").get(name)) {
    throw invalid('A cópia contém um objeto incompatível com as tabelas de operações.');
  }
  return false;
}

export function operationsVaultMarker(database, tables, invalid, { includeValue = false } = {}) {
  if (!hasOperationTable(database, tables, 'op_meta', invalid)) return undefined;
  const fields = includeValue ? 'value' : '1';
  const markers = database.prepare(`SELECT ${fields} FROM main.op_meta WHERE key = 'meeting_webhook' LIMIT 2`).all();
  if (markers.length > 1) throw invalid('O domínio tem mais de um marcador de origem.');
  return markers[0];
}

function inspectLeads(database, invalid) {
  const columns = new Set(database.prepare('PRAGMA main.table_info(leads)').all().map(row => row.name));
  const createdAt = columns.has('created_at') ? 'created_at' : 'NULL AS created_at';
  const statement = database.prepare(`SELECT id, ${createdAt} FROM main.leads`);
  statement.setReadBigInts(true);
  const leads = new Map();
  for (const { id, created_at } of statement.iterate()) {
    if (typeof id !== 'bigint' || id < 1n) throw invalid('A caixa tem um identificador de lead inválido.');
    const key = legacyId(id);
    if (leads.has(key)) throw invalid('A caixa tem um identificador de lead duplicado.');
    let created = null;
    try { if (created_at !== null) created = legacyUtcMillis(created_at); }
    catch { /* Older inbox schemas may contain noncanonical timestamps. */ }
    leads.set(key, created);
  }
  return leads;
}

/** Reconcile members and lead coordinates without opening private workspace vaults. */
export async function reconcileLegacyOperationScope(directory, manifest, invalid, { includeLeads = true } = {}) {
  const leads = new Map();
  const identity = await reconcileLegacyIdentity(directory, manifest, includeLeads ? {
    inspectInbox(database, workspaceId) { leads.set(workspaceId, inspectLeads(database, invalid)); }
  } : {});
  const globalActive = new Map(identity.users.map(({ id, active }) => [id, active]));
  const members = new Map(identity.workspaceIds.map(id => [id, new Map()]));
  for (const { workspaceId, userId, active } of identity.memberships) {
    members.get(workspaceId).set(userId, active && globalActive.get(userId));
  }
  return { manifestSha256: identity.manifestSha256, members, leads };
}

/** A title change or synchronization timestamp does not establish when a lead was linked. */
export function legacyLeadReferenceIssue(leads, leadId, recordCreatedAt) {
  if (leadId === null) return null;
  if (!leads.has(leadId)) return 'missing';
  const leadCreatedAt = leads.get(leadId);
  if (!Number.isFinite(leadCreatedAt)) return 'creation_unknown';
  return leadCreatedAt > Date.parse(recordCreatedAt) ? 'newer_than_link' : null;
}

/** Manual capture and live creation need a matching event in the same inbox. */
export function legacyLeadCreationIssue(count, source, recorded, observed) {
  if (count > 1n) return 'lead_creation_ambiguous';
  if (count !== 1n || !['capture', 'live'].includes(source)) return 'lead_creation_unverified';
  try { if (legacyUtcMillis(recorded) === legacyUtcMillis(observed)) return null; }
  catch { /* A noncanonical timestamp cannot establish creation provenance. */ }
  return 'lead_creation_unverified';
}

export async function readLegacyOperationOriginMarkers(directory, manifest, workspaceIds, invalid) {
  const markers = new Map();
  const checked = await inventoryLegacyCopy(directory, ({ database, tables, file, workspaceId }) => {
    if (workspaceIds.has(workspaceId) && isOperationsFile(file)) {
      markers.set(workspaceId, operationsVaultMarker(database, tables, invalid, { includeValue: true }));
    }
  });
  if (!isDeepStrictEqual(checked, manifest)) throw invalid('A origem da cópia de operações diverge do manifesto aceito.');
  return { markers, sourceManifestSha256: createHash('sha256').update(JSON.stringify(checked)).digest('hex') };
}

export async function withLegacyOperationKey(marker, scope, getLegacyKey, invalid, operation) {
  if (!marker) throw invalid('A origem da cópia de operações não pôde ser confirmada com o manifesto aceito.');
  if (typeof getLegacyKey !== 'function') throw new TypeError('Informe a custódia da chave de operações.');
  let provided;
  try { provided = await getLegacyKey({ ...scope }); }
  catch { /* Keep custody failures out of migration reports. */ }
  if (!Buffer.isBuffer(provided) || provided.length !== 32) {
    throw Object.assign(new Error('Chave legada de operações indisponível para a empresa.'), { code: 'LEGACY_OPERATION_KEY_UNAVAILABLE' });
  }
  const key = Buffer.from(provided);
  try {
    try { authenticateLegacyOperationRecord(key, scope.workspaceId, marker.value); }
    catch { throw invalid('O marcador cifrado de operações não confirma a empresa da cópia.'); }
    return await operation(key);
  } finally { key.fill(0); }
}
