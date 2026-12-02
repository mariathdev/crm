import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { hasPermission } from '../../auth/permissions.js';
import { RequestError } from '../../http/utils.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const lookAheadMs = 7 * 24 * 60 * 60 * 1000;
const candidatePageSize = 32;
const invalid = () => Object.assign(new Error('Os dados autenticados do alerta de tarefa divergem da origem.'),
  { code: 'OPERATION_TASK_NOTIFICATION_INVALID' });
const unreadableRecord = error => ['RECORD_KEY_UNAVAILABLE','RECORD_ENVELOPE_INVALID','OPERATION_TASK_NOTIFICATION_INVALID'].includes(error?.code);
const missing = () => new RequestError(404, 'Alerta indisponível para este acesso.');
const taskJoin = `FROM crm.operation_task_records task JOIN crm.operation_task_revisions revision
  ON revision.workspace_id=task.workspace_id AND revision.task_id=task.id AND revision.revision=task.current_revision`;

function notificationContext(workspaceId, row) {
  return { workspaceId, purpose: 'operation-task-notification', recordId: JSON.stringify([
    row.id, row.taskId, row.taskRevision, row.recipient, row.type, row.createdMs
  ]) };
}

function readContext(workspaceId, row) {
  return { workspaceId, purpose: 'operation-task-notification-read', recordId: JSON.stringify([row.id, row.recipient]) };
}

function permitsNotifications(member) {
  return ['tasks.view','tasks.view_team','tasks.manage'].some(permission => hasPermission(member, permission));
}

async function recipientRows(tx, workspaceId, recipient, id = null) {
  const { rows } = await tx.query(`SELECT notification.id,notification.task_id AS "taskId",
    notification.task_revision::text AS "taskRevision",notification.recipient_user_id AS recipient,
    notification.type,notification.created_at_ms::text AS "createdMs",
    revision.due_at_ms::text AS "dueMs",notification.envelope_version AS version,notification.key_id AS "keyId",
    notification.nonce,notification.tag,notification.ciphertext,
    acknowledged.envelope_version AS "readVersion",acknowledged.key_id AS "readKeyId",
    acknowledged.nonce AS "readNonce",acknowledged.tag AS "readTag",acknowledged.ciphertext AS "readCiphertext"
    ${taskJoin}
    JOIN crm.operation_task_notifications notification ON notification.workspace_id=task.workspace_id
      AND notification.task_id=task.id AND notification.task_revision=revision.revision
      AND notification.recipient_user_id=revision.assignee_user_id
    LEFT JOIN crm.operation_task_notification_reads acknowledged ON acknowledged.workspace_id=notification.workspace_id
      AND acknowledged.notification_id=notification.id AND acknowledged.recipient_user_id=notification.recipient_user_id
    WHERE task.workspace_id=$1 AND notification.recipient_user_id=$2 AND ($3::uuid IS NULL OR notification.id=$3)
      AND revision.status IN ('open','in_progress')
    ORDER BY notification.created_at_ms DESC,notification.id LIMIT 100`, [workspaceId, recipient, id]);
  return rows;
}

