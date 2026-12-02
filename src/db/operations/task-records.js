import { createHash, randomUUID } from 'node:crypto';
import { hasPermission } from '../../auth/permissions.js';
import { OperationsError, operationInstant, operationText } from '../../operations/validation.js';
import { RequestError } from '../../http/utils.js';
import { postgresRecordId } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';
import { isLegacyActorId } from '../import/memberships.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const priorities = ['low', 'normal', 'high', 'urgent'];
const statuses = ['open', 'in_progress', 'done', 'cancelled'];
const editable = ['title', 'description', 'dueAt', 'assigneeId', 'leadId', 'priority', 'status', 'alertMinutes', 'version'];
const unavailable = () => new RequestError(404, 'Tarefa indisponível para este acesso.');
const archiveLimit = () => Object.assign(new RequestError(409, 'As tarefas excedem o limite da consulta. Restrinja o filtro.'),
  { code: 'OPERATION_TASK_ARCHIVE_LIMIT' });
const forbidden = message => new OperationsError(403, message, 'permission_denied');
const invalid = () => new Error('A revisão da tarefa diverge dos dados autenticados.');

const recordColumns = `t.id,t.owner_user_id AS "ownerUserId",r.revision::text AS revision,
  pg_catalog.encode(t.archive_source_manifest_sha256,'hex') AS "archiveManifest",
  t.archive_task_ordinal::text AS "archiveOrdinal",
  r.command_id AS "commandId",r.actor_user_id AS "actorId",r.assignee_user_id AS "assigneeId",
  r.contact_id::text AS "leadId",r.status,r.due_at_ms::text AS "dueMs",
  r.envelope_version AS version,r.key_id AS "keyId",r.nonce,r.tag,r.ciphertext`;
const currentRevision = `FROM crm.operation_task_records t JOIN crm.operation_task_revisions r
  ON r.workspace_id=t.workspace_id AND r.task_id=t.id AND r.revision=t.current_revision`;

function context(workspaceId, row) {
  return { workspaceId, purpose: 'operation-task-record', recordId: JSON.stringify([
    row.id, row.revision, row.ownerUserId, row.actorId, row.commandId, row.assigneeId, row.leadId, row.status, row.dueMs,
    row.archiveManifest, row.archiveOrdinal
  ]) };
}

function requestedLead(value) {
  if (value === undefined || value === null || value === '') return null;
  try {
    const id = postgresRecordId(value);
    if (BigInt(id) > 0n) return id;
  } catch { /* All malformed contact identifiers use the same response. */ }
  throw new RequestError(400, 'Escolha um lead válido.');
}

function canSee(member, row) {
  return row.assigneeId === member.id || row.ownerUserId === member.id
    || hasPermission(member, 'tasks.view_team') || hasPermission(member, 'tasks.manage');
}

function canEdit(member, row) {
  return row.assigneeId === member.id || row.ownerUserId === member.id || hasPermission(member, 'tasks.manage');
}

function publicTask(row, data, now) {
  const lead = row.leadId === null ? null : Number(row.leadId);
  const leadId = lead !== null && !Number.isSafeInteger(lead) ? row.leadId : lead;
  const { fingerprint: _fingerprint, ...details } = data;
  const revision = Number(row.revision);
  return { ...details, id: row.id, leadId, ownerUserId: row.ownerUserId, createdBy: row.ownerUserId,
    version: Number.isSafeInteger(revision) ? revision : row.revision, assigneeId: row.assigneeId, status: row.status,
    dueAt: new Date(Number(row.dueMs)).toISOString(), isOverdue: ['open','in_progress'].includes(row.status) && Number(row.dueMs) < now };
}

function requestFingerprint(id, memberId, input) {
  const fields = editable.map(field => [field, Object.hasOwn(input, field), input[field] ?? null]);
  return createHash('sha256').update(JSON.stringify([id, memberId, fields])).digest('hex');
}

