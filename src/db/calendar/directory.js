import { isDeepStrictEqual } from 'node:util';
import { hasPermission } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';
import { canReadCalendar } from '../../workspace/service-access.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const invalid = () => Object.assign(new Error('O cadastro cifrado da agenda diverge da origem.'),
  { code: 'CALENDAR_DIRECTORY_INVALID' });
const capsule = `d.envelope_version AS version,d.key_id AS "keyId",d.nonce,d.tag,d.ciphertext`;
const original = `s.calendar_ordinal::text AS ordinal,s.owner_user_id AS "ownerUserId",s.original_active AS active,s.shared,s.provider`;

function context({ workspaceId, sourceManifestSha256 }, { ordinal, ownerUserId, active, shared, provider }) {
  return { workspaceId, purpose: 'calendar-directory',
    recordId: JSON.stringify([sourceManifestSha256, String(ordinal), ownerUserId, active, shared, provider]) };
}

const validText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
  && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
const validDate = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const validColor = value => typeof value === 'string' && /^#[a-f\d]{6}$/i.test(value);

function validate({ id, name, color, timezone, createdAt, updatedAt, lastSyncAt } = {}) {
  if (!validText(id, 512) || !validText(name, 100) || !validColor(color) || !validText(timezone, 100)
    || !validDate(createdAt) || !validDate(updatedAt) || (lastSyncAt !== null && !validDate(lastSyncAt))) throw invalid();
  return { id, name, color, timezone, createdAt, updatedAt, lastSyncAt };
}

const describe = ({ id, config, timezone, createdAt, updatedAt, lastSyncAt }) => validate({
  id, name: validText(config.name, 100) ? config.name : 'Agenda arquivada',
  color: validColor(config.color) ? config.color : '#2463F4',
  timezone: timezone ?? 'America/Sao_Paulo', createdAt, updatedAt, lastSyncAt
});

const fields = ({ workspaceId, sourceManifestSha256 }) => [workspaceId, Buffer.from(sourceManifestSha256, 'hex')];

export function createCalendarDirectory(keyProvider) {
  const open = async (scope, row, encryption = createRecordEncryption(keyProvider)) =>
    validate(await encryption.open(context(scope, row), row));
  return {
    async seal(scope, row, data) {
      const encryption = createRecordEncryption(keyProvider);
      const expected = describe(data);
      const envelope = await encryption.seal(context(scope, row), expected);
      if (!isDeepStrictEqual(await open(scope, { ...row, ...envelope }, encryption), expected)) throw invalid();
      return { ordinal: row.ordinal, ...envelope };
    },
    async recordInTransaction(tx, scope, sealed) {
      const { ordinal, version, keyId, nonce, tag, ciphertext } = sealed;
      return (await tx.query(`INSERT INTO crm.calendar_directory
        (workspace_id,source_manifest_sha256,calendar_ordinal,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [...fields(scope), ordinal, version, keyId, nonce, tag, ciphertext])).rowCount === 1;
    },
    async readInTransaction(tx, scope, ordinal) {
      const { rows: [row] } = await tx.query(`SELECT ${original},${capsule}
        FROM crm.calendar_directory d JOIN crm.calendar_settings s ON s.workspace_id=d.workspace_id
          AND s.source_manifest_sha256=d.source_manifest_sha256 AND s.calendar_ordinal=d.calendar_ordinal
        WHERE d.workspace_id=$1 AND d.source_manifest_sha256=$2 AND d.calendar_ordinal=$3`, [...fields(scope), ordinal]);
      return row;
    },
    async verify(scope, row, data) {
      if (!row || !isDeepStrictEqual(await open(scope, row), describe(data))) throw invalid();
    },
    async listInTransaction(tx, scope, member) {
      const { rows: [summary] } = await tx.query(`SELECT EXISTS (
        SELECT 1 FROM crm.import_batches b
        LEFT JOIN crm.calendar_settings s ON s.workspace_id=b.workspace_id AND s.batch_id=b.batch_id
        WHERE b.workspace_id=$1 AND b.domain='config-agendas' AND b.manifest_sha256=$2 AND b.transform_version=1
        GROUP BY b.batch_id,b.record_count HAVING count(s.calendar_ordinal)<>b.record_count
      ) AS incomplete`, [scope.workspaceId, Buffer.from(scope.calendarPlanSha256, 'hex')]);
      if (summary.incomplete) throw invalid();
      const team = hasPermission(member, 'calendar.view_team');
      const { rows } = await tx.query(`SELECT ${original},${capsule}
        FROM crm.calendar_settings s LEFT JOIN crm.calendar_directory d ON d.workspace_id=s.workspace_id
          AND d.source_manifest_sha256=s.source_manifest_sha256 AND d.calendar_ordinal=s.calendar_ordinal
        WHERE s.workspace_id=$1 AND s.source_manifest_sha256=$2
          AND ($3::boolean OR s.shared OR s.owner_user_id=$4) ORDER BY s.calendar_ordinal LIMIT 201`, [...fields(scope), team, member.id]);
      if (rows.length > 200) throw new RequestError(409, 'A lista de agendas arquivadas excede o limite da consulta.');
      const calendars = new Map(), ids = new Set();
      for (const row of rows) {
        if (row.version === null) throw new RequestError(409, 'O cadastro de agendas ainda está pendente de migração.');
        const entry = await open(scope, row);
        if (ids.has(entry.id) || !canReadCalendar(member, row)) throw invalid();
        ids.add(entry.id);
        calendars.set(Number(row.ordinal), { ...entry, ownerUserId: row.ownerUserId, shared: row.shared, active: row.active,
          provider: row.provider, syncEnabled: false, writable: false, archived: true,
          native: ['google','microsoft'].includes(row.provider), connector: { configured: row.provider === 'connector' } });
      }
      return calendars;
    }
  };
}
