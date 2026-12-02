import { createHash, randomUUID } from 'node:crypto';
import { operationText } from '../../operations/validation.js';
import { hasPermission } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';
import { canEditCalendar, canReadCalendar } from '../../workspace/service-access.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fields = ['name', 'color', 'timezone', 'shared', 'active', 'provider', 'syncEnabled', 'ownerUserId', 'version'];
const columns = `c.id,c.owner_user_id AS "ownerUserId",r.revision::text,r.command_id AS "commandId",
  r.actor_user_id AS "actorId",r.shared,r.active,r.envelope_version AS version,r.key_id AS "keyId",r.nonce,r.tag,r.ciphertext`;
const joined = `FROM crm.operation_calendars c JOIN crm.operation_calendar_revisions r
  ON r.workspace_id=c.workspace_id AND r.calendar_id=c.id`;
const current = `${joined} AND r.revision=c.current_revision`;
const unavailable = () => new RequestError(404, 'Agenda indisponível para este acesso.');
const invalid = () => Object.assign(new Error('A revisão da agenda local diverge do registro autenticado.'), { code: 'CALENDAR_REVISION_INVALID' });
const conflicting = () => new RequestError(409, 'A chave já pertence a outra operação de agenda.');

function context(workspaceId, { id, ownerUserId, revision, commandId, actorId, shared, active }) {
  return { workspaceId, purpose: 'operation-calendar',
    recordId: JSON.stringify([id, ownerUserId, revision, commandId, actorId, shared, active]) };
}

function validColor(value) {
  return typeof value === 'string' && /^#[a-f\d]{6}$/i.test(value);
}

function isTimezone(value) {
  if (typeof value !== 'string' || !value) return false;
  try { new Intl.DateTimeFormat('pt-BR', { timeZone: value }); return true; }
  catch { return false; }
}

function calendarDraft(input, previous, archive) {
  const name = operationText(input.name, 100, 'Nome', previous?.name ?? '');
  const timezone = operationText(input.timezone, 100, 'Fuso', previous?.timezone ?? 'America/Sao_Paulo');
  const color = input.color ?? previous?.color ?? '#2463f4';
  if (!name || !name.isWellFormed() || !isTimezone(timezone) || !validColor(color)) {
    throw new RequestError(400, 'Informe nome, fuso horário e cor válidos para a agenda.');
  }
  return { name, color, timezone, shared: input.shared ?? previous?.shared ?? false,
    active: archive ? false : input.active ?? previous?.active ?? true };
}

function publicCalendar(member, row, { name, color, timezone, createdAt, updatedAt }) {
  if (!name || !validColor(color) || !isTimezone(timezone) || !Number.isFinite(Date.parse(createdAt))
    || !Number.isFinite(Date.parse(updatedAt))) throw invalid();
  const revision = Number(row.revision);
  return { id: row.id, ownerUserId: row.ownerUserId, name, color, timezone, shared: row.shared, active: row.active,
    createdAt, updatedAt, provider: 'local', native: false,
    writable: hasPermission(member, 'calendar.manage') && canEditCalendar(member, row), syncEnabled: false,
    lastSyncAt: null, version: Number.isSafeInteger(revision) ? revision : row.revision };
}

function validateCommand({ id, input, commandId, archive }) {
  if (id && !uuid.test(id)) throw unavailable();
  if (typeof commandId !== 'string' || !uuid.test(commandId)) throw new RequestError(400, 'A chave da operação de agenda é inválida.');
  if (!input || Object.keys(input).some(field => !fields.includes(field) || (archive && field !== 'version'))
    || ['shared', 'active'].some(field => Object.hasOwn(input, field) && typeof input[field] !== 'boolean')
    || (Object.hasOwn(input, 'ownerUserId') && (typeof input.ownerUserId !== 'string' || !input.ownerUserId || input.ownerUserId.length > 128))) {
    throw new RequestError(400, 'Confira os campos da agenda.');
  }
  if ((input.provider !== undefined && input.provider !== 'local') || (input.syncEnabled !== undefined && input.syncEnabled !== false)) {
    throw new RequestError(409, 'A gravação PostgreSQL está disponível para agendas locais.');
  }
  if (id && !(Number.isSafeInteger(input.version) && input.version > 0
    || typeof input.version === 'string' && /^[1-9][0-9]{0,18}$/.test(input.version))) {
    throw new RequestError(400, 'Informe a versão atual da agenda.');
  }
}

