import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { iso, WorkflowError, optionalText, required } from './core.js';
import { validateWorkflowTrigger, validateGraph } from './graph.js';

// Banco do motor: esquema, recuperação após queda, definições de fluxo, linhas de execução e logs.
export function createWorkflowStore({ directory, now, onUpdate }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = resolve(directory, 'workflows.sqlite');
  const db = new DatabaseSync(filename); try { chmodSync(filename, 0o600); } catch {}
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS workflows(id TEXT PRIMARY KEY,name TEXT NOT NULL,enabled INTEGER NOT NULL,trigger_json TEXT NOT NULL,graph_json TEXT,webhook_token TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_runs(id TEXT PRIMARY KEY,flow_id TEXT NOT NULL,lead_id INTEGER NOT NULL,account TEXT NOT NULL,snapshot TEXT NOT NULL,node_id TEXT,status TEXT NOT NULL,due_at TEXT,context TEXT NOT NULL,steps INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS workflow_run_lead ON workflow_runs(lead_id,status);
    CREATE INDEX IF NOT EXISTS workflow_run_due ON workflow_runs(status,due_at);
    CREATE TABLE IF NOT EXISTS workflow_logs(id INTEGER PRIMARY KEY,flow_id TEXT NOT NULL,run_id TEXT,node_id TEXT,type TEXT,status TEXT NOT NULL,message TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_events(event_key TEXT PRIMARY KEY,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS workflow_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  `);
  if (!db.prepare('PRAGMA table_info(workflows)').all().some(row => row.name === 'account')) db.exec("ALTER TABLE workflows ADD COLUMN account TEXT NOT NULL DEFAULT ''");
  // A request interrupted during a side effect must be reviewed, never sent again automatically.
  const crashed = db.prepare("SELECT * FROM workflow_runs WHERE status='processing'").all();
  db.prepare("UPDATE workflow_runs SET status='uncertain',updated_at=? WHERE status='processing'").run(iso(now()));
  for (const run of crashed) log(run, null, 'uncertain', 'A execução foi interrompida. Confira a conversa antes de reiniciar.');
  for(const run of crashed){
    const node=JSON.parse(run.snapshot).nodes.find(item=>item.id===run.node_id);
    if(node?.type==='ai'){const context=JSON.parse(run.context);context._aiInterrupted=true;db.prepare("UPDATE workflow_runs SET status='pending',context=? WHERE id=?").run(JSON.stringify(context),run.id);}
  }
  function transaction(callback) { db.exec('BEGIN IMMEDIATE'); try { const result = callback(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } }
  function parsed(row) { return row && { id: row.id, name: row.name, account: row.account || '', enabled: Boolean(row.enabled), trigger: JSON.parse(row.trigger_json), graph: row.graph_json ? JSON.parse(row.graph_json) : null, createdAt: row.created_at, updatedAt: row.updated_at }; }
  function get(id) { return parsed(db.prepare('SELECT * FROM workflows WHERE id=?').get(id)); }
  function needFlow(id) { const flow = get(id); if (!flow) throw new WorkflowError(404, 'Fluxo não encontrado.'); return flow; }
  function writeLog({ flowId, runId = null, nodeId = null, type = null, status, message }) {
    db.prepare('INSERT INTO workflow_logs(flow_id,run_id,node_id,type,status,message,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(flowId, runId, nodeId, type, status, optionalText(message, 1000), iso(now()));
  }
  function log(run, node, status, message) {
    writeLog({ flowId: run.flow_id, runId: run.id, nodeId: node?.id || run.node_id || null,
      type: node?.type || null, status, message });
  }
  function flowData(input, previous) {
    const enabled = input.enabled === undefined ? previous?.enabled || false : input.enabled === true;
    return { name: required(input.name ?? previous?.name, 100, 'Dê um nome de até 100 caracteres ao fluxo.'), account: optionalText(input.account ?? previous?.account, 120), enabled, trigger: validateWorkflowTrigger(input.trigger ?? previous?.trigger), graph: validateGraph(input.graph === undefined ? previous?.graph : input.graph, { strict: enabled }) };
  }
  function create(input) {
    const flow = flowData(input); const id = randomUUID(), time = iso(now());
    db.prepare('INSERT INTO workflows(id,name,enabled,trigger_json,graph_json,webhook_token,created_at,updated_at,account) VALUES(?,?,?,?,?,?,?,?,?)').run(id, flow.name, Number(flow.enabled), JSON.stringify(flow.trigger), flow.graph ? JSON.stringify(flow.graph) : null, randomBytes(32).toString('base64url'), time, time, flow.account);
    onUpdate(); return get(id);
  }
  function update(id, input) {
    const flow = flowData(input, needFlow(id));
    transaction(() => {
      db.prepare('UPDATE workflows SET name=?,enabled=?,trigger_json=?,graph_json=?,updated_at=?,account=? WHERE id=?').run(flow.name, Number(flow.enabled), JSON.stringify(flow.trigger), flow.graph ? JSON.stringify(flow.graph) : null, iso(now()), flow.account, id);
      if (!flow.enabled) db.prepare("UPDATE workflow_runs SET status='cancelled',updated_at=? WHERE flow_id=? AND status IN ('pending','waiting_input','waiting_delay')").run(iso(now()), id);
    });
    onUpdate(); return get(id);
  }
  function remove(id) { needFlow(id); transaction(() => { db.prepare("UPDATE workflow_runs SET status='cancelled',updated_at=? WHERE flow_id=? AND status IN ('pending','processing','waiting_input','waiting_delay')").run(iso(now()), id); db.prepare('DELETE FROM workflows WHERE id=?').run(id); }); onUpdate(); return { deleted: true }; }
  function setRun(run, changes) {
    const latest = db.prepare('SELECT * FROM workflow_runs WHERE id=?').get(run.id);
    const next = { ...latest, ...changes, updated_at: iso(now()) };
    db.prepare('UPDATE workflow_runs SET node_id=?,status=?,due_at=?,context=?,steps=?,updated_at=? WHERE id=?').run(next.node_id, next.status, next.due_at ?? null, typeof next.context === 'string' ? next.context : JSON.stringify(next.context), next.steps, next.updated_at, run.id);
    return next;
  }
  function cancelLead(leadId) { const result = db.prepare("UPDATE workflow_runs SET status='cancelled',updated_at=? WHERE lead_id=? AND status IN ('pending','processing','waiting_input','waiting_delay')").run(iso(now()), leadId); if (result.changes) onUpdate(); return result.changes; }
  function hasHandoffContinuation(leadId, selectedAccount, runId, nodeId) {
    return db.prepare("SELECT id,node_id,context FROM workflow_runs WHERE lead_id=? AND account=? AND status IN ('pending','processing','waiting_input','waiting_delay')").all(leadId,selectedAccount).some(row=>(!runId||row.id===runId)&&(!nodeId||row.node_id===nodeId)&&JSON.parse(row.context)._handoffContinuation===true);
  }
  function runSummary(id) { const row = db.prepare('SELECT id,flow_id,lead_id,account,node_id,status,due_at,created_at,updated_at FROM workflow_runs WHERE id=?').get(id); return row && { id: row.id, flowId: row.flow_id, leadId: row.lead_id, account: row.account, nodeId: row.node_id, status: row.status, dueAt: row.due_at, createdAt: row.created_at, updatedAt: row.updated_at }; }
  const list = () => db.prepare('SELECT * FROM workflows ORDER BY updated_at DESC,id').all().map(parsed);
  const hasActiveLead = (id, selectedAccount) => Boolean(db.prepare("SELECT 1 FROM workflow_runs WHERE lead_id=? AND (? IS NULL OR account=?) AND status IN ('pending','processing','waiting_input','waiting_delay') LIMIT 1").get(id, selectedAccount ?? null, selectedAccount ?? null));
  const activeRun = (id, selectedAccount) => { const row = db.prepare("SELECT id FROM workflow_runs WHERE lead_id=? AND (? IS NULL OR account=?) AND status IN ('pending','processing','waiting_input','waiting_delay') ORDER BY created_at LIMIT 1").get(id, selectedAccount ?? null, selectedAccount ?? null); return row ? runSummary(row.id) : null; };
  const logs = id => { needFlow(id); return db.prepare('SELECT * FROM workflow_logs WHERE flow_id=? ORDER BY id DESC LIMIT 200').all(id).map(row => ({ id: row.id, runId: row.run_id, nodeId: row.node_id, type: row.type, status: row.status, message: row.message, createdAt: row.created_at })); };
  const runs = id => db.prepare('SELECT id FROM workflow_runs WHERE flow_id=? ORDER BY created_at DESC LIMIT 100').all(id).map(row => runSummary(row.id));
  return { db, transaction, parsed, get, needFlow, writeLog, log, create, update, remove, setRun, cancelLead, hasHandoffContinuation, runSummary, list, hasActiveLead, activeRun, logs, runs };
}
