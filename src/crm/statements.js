// Instruções SQL preparadas do CRM (contatos, mensagens, agenda, automação e leitura do quadro).
export function createStatements({ db }) {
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

  return { getQuick, findSchedules, manualSchedule, nextSchedule, readConfig, readSession, stopSession, optedOut, priorIncoming, enqueue, updateSchedule, attachAudio, moveSchedules, get, labelsFor, byAddress, byAlias, addAlias, addLead, updateIdentity, addLabel, removeLabel, insert, insertConfirmed, mergeMessages, mergeLabels, moveAliases, removeMessages, removeLead, setWorkflow, setHandoff, setStage, clearDraft, boardRows, newest, older };
}
