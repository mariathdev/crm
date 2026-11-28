import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export const DEFAULT_HANDOFF_MESSAGE = 'Vou encaminhar seu atendimento para uma pessoa da nossa equipe, que dará continuidade à conversa por aqui.';
export const responseDelay = config => Number.isInteger(config?.responseDelaySeconds) ? Math.max(0, Math.min(120, config.responseDelaySeconds)) : 8;

/** Persistent quiet windows. A generation is current only while its exact revision is claimed. */
export function createAiResponseQueue({ directory, now = Date.now, process, onInterrupted = async () => {}, onUpdate = () => {} }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = resolve(directory, 'ai-response-queue.sqlite'), db = new DatabaseSync(filename);
  try { chmodSync(filename, 0o600); } catch {}
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS ai_response_batches(
      lead_id INTEGER NOT NULL, account TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL,
      agent_id TEXT NOT NULL, channel_id TEXT, payload TEXT NOT NULL, due_at INTEGER NOT NULL,
      status TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(lead_id,account));
    CREATE TABLE IF NOT EXISTS ai_runtime_warnings(id TEXT PRIMARY KEY,lead_id INTEGER NOT NULL,account TEXT NOT NULL,message TEXT NOT NULL,created_at INTEGER NOT NULL);`);
  db.prepare("UPDATE ai_response_batches SET status='interrupted' WHERE status='processing'").run();
  const active = new Set(); let closed = false;
  const read = (leadId, account) => db.prepare('SELECT * FROM ai_response_batches WHERE lead_id=? AND account=?').get(leadId, account);
  const keyFor = leadId => String(leadId);
  const view = row => row && { ...row, ...JSON.parse(row.payload), leadId: row.lead_id, agentId: row.agent_id, channelId: row.channel_id, turnId: row.id + ':' + row.revision };
  function enqueue(event) {
    if (closed) return;
    const old = read(event.leadId, event.account), previous = old && JSON.parse(old.payload);
    if (previous?.eventIds?.includes(event.eventId) && event.eventId) return view(old);
    const retain = old && old.agent_id === event.agentId && !['interrupted'].includes(old.status);
    const bodies = [...(retain ? previous.bodies : []), String(event.body || '')].filter(Boolean);
    const mediaIds = [...new Set([...(retain ? previous.mediaIds || [] : []), ...(event.mediaId ? [event.mediaId] : [])])].slice(-10);
    const payload = { bodies, incoming: bodies.join('\n'), confirmationText: String(event.body || ''), mediaIds,
      mediaUnavailable: Boolean(event.mediaUnavailable || retain && previous.mediaUnavailable),
      eventIds: [...(retain ? previous.eventIds || [] : []), ...(event.eventId ? [event.eventId] : [])] };
    const id = retain ? old.id : randomUUID(), revision = retain ? old.revision + 1 : 1;
    const dueAt = now() + responseDelay({responseDelaySeconds:event.delaySeconds}) * 1000;
    db.prepare(`INSERT INTO ai_response_batches VALUES(?,?,?,?,?,?,?,?, 'pending',?)
      ON CONFLICT(lead_id,account) DO UPDATE SET id=excluded.id,revision=excluded.revision,agent_id=excluded.agent_id,
      channel_id=excluded.channel_id,payload=excluded.payload,due_at=excluded.due_at,status='pending',updated_at=excluded.updated_at`)
      .run(event.leadId, event.account, id, revision, event.agentId, event.channelId || old?.channel_id || null, JSON.stringify(payload), dueAt, now());
    onUpdate();return view(read(event.leadId,event.account));
  }
  function invalidate(leadId, account) {
    if (closed) return;
    // Arrival invalidates an in-flight reply before any slower workflow routing happens.
    db.prepare("UPDATE ai_response_batches SET revision=revision+1,status='pending',due_at=MAX(due_at,?),updated_at=? WHERE lead_id=? AND account=? AND status='processing'")
      .run(now(),now(),leadId,account);
    onUpdate();
  }
  function cancel(leadId, account) {
    if (closed) return;
    if (account === undefined) db.prepare('DELETE FROM ai_response_batches WHERE lead_id=?').run(leadId);
    else db.prepare('DELETE FROM ai_response_batches WHERE lead_id=? AND account=?').run(leadId,account);
    onUpdate();
  }
  async function execute(row) {
    const key = keyFor(row.lead_id, row.account); if (closed || active.has(key)) return;
    active.add(key);
    const current = () => {
      if (closed) return false;
      const latest = read(row.lead_id, row.account);
      return latest?.id === row.id && latest.revision === row.revision && latest.status === 'processing';
    };
    try {
      if (row.status === 'interrupted') {
        // An external side effect or WhatsApp delivery may already have happened. Never replay it.
        db.prepare("UPDATE ai_response_batches SET status='processing' WHERE lead_id=? AND account=? AND id=? AND revision=? AND status='interrupted'").run(row.lead_id,row.account,row.id,row.revision);
        await onInterrupted(view(row), current);
      } else {
        const claimed = db.prepare("UPDATE ai_response_batches SET status='processing' WHERE lead_id=? AND account=? AND id=? AND revision=? AND status='pending'")
          .run(row.lead_id, row.account, row.id, row.revision);
        if(!claimed.changes)return;onUpdate();
        const completed = await process(view(row), current);
        if (completed === false && current()) {
          db.prepare("UPDATE ai_response_batches SET status='pending',due_at=?,updated_at=? WHERE lead_id=? AND account=? AND id=? AND revision=?")
            .run(now()+1000,now(),row.lead_id,row.account,row.id,row.revision);
          return;
        }
      }
      if(current()){db.prepare('DELETE FROM ai_response_batches WHERE lead_id=? AND account=? AND id=? AND revision=?').run(row.lead_id,row.account,row.id,row.revision);onUpdate();}
    } finally { active.delete(key); }
  }
  async function tick() {
    if (closed) return;
    const rows = db.prepare("SELECT * FROM ai_response_batches WHERE status='interrupted' OR (status='pending' AND due_at<=?) ORDER BY due_at LIMIT 30").all(now());
    await Promise.allSettled(rows.map(execute));
  }
  function warning(leadId,account,message) {
    if (closed) return;
    db.prepare('INSERT INTO ai_runtime_warnings VALUES(?,?,?,?,?)').run(randomUUID(),leadId,account,String(message).slice(0,500),now());
    db.prepare('DELETE FROM ai_runtime_warnings WHERE id NOT IN (SELECT id FROM ai_runtime_warnings ORDER BY created_at DESC LIMIT 500)').run();onUpdate();
  }
  function rememberResult(job,result) {
    if(closed)return;
    const row=read(job.leadId,job.account);
    if(row?.id!==job.id||row.revision!==job.revision||row.status!=='processing')return;
    const payload={...JSON.parse(row.payload),result};
    db.prepare('UPDATE ai_response_batches SET payload=? WHERE lead_id=? AND account=? AND id=? AND revision=?').run(JSON.stringify(payload),job.leadId,job.account,job.id,job.revision);
  }
  return { enqueue, invalidate, cancel, tick, warning,rememberResult,
    stateForLead(id) { return {pending:db.prepare('SELECT * FROM ai_response_batches WHERE lead_id=? ORDER BY due_at').all(id).map(row=>({account:row.account,channelId:row.channel_id,dueAt:new Date(row.due_at).toISOString(),status:row.status})),warnings:db.prepare('SELECT id,account,message,created_at AS createdAt FROM ai_runtime_warnings WHERE lead_id=? ORDER BY created_at DESC LIMIT 10').all(id).map(row=>({...row,createdAt:new Date(row.createdAt).toISOString()}))}; },
    pending: () => db.prepare('SELECT * FROM ai_response_batches ORDER BY due_at').all().map(view),
    close() { closed = true; db.close(); } };
}
