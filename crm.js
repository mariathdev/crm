import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { checkedRoutingRules, choosePipeline, defaultPipelineStages as defaultStages, initialPipeline, routingContext } from './pipeline-routing.js';
import { adClickKeys, trafficKeys } from './lead-tools.js';

const quotePattern = /\b(pre[cç]o|valor|or[cç]amento)\b/i;
const humanPattern = /\b(atendente|humano|consultor)\b/i;
const quoteDraft = 'Oi! Para preparar um orçamento, pode me contar o que você procura e qual o prazo ideal?';

export function openCrm(filename, { externalAutomations = false, onInbound } = {}) {
  const db = new DatabaseSync(filename);
  let pendingInbound = [];
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY, channel TEXT NOT NULL, address TEXT NOT NULL,
      name TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'novo',
      handoff INTEGER NOT NULL DEFAULT 0, draft TEXT,
      UNIQUE(channel, address)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL REFERENCES leads(id),
      external_id TEXT NOT NULL, direction TEXT NOT NULL, body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE(lead_id, direction, external_id)
    );
    CREATE INDEX IF NOT EXISTS messages_by_chat ON messages (lead_id, created_at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS lead_labels (
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      label_key TEXT NOT NULL, label TEXT NOT NULL,
      PRIMARY KEY (lead_id, label_key)
    );
    CREATE TABLE IF NOT EXISTS whatsapp_addresses (
      address TEXT PRIMARY KEY,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS pipeline_stages (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audio_clips (
      id INTEGER PRIMARY KEY, bytes BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS attachment_details (
      id INTEGER PRIMARY KEY REFERENCES audio_clips(id),
      kind TEXT NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS quick_replies (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
      audio_id INTEGER REFERENCES audio_clips(id)
    );
    CREATE TABLE IF NOT EXISTS scheduled_messages (
      id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL REFERENCES leads(id),
      due_at TEXT NOT NULL, body TEXT NOT NULL, audio_id INTEGER REFERENCES audio_clips(id),
      account TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE IF NOT EXISTS recovered_manual_sends (
      intent_id TEXT PRIMARY KEY NOT NULL,
      schedule_id INTEGER NOT NULL UNIQUE REFERENCES scheduled_messages(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS auto_configs (
      account TEXT PRIMARY KEY, config TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS auto_sessions (
      lead_id INTEGER PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE,
      account TEXT NOT NULL, graph TEXT NOT NULL, node TEXT NOT NULL,
      job_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS opt_out (
      lead_id INTEGER PRIMARY KEY REFERENCES leads(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS campaigns (
      id INTEGER PRIMARY KEY, account TEXT NOT NULL, title TEXT NOT NULL,
      ends_at TEXT NOT NULL, next_at TEXT NOT NULL, interval_seconds INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS saved_flows (
      id INTEGER PRIMARY KEY, title TEXT NOT NULL, steps TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS native_labels (
      account TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
      PRIMARY KEY(account, id)
    );
    CREATE TABLE IF NOT EXISTS native_label_leads (
      account TEXT NOT NULL, label_id TEXT NOT NULL,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      PRIMARY KEY(account, label_id, lead_id)
    );
    CREATE INDEX IF NOT EXISTS native_label_by_lead ON native_label_leads(account, lead_id);
    CREATE INDEX IF NOT EXISTS scheduled_due ON scheduled_messages (status, due_at, id);
    INSERT OR IGNORE INTO whatsapp_addresses (address, lead_id)
      SELECT address, id FROM leads WHERE channel = 'whatsapp';
  `);
  if (!db.prepare("PRAGMA table_info(messages)").all().some(column => column.name === 'audio_id')) {
    db.exec('ALTER TABLE messages ADD COLUMN audio_id INTEGER REFERENCES audio_clips(id)');
  }
  if (!db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'account')) {
    db.exec('ALTER TABLE messages ADD COLUMN account TEXT');
  }
  const leadColumns = new Set(db.prepare('PRAGMA table_info(leads)').all().map(row => row.name));
  for (const [name, type] of [['created_at','TEXT'],['created_source',"TEXT NOT NULL DEFAULT 'legacy_estimate'"],['email','TEXT'],['assigned_user_id','TEXT'],['assigned_user_name','TEXT'],['outcome',"TEXT NOT NULL DEFAULT 'open'"],['lost_reason','TEXT'],['value','REAL']]) {
    if (!leadColumns.has(name)) db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${type}`);
  }
  // LIDs belong to one WhatsApp number; only canonical phone identities are globally unique.
  if (/UNIQUE\s*\(\s*channel\s*,\s*address\s*\)/i.test(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='leads'").get().sql)) {
    const columns=db.prepare('PRAGMA table_info(leads)').all();
    db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
    try {
      const definitions=columns.map(column=>`"${column.name}" ${column.type}${column.pk?' PRIMARY KEY':''}${column.notnull?' NOT NULL':''}${column.dflt_value!==null?' DEFAULT '+column.dflt_value:''}`).join(',');
      const names=columns.map(column=>`"${column.name}"`).join(',');
      db.exec(`CREATE TABLE leads_identity_migration(${definitions}); INSERT INTO leads_identity_migration(${names}) SELECT ${names} FROM leads; DROP TABLE leads; ALTER TABLE leads_identity_migration RENAME TO leads; COMMIT;`);
    } catch(error){db.exec('ROLLBACK');throw error;} finally {db.exec('PRAGMA foreign_keys=ON');}
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS lead_canonical_identity ON leads(channel,address) WHERE channel<>'whatsapp' OR address NOT LIKE '%@lid'");
  if(!leadColumns.has('outcome'))db.prepare("UPDATE leads SET outcome='won' WHERE stage='ganho'").run();
  for (const [name,type] of [['pipeline_id',"TEXT NOT NULL DEFAULT 'default'"],['pipeline_pinned','INTEGER NOT NULL DEFAULT 0'],['pipeline_routing_state',"TEXT NOT NULL DEFAULT 'legacy'"],['pipeline_source','TEXT'],['pipeline_channel_id','TEXT'],['pipeline_email_account_id','TEXT'],['routed_rule_id','TEXT']]) if(!leadColumns.has(name)) db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${type}`);
  const stageColumns = new Set(db.prepare('PRAGMA table_info(pipeline_stages)').all().map(column=>column.name));
  if(!stageColumns.has('pipeline_id'))db.exec("ALTER TABLE pipeline_stages ADD COLUMN pipeline_id TEXT NOT NULL DEFAULT 'default'");
  if(!stageColumns.has('outcome'))db.exec('ALTER TABLE pipeline_stages ADD COLUMN outcome TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS pipelines(id TEXT PRIMARY KEY,name TEXT NOT NULL,description TEXT NOT NULL DEFAULT '',color TEXT NOT NULL DEFAULT '#2463F4',is_default INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS pipeline_routing_rules(id TEXT PRIMARY KEY,name TEXT NOT NULL,enabled INTEGER NOT NULL,priority INTEGER NOT NULL,pipeline_id TEXT NOT NULL,stage_id TEXT NOT NULL,conditions TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS leads_pipeline ON leads(pipeline_id,stage);
    CREATE INDEX IF NOT EXISTS stages_pipeline ON pipeline_stages(pipeline_id,position);
    CREATE UNIQUE INDEX IF NOT EXISTS one_default_pipeline ON pipelines(is_default) WHERE is_default=1;
  `);
  db.prepare('INSERT OR IGNORE INTO pipelines VALUES (?,?,?,?,1,1,?,?)')
    .run(initialPipeline.id, initialPipeline.name, initialPipeline.description, initialPipeline.color, new Date().toISOString(), new Date().toISOString());
  db.prepare("UPDATE pipeline_stages SET outcome='won' WHERE id='ganho' AND outcome IS NULL").run();

  const messageColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map(row => row.name));
  if(!messageColumns.has('pipeline_id')){db.exec('ALTER TABLE messages ADD COLUMN pipeline_id TEXT');db.prepare("UPDATE messages SET pipeline_id='default'").run();}
  for (const [name,type] of [['channel_id','TEXT'],['raw_external_id','TEXT'],['sender_user_id','TEXT'],['sender_user_name','TEXT'],['sender_kind',"TEXT NOT NULL DEFAULT 'unknown'"],['received_kind',"TEXT NOT NULL DEFAULT 'legacy'"]]) {
    if (!messageColumns.has(name)) db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${type}`);
  }
  db.exec(`
    UPDATE leads SET created_at=(SELECT MIN(created_at) FROM messages WHERE lead_id=leads.id AND direction='in') WHERE created_at IS NULL;
    UPDATE messages SET raw_external_id=external_id WHERE raw_external_id IS NULL;
    CREATE TABLE IF NOT EXISTS whatsapp_scoped_addresses(scope TEXT NOT NULL,address TEXT NOT NULL,lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,PRIMARY KEY(scope,address));
    INSERT OR IGNORE INTO whatsapp_scoped_addresses SELECT 'primary',address,lead_id FROM whatsapp_addresses;
    INSERT OR IGNORE INTO whatsapp_scoped_addresses SELECT DISTINCT m.account,a.address,a.lead_id FROM whatsapp_addresses a JOIN messages m ON m.lead_id=a.lead_id WHERE m.account IS NOT NULL;
    CREATE TABLE IF NOT EXISTS lead_events(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,type TEXT NOT NULL,from_stage TEXT,to_stage TEXT,outcome TEXT,user_id TEXT,user_name TEXT,channel_id TEXT,created_at TEXT NOT NULL,details TEXT NOT NULL DEFAULT '{}');
    CREATE INDEX IF NOT EXISTS lead_events_period ON lead_events(created_at,type);
    CREATE TABLE IF NOT EXISTS lead_touches(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,utm_source TEXT,utm_medium TEXT,utm_campaign TEXT,utm_content TEXT,utm_term TEXT,gclid TEXT,fbclid TEXT,referrer TEXT,landing_url TEXT,channel_id TEXT,event_id TEXT,occurred_at TEXT NOT NULL,UNIQUE(lead_id,event_id));
    CREATE INDEX IF NOT EXISTS lead_touches_lead ON lead_touches(lead_id,occurred_at,id);
    CREATE TABLE IF NOT EXISTS handling_sessions(id INTEGER PRIMARY KEY,lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,user_id TEXT,user_name TEXT,started_at TEXT NOT NULL,ended_at TEXT,channel_id TEXT);
    CREATE INDEX IF NOT EXISTS handling_sessions_lead ON handling_sessions(lead_id,ended_at);
    CREATE TABLE IF NOT EXISTS crm_metrics_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
  `);
  const touchColumns=new Set(db.prepare('PRAGMA table_info(lead_touches)').all().map(column=>column.name));
  for(const name of ['utm_id','gbraid','wbraid','fbc','fbp','wa_ad_id','wa_ad_title','ctwa_clid'])if(!touchColumns.has(name))db.exec(`ALTER TABLE lead_touches ADD COLUMN ${name} TEXT`);
  if(!db.prepare('PRAGMA table_info(lead_events)').all().some(column=>column.name==='pipeline_id'))db.exec("ALTER TABLE lead_events ADD COLUMN pipeline_id TEXT NOT NULL DEFAULT 'default'");
  db.exec('CREATE INDEX IF NOT EXISTS lead_events_conversions ON lead_events(type,outcome,id)');
  if(!db.prepare('PRAGMA table_info(handling_sessions)').all().some(column=>column.name==='pipeline_id'))db.exec("ALTER TABLE handling_sessions ADD COLUMN pipeline_id TEXT NOT NULL DEFAULT 'default'");
  db.prepare('INSERT OR IGNORE INTO crm_metrics_meta VALUES(?,?)').run('tracking_started_at',new Date().toISOString());
  const aiContext = db.prepare('SELECT m.direction,m.body,d.name AS attachment_name,d.kind AS attachment_kind FROM messages m LEFT JOIN attachment_details d ON d.id=m.audio_id WHERE m.lead_id=? AND m.account=? ORDER BY m.created_at DESC,m.id DESC');
  const scheduleColumns = new Set(db.prepare('PRAGMA table_info(scheduled_messages)').all().map(row => row.name));
  for (const [name, type] of [['run_id', 'TEXT'], ['step_no', 'INTEGER'], ['delay_seconds', 'INTEGER'], ['campaign_id', 'INTEGER REFERENCES campaigns(id)'], ['automation_kind', 'TEXT'], ['channel_id', 'TEXT'], ['sender_user_id', 'TEXT'], ['blocked_reason', 'TEXT']]) {
    if (!scheduleColumns.has(name)) db.exec(`ALTER TABLE scheduled_messages ADD COLUMN ${name} ${type}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS scheduled_flow ON scheduled_messages (run_id, step_no)');
  const nativeCatalog = db.prepare('SELECT id, name FROM native_labels WHERE account = ? ORDER BY name COLLATE NOCASE, id');
  const nativeForLead = db.prepare(`
    SELECT n.id, n.name FROM native_label_leads a JOIN native_labels n
      ON n.account = a.account AND n.id = a.label_id
    WHERE a.account = ? AND a.lead_id = ? ORDER BY n.name COLLATE NOCASE, n.id
  `);
  const readFlow = db.prepare('SELECT * FROM saved_flows WHERE id = ?');
  const parseFlow = row => row && { ...row, steps: JSON.parse(row.steps) };
  const addStage = db.prepare('INSERT INTO pipeline_stages(id,name,position,pipeline_id,outcome) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,position=excluded.position,outcome=excluded.outcome WHERE pipeline_stages.pipeline_id=excluded.pipeline_id');
  const selectStages = db.prepare('SELECT id,name FROM pipeline_stages WHERE pipeline_id=? ORDER BY position,id');
  const pipeline = (pipelineId='default') => selectStages.all(pipelineId).map(({id,name})=>[id,name]);
  if (!pipeline().length) {
    transaction(() => {
      if (pipeline().length) return;
      for (const [position, [id, name]] of defaultStages.entries()) {
        addStage.run(id, name, position, 'default', id === 'ganho' ? 'won' : null);
      }
    });
  }
  const defaultPipelineId = () => db.prepare('SELECT id FROM pipelines WHERE is_default=1 AND active=1').get()?.id || 'default';
  const pipelineError = (message,status=400) => {throw Object.assign(new Error(message),{status,code:'invalid_pipeline'});};
  function getPipeline(id) {
    if(typeof id!=='string'||!id||id.length>100)pipelineError('Informe um funil válido.');
    const row=db.prepare('SELECT * FROM pipelines WHERE id=?').get(id);
    if(!row)pipelineError('Funil não encontrado.',404);
    return {id:row.id,name:row.name,description:row.description,color:row.color,isDefault:Boolean(row.is_default),active:Boolean(row.active),createdAt:row.created_at,updatedAt:row.updated_at,stages:pipeline(id),stageDetails:db.prepare('SELECT id,name,position,outcome FROM pipeline_stages WHERE pipeline_id=? ORDER BY position,id').all(id),leadCount:db.prepare('SELECT count(*) AS count FROM leads WHERE pipeline_id=?').get(id).count};
  }
  function listPipelines({includeArchived=false}={}){return db.prepare('SELECT id FROM pipelines WHERE active=1 OR ?=1 ORDER BY is_default DESC,created_at,id').all(Number(includeArchived)).map(row=>getPipeline(row.id));}
  function checkedPipelineInput(data,previous={}) {
    if(!data||typeof data!=='object'||Array.isArray(data))pipelineError('Preencha um funil válido.');
    if(data.name!==undefined&&typeof data.name!=='string'||data.description!==undefined&&typeof data.description!=='string')pipelineError('Nome e descrição do funil devem ser texto.');
    const name=data.name===undefined?previous.name:data.name.trim(),description=data.description===undefined?previous.description||'':data.description.trim(),color=data.color===undefined?previous.color||'#2463F4':data.color;
    if(!name||name.length>80||description.length>500||typeof color!=='string'||!/^#[a-f0-9]{6}$/i.test(color))pipelineError('Informe nome de até 80 caracteres, descrição de até 500 e uma cor válida.');
    if(data.isDefault!==undefined&&typeof data.isDefault!=='boolean'||data.active!==undefined&&typeof data.active!=='boolean')pipelineError('Confira o estado e o padrão do funil.');
    return {name,description,color};
  }
  function stageRows(input,pipelineId) {
    if(!Array.isArray(input)||!input.length||input.length>40)pipelineError('Use de 1 a 40 etapas por funil.');
    const names=new Set(),ids=new Set();
    return input.map((item,position)=>{
      const raw=Array.isArray(item)?{id:item[0],name:item[1]}:typeof item==='string'?{name:item}:item;
      if(!raw||typeof raw!=='object')pipelineError('Preencha as etapas do funil.');
      const name=typeof raw.name==='string'?raw.name.trim():'';
      const key=name.normalize('NFC').toLocaleLowerCase('pt-BR');
      if(!name||name.length>48||names.has(key))pipelineError('Use nomes diferentes de até 48 caracteres para as etapas.');names.add(key);
      const id=raw.id||randomUUID();if(typeof id!=='string'||!id||id.length>100||ids.has(id))pipelineError('Use identificadores de etapas válidos e únicos.');ids.add(id);
      const existing=db.prepare('SELECT pipeline_id,outcome FROM pipeline_stages WHERE id=?').get(id);
      if(existing&&existing.pipeline_id!==pipelineId)pipelineError('Esta etapa pertence a outro funil.');
      const outcome=raw.outcome===undefined?existing?.outcome??null:raw.outcome;
      if(outcome!==null&&!['won','lost'].includes(outcome))pipelineError('O resultado da etapa precisa ser ganho, perdido ou vazio.');
      return {id,name,position,outcome};
    });
  }
  function savePipelineStages(rows,pipelineId='default') {
    return transaction(() => {
      const target = getPipeline(pipelineId);
      if (!target.active) pipelineError('Reative o funil antes de editar suas etapas.');
      const normalized = stageRows(rows, pipelineId);
      const ids = new Set(normalized.map(row => row.id));
      if (target.stages.some(([id]) => !ids.has(id))) pipelineError('Mantenha as etapas existentes para preservar o histórico.');
      for (const row of normalized) addStage.run(row.id, row.name, row.position, pipelineId, row.outcome);
      return getPipeline(pipelineId);
    });
  }
  function savePipeline(rows, pipelineId) {
    return savePipelineStages(rows, pipelineId).stages;
  }
  function createPipeline(data={}) {
    const checked=checkedPipelineInput(data),id=randomUUID(),time=new Date().toISOString();
    return transaction(() => {
      const rows = stageRows(data.stages || defaultStages.map(([key, name]) => ({ name, outcome: key === 'ganho' ? 'won' : null })), id);
      if (data.isDefault) db.prepare('UPDATE pipelines SET is_default=0').run();
      db.prepare('INSERT INTO pipelines VALUES(?,?,?,?,?,1,?,?)').run(id, checked.name, checked.description, checked.color, Number(data.isDefault === true), time, time);
      for (const row of rows) addStage.run(row.id, row.name, row.position, id, row.outcome);
      return getPipeline(id);
    });
  }
  function updatePipeline(id,data) {
    return transaction(() => {
      const previous = getPipeline(id);
      const checked = checkedPipelineInput(data, previous);
      if (data.isDefault === true && (data.active === false || data.active === undefined && !previous.active)) {
        pipelineError('O funil padrão precisa estar ativo. Reative-o antes de defini-lo como padrão.');
      }
      if (data.active === false) return archivePipelineInTransaction(previous);
      if (data.isDefault === false && previous.isDefault) pipelineError('Escolha outro funil padrão antes de remover este padrão.');
      if (data.isDefault) db.prepare('UPDATE pipelines SET is_default=0').run();
      db.prepare('UPDATE pipelines SET name=?,description=?,color=?,is_default=?,active=?,updated_at=? WHERE id=?')
        .run(checked.name, checked.description, checked.color, Number(data.isDefault ?? previous.isDefault),
          Number(data.active ?? previous.active), new Date().toISOString(), id);
      return getPipeline(id);
    });
  }
  function archivePipelineInTransaction({ id, isDefault, leadCount }) {
    if (isDefault) pipelineError('O funil padrão não pode ser arquivado.');
    if (leadCount) pipelineError('Transfira os leads deste funil antes de arquivá-lo.');
    db.prepare('UPDATE pipelines SET active=0,updated_at=? WHERE id=?').run(new Date().toISOString(), id);
    db.prepare('UPDATE pipeline_routing_rules SET enabled=0 WHERE pipeline_id=?').run(id);
    return getPipeline(id);
  }
  function archivePipeline(id) {
    return transaction(() => archivePipelineInTransaction(getPipeline(id)));
  }
  function routingRules(){return db.prepare('SELECT * FROM pipeline_routing_rules ORDER BY priority,id').all().map(row=>({id:row.id,name:row.name,enabled:Boolean(row.enabled),priority:row.priority,pipelineId:row.pipeline_id,stageId:row.stage_id,conditions:JSON.parse(row.conditions)}));}
  function saveRoutingRules(input) {
    return transaction(() => {
      const rules = checkedRoutingRules(input, listPipelines({ includeArchived: true }));
      db.prepare('DELETE FROM pipeline_routing_rules').run();
      const insertRule = db.prepare('INSERT INTO pipeline_routing_rules VALUES(?,?,?,?,?,?,?)');
      for (const rule of rules) {
        insertRule.run(rule.id, rule.name, Number(rule.enabled), rule.priority, rule.pipelineId, rule.stageId, JSON.stringify(rule.conditions));
      }
      return routingRules();
    });
  }
  function previewRouting(input={}){if(!input||typeof input!=='object'||Array.isArray(input))pipelineError('Informe os campos de origem para testar a distribuição.');return choosePipeline(routingRules(),input,listPipelines(),defaultPipelineId());}
  const terminalStage = (pipelineId,outcome) => db.prepare('SELECT id FROM pipeline_stages WHERE pipeline_id=? AND outcome=? ORDER BY position LIMIT 1').get(pipelineId,outcome)?.id;

  // Existing audio_id references are also used for new attachment types.
  const getAudio = db.prepare('SELECT bytes FROM audio_clips WHERE id = ?');
  const details = db.prepare('SELECT kind, name, mime FROM attachment_details WHERE id = ?');
  const addBytes = db.prepare('INSERT INTO audio_clips (bytes) VALUES (?)');
  const addDetails = db.prepare('INSERT INTO attachment_details VALUES (?, ?, ?, ?)');
  const attachmentDetails = id => details.get(id) ?? { kind: 'audio', name: 'Áudio.ogg', mime: 'audio/ogg' };
  const withAttachment = row => row.audio_id ? { ...row, attachment: attachmentDetails(row.audio_id) } : row;
  function storeAttachment(value) {
    if (!value || typeof value === 'number') return value ?? null;
    const id = addBytes.run(value.bytes ?? value).lastInsertRowid;
    if (value.kind) addDetails.run(id, value.kind, value.name, value.mime);
    return id;
  }
  const getQuick = db.prepare('SELECT * FROM quick_replies WHERE id = ?');
  const findSchedules = db.prepare(`
    SELECT COALESCE(r.intent_id,s.id) AS id, due_at, body, audio_id, status, run_id, step_no, delay_seconds, channel_id, account, blocked_reason
    FROM scheduled_messages s LEFT JOIN recovered_manual_sends r ON r.schedule_id=s.id WHERE lead_id = ?
    ORDER BY (status IN ('pending', 'waiting', 'sending')) DESC, (status = 'blocked') DESC, due_at DESC, s.id DESC LIMIT 100
  `);
  const manualSchedule = "campaign_id IS NULL AND COALESCE(automation_kind, '') NOT IN ('welcome', 'graph', 'ai')";
  const nextSchedule = db.prepare(`
    SELECT s.*, (${manualSchedule}) AS is_manual FROM scheduled_messages s
    JOIN leads l ON l.id = s.lead_id
    LEFT JOIN campaigns c ON c.id = s.campaign_id
    WHERE (c.id IS NULL OR (c.next_at <= ? AND c.ends_at >= ?))
      AND s.status = 'pending' AND s.due_at <= ? AND (l.channel = 'demo' OR s.account = ?)
    ORDER BY s.due_at, s.id LIMIT 1
  `);
  const readConfig = db.prepare('SELECT config FROM auto_configs WHERE account = ?');
  const readSession = db.prepare('SELECT * FROM auto_sessions WHERE lead_id = ?');
  const stopSession = db.prepare('DELETE FROM auto_sessions WHERE lead_id = ?');
  const optedOut = db.prepare('SELECT 1 FROM opt_out WHERE lead_id = ?');
  const priorIncoming = db.prepare("SELECT 1 FROM messages WHERE lead_id = ? AND direction = 'in' LIMIT 1");
  const enqueue = db.prepare('INSERT INTO scheduled_messages (lead_id, due_at, body, audio_id, account, automation_kind) VALUES (?, ?, ?, ?, ?, ?)');
  const updateSchedule = db.prepare('UPDATE scheduled_messages SET status = ? WHERE id = ? AND status = ?');
  const attachAudio = db.prepare("UPDATE messages SET audio_id = ?, body = ? WHERE lead_id = ? AND direction = 'out' AND external_id = ?");
  const moveSchedules = db.prepare('UPDATE scheduled_messages SET lead_id = ? WHERE lead_id = ?');
  const get = db.prepare('SELECT * FROM leads WHERE id = ?');
  const labelsFor = db.prepare('SELECT label FROM lead_labels WHERE lead_id = ? ORDER BY label_key');
  const byAddress = db.prepare('SELECT * FROM leads WHERE channel = ? AND address = ?');
  const byAlias = db.prepare('SELECT l.* FROM whatsapp_addresses a JOIN leads l ON l.id = a.lead_id WHERE a.address = ?');
  const addAlias = db.prepare(`
    INSERT INTO whatsapp_addresses VALUES (?, ?) ON CONFLICT(address) DO UPDATE SET lead_id = excluded.lead_id
    WHERE whatsapp_addresses.lead_id <> excluded.lead_id
  `);
  const addLead = db.prepare("INSERT INTO leads (channel,address,name,created_at,created_source,pipeline_id,stage,pipeline_routing_state,pipeline_source,pipeline_channel_id) VALUES (?,?,?,?,?,?,?,'pending',?,?) RETURNING *");
  const updateIdentity = db.prepare('UPDATE leads SET address = ?, name = ? WHERE id = ?');
  const addLabel = db.prepare('INSERT OR IGNORE INTO lead_labels VALUES (?, ?, ?)');
  const removeLabel = db.prepare('DELETE FROM lead_labels WHERE lead_id = ? AND label_key = ?');
  const insert = db.prepare(`
    INSERT INTO messages (lead_id, external_id, direction, body, created_at, account)
    VALUES (?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), ?)
    ON CONFLICT(lead_id, direction, external_id) DO NOTHING
  `);
  const insertConfirmed = db.prepare(`
    INSERT INTO messages (id, lead_id, external_id, direction, body, created_at, account)
    VALUES (?, ?, ?, 'out', ?, ?, ?)
  `);
  const mergeMessages = db.prepare(`
    INSERT INTO messages (lead_id, external_id, direction, body, created_at, audio_id, account,channel_id,raw_external_id,sender_user_id,sender_user_name,sender_kind,received_kind,pipeline_id)
    SELECT ?, external_id, direction, body, created_at, audio_id, account,channel_id,raw_external_id,sender_user_id,sender_user_name,sender_kind,received_kind,pipeline_id FROM messages WHERE lead_id = ?
    ON CONFLICT(lead_id, direction, external_id) DO UPDATE SET audio_id = excluded.audio_id, body = excluded.body
    WHERE messages.audio_id IS NULL AND excluded.audio_id IS NOT NULL
  `);
  const mergeLabels = db.prepare('INSERT OR IGNORE INTO lead_labels SELECT ?, label_key, label FROM lead_labels WHERE lead_id = ?');
  const moveAliases = db.prepare('UPDATE whatsapp_addresses SET lead_id = ? WHERE lead_id = ?');
  const removeMessages = db.prepare('DELETE FROM messages WHERE lead_id = ?');
  const removeLead = db.prepare('DELETE FROM leads WHERE id = ?');
  const setWorkflow = db.prepare('UPDATE leads SET stage = ?, handoff = ?, draft = ? WHERE id = ?');
  const setHandoff = db.prepare('UPDATE leads SET handoff = ?, draft = NULL WHERE id = ?');
  const setStage = db.prepare('UPDATE leads SET stage = ? WHERE id = ?');
  const clearDraft = db.prepare('UPDATE leads SET draft = NULL WHERE id = ? AND draft = ?');
  const boardRows = db.prepare(`
    SELECT l.*, COALESCE(NULLIF(m.body, ''), (SELECT name FROM attachment_details WHERE id = m.audio_id)) AS last_message, m.created_at AS last_activity,
      (SELECT json_group_array(label ORDER BY label_key) FROM lead_labels WHERE lead_id = l.id) AS labels
    FROM leads l LEFT JOIN messages m ON m.id = (
      SELECT id FROM messages WHERE lead_id = l.id ORDER BY created_at DESC, id DESC LIMIT 1
    )
    ORDER BY m.created_at DESC, m.id DESC, l.id DESC
  `);
  const newest = db.prepare('SELECT * FROM messages WHERE lead_id = ? ORDER BY created_at DESC, id DESC LIMIT 81');
  const older = db.prepare(`
    SELECT m.* FROM messages m JOIN messages anchor ON anchor.id = ? AND anchor.lead_id = m.lead_id
    WHERE m.lead_id = ? AND (m.created_at, m.id) < (anchor.created_at, anchor.id)
    ORDER BY m.created_at DESC, m.id DESC LIMIT 81
  `);

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    const previousNotifications = pendingInbound;
    pendingInbound = [];
    try {
      const result = action();
      db.exec('COMMIT');
      const committed = pendingInbound;
      pendingInbound = previousNotifications;
      if (onInbound) for (const notification of committed) queueMicrotask(() => onInbound(notification));
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      pendingInbound = previousNotifications;
      throw error;
    }
  }

  function validTime(value, fallback = new Date().toISOString()) {
    const parsed = typeof value === 'string' || typeof value === 'number' ? new Date(value) : null;
    return parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : fallback;
  }
  const eventTime = metadata => validTime(metadata?.createdAt ?? metadata?.occurredAt);
  function addEvent(id,type,metadata={},data={}) {
    db.prepare('INSERT INTO lead_events(lead_id,type,from_stage,to_stage,outcome,user_id,user_name,channel_id,created_at,details,pipeline_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,type,data.fromStage??null,data.toStage??null,data.outcome??null,metadata.userId??null,metadata.userName??null,metadata.channelId??null,eventTime(metadata),JSON.stringify(data.details??{}),metadata.pipelineId??get.get(id)?.pipeline_id??'default');
  }
  function closeHandling(id,metadata={}) { db.prepare('UPDATE handling_sessions SET ended_at=? WHERE lead_id=? AND ended_at IS NULL').run(eventTime(metadata),id); }
  function openHandling(id,metadata={}) {
    const current=get.get(id); if(!current)return;
    const userId=metadata.userId??current.assigned_user_id, userName=metadata.userName??current.assigned_user_name;
    const prior=db.prepare('SELECT * FROM handling_sessions WHERE lead_id=? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(id);
    if(prior&&prior.user_id===userId)return;
    if(prior)closeHandling(id,metadata);
    db.prepare('INSERT INTO handling_sessions(lead_id,user_id,user_name,started_at,channel_id,pipeline_id) VALUES(?,?,?,?,?,?)').run(id,userId??null,userName??null,eventTime(metadata),metadata.channelId??null,current.pipeline_id);
  }
  function newLead(input,createdSource) {
    let target;
    if(input.pipelineId){const chosen=getPipeline(input.pipelineId);if(!chosen.active)pipelineError('Selecione um funil ativo.');const stageId=input.stageId||chosen.stages[0]?.[0];if(!chosen.stages.some(([id])=>id===stageId))pipelineError('A etapa informada pertence a outro funil.');target={pipelineId:chosen.id,stageId,ruleId:null};}
    else target=previewRouting({...input,source:input.source||input.channel});
    const lead=addLead.get(input.channel,input.address,input.name||input.address.split('@')[0],validTime(input.createdAt??input.traffic?.occurredAt),createdSource,target.pipelineId,target.stageId,input.source||input.channel,input.channelId||null);
    db.prepare('UPDATE leads SET pipeline_pinned=?,routed_rule_id=?,pipeline_email_account_id=? WHERE id=?').run(Number(Boolean(input.pipelineId)),target.ruleId,input.emailAccountId||null,lead.id);
    return get.get(lead.id);
  }
  function changedPipeline(id,pipelineId,stageId,metadata={},manual=true,ruleId=null) {
    const lead=get.get(id);if(!lead)pipelineError('Contato não encontrado.',404);
    const target=getPipeline(pipelineId);if(!target.active)pipelineError('Escolha um funil ativo.');
    stageId ||= target.stages[0]?.[0];if(!target.stages.some(([key])=>key===stageId))pipelineError('A etapa de destino precisa pertencer ao funil escolhido.');
    const crossPipeline=lead.pipeline_id!==pipelineId;
    const nextOutcome=manual&&crossPipeline?target.stageDetails.find(stage=>stage.id===stageId)?.outcome||'open':lead.outcome;
    const handling=crossPipeline?db.prepare('SELECT * FROM handling_sessions WHERE lead_id=? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(id):null;
    if(handling)closeHandling(id,metadata);
    db.prepare('UPDATE leads SET pipeline_id=?,stage=?,pipeline_pinned=?,pipeline_routing_state=?,routed_rule_id=? WHERE id=?').run(pipelineId,stageId,Number(manual),manual?'manual':'attributed',ruleId,id);
    if(manual&&crossPipeline)db.prepare('UPDATE leads SET outcome=?,lost_reason=NULL WHERE id=?').run(nextOutcome,id);
    if(handling&&nextOutcome==='open')openHandling(id,{...metadata,userId:handling.user_id,userName:handling.user_name});
    if(lead.pipeline_id!==pipelineId||lead.stage!==stageId){
      const details={fromPipelineId:lead.pipeline_id,toPipelineId:pipelineId,manual,ruleId};
      if(manual){addEvent(id,'pipeline',metadata,{fromStage:lead.stage,toStage:stageId,details});addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:stageId,details});}
      else {
        // First attribution resolves an untouched lead's initial classification; it is not a second sales opportunity.
        db.prepare("UPDATE lead_events SET pipeline_id=?,to_stage=?,details=json_set(details,'$.pipelineId',?) WHERE lead_id=? AND type='created'").run(pipelineId,stageId,pipelineId,id);
        db.prepare("UPDATE messages SET pipeline_id=? WHERE lead_id=? AND direction='in'").run(pipelineId,id);
        db.prepare("UPDATE lead_events SET pipeline_id=? WHERE lead_id=? AND type='attribution'").run(pipelineId,id);
        addEvent(id,'routing',metadata,{fromStage:lead.stage,toStage:stageId,details});
      }
    }
    if(manual&&crossPipeline)addEvent(id,'outcome',metadata,{fromStage:stageId,toStage:stageId,outcome:nextOutcome,details:{reason:null,value:lead.value,fromPipelineId:lead.pipeline_id,pipelineTransfer:true}});
    return leadView(get.get(id));
  }
  function lateRouting(id,touch) {
    const lead=get.get(id);if(!lead||lead.pipeline_pinned||lead.pipeline_routing_state==='legacy')return;
    const first=db.prepare("SELECT to_stage FROM lead_events WHERE lead_id=? AND type='created' ORDER BY id LIMIT 1").get(id)?.to_stage||pipeline(lead.pipeline_id)[0]?.[0];
    const worked=lead.stage!==first||lead.assigned_user_id||lead.handoff||lead.outcome!=='open'||db.prepare("SELECT 1 FROM messages WHERE lead_id=? AND direction='out' LIMIT 1").get(id)||db.prepare("SELECT 1 FROM lead_events WHERE lead_id=? AND type IN ('assignment','handoff','outcome') LIMIT 1").get(id)||db.prepare("SELECT 1 FROM lead_events WHERE lead_id=? AND type='stage' AND json_extract(details,'$.manual') IS NOT 0 LIMIT 1").get(id);
    if(!worked){const target=previewRouting({...touch,channel:lead.channel,channelId:lead.pipeline_channel_id||touch.channelId,source:lead.pipeline_source||lead.channel,emailAccountId:lead.pipeline_email_account_id||''});changedPipeline(id,target.pipelineId,target.stageId,{},false,target.ruleId);}
    else db.prepare("UPDATE leads SET pipeline_routing_state='attributed' WHERE id=?").run(id);
  }
  function moveLeadPipeline(id,pipelineId,stageId,metadata={}){return transaction(()=>changedPipeline(id,pipelineId,stageId,metadata,true));}
  function updateLead(id,input={},metadata={}) {
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!['name','email'].includes(key)))pipelineError('Altere somente nome ou e-mail do contato.');
    const lead=get.get(id);if(!lead)pipelineError('Contato não encontrado.',404);
    const name=input.name===undefined?lead.name:typeof input.name==='string'?input.name.trim():'';
    if(!name||name.length>100)pipelineError('Informe um nome de até 100 caracteres.');
    const email=input.email===undefined?lead.email:input.email===null?'':typeof input.email==='string'?input.email.trim().toLowerCase():'';
    if(input.email!==undefined&&input.email!==null&&typeof input.email!=='string'||email&&(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254))pipelineError('Informe um e-mail válido.');
    return transaction(()=>{db.prepare('UPDATE leads SET name=?,email=? WHERE id=?').run(name,email||null,id);if(name!==lead.name||email!==lead.email)addEvent(id,'contact',metadata,{details:{fields:Object.keys(input)}});return leadView(get.get(id));});
  }
  function moveLead(id,stage,metadata={}) {
    const lead=get.get(id); if(!lead)return {changes:0};
    const destination=db.prepare('SELECT pipeline_id,outcome FROM pipeline_stages WHERE id=?').get(stage);if(!destination||destination.pipeline_id!==lead.pipeline_id)pipelineError('A etapa precisa pertencer ao funil deste lead.');
    if(lead.stage===stage)return {changes:0};
    const result=setStage.run(stage,id);addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:stage});
    if(destination.outcome==='won')setOutcomeValue(id,{outcome:'won'},metadata);
    else if(destination.outcome==='lost')setOutcomeValue(id,{outcome:'lost'},metadata);
    else if(lead.outcome==='won')setOutcomeValue(id,{outcome:'open'},metadata);
    return result;
  }
  function handoffLead(id,active,metadata={}) {
    const lead=get.get(id);if(!lead)return;
    setHandoff.run(Number(active),id);
    if(active){cancelAutomation(id);openHandling(id,metadata);}else closeHandling(id,metadata);
    if(Boolean(lead.handoff)!==Boolean(active))addEvent(id,'handoff',metadata,{details:{active:Boolean(active)}});
  }
  function setOutcomeValue(id,input={},metadata={}) {
    const lead=get.get(id);if(!lead)return;
    const outcome=input.outcome??input.status;
    if(!['open','won','lost'].includes(outcome))throw Object.assign(new Error('Escolha aberto, ganho ou perdido.'),{status:400});
    const reason=String(input.lostReason??input.reason??'').trim().slice(0,500)||null;
    const value=input.value===undefined?lead.value:input.value===null||input.value===''?null:Number(input.value);
    if(value!==null&&(!Number.isFinite(value)||value<0||value>1e12))throw Object.assign(new Error('Informe um valor de negócio válido.'),{status:400});
    db.prepare('UPDATE leads SET outcome=?,lost_reason=?,value=? WHERE id=?').run(outcome,outcome==='lost'?reason:null,value,id);
    const currentStageOutcome=db.prepare('SELECT outcome FROM pipeline_stages WHERE id=?').get(lead.stage)?.outcome;
    const terminal=outcome!=='open'?terminalStage(lead.pipeline_id,outcome):null;
    if(terminal&&currentStageOutcome!==outcome){
      setStage.run(terminal,id);addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:terminal});
    }else if(outcome==='open'&&['won','lost'].includes(currentStageOutcome)){
      const target=db.prepare('SELECT id FROM pipeline_stages WHERE pipeline_id=? AND outcome IS NULL ORDER BY position,id LIMIT 1').get(lead.pipeline_id)?.id;
      if(target){setStage.run(target,id);addEvent(id,'stage',metadata,{fromStage:lead.stage,toStage:target});}
    }
    if(outcome!==lead.outcome)addEvent(id,'outcome',{...metadata,userId:metadata.userId??lead.assigned_user_id,userName:metadata.userName??lead.assigned_user_name},{fromStage:lead.stage,toStage:lead.stage,outcome,details:{reason:outcome==='lost'?reason:null,value}});
    if(outcome!=='open')closeHandling(id,metadata);
  }
  function recordTouchValue(id,input={}) {
    if(!get.get(id))throw Object.assign(new Error('Contato não encontrado.'),{status:404});
    if(!input||typeof input!=='object'||Array.isArray(input))throw Object.assign(new Error('Informe os campos de origem do contato.'),{status:400});
    const data={};for(const key of trafficKeys){const value=input[key]??(key==='landing_url'?input.landingUrl:undefined);if(value!==undefined&&value!==null&&typeof value!=='string')throw Object.assign(new Error('Os campos de origem devem ser texto.'),{status:400});data[key]=String(value??'').trim().slice(0,key.endsWith('url')||key==='referrer'?2000:500)||null;}
    if(data.landing_url){let url;try{url=new URL(data.landing_url);}catch{throw Object.assign(new Error('Informe uma URL de origem válida.'),{status:400});}if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Object.assign(new Error('A URL de origem deve usar HTTP ou HTTPS.'),{status:400});for(const key of trafficKeys.filter(key=>key.startsWith('utm_')||adClickKeys.includes(key)))data[key]??=url.searchParams.get(key)?.trim().slice(0,500)||null;}
    if(!trafficKeys.some(key=>data[key]))return null;
    const occurred=validTime(input.occurredAt??input.occurred_at), eventId=typeof(input.eventId??input.event_id)==='string'?String(input.eventId??input.event_id).slice(0,180):null;
    const fields=trafficKeys.map(key=>data[key]);
    const first=!db.prepare('SELECT 1 FROM lead_touches WHERE lead_id=? LIMIT 1').get(id);
    const inserted=db.prepare(`INSERT OR IGNORE INTO lead_touches(lead_id,${trafficKeys.join(',')},channel_id,event_id,occurred_at) VALUES(${Array(trafficKeys.length+4).fill('?').join(',')})`).run(id,...fields,input.channelId??input.channel_id??null,eventId,occurred);
    if(inserted.changes){addEvent(id,'attribution',{createdAt:occurred,channelId:input.channelId??input.channel_id},{details:{eventId}});if(first)lateRouting(id,{...data,channelId:input.channelId??input.channel_id});}
    return attributionFor(id);
  }
  function attributionFor(id){const rows=db.prepare('SELECT * FROM lead_touches WHERE lead_id=? ORDER BY occurred_at,id').all(id);return {firstTouch:rows[0]??null,lastTouch:rows.at(-1)??null,touches:rows};}
  function conversionEventsAfter(afterEventId=0,{limit=500}={}){
    if(!Number.isSafeInteger(afterEventId)||afterEventId<0||!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Object.assign(new Error('Informe um cursor e um limite válidos para as conversões.'),{status:400});
    return db.prepare("SELECT * FROM lead_events WHERE type='outcome' AND outcome='won' AND id>? ORDER BY id LIMIT ?").all(afterEventId,limit);
  }
  const latestLeadEventId=()=>db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM lead_events').get().id;
  function channelsForLead(id){return db.prepare("SELECT COALESCE(channel_id,CASE WHEN (SELECT channel FROM leads WHERE id=?)='demo' THEN 'demo' ELSE 'primary' END) channelId,account,MAX(created_at) lastActivity FROM messages WHERE lead_id=? GROUP BY channelId,account ORDER BY lastActivity DESC").all(id,id);}
  function leadView(lead){return lead&&{...lead,labels:labelsFor.all(lead.id).map(row=>row.label),attribution:attributionFor(lead.id),channels:channelsForLead(lead.id)};}
  function scopedAlias(address,event={}){
    if(!address)return undefined;
    if(address.endsWith('@s.whatsapp.net'))return byAddress.get('whatsapp',address)??byAlias.get(address);
    const scope=event.channelId??event.account??'';
    const found=db.prepare('SELECT l.* FROM whatsapp_scoped_addresses a JOIN leads l ON l.id=a.lead_id WHERE a.scope=? AND a.address=?').get(scope,address);
    return found??(!scope||scope==='primary'?byAlias.get(address):undefined);
  }
  function storeAlias(address,id,event={}){
    const scope=event.channelId??event.account??'';
    db.prepare('INSERT INTO whatsapp_scoped_addresses VALUES(?,?,?) ON CONFLICT(scope,address) DO UPDATE SET lead_id=excluded.lead_id').run(scope,address,id);
    if(!scope||scope==='primary'||address.endsWith('@s.whatsapp.net'))addAlias.run(address,id);
  }
  function messageIdentity(id,externalId,direction,event={}){
    if(!event.channelId)return externalId;
    const legacy=db.prepare('SELECT id,account,channel_id FROM messages WHERE lead_id=? AND direction=? AND external_id=?').get(id,direction,externalId);
    if(legacy&&!legacy.channel_id&&(event.channelId==='primary'||legacy.account&&legacy.account===event.account))return externalId;
    return 'channel:'+event.channelId+':'+externalId;
  }
  function annotateMessage(id,storedId,direction,metadata={},live=true){
    const kind=direction==='in'?'customer':metadata.senderKind??(metadata.userId?'human':metadata.external?'external':'unknown');
    db.prepare("UPDATE messages SET channel_id=COALESCE(channel_id,?),raw_external_id=COALESCE(raw_external_id,?),sender_user_id=COALESCE(sender_user_id,?),sender_user_name=COALESCE(sender_user_name,?),sender_kind=CASE WHEN sender_kind='unknown' OR (sender_kind='external' AND ? IN ('human','ai','automation')) THEN ? ELSE sender_kind END,received_kind=CASE WHEN received_kind='legacy' THEN ? ELSE received_kind END,pipeline_id=COALESCE(pipeline_id,?) WHERE lead_id=? AND external_id=? AND direction=?")
      .run(metadata.channelId??null,metadata.rawExternalId??storedId,metadata.userId??null,metadata.userName??null,kind,kind,live?'live':'import',get.get(id)?.pipeline_id||'default',id,storedId,direction);
  }
  const autoConfig = account => JSON.parse(readConfig.get(account)?.config ?? '{}');
  const keyword = value => value.normalize('NFKC').trim().toLocaleLowerCase('pt-BR');
  function cancelAutomation(id, includeWelcome = true) {
    const session = readSession.get(id);
    if (session?.job_id) updateSchedule.run('cancelled', session.job_id, 'pending');
    stopSession.run(id);
    if (includeWelcome) db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND automation_kind IN ('welcome','ai') AND status='pending'").run(id);
  }

  function enterNode(id, account, graph, target) {
    const node = graph.nodes.find(item => item.id === target);
    if (!node) { stopSession.run(id); return; }
    const now = new Date().toISOString();
    const body = ['numbered', 'list'].includes(node.format)
      ? [node.body, '', ...node.options.map((option, index) => (index + 1) + '. ' + option.label),
        '', 'Responda com o número da opção.'].join('\n')
      : node.body;
    const { lastInsertRowid } = enqueue.run(id, now, body, node.audio_id, account, 'graph');
    db.prepare(`
      INSERT INTO auto_sessions VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(lead_id) DO UPDATE SET account=excluded.account, graph=excluded.graph,
        node=excluded.node, job_id=excluded.job_id
    `).run(id, account, JSON.stringify({ ...graph, menuJobId: lastInsertRowid }), target, lastInsertRowid);
  }

  function handleAutomation(lead, account, body, first, mediaId, mediaUnavailable, listRowId) {
    if (!account) return;
    const word = keyword(body);
    if (!listRowId && ['sair', 'pare', 'cancelar inscrição', 'descadastrar', 'stop'].includes(word)) {
      db.prepare('INSERT OR IGNORE INTO opt_out VALUES (?)').run(lead.id);
      cancelAutomation(lead.id);
      db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND campaign_id IS NOT NULL AND status IN ('pending','waiting')").run(lead.id);
      return;
    }
    if (lead.handoff || optedOut.get(lead.id)) return;
    const config = autoConfig(account);
    const session = readSession.get(lead.id);
    if (session) {
      if (session.account !== account || session.job_id) return;
      const graph = JSON.parse(session.graph);
      const node = graph.nodes.find(item => item.id === session.node);
      const menu = node && ['numbered', 'list'].includes(node.format);
      const branch = listRowId && menu
        ? node.options.find((_, index) => listRowId === 'inbox:' + graph.menuJobId + ':' + (index + 1))
        : node?.options.find((item, index) => item.word === word || (menu && word === String(index + 1)))
          ?? node?.options.find(item => item.word === '*');
      if (branch) enterNode(lead.id, account, graph, branch.next);
      return;
    }
    if (first && config.welcomeEnabled && config.welcome) enqueue.run(lead.id, new Date().toISOString(), config.welcome, null, account, 'welcome');
    const graph = config.graph;
    if (config.graphEnabled && graph && ((graph.trigger === 'first' && first)
        || (graph.trigger === 'keyword' && graph.keyword === word))) {
      enterNode(lead.id, account, graph, graph.start);
      return;
    }
    if (config.ai?.enabled && !(first && config.welcomeEnabled && config.welcome)) {
      if (mediaUnavailable) { setHandoff.run(1, lead.id); cancelAutomation(lead.id); return; }
      enqueue.run(lead.id, new Date().toISOString(), body, mediaId, account, 'ai');
    }
  }

  function enqueueFlow(leadId, account, steps, now, { campaignId = null, channelId = null, userId = null } = {}) {
    const runId = randomUUID();
    const add = db.prepare(`
      INSERT INTO scheduled_messages (lead_id, due_at, body, audio_id, account, status, run_id, step_no, delay_seconds, campaign_id, channel_id, sender_user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    steps.forEach((step, index) => add.run(leadId, now, step.body, step.audio_id, account,
      index ? 'waiting' : 'pending', runId, index + 1, step.delay, campaignId, channelId, userId));
    return runId;
  }

  function merge(first, second) {
    const [keep, drop] = first.id < second.id ? [first, second] : [second, first];
    mergeMessages.run(keep.id, drop.id);
    mergeLabels.run(keep.id, drop.id);
    db.prepare('INSERT OR IGNORE INTO native_label_leads SELECT account, label_id, ? FROM native_label_leads WHERE lead_id = ?').run(keep.id, drop.id);
    moveAliases.run(keep.id, drop.id);
    db.prepare('UPDATE whatsapp_scoped_addresses SET lead_id=? WHERE lead_id=?').run(keep.id,drop.id);
    db.prepare('UPDATE lead_events SET lead_id=? WHERE lead_id=?').run(keep.id,drop.id);
    db.prepare('UPDATE handling_sessions SET lead_id=? WHERE lead_id=?').run(keep.id,drop.id);
    db.prepare(`INSERT OR IGNORE INTO lead_touches(lead_id,${trafficKeys.join(',')},channel_id,event_id,occurred_at) SELECT ?,${trafficKeys.join(',')},channel_id,event_id,occurred_at FROM lead_touches WHERE lead_id=?`).run(keep.id,drop.id);
    const earliest=[keep,drop].filter(item=>item.created_at).sort((a,b)=>a.created_at.localeCompare(b.created_at))[0];
    if(earliest)db.prepare('UPDATE leads SET created_at=?,created_source=? WHERE id=?').run(earliest.created_at,earliest.created_source,keep.id);
    cancelAutomation(drop.id);
    moveSchedules.run(keep.id, drop.id);
    if (optedOut.get(drop.id)) {
      db.prepare('INSERT OR IGNORE INTO opt_out VALUES (?)').run(keep.id);
      cancelAutomation(keep.id);
      db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND campaign_id IS NOT NULL AND status IN ('pending','waiting')").run(keep.id);
    }
    const adoptDropPipeline=!keep.pipeline_pinned&&drop.pipeline_pinned;
    if(adoptDropPipeline)db.prepare('UPDATE leads SET pipeline_id=?,pipeline_pinned=1,pipeline_routing_state=?,pipeline_source=?,pipeline_channel_id=?,pipeline_email_account_id=?,routed_rule_id=? WHERE id=?').run(drop.pipeline_id,'manual',drop.pipeline_source,drop.pipeline_channel_id,drop.pipeline_email_account_id,drop.routed_rule_id,keep.id);
    const keptPipeline=adoptDropPipeline?drop.pipeline_id:keep.pipeline_id;
    const stages = pipeline(keptPipeline);
    const stage = (keep.pipeline_id===drop.pipeline_id?[keep.stage,drop.stage]:[adoptDropPipeline?drop.stage:keep.stage]).sort((a, b) =>
      stages.findIndex(([id]) => id === b) - stages.findIndex(([id]) => id === a))[0];
    const handoff = keep.handoff || drop.handoff;
    setWorkflow.run(stage, handoff, handoff ? null : keep.draft ?? drop.draft, keep.id);
    removeMessages.run(drop.id);
    removeLead.run(drop.id);
    if (keep.name === keep.address.split('@')[0] && drop.name !== drop.address.split('@')[0]) {
      updateIdentity.run(keep.address, drop.name, keep.id);
    }
    return get.get(keep.id);
  }

  function upsert(event) {
    const { channel, address, alternate, name, body, externalId, createdAt, direction = 'in', live = true } = event;
    let lead = channel === 'whatsapp' ? scopedAlias(address,event) : byAddress.get(channel,address);
    const other = channel === 'whatsapp' && alternate && scopedAlias(alternate,event);
    if (lead && other && lead.id !== other.id) lead = merge(lead, other);
    lead ??= other || undefined;
    if (!lead && event.existingOnly) return;
    const displayAddress = address.endsWith('@lid') || !alternate ? address : alternate;
    if(!lead){
      lead=newLead({...event,channel,address:displayAddress,name:name||displayAddress.split('@')[0]},live?'live':'import');
      if(live&&externalId)addEvent(lead.id,'created',{createdAt:validTime(createdAt),channelId:event.channelId},{toStage:lead.stage,details:{pipelineId:lead.pipeline_id}});
    }
    if (channel === 'whatsapp') {
      storeAlias(address,lead.id,event);
      if(alternate)storeAlias(alternate,lead.id,event);
      const target = lead.address.endsWith('@lid') ? lead.address : displayAddress;
      if (target !== lead.address || (name && name !== lead.name)) {
        updateIdentity.run(target, name || lead.name, lead.id);
      }
    }
    const first = direction === 'in' && live && !priorIncoming.get(lead.id);
    const storedId=externalId&&messageIdentity(lead.id,externalId,direction,event);
    const inserted=storedId&&insert.run(lead.id,storedId,direction,body,createdAt??null,event.account??null).changes;
    if(storedId)annotateMessage(lead.id,storedId,direction,{...event,rawExternalId:externalId,external:direction==='out'},live);
    if(inserted&&direction==='in'&&createdAt&&(!lead.created_at||validTime(createdAt)<lead.created_at))db.prepare('UPDATE leads SET created_at=?,created_source=? WHERE id=?').run(validTime(createdAt),live?lead.created_source:'import',lead.id);
    if(inserted&&event.traffic)recordTouchValue(lead.id,{...event.traffic,channelId:event.channelId,eventId:event.traffic.eventId??storedId,occurredAt:event.traffic.occurredAt??createdAt});
    lead=get.get(lead.id);
    if (inserted && live && direction === 'in') {
      if (!lead.handoff && !event.listRowId) {
        if (humanPattern.test(body)) { handoffLead(lead.id,true,{createdAt:validTime(createdAt),channelId:event.channelId}); }
        else if (quotePattern.test(body)&&lead.pipeline_id==='default') {
          if(lead.stage==='novo')moveLead(lead.id,'qualificacao',{createdAt:validTime(createdAt),channelId:event.channelId});
          setWorkflow.run(lead.stage === 'novo' ? 'qualificacao' : lead.stage, 0, quoteDraft, lead.id);
        }
      }
      const mediaId = storeAttachment(event.media);
      if (mediaId) db.prepare("UPDATE messages SET audio_id=? WHERE lead_id=? AND direction='in' AND external_id=?")
        .run(mediaId, lead.id, storedId);
      if (externalAutomations) {
        if (!event.listRowId && ['sair', 'pare', 'cancelar inscrição', 'descadastrar', 'stop'].includes(keyword(body))) {
          db.prepare('INSERT OR IGNORE INTO opt_out VALUES (?)').run(lead.id);
          cancelAutomation(lead.id);
          db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND campaign_id IS NOT NULL AND status IN ('pending','waiting')").run(lead.id);
        }
      } else handleAutomation(get.get(lead.id), event.account, body, first, mediaId, event.mediaUnavailable, event.listRowId);
      if (onInbound && !event.suppressAutomation) {
        const notification = { leadId: lead.id, body, first: Boolean(first), eventId: storedId, channelId:event.channelId, account: event.account || (channel === 'demo' ? 'demo' : ''), mediaId, mediaUnavailable: event.mediaUnavailable, channel, listRowId: event.listRowId };
        pendingInbound.push(notification);
      }
    }
    return get.get(lead.id);
  }

  function recordOutbound(id,externalId,body,usedDraft,audioId,account=null,metadata={},restoredId) {
    const storedId=messageIdentity(id,externalId,'out',{...metadata,account});
    const inserted=restoredId===undefined
      ? insert.run(id,storedId,'out',body,metadata.createdAt??null,account).changes
      : insertConfirmed.run(restoredId,id,storedId,body,metadata.createdAt,account).changes;
    annotateMessage(id,storedId,'out',{...metadata,rawExternalId:externalId},true);
    if(audioId)attachAudio.run(storeAttachment(audioId),body,id,storedId);
    if(usedDraft)clearDraft.run(id,body);
    if(inserted&&(metadata.senderKind==='human'||metadata.userId)&&get.get(id)?.outcome==='open')openHandling(id,metadata);
  }

  function restoreScheduleState({ id, intentId, leadId, status, reason, dueAt, body, actorId }, attachment) {
    const mismatch = () => Object.assign(new Error('O agendamento local diverge da reversão.'), { code: 'DEMO_ROLLBACK_MISMATCH' });
    if (!['sent', 'blocked', 'cancelled'].includes(status)) throw mismatch();
    if (intentId) {
      const { lastInsertRowid } = db.prepare(`INSERT INTO scheduled_messages(lead_id,due_at,body,audio_id,account,channel_id,sender_user_id,status,blocked_reason)
        VALUES(?,?,?,?,'demo','demo',?,?,?)`).run(leadId, dueAt, body, storeAttachment(attachment), actorId, status, reason);
      db.prepare('INSERT INTO recovered_manual_sends(intent_id,schedule_id) VALUES(?,?)').run(intentId, lastInsertRowid);
      return;
    }
    if (db.prepare(`UPDATE scheduled_messages SET status=?,blocked_reason=? WHERE id=? AND lead_id=? AND status='pending'
      AND campaign_id IS NULL AND run_id IS NULL AND automation_kind IS NULL AND account='demo'`).run(status, reason, id, leadId).changes !== 1) {
      throw mismatch();
    }
  }

  return {
    canonicalId: lead => get.get(lead.id)?.id ?? (lead.channel==='whatsapp'?scopedAlias(lead.address,lead)?.id:undefined) ?? lead.id,
    get: id => leadView(get.get(id)),
    leads: () => boardRows.all().map(lead=>leadView(lead)),
    chatHistory(id) {
      return db.prepare(`SELECT m.id, m.created_at AS data, m.direction AS direcao,
        m.sender_user_name AS autor, m.sender_kind AS tipo_autor, m.account AS conta,
        m.channel_id AS canal_id, m.body AS texto, m.audio_id, d.kind, d.name, d.mime
        FROM messages m LEFT JOIN attachment_details d ON d.id=m.audio_id
        WHERE m.lead_id=? ORDER BY m.created_at,m.id`).all(id).map(({audio_id,kind,name,mime,...message}) => ({
          ...message, anexos: audio_id ? [{nome:name ?? 'Áudio.ogg', tipo:kind ?? 'audio', mime:mime ?? 'audio/ogg'}] : []
        }));
    },
    messages: id => db.prepare('SELECT * FROM messages WHERE lead_id = ? ORDER BY created_at, id').all(id),
    page(id, before) {
      const rows = before ? older.all(before, id) : newest.all(id);
      return { messages: rows.slice(0, 80).reverse().map(withAttachment), hasMore: rows.length > 80 };
    },
    receive: event => transaction(() => upsert(event)),
    findContact(channel,address){return channel==='whatsapp'?scopedAlias(address):byAddress.get(channel,address);},
    captureLead: input => transaction(()=>{
      if(!input||!['whatsapp','demo','email'].includes(input.channel)||typeof input.address!=='string'||!input.address.trim())throw Object.assign(new Error('Informe um contato válido.'),{status:400});
      input={...input,address:input.channel==='email'?input.address.trim().toLowerCase():input.address};
      if(input.pipelineId&&!getPipeline(input.pipelineId).active)pipelineError('Selecione um funil ativo.');
      if(input.channel==='email'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.address))pipelineError('Informe um endereço de e-mail válido.');
      let lead=input.channel==='whatsapp'?scopedAlias(input.address,input):byAddress.get(input.channel,input.address);
      if(!lead){
        lead=newLead({...input,source:input.source||(input.channel==='email'?'email':'capture')},'capture');
        if(input.channel==='whatsapp')storeAlias(input.address,lead.id,input);
        addEvent(lead.id,'created',{createdAt:validTime(input.createdAt??input.traffic?.occurredAt),channelId:input.channelId},{toStage:lead.stage,details:{source:input.source||'capture',pipelineId:lead.pipeline_id}});
      }
      const email=input.email??(input.channel==='email'?input.address:undefined);
      if(email!==undefined){if(typeof email!=='string'||email.length>254||email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw Object.assign(new Error('Informe um e-mail válido.'),{status:400});db.prepare('UPDATE leads SET email=? WHERE id=?').run(email.trim().toLowerCase()||null,lead.id);}
      if(input.traffic)recordTouchValue(lead.id,{...input.traffic,channelId:input.channelId??input.traffic.channelId});
      return leadView(get.get(lead.id));
    }),
    listPipelines,getPipeline,defaultPipelineId,createPipeline,updatePipeline,archivePipeline,savePipelineStages,routingRules,saveRoutingRules,previewRouting,moveLeadPipeline,updateLead,
    leadsByEmail(email){if(typeof email!=='string'||!email.trim())return [];return db.prepare('SELECT * FROM leads WHERE lower(trim(email))=? OR (channel=\'email\' AND lower(trim(address))=?) ORDER BY id').all(email.trim().toLowerCase(),email.trim().toLowerCase()).map(leadView);},
    sync: events => transaction(() => { for (const event of events) upsert(event); }),
    move: (id,stage,metadata={}) => transaction(()=>moveLead(id,stage,metadata)),
    handoff: (id,active,metadata={}) => transaction(()=>handoffLead(id,active,metadata)),
    assignLead: (id,user,metadata={}) => transaction(()=>{
      const lead=get.get(id);if(!lead)throw Object.assign(new Error('Contato não encontrado.'),{status:404});
      const userId=user?.id??null,userName=user?.name??user?.email??null;
      db.prepare('UPDATE leads SET assigned_user_id=?,assigned_user_name=? WHERE id=?').run(userId,userName,id);
      if(userId!==lead.assigned_user_id){closeHandling(id,metadata);if(lead.handoff&&userId)openHandling(id,{...metadata,userId,userName});addEvent(id,'assignment',metadata,{details:{userId,userName}});}
      return leadView(get.get(id));
    }),
    setOutcome: (id,input,metadata={}) => transaction(()=>{setOutcomeValue(id,input,metadata);return leadView(get.get(id));}),
    recordTouch: (id,input) => transaction(()=>recordTouchValue(id,input)),
    conversionEventsAfter,latestLeadEventId,
    conversionEvents:conversionEventsAfter,latestConversionEventId:latestLeadEventId,
    getLeadChannels: channelsForLead,
    getLeadAddress(id,channelId){
      const lead=get.get(id);if(!lead)return null;
      if(lead.address.endsWith('@s.whatsapp.net')||lead.channel!=='whatsapp')return lead.address;
      const alias=db.prepare("SELECT address FROM whatsapp_scoped_addresses WHERE lead_id=? AND scope=? ORDER BY (address LIKE '%@s.whatsapp.net') DESC LIMIT 1").get(id,channelId);
      return alias?.address??null;
    },
    analyticsSnapshot: () => ({leads:db.prepare('SELECT * FROM leads').all(),messages:db.prepare('SELECT * FROM messages ORDER BY created_at,id').all(),events:db.prepare('SELECT * FROM lead_events ORDER BY created_at,id').all(),touches:db.prepare('SELECT * FROM lead_touches ORDER BY occurred_at,id').all(),sessions:db.prepare('SELECT * FROM handling_sessions').all(),stages:pipeline(),stageRows:db.prepare('SELECT id,name,position,pipeline_id,outcome FROM pipeline_stages ORDER BY pipeline_id,position,id').all(),pipelines:listPipelines({includeArchived:true}),defaultPipelineId:defaultPipelineId(),trackingStartedAt:db.prepare("SELECT value FROM crm_metrics_meta WHERE key='tracking_started_at'").get().value}),
    label(id, action, value) {
      const key = value.normalize('NFC').toLocaleLowerCase('pt-BR');
      if (action === 'remove') removeLabel.run(id, key);
      else addLabel.run(id, key, value);
    },
    pipeline,
    savePipeline,
    audio: id => getAudio.get(id)?.bytes,
    attachment(id) {
      const row = getAudio.get(id);
      return row && { ...attachmentDetails(id), bytes: row.bytes };
    },
    attachmentAccess(id) {
      return { leadIds: db.prepare('SELECT DISTINCT lead_id FROM messages WHERE audio_id=? UNION SELECT DISTINCT lead_id FROM scheduled_messages WHERE audio_id=?').all(id,id).map(row=>row.lead_id), shared: Boolean(db.prepare('SELECT id FROM quick_replies WHERE audio_id=? LIMIT 1').get(id)) };
    },
    quickReply: id => getQuick.get(id),
    quickReplies: () => db.prepare('SELECT * FROM quick_replies ORDER BY title COLLATE NOCASE, id').all().map(withAttachment),
    addQuickReply(title, body, audio) {
      return transaction(() => {
        const audioId = storeAttachment(audio);
        const { lastInsertRowid } = db.prepare('INSERT INTO quick_replies (title, body, audio_id) VALUES (?, ?, ?)').run(title, body, audioId);
        return withAttachment(getQuick.get(lastInsertRowid));
      });
    },
    deleteQuickReply: id => db.prepare('DELETE FROM quick_replies WHERE id = ?').run(id),
    nativeLabels: account => nativeCatalog.all(account),
    nativeForLead: (account, id) => nativeForLead.all(account, id),
    editNativeLabel(account, { id, name, deleted }) {
      transaction(() => {
        if (deleted) {
          db.prepare('DELETE FROM native_labels WHERE account = ? AND id = ?').run(account, id);
          db.prepare('DELETE FROM native_label_leads WHERE account = ? AND label_id = ?').run(account, id);
        } else {
          db.prepare('INSERT INTO native_labels VALUES (?, ?, ?) ON CONFLICT(account, id) DO UPDATE SET name = excluded.name').run(account, id, name);
        }
      });
    },
    associateNativeLabel(account, { address, alternate, id, active, channelId }) {
      transaction(() => {
        const lead = upsert({ channel: 'whatsapp', address, alternate, account, channelId, existingOnly: !active });
        if (!lead) return;
        if (active) db.prepare('INSERT OR IGNORE INTO native_label_leads VALUES (?, ?, ?)').run(account, id, lead.id);
        else db.prepare('DELETE FROM native_label_leads WHERE account = ? AND label_id = ? AND lead_id = ?').run(account, id, lead.id);
      });
    },
    flows: () => db.prepare('SELECT * FROM saved_flows ORDER BY title COLLATE NOCASE, id').all().map(parseFlow),
    flow: id => parseFlow(readFlow.get(id)),
    addFlow(title, steps) {
      return parseFlow(db.prepare('INSERT INTO saved_flows (title, steps) VALUES (?, ?) RETURNING *').get(title, JSON.stringify(steps)));
    },
    deleteFlow: id => db.prepare('DELETE FROM saved_flows WHERE id = ?').run(id),
    startFlow: (...args) => transaction(() => enqueueFlow(...args)),
    listForJob(job) {
      if (job.automation_kind !== 'graph') return;
      const session = readSession.get(job.lead_id);
      if (session?.job_id !== job.id) return;
      const node = JSON.parse(session.graph).nodes.find(item => item.id === session.node);
      if (node?.format !== 'list') return;
      return { prompt: node.body, rows: node.options.map((option, index) => ({
        title: option.label, rowId: 'inbox:' + job.id + ':' + (index + 1)
      })) };
    },
    aiHistory: (id, account) => aiContext.all(id, account).reverse().map(item => ({
      role: item.direction === 'out' ? 'assistant' : 'user', text: item.body,...(item.attachment_name&&{attachment:{name:item.attachment_name,kind:item.attachment_kind}})
    })),
    skipAi: id => updateSchedule.run('cancelled', id, 'sending'),
    autoConfig,
    retireLegacyAutomation() {
      return transaction(() => {
        const cancelled = db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE automation_kind IN ('welcome','graph','ai') AND status IN ('pending','waiting')").run().changes;
        db.prepare("UPDATE scheduled_messages SET status='uncertain' WHERE automation_kind IN ('welcome','graph','ai') AND status='sending'").run();
        db.prepare('DELETE FROM auto_sessions').run();
        return { cancelled };
      });
    },
    configs: () => db.prepare('SELECT account, config FROM auto_configs').all().map(row => ({ account: row.account, config: JSON.parse(row.config) })),
    saveAutoConfig(account, config) {
      transaction(() => {
        db.prepare('INSERT INTO auto_configs VALUES (?, ?) ON CONFLICT(account) DO UPDATE SET config=excluded.config').run(account, JSON.stringify(config));
        if (!config.welcomeEnabled) db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE account=? AND automation_kind='welcome' AND status='pending'").run(account);
        if (!config.ai?.enabled) db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE account=? AND automation_kind='ai' AND status='pending'").run(account);
        if (!config.graphEnabled) {
          for (const row of db.prepare('SELECT lead_id FROM auto_sessions WHERE account=?').all(account)) cancelAutomation(row.lead_id, false);
        }
      });
    },
    optedOut: id => Boolean(optedOut.get(id)),
    campaigns: account => db.prepare(`
      SELECT c.*, COUNT(s.id) AS total, SUM(s.status='sent') AS sent,
        SUM(s.status IN ('pending','waiting','sending')) AS remaining,
        SUM(s.status='uncertain') AS uncertain
      FROM campaigns c JOIN scheduled_messages s ON c.id=s.campaign_id
      WHERE c.account=? GROUP BY c.id ORDER BY c.id DESC LIMIT 30
    `).all(account),
    startCampaign(account, title, leadIds, steps, interval, duration, now) {
      return transaction(() => {
        const start = new Date(now).toISOString();
        const end = new Date(now + duration * 1000).toISOString();
        const { lastInsertRowid } = db.prepare('INSERT INTO campaigns (account,title,ends_at,next_at,interval_seconds) VALUES (?,?,?,?,?)')
          .run(account,title,end,start,interval);
        leadIds.forEach((id, index) => enqueueFlow(id, account, steps, new Date(now + index * interval * 1000).toISOString(), { campaignId: lastInsertRowid }));
        return lastInsertRowid;
      });
    },
    cancelCampaign(account, id) {
      return db.prepare(`UPDATE scheduled_messages SET status='cancelled' WHERE campaign_id =
        (SELECT id FROM campaigns WHERE id=? AND account=?) AND status IN ('pending','waiting')`).run(id, account);
    },
    schedules: id => findSchedules.all(id).map(withAttachment),
    addSchedule(leadId,dueAt,body,audioId,account,metadata={}) {
      return transaction(()=>withAttachment(db.prepare(`
        INSERT INTO scheduled_messages (lead_id,due_at,body,audio_id,account,channel_id,sender_user_id) VALUES(?,?,?,?,?,?,?)
        RETURNING id,due_at,body,audio_id,status,channel_id,account
      `).get(leadId,dueAt,body,storeAttachment(audioId),account,metadata.channelId??null,metadata.userId??null)));
    },
    cancelSchedule(leadId, identity) {
      return transaction(() => {
        const id = typeof identity === 'string' ? db.prepare('SELECT schedule_id FROM recovered_manual_sends WHERE intent_id=?').get(identity)?.schedule_id : identity;
        if (!id) return { changes: 0 };
        const job = db.prepare('SELECT run_id, status FROM scheduled_messages WHERE id = ? AND lead_id = ?').get(id, leadId);
        if (job?.run_id && ['pending', 'waiting', 'blocked'].includes(job.status)) {
          return db.prepare("UPDATE scheduled_messages SET status = 'cancelled' WHERE run_id = ? AND status IN ('pending', 'waiting', 'blocked')").run(job.run_id);
        }
        const result = db.prepare("UPDATE scheduled_messages SET status = 'cancelled' WHERE id = ? AND lead_id = ? AND status IN ('pending', 'blocked')").run(id, leadId);
        if (result.changes) db.prepare('DELETE FROM auto_sessions WHERE job_id=?').run(id);
        return result;
      });
    },
    nextSchedule(now, account) {
      db.prepare(`UPDATE scheduled_messages SET status='cancelled' WHERE status IN ('pending','waiting')
        AND campaign_id IN (SELECT id FROM campaigns WHERE ends_at < ?)`).run(now);
      return nextSchedule.get(now, now, now, account);
    },
    claimSchedule: id => updateSchedule.run('sending', id, 'pending'),
    blockSchedule(id, reason) {
      return transaction(() => {
        const job = db.prepare("UPDATE scheduled_messages SET status = 'blocked', blocked_reason = ? WHERE id = ? AND status = 'pending' RETURNING run_id").get(reason, id);
        if (job?.run_id) db.prepare("UPDATE scheduled_messages SET status = 'blocked', blocked_reason = ? WHERE run_id = ? AND status = 'waiting'").run(reason, job.run_id);
        return Boolean(job);
      });
    },
    flagUncertain(id) {
      transaction(() => {
        updateSchedule.run('uncertain', id, 'sending');
        db.prepare('DELETE FROM auto_sessions WHERE job_id=?').run(id);
        db.prepare(`UPDATE scheduled_messages SET status='cancelled' WHERE status IN ('pending','waiting')
          AND campaign_id=(SELECT campaign_id FROM scheduled_messages WHERE id=?)`).run(id);
        db.prepare("UPDATE scheduled_messages SET status = 'blocked' WHERE status = 'waiting' AND run_id = (SELECT run_id FROM scheduled_messages WHERE id = ?)").run(id);
      });
    },
    recoverSchedules() {
      transaction(() => db.exec(`
        UPDATE scheduled_messages SET status = 'blocked' WHERE status = 'waiting' AND run_id IN
          (SELECT run_id FROM scheduled_messages WHERE status = 'sending');
        DELETE FROM auto_sessions WHERE job_id IN (SELECT id FROM scheduled_messages WHERE status='sending');
        UPDATE scheduled_messages SET status='cancelled' WHERE status IN ('pending','waiting','blocked')
          AND campaign_id IN (SELECT campaign_id FROM scheduled_messages WHERE status='sending' AND campaign_id IS NOT NULL);
        UPDATE scheduled_messages SET status = 'uncertain' WHERE status = 'sending';
        UPDATE scheduled_messages SET status = 'blocked', blocked_reason = 'actor_missing'
          WHERE status IN ('pending', 'waiting') AND ${manualSchedule} AND NULLIF(sender_user_id, '') IS NULL;
      `));
    },
    finishSchedule(job, externalId, now = Date.now(), actor) {
      transaction(() => {
        const row = db.prepare("SELECT lead_id FROM scheduled_messages WHERE id = ? AND status = 'sending'").get(job.id);
        if (!row) throw new Error('Agendamento sem reserva ativa.');
        recordOutbound(row.lead_id, externalId, job.body, false, job.audio_id, job.account, {
          channelId: job.channel_id, senderKind: actor ? 'human' : job.automation_kind === 'ai' ? 'ai' : 'automation',
          userId: actor?.id, userName: actor?.name || actor?.email
        });
        updateSchedule.run('sent', job.id, 'sending');
        if (job.campaign_id) {
          const { interval_seconds } = db.prepare('SELECT interval_seconds FROM campaigns WHERE id=?').get(job.campaign_id);
          db.prepare('UPDATE campaigns SET next_at=? WHERE id=?')
            .run(new Date(now + interval_seconds * 1000).toISOString(), job.campaign_id);
        }
        const session = readSession.get(row.lead_id);
        if (session?.job_id === job.id) {
          const graph = JSON.parse(session.graph);
          const node = graph.nodes.find(item => item.id === session.node);
          if (node.options.length) db.prepare('UPDATE auto_sessions SET job_id=NULL WHERE lead_id=?').run(row.lead_id);
          else enterNode(row.lead_id, session.account, graph, node.next);
        }
        if (job.run_id) {
          const next = db.prepare("SELECT id, delay_seconds FROM scheduled_messages WHERE run_id = ? AND step_no = ? AND status = 'waiting'")
            .get(job.run_id, job.step_no + 1);
          if (next) db.prepare("UPDATE scheduled_messages SET status = 'pending', due_at = ? WHERE id = ?")
            .run(new Date(now + next.delay_seconds * 1000).toISOString(), next.id);
        }
      });
    },
    recordOutbound: (leadId, reference, body, usedDraft, audioId, account, metadata) =>
      transaction(() => recordOutbound(leadId, reference, body, usedDraft, audioId, account, metadata)),
    restoreConfirmedOutbound(messageId, leadId, reference, body, account, metadata, media, schedule) {
      if (!Number.isSafeInteger(messageId) || messageId < 1) throw new TypeError('Informe o ID original da mensagem confirmada.');
      return transaction(() => {
        if (media) {
          db.prepare('INSERT INTO audio_clips(id,bytes) VALUES (?,?)').run(media.id, media.bytes);
          addDetails.run(media.id, media.kind, media.name, media.mime);
        }
        recordOutbound(leadId, reference, body, false, media?.id, account, metadata, messageId);
        if (schedule?.pending) restoreScheduleState(schedule, media?.id);
      });
    },
    restoreScheduleState: (schedule, attachment) => transaction(() => restoreScheduleState(schedule, attachment)),
    close: () => db.close()
  };
}