async function taskDraft(input, member, previous, rights, now) {
  const title = operationText(input.title, 200, 'Título', previous?.title ?? '');
  const description = operationText(input.description, 10000, 'Descrição', previous?.description ?? '');
  if (!title || !title.isWellFormed() || !description.isWellFormed()) throw new RequestError(400, 'Informe título e descrição válidos.');
  const dueAt = input.dueAt === undefined ? previous?.dueAt : operationInstant(input.dueAt, 'Prazo');
  if (!dueAt) throw new RequestError(400, 'Defina o prazo da tarefa.');
  const priority = input.priority ?? previous?.priority ?? 'normal';
  const status = input.status ?? previous?.status ?? 'open';
  if (!priorities.includes(priority) || !statuses.includes(status)) throw new RequestError(400, 'Selecione prioridade e status válidos.');
  const alertMinutes = input.alertMinutes ?? previous?.alertMinutes ?? 15;
  if (!Number.isInteger(alertMinutes) || alertMinutes < 0 || alertMinutes > 10080) {
    throw new RequestError(400, 'O alerta deve ficar entre zero e 10080 minutos.');
  }
  const assigneeId = input.assigneeId ?? previous?.assigneeId ?? member.id;
  if (!assigneeId || !isLegacyActorId(assigneeId)) throw new RequestError(400, 'Escolha uma pessoa ativa desta empresa.');
  if (assigneeId !== member.id && assigneeId !== previous?.assigneeId && !hasPermission(member, 'tasks.manage')) {
    throw forbidden('Seu acesso permite criar tarefas apenas para você.');
  }
  let assigneeName = previous?.assigneeName;
  if (!previous || input.assigneeId !== undefined) {
    const assignee = await rights.findAssignee(assigneeId);
    if (!assignee) throw new RequestError(400, 'Escolha uma pessoa ativa desta empresa.');
    assigneeName = assignee.name || assignee.email || 'Pessoa da equipe';
  }
  const leadId = requestedLead(input.leadId === undefined ? previous?.leadId : input.leadId);
  if (leadId && !await rights.canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível para este acesso.');
  const timestamp = new Date(now).toISOString();
  return { row: { assigneeId, leadId, status, dueMs: String(Date.parse(dueAt)) }, data: {
    title, description, priority, alertMinutes, assigneeName, createdAt: previous?.createdAt ?? timestamp,
    updatedAt: timestamp, completedAt: status === 'done' ? previous?.completedAt ?? timestamp : null,
    suggestionKey: previous?.suggestionKey ?? null
  } };
}

export function createOperationTaskRecords(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);
  const open = (workspaceId, row) => encryption.open(context(workspaceId, row), row);

  async function readCurrent(tx, workspaceId, id, lock = false) {
    const { rows: [row] } = await tx.query(`SELECT ${recordColumns} ${currentRevision}
      WHERE t.workspace_id=$1 AND t.id=$2 ${lock ? 'FOR UPDATE OF t' : ''}`, [workspaceId, id]);
    return row;
  }

  async function visible(workspaceId, row, member, rights, now) {
    if (!row || !canSee(member, row) || (row.leadId && !await rights.canReadLead(row.leadId))) return null;
    return publicTask(row, await open(workspaceId, row), now);
  }

  async function replay(tx, workspaceId, member, rights, id, commandId, fingerprint, now) {
    const { rows: [row] } = await tx.query(`SELECT ${recordColumns}
      FROM crm.operation_task_revisions r JOIN crm.operation_task_records t ON t.workspace_id=r.workspace_id AND t.id=r.task_id
      WHERE r.workspace_id=$1 AND r.command_id=$2`, [workspaceId, commandId]);
    if (!row) return null;
    if (row.actorId !== member.id || (id && row.id !== id)) throw new RequestError(409, 'A chave já pertence a outra operação de tarefa.');
    const result = await visible(workspaceId, await readCurrent(tx, workspaceId, row.id), member, rights, now);
    if (!result) throw unavailable();
    if ((await open(workspaceId, row)).fingerprint !== fingerprint) throw new RequestError(409, 'A chave já pertence a outra operação de tarefa.');
    return result;
  }

  return {
    async mutateInTransaction(tx, workspaceId, member, { id = null, input, commandId }, rights) {
      if (id && !uuid.test(id)) throw unavailable();
      if (typeof commandId !== 'string' || !uuid.test(commandId)) throw new RequestError(400, 'A chave da operação de tarefa é inválida.');
      if (!input || Object.keys(input).some(field => !editable.includes(field))) throw new RequestError(400, 'Há campos de tarefa inválidos.');
      if (id && !(Number.isSafeInteger(input.version) || (typeof input.version === 'string' && /^[1-9][0-9]{0,18}$/.test(input.version)))) {
        throw new RequestError(400, 'Informe a versão da tarefa.');
      }
      const now = Date.now();
      const fingerprint = requestFingerprint(id, member.id, input);
      await tx.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))`, [
        JSON.stringify(['operation-task-command', workspaceId, commandId])
      ]);
      const repeated = await replay(tx, workspaceId, member, rights, id, commandId, fingerprint, now);
      if (repeated) return repeated;
      if (id) await tx.query(`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))`, [
        JSON.stringify(['operation-task-record', workspaceId, id])
      ]);
      const current = id && await readCurrent(tx, workspaceId, id, true);
      const archived = id && !current ? await rights.readArchived(id) : null;
      const previous = archived || await visible(workspaceId, current, member, rights, now);
      if (id && !previous) throw unavailable();
      if (previous) {
        if (!canEdit(member, previous)) throw forbidden('Esta tarefa não está liberada para edição.');
        if (!hasPermission(member, 'tasks.manage') && previous.ownerUserId !== member.id
          && Object.keys(input).some(key => !['status','version'].includes(key))) {
          throw forbidden('O responsável pode atualizar o status. O criador ou gestor altera os demais dados.');
        }
        if (String(input.version) !== String(previous.version)) {
          throw new RequestError(409, 'A tarefa foi alterada. Atualize a lista antes de editar.');
        }
      }
      const draft = await taskDraft(input, member, previous, rights, now);
      const revision = BigInt(previous?.version ?? 0) + 1n;
      if (revision > 9223372036854775807n) throw new RequestError(409, 'A tarefa atingiu o limite de revisões.');
      const row = { id: id ?? randomUUID(), ownerUserId: previous?.ownerUserId ?? member.id, revision: String(revision),
        actorId: member.id, commandId, ...draft.row,
        archiveManifest: archived?.archiveManifest ?? current?.archiveManifest ?? null,
        archiveOrdinal: archived?.archiveOrdinal ?? current?.archiveOrdinal ?? null };
      const data = { ...draft.data, fingerprint };
      const sealed = await encryption.seal(context(workspaceId, row), data);
      if (!current) await tx.query(`INSERT INTO crm.operation_task_records
        (workspace_id,id,owner_user_id,current_revision,archive_source_manifest_sha256,archive_task_ordinal)
        VALUES ($1,$2,$3,$4,pg_catalog.decode($5,'hex'),$6)`,
      [workspaceId, row.id, row.ownerUserId, row.revision, row.archiveManifest, row.archiveOrdinal]);
      await tx.query(`INSERT INTO crm.operation_task_revisions
        (workspace_id,task_id,revision,command_id,actor_user_id,assignee_user_id,contact_id,status,due_at_ms,
          envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [workspaceId, row.id, row.revision, commandId, member.id, row.assigneeId, row.leadId, row.status, row.dueMs,
        sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
      if (current && (await tx.query(`UPDATE crm.operation_task_records SET current_revision=$3
        WHERE workspace_id=$1 AND id=$2 AND current_revision=$4`, [workspaceId, row.id, row.revision, current.revision])).rowCount !== 1) throw invalid();
      const result = await readCurrent(tx, workspaceId, row.id);
      return publicTask(result, await open(workspaceId, result), now);
    },
    async readInTransaction(tx, workspaceId, member, id, rights) {
      if (typeof id !== 'string' || !uuid.test(id)) return null;
      return visible(workspaceId, await readCurrent(tx, workspaceId, id), member, rights, Date.now());
    },
    async listInTransaction(tx, workspaceId, member, input, rights, { complete = false } = {}) {
      const now = Date.now();
      const { status = 'all', assigneeId = '', search = '', mine } = input;
      const from = input.from ? Date.parse(input.from) : null;
      const until = input.until ? Date.parse(input.until) : null;
      if ((from !== null && !Number.isSafeInteger(from)) || (until !== null && !Number.isSafeInteger(until))
        || (from !== null && until !== null && from >= until)) throw new RequestError(400, 'O período de tarefas é inválido.');
      const leadId = requestedLead(input.leadId);
      if (leadId && !await rights.canReadLead(leadId)) throw new RequestError(404, 'Contato indisponível para este acesso.');
      const team = mine !== '1' && (hasPermission(member, 'tasks.view_team') || hasPermission(member, 'tasks.manage'));
      const { rows: candidates } = await tx.query(`SELECT t.id,r.revision::text AS revision,
        r.contact_id::text AS "leadId",pg_catalog.octet_length(r.ciphertext) AS bytes
        ${currentRevision} WHERE t.workspace_id=$1
          AND ($2::boolean OR t.owner_user_id=$3 OR r.assignee_user_id=$3)
          AND ($4='' OR r.assignee_user_id=$4) AND ($5::bigint IS NULL OR r.contact_id=$5)
          AND ($6='all' OR r.status=$6 OR ($6='active' AND r.status IN ('open','in_progress'))
            OR ($6='overdue' AND r.status IN ('open','in_progress') AND r.due_at_ms<$7))
          AND ($8::bigint IS NULL OR r.due_at_ms>=$8) AND ($9::bigint IS NULL OR r.due_at_ms<$9)
        ORDER BY r.due_at_ms,t.id LIMIT 3201`, [workspaceId, team, member.id, assigneeId, leadId, status, now, from, until]);
      if (candidates.length > 3200) throw archiveLimit();
      const leadAccess = new Map();
      const ids = [];
      const revisions = [];
      let budget = 8 * 1024 * 1024;
      for (const candidate of candidates) {
        if (candidate.leadId) {
          if (!leadAccess.has(candidate.leadId)) leadAccess.set(candidate.leadId, await rights.canReadLead(candidate.leadId));
          if (!leadAccess.get(candidate.leadId)) continue;
        }
        budget -= candidate.bytes;
        if (budget < 0) throw archiveLimit();
        ids.push(candidate.id);
        revisions.push(candidate.revision);
      }
      if (!ids.length) return [];
      const needle = search.trim().slice(0, 100).toLocaleLowerCase('pt-BR');
      const { rows } = await tx.query(`SELECT ${recordColumns} ${currentRevision}
        JOIN ROWS FROM (pg_catalog.unnest($2::uuid[]),pg_catalog.unnest($3::bigint[])) AS accepted(id,revision)
          ON accepted.id=t.id AND accepted.revision=r.revision WHERE t.workspace_id=$1`, [workspaceId, ids, revisions]);
      const records = [];
      for (const row of rows) {
        const task = await visible(workspaceId, row, member, rights, now);
        if (task && (!needle || `${task.title} ${task.description} ${task.assigneeName}`.toLocaleLowerCase('pt-BR').includes(needle))) {
          records.push(task);
        }
      }
      if (complete && records.length > 1000) throw archiveLimit();
      return records.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt) || Date.parse(a.createdAt) - Date.parse(b.createdAt)).slice(0, 1000);
    }
  };
}
