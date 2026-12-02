import { initialPipeline } from '../pipelines/routing.js';

// Cria e atualiza o esquema SQLite do CRM de forma idempotente; cada chamada leva um banco antigo à versão atual.
export function migrateSchema(db) {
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
  const scheduleColumns = new Set(db.prepare('PRAGMA table_info(scheduled_messages)').all().map(row => row.name));
  for (const [name, type] of [['run_id', 'TEXT'], ['step_no', 'INTEGER'], ['delay_seconds', 'INTEGER'], ['campaign_id', 'INTEGER REFERENCES campaigns(id)'], ['automation_kind', 'TEXT'], ['channel_id', 'TEXT'], ['sender_user_id', 'TEXT'], ['blocked_reason', 'TEXT']]) {
    if (!scheduleColumns.has(name)) db.exec(`ALTER TABLE scheduled_messages ADD COLUMN ${name} ${type}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS scheduled_flow ON scheduled_messages (run_id, step_no)');
}
