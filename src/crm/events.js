// Datas válidas, eventos do lead e sessões de atendimento.
export function createEvents({ db, get }) {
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

  return { validTime, closeHandling, openHandling, addEvent };
}