export function createOperationTaskNotifications(keyProvider, tasks) {
  const encryption = createRecordEncryption(keyProvider);

  async function notificationTask(tx, workspaceId, row, member, canReadLead) {
    const task = await tasks.readInTransaction(tx, workspaceId, member, row.taskId, { canReadLead });
    if (!task) return null;
    if (String(task.version) !== row.taskRevision || task.assigneeId !== row.recipient
      || String(Date.parse(task.dueAt)) !== row.dueMs) throw invalid();
    return task;
  }

  function notificationData(type, task) {
    const prefix = type === 'overdue' ? 'Prazo vencido' : 'Prazo próximo';
    return { message: prefix + ': ' + task.title, dueAt: task.dueAt };
  }

  async function openNotification(workspaceId, row, task) {
    const data = await encryption.open(notificationContext(workspaceId, row), row);
    if (!isDeepStrictEqual(data, notificationData(row.type, task))) throw invalid();
    return data;
  }

  async function readAck(workspaceId, row) {
    if (row.readVersion === null) return null;
    const { readAt } = await encryption.open(readContext(workspaceId, row), {
      version: row.readVersion, keyId: row.readKeyId, nonce: row.readNonce, tag: row.readTag, ciphertext: row.readCiphertext
    });
    if (typeof readAt !== 'string' || !Number.isFinite(Date.parse(readAt)) || new Date(readAt).toISOString() !== readAt
      || Date.parse(readAt) < Number(row.createdMs)) throw invalid();
    return readAt;
  }

  return {
    async generateInTransaction(tx, workspaceId, now, after, access) {
      const { rows } = await tx.query(`SELECT task.id AS "taskId",revision.revision::text AS "taskRevision",
        revision.assignee_user_id AS recipient,revision.due_at_ms::text AS "dueMs",
        CASE WHEN revision.due_at_ms<$2 THEN 'overdue' ELSE 'due_soon' END AS type
        ${taskJoin}
        WHERE task.workspace_id=$1 AND revision.status IN ('open','in_progress') AND revision.due_at_ms<=$3
          AND ($4::bigint IS NULL OR (revision.due_at_ms,task.id)>($4,$5::uuid))
          AND NOT EXISTS (SELECT 1 FROM crm.operation_task_notifications existing WHERE existing.workspace_id=task.workspace_id
            AND existing.task_id=task.id AND existing.task_revision=revision.revision
            AND existing.type=(CASE WHEN revision.due_at_ms<$2 THEN 'overdue' ELSE 'due_soon' END))
        ORDER BY revision.due_at_ms,task.id LIMIT $6 FOR UPDATE OF task SKIP LOCKED`,
      [workspaceId, now, now + lookAheadMs, after?.dueMs ?? null, after?.taskId ?? null, candidatePageSize]);
      let created = 0, unreadable = 0;
      for (const candidate of rows) {
        const row = { ...candidate, id: randomUUID(), createdMs: String(now) };
        let sealed;
        try {
          const member = await access.resolveRecipient(candidate.recipient);
          if (!permitsNotifications(member)) continue;
          const task = await notificationTask(tx, workspaceId, row, member, id => access.canReadLead(member, id));
          if (!task || Number(candidate.dueMs) - now > task.alertMinutes * 60000) continue;
          sealed = await encryption.seal(notificationContext(workspaceId, row), notificationData(candidate.type, task));
          await openNotification(workspaceId, { ...row, ...sealed }, task);
        } catch (error) {
          if (!unreadableRecord(error)) throw error;
          unreadable += 1;
          continue;
        }
        const { rowCount } = await tx.query(`INSERT INTO crm.operation_task_notifications
          (workspace_id,id,task_id,task_revision,recipient_user_id,type,created_at_ms,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
          ON CONFLICT (workspace_id,task_id,task_revision,type) DO NOTHING`,
        [workspaceId, row.id, row.taskId, row.taskRevision, row.recipient, row.type, row.createdMs,
          sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
        created += rowCount;
      }
      return { created, unreadable, after: rows.length === candidatePageSize ? rows.at(-1) : null };
    },
    async listInTransaction(tx, workspaceId, member, canReadLead) {
      const notifications = [];
      const parents = new Map();
      for (const row of await recipientRows(tx, workspaceId, member.id)) {
        if (!parents.has(row.taskId)) parents.set(row.taskId, await notificationTask(tx, workspaceId, row, member, canReadLead));
        const task = parents.get(row.taskId);
        if (!task) continue;
        const { message, dueAt } = await openNotification(workspaceId, row, task);
        notifications.push({ id: row.id, taskId: row.taskId, userId: row.recipient, type: row.type, message, dueAt,
          createdAt: new Date(Number(row.createdMs)).toISOString(), readAt: await readAck(workspaceId, row) });
      }
      return notifications;
    },
    async acknowledgeInTransaction(tx, workspaceId, member, id, canReadLead) {
      if (typeof id !== 'string' || !uuid.test(id)) throw missing();
      const [row] = await recipientRows(tx, workspaceId, member.id, id);
      const task = row && await notificationTask(tx, workspaceId, row, member, canReadLead);
      if (!task) throw missing();
      await openNotification(workspaceId, row, task);
      if (await readAck(workspaceId, row)) return { acknowledged: true };
      const readAt = new Date(Math.max(Date.now(), Number(row.createdMs))).toISOString();
      const sealed = await encryption.seal(readContext(workspaceId, row), { readAt });
      await tx.query(`INSERT INTO crm.operation_task_notification_reads
        (workspace_id,notification_id,recipient_user_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (workspace_id,notification_id) DO NOTHING`,
      [workspaceId, id, member.id, sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
      const [saved] = await recipientRows(tx, workspaceId, member.id, id);
      if (!saved || !await readAck(workspaceId, saved)) throw invalid();
      return { acknowledged: true };
    }
  };
}