export function createOperationCalendarRecords(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);
  const open = (workspaceId, row) => encryption.open(context(workspaceId, row), row);
  const read = async (tx, workspaceId, id) => (await tx.query(`SELECT ${columns} ${current}
    WHERE c.workspace_id=$1 AND c.id=$2`, [workspaceId, id])).rows[0];
  const decode = async (workspaceId, member, row) => row && canReadCalendar(member, row)
    ? publicCalendar(member, row, await open(workspaceId, row)) : null;

  async function replay(tx, workspaceId, member, { id, commandId, fingerprint }) {
    const { rows: [saved] } = await tx.query(`SELECT ${columns} ${joined}
      WHERE c.workspace_id=$1 AND r.command_id=$2`, [workspaceId, commandId]);
    if (!saved) return null;
    if (saved.actorId !== member.id || (id && saved.id !== id)) throw conflicting();
    const row = await read(tx, workspaceId, saved.id);
    if (!canEditCalendar(member, row)) throw unavailable();
    if ((await open(workspaceId, saved)).fingerprint !== fingerprint) throw conflicting();
    return decode(workspaceId, member, row);
  }

  return {
    async readInTransaction(tx, workspaceId, member, id) {
      if (!uuid.test(id)) return null;
      return decode(workspaceId, member, await read(tx, workspaceId, id));
    },
    async listInTransaction(tx, workspaceId, member) {
      const team = hasPermission(member, 'calendar.view_team');
      const { rows } = await tx.query(`SELECT ${columns} ${current} WHERE c.workspace_id=$1
        AND ($2::boolean OR c.owner_user_id=$3 OR r.shared) ORDER BY c.id LIMIT 201`, [workspaceId, team, member.id]);
      if (rows.length > 200) throw new RequestError(409, 'A lista de agendas excede o limite da consulta.');
      const calendars = [];
      for (const row of rows) calendars.push(await decode(workspaceId, member, row));
      return calendars.filter(Boolean);
    },
    async mutateInTransaction(tx, workspaceId, member, { id = null, input, commandId, archive = false }, findOwner) {
      validateCommand({ id, input, commandId, archive });
      const fingerprint = createHash('sha256').update(JSON.stringify([id, member.id, archive,
        fields.map(field => [field, Object.hasOwn(input, field), input[field] ?? null])])).digest('hex');
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-calendar-command', workspaceId, commandId])]);
      const repeated = await replay(tx, workspaceId, member, { id, commandId, fingerprint });
      if (repeated) return repeated;
      if (id) await tx.query('SELECT 1 FROM crm.operation_calendars WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, id]);
      const previous = id ? await read(tx, workspaceId, id) : null;
      if (id && !canEditCalendar(member, previous)) throw unavailable();
      if (previous && String(input.version) !== previous.revision) throw new RequestError(409, 'A agenda foi alterada. Atualize a lista.');
      const ownerUserId = previous?.ownerUserId ?? input.ownerUserId ?? member.id;
      if (input.ownerUserId !== undefined && input.ownerUserId !== ownerUserId) throw new RequestError(400, 'A agenda deve manter o responsável original.');
      if (!previous && ownerUserId !== member.id && !hasPermission(member, 'calendar.view_team')) {
        throw new RequestError(403, 'Seu acesso permite criar agendas apenas para você.');
      }
      if (!previous && !await findOwner(ownerUserId)) throw new RequestError(400, 'Escolha uma pessoa ativa desta empresa.');
      const before = previous && await open(workspaceId, previous);
      const { shared, active, ...details } = calendarDraft(input, previous && { ...before, shared: previous.shared, active: previous.active }, archive);
      const revision = BigInt(previous?.revision ?? 0) + 1n;
      if (revision > 9223372036854775807n) throw new RequestError(409, 'A agenda atingiu o limite de revisões.');
      const row = { id: id ?? randomUUID(), ownerUserId, revision: String(revision), shared, active, actorId: member.id, commandId };
      const updatedAt = new Date().toISOString();
      const data = { ...details, createdAt: before?.createdAt ?? updatedAt, updatedAt, fingerprint };
      const sealed = await encryption.seal(context(workspaceId, row), data);
      if (!previous) await tx.query(`INSERT INTO crm.operation_calendars (workspace_id,id,owner_user_id,current_revision)
        VALUES ($1,$2,$3,$4)`, [workspaceId, row.id, ownerUserId, row.revision]);
      await tx.query(`INSERT INTO crm.operation_calendar_revisions
        (workspace_id,calendar_id,revision,command_id,actor_user_id,shared,active,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [workspaceId, row.id, row.revision, row.commandId, row.actorId, shared, active,
        sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
      if (previous && (await tx.query('UPDATE crm.operation_calendars SET current_revision=$3 WHERE workspace_id=$1 AND id=$2 AND current_revision=$4',
        [workspaceId, row.id, row.revision, previous.revision])).rowCount !== 1) throw invalid();
      return decode(workspaceId, member, await read(tx, workspaceId, row.id));
    }
  };
}
