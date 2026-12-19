import { DatabaseSync } from 'node:sqlite';
import { createCipheriv,randomBytes,randomUUID,createHash } from 'node:crypto';
import { mkdirSync,existsSync,readFileSync,writeFileSync,openSync,closeSync,chmodSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeCalendarConnector,safeCalendarConnector,callCalendarConnector,eventsToIcs,parseIcs } from '../calendar/connectors.js';
import { openLegacyOperationRecord } from './vault.js';

import { OperationsError, operationText as text, operationInstant as iso } from './validation.js';

export { OperationsError } from './validation.js';
const fail=(status,message,code)=>{throw new OperationsError(status,message,code);};
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
const digest=value=>createHash('sha256').update(value).digest('hex');
const cap=(actor,name)=>Array.isArray(actor?.permissions)&&actor.permissions.includes(name);
const zone=value=>{const result=text(value,100,'Fuso','America/Sao_Paulo');try{new Intl.DateTimeFormat('pt-BR',{timeZone:result}).format();}catch{fail(400,'Informe um fuso horário válido, como America/Sao_Paulo.');}return result;};
const email=value=>{const result=text(value,254,'E-mail').toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result))fail(400,'Informe um e-mail válido.');return result;};
const color=value=>/^#[a-f\d]{6}$/i.test(value||'')?value:'#2463f4';
function meetingUrl(value){const result=text(value,2048,'Link da reunião');if(!result)return '';let url;try{url=new URL(result);}catch{fail(400,'Informe um link HTTPS válido para a reunião.');}if(url.protocol!=='https:'||url.username||url.password)fail(400,'Use um link HTTPS sem credenciais no endereço.');return url.href;}
function actorId(actor){if(!actor?.id||typeof actor.id!=='string')fail(401,'Entre com um usuário identificado.');return actor.id;}

export function createOperations({directory,workspaceId='default',crm,team=()=>[],now=Date.now,onUpdate=()=>{},connectorTransport,extractKnowledge,nativeCalendarAdapter}={}) {
  if(typeof directory!=='string'||!directory)throw new TypeError('Operations directory is required.');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const filename=join(directory,'operations.sqlite'),db=new DatabaseSync(filename),keyFile=join(directory,'operations-vault.key');try{chmodSync(filename,0o600);}catch{}
  function initializeDatabase() {
    db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS op_tasks(id TEXT PRIMARY KEY,assignee_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,lead_id INTEGER,due_at TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,suggestion_key TEXT UNIQUE,payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS op_tasks_due ON op_tasks(status,due_at);
    CREATE TABLE IF NOT EXISTS op_alerts(id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES op_tasks(id) ON DELETE CASCADE,user_id TEXT NOT NULL,type TEXT NOT NULL,task_version INTEGER NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL,read_at TEXT,UNIQUE(task_id,task_version,type));
    CREATE TABLE IF NOT EXISTS op_calendars(id TEXT PRIMARY KEY,owner_user_id TEXT NOT NULL,shared INTEGER NOT NULL,provider TEXT NOT NULL,active INTEGER NOT NULL,encrypted TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS op_events(id TEXT PRIMARY KEY,calendar_id TEXT NOT NULL REFERENCES op_calendars(id),lead_id INTEGER,owner_user_id TEXT NOT NULL,start_at TEXT NOT NULL,end_at TEXT NOT NULL,status TEXT NOT NULL,external_id TEXT,request_id TEXT UNIQUE,payload TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(calendar_id,external_id));
    CREATE INDEX IF NOT EXISTS op_events_range ON op_events(calendar_id,start_at,end_at);
    CREATE TABLE IF NOT EXISTS op_transcripts(id TEXT PRIMARY KEY,event_id TEXT NOT NULL REFERENCES op_events(id),lead_id INTEGER,title TEXT NOT NULL,status TEXT NOT NULL,provider TEXT NOT NULL,created_by TEXT,session_key TEXT UNIQUE,created_at TEXT NOT NULL,completed_at TEXT);
    CREATE TABLE IF NOT EXISTS op_transcript_chunks(transcript_id TEXT NOT NULL REFERENCES op_transcripts(id) ON DELETE CASCADE,sequence INTEGER NOT NULL,text TEXT NOT NULL,provider TEXT NOT NULL,started_at TEXT,ended_at TEXT,PRIMARY KEY(transcript_id,sequence));
    CREATE TABLE IF NOT EXISTS op_meeting_receipts(event_key TEXT PRIMARY KEY,transcript_id TEXT,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS op_company(id INTEGER PRIMARY KEY CHECK(id=1),payload TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS op_company_files(id TEXT PRIMARY KEY,name TEXT NOT NULL,mime TEXT NOT NULL,kind TEXT NOT NULL,size INTEGER NOT NULL,bytes BLOB NOT NULL,extracted TEXT NOT NULL,hash TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS op_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    `);
  }
  let cachedKey,closed=false;
  const timestamp=()=>new Date(Number(now())).toISOString();
  const storageError=()=>new OperationsError(500,'Não foi possível abrir as configurações protegidas. Preserve a pasta de dados completa.','operations_storage');
  function key(create=false){
    if(cachedKey)return cachedKey;
    try{if(!existsSync(keyFile)){if(!create||db.prepare('SELECT count(*) AS count FROM op_calendars').get().count||db.prepare('SELECT count(*) AS count FROM op_meta').get().count)throw storageError();const fd=openSync(keyFile,'wx',0o600);try{writeFileSync(fd,randomBytes(32));}finally{closeSync(fd);}}
      const value=readFileSync(keyFile);if(value.length!==32)throw storageError();try{chmodSync(keyFile,0o600);}catch{}cachedKey=value;return value;
    }catch{throw storageError();}
  }
  function encrypt(value){const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(true),nonce);cipher.setAAD(Buffer.from('follow-leadz-operations:'+workspaceId));return Buffer.concat([nonce,cipher.update(JSON.stringify(value)),cipher.final(),cipher.getAuthTag()]).toString('base64');}
  function decrypt(value){try{return openLegacyOperationRecord(key(),workspaceId,value);}catch{throw storageError();}}
  function transaction(work){db.exec('BEGIN IMMEDIATE');try{const result=work();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}
  function leadFor(id){if(id===undefined||id===null||id==='')return null;if(!Number.isSafeInteger(id)||id<1)fail(400,'Escolha um lead válido.');const lead=crm?.get?.(id);if(!lead)fail(404,'Lead não encontrado nesta empresa.');return lead;}
  function member(id){if(typeof id!=='string'||!id)fail(400,'Escolha uma pessoa responsável.');const members=typeof team==='function'?team():team;const person=members.find(value=>value.id===id&&value.active!==false);if(!person)fail(400,'Escolha uma pessoa ativa desta empresa.');return person;}
  function taskDto(row){if(!row)return null;const data=JSON.parse(row.payload);return{...data,id:row.id,assigneeId:row.assignee_id,ownerUserId:row.owner_user_id,leadId:row.lead_id,dueAt:row.due_at,status:row.status,version:row.version,suggestionKey:row.suggestion_key,createdAt:row.created_at,updatedAt:row.updated_at,isOverdue:!['done','cancelled'].includes(row.status)&&Date.parse(row.due_at)<Number(now())};}
  function task(id){const row=db.prepare('SELECT * FROM op_tasks WHERE id=?').get(id);if(!row)fail(404,'Tarefa não encontrada.');return taskDto(row);}
  const canSeeTask=(actor,value)=>!actor||cap(actor,'tasks.view_team')||cap(actor,'tasks.manage')||value.assigneeId===actor.id||value.ownerUserId===actor.id;
  function tasks(query={},actor){let values=db.prepare('SELECT * FROM op_tasks ORDER BY due_at,created_at').all().map(taskDto).filter(value=>canSeeTask(actor,value));if(query.leadId!==undefined)values=values.filter(value=>value.leadId===Number(query.leadId));if(query.assigneeId)values=values.filter(value=>value.assigneeId===query.assigneeId);if(query.status&&query.status!=='all')values=values.filter(value=>query.status==='overdue'?value.isOverdue:value.status===query.status);if(query.search){const search=String(query.search).toLocaleLowerCase('pt-BR');values=values.filter(value=>(value.title+' '+value.description+' '+value.assigneeName).toLocaleLowerCase('pt-BR').includes(search));}return values.slice(0,1000);}
  function taskConfig(data,actor,previous={}){
    if(!plain(data))fail(400,'Preencha uma tarefa válida.');
    const title=text(data.title,200,'Título',previous.title||'');if(!title)fail(400,'Dê um título à tarefa.');
    const dueAt=data.dueAt===undefined?previous.dueAt:iso(data.dueAt,'Prazo');if(!dueAt)fail(400,'Defina o prazo da tarefa.');
    const assigneeId=data.assigneeId??previous.assigneeId??actorId(actor),person=member(assigneeId);
    if(assigneeId!==actor.id&&assigneeId!==previous.assigneeId&&!cap(actor,'tasks.manage'))fail(403,'Seu acesso permite criar tarefas apenas para você.','permission_denied');
    const priority=data.priority??previous.priority??'normal',status=data.status??previous.status??'open';
    if(!['low','normal','high','urgent'].includes(priority)||!['open','in_progress','done','cancelled'].includes(status))fail(400,'Selecione prioridade e status válidos.');
    const lead=data.leadId===undefined?leadFor(previous.leadId):leadFor(data.leadId);
    const alertMinutes=data.alertMinutes??previous.alertMinutes??15;if(!Number.isInteger(alertMinutes)||alertMinutes<0||alertMinutes>10080)fail(400,'O alerta deve ficar entre zero e 10080 minutos.');
    return{title,description:text(data.description,10000,'Descrição',previous.description||''),dueAt,assigneeId,assigneeName:person.name||person.email||'Pessoa da equipe',leadId:lead?.id??null,priority,status,alertMinutes,completedAt:status==='done'?(previous.completedAt||timestamp()):null};
  }
  function createTask(data,actor){const userId=actorId(actor),config=taskConfig(data,actor),id=randomUUID(),at=timestamp();let suggestionKey=data.suggestionKey?text(data.suggestionKey,300,'Sugestão'):null;if(suggestionKey){const existing=db.prepare('SELECT * FROM op_tasks WHERE suggestion_key=?').get(suggestionKey);if(existing)return taskDto(existing);}
    db.prepare('INSERT INTO op_tasks VALUES(?,?,?,?,?,?,1,?,?,?,?)').run(id,config.assigneeId,userId,config.leadId,config.dueAt,config.status,suggestionKey,JSON.stringify({...config,createdBy:userId}),at,at);onUpdate();return task(id);
  }
  function updateTask(id,data,actor){const previous=task(id),userId=actorId(actor);if(!canSeeTask(actor,previous)||!cap(actor,'tasks.manage')&&previous.ownerUserId!==userId&&previous.assigneeId!==userId)fail(403,'Esta tarefa não está liberada para edição.','permission_denied');
    if(!cap(actor,'tasks.manage')&&previous.ownerUserId!==userId&&Object.keys(data).some(key=>!['status'].includes(key)))fail(403,'O responsável pode atualizar o status; o criador ou gestor altera os demais dados.','permission_denied');
    const config=taskConfig(data,actor,previous);
    // A task assigned by management may still be completed by its assignee without changing the assignment.
    if(data.assigneeId===undefined){config.assigneeId=previous.assigneeId;config.assigneeName=previous.assigneeName;}
    db.prepare('UPDATE op_tasks SET assignee_id=?,lead_id=?,due_at=?,status=?,version=version+1,payload=?,updated_at=? WHERE id=?').run(config.assigneeId,config.leadId,config.dueAt,config.status,JSON.stringify({...config,createdBy:previous.createdBy}),timestamp(),id);onUpdate();return task(id);
  }
  function suggestionsForLead(leadId,actor){const lead=leadFor(Number(leadId));if(!lead)return[];const messages=crm?.messages?.(lead.id)||[],last=messages.at(-1),stageName=(crm?.pipeline?.(lead.pipeline_id)||[]).find(([id])=>id===lead.stage)?.[1]||lead.stage||'',suggestions=[];
    const add=(kind,title,description,hours,priority='normal',reason='')=>suggestions.push({key:`lead:${lead.id}:${kind}:${lead.stage}:${String(last?.created_at||lead.created_at||'').slice(0,10)}`,title,description,leadId:lead.id,dueAt:new Date(Number(now())+hours*3600000).toISOString(),priority,reason});
    if(lead.outcome==='won')add('onboarding','Iniciar o onboarding de '+lead.name,'Confirme os próximos passos e os responsáveis pela entrega.',24,'high','Negócio marcado como ganho.');
    else if(lead.outcome==='lost')add('loss-review','Revisar o motivo da perda','Registre o aprendizado e avalie uma futura retomada.',48,'normal','Negócio marcado como perdido.');
    else if(/proposta|proposal|orçamento/i.test(stageName))add('proposal-followup','Acompanhar a proposta de '+lead.name,'Confirme o recebimento da proposta e combine o próximo contato.',24,'high','Lead na etapa de proposta.');
    else add('qualification','Qualificar '+lead.name,'Entenda a necessidade, o perfil e o próximo passo deste contato.',24,'normal','Lead ainda em qualificação.');
    if(last?.direction==='in')add('reply','Responder '+lead.name,'Revise a última interação e dê continuidade ao atendimento.',1,'high','A última mensagem recebida ainda pede acompanhamento.');
    const meeting=db.prepare("SELECT * FROM op_events WHERE lead_id=? AND status<>'cancelled' AND start_at>? ORDER BY start_at LIMIT 1").get(lead.id,timestamp());if(meeting)add('meeting-prep','Preparar a reunião com '+lead.name,'Revise o histórico e confirme a pauta da reunião.',Math.max(.25,(Date.parse(meeting.start_at)-Number(now()))/3600000-1),'normal','Existe uma reunião futura com este lead.');
    return suggestions.filter(value=>!db.prepare("SELECT id FROM op_tasks WHERE suggestion_key=?").get(value.key));
  }
  function acceptSuggestion(leadId,suggestionKey,data={},actor){const suggestion=suggestionsForLead(leadId,actor).find(value=>value.key===suggestionKey);if(!suggestion){const existing=db.prepare('SELECT * FROM op_tasks WHERE suggestion_key=? AND lead_id=?').get(suggestionKey,Number(leadId));if(existing)return taskDto(existing);fail(409,'Esta sugestão mudou. Atualize as sugestões do lead.');}return createTask({...suggestion,...data,leadId:Number(leadId),suggestionKey:suggestion.key},actor);}
  function checkDue(){const at=timestamp();let count=0;for(const value of db.prepare("SELECT * FROM op_tasks WHERE status NOT IN ('done','cancelled') ORDER BY due_at").all().map(taskDto)){const delta=Date.parse(value.dueAt)-Number(now()),type=delta<0?'overdue':delta<=value.alertMinutes*60000?'due_soon':null;if(!type)continue;const id=randomUUID(),message=type==='overdue'?'Prazo vencido: '+value.title:'Prazo próximo: '+value.title;const result=db.prepare('INSERT OR IGNORE INTO op_alerts VALUES(?,?,?,?,?,?,?,NULL)').run(id,value.id,value.assigneeId,type,value.version,JSON.stringify({message,dueAt:value.dueAt}),at);count+=Number(result.changes);}if(count)onUpdate();return{created:count,checkedAt:at};}
  function notifications(actor){const userId=actorId(actor);return db.prepare('SELECT a.* FROM op_alerts a JOIN op_tasks t ON t.id=a.task_id WHERE a.user_id=? AND t.status NOT IN (\'done\',\'cancelled\') AND a.task_version=t.version ORDER BY a.created_at DESC LIMIT 100').all(userId).map(row=>({...JSON.parse(row.payload),id:row.id,taskId:row.task_id,userId:row.user_id,type:row.type,createdAt:row.created_at,readAt:row.read_at}));}
  function acknowledgeNotification(id,actor){const userId=actorId(actor),result=db.prepare('UPDATE op_alerts SET read_at=? WHERE id=? AND user_id=?').run(timestamp(),id,userId);if(!result.changes)fail(404,'Alerta não encontrado.');onUpdate();return{acknowledged:true};}

  function calendarRow(id) {
    if (typeof id !== 'string' || !id) fail(400, 'Informe a agenda desta operação.');
    const row = db.prepare('SELECT * FROM op_calendars WHERE id=?').get(id);
    if (!row) fail(404, 'Agenda não encontrada.');
    return row;
  }
  function calendarInternal(id){const row=calendarRow(id);return{...decrypt(row.encrypted),id:row.id,ownerUserId:row.owner_user_id,shared:Boolean(row.shared),provider:row.provider,active:Boolean(row.active),createdAt:row.created_at,updatedAt:row.updated_at};}
  function calendar(id){const value=calendarInternal(id);return{...value,connector:value.provider==='connector'?safeCalendarConnector(value.connector):null};}
  const canSeeCalendar=(actor,value)=>!actor||cap(actor,'calendar.view_team')||value.shared||value.ownerUserId===actor.id;
  function calendars(actor){return db.prepare('SELECT id FROM op_calendars ORDER BY created_at,id').all().map(row=>calendar(row.id)).filter(value=>canSeeCalendar(actor,value));}
  function calendarConfig(data,previous={}){if(!plain(data))fail(400,'Preencha uma agenda válida.');const name=text(data.name,100,'Nome',previous.name||'');if(!name)fail(400,'Dê um nome à agenda.');const provider=data.provider??previous.provider??'local';if(!['local','connector'].includes(provider)&&!(previous.native&&provider===previous.provider))fail(400,'Conecte Google ou Microsoft pela central de conexões.');if(previous.native&&provider!==previous.provider)fail(400,'A plataforma desta agenda só pode ser alterada reconectando o recurso.');for(const field of ['shared','active','syncEnabled'])if(data[field]!==undefined&&typeof data[field]!=='boolean')fail(400,'Confira a visibilidade e o estado da agenda.');return{...(previous.native?{native:true,oauthAccountId:previous.oauthAccountId,remoteCalendarId:previous.remoteCalendarId,writable:previous.writable,conferenceProvider:previous.conferenceProvider,email:previous.email}:{}),name,color:color(data.color??previous.color),timezone:zone(data.timezone??previous.timezone),provider,shared:data.shared??previous.shared??false,active:data.active??previous.active??true,syncEnabled:data.syncEnabled??previous.syncEnabled??true,connector:provider==='connector'?normalizeCalendarConnector(data.connector??{},previous.connector||{}):null,lastSyncAt:previous.lastSyncAt||null,lastError:previous.lastError||null};}
  function createCalendar(data,actor){const userId=actorId(actor),config=calendarConfig(data),ownerUserId=data.ownerUserId||userId;member(ownerUserId);if(ownerUserId!==userId&&!cap(actor,'calendar.view_team'))fail(403,'Seu acesso permite criar agendas apenas para você.','permission_denied');const id=randomUUID(),at=timestamp();db.prepare('INSERT INTO op_calendars VALUES(?,?,?,?,?,?,?,?)').run(id,ownerUserId,Number(config.shared),config.provider,Number(config.active),encrypt(config),at,at);onUpdate();return calendar(id);}
  function createNativeCalendar(data,actor){const userId=actorId(actor);if(!['google','microsoft'].includes(data?.provider)||typeof data.oauthAccountId!=='string'||typeof data.remoteCalendarId!=='string'||!data.remoteCalendarId||data.remoteCalendarId.length>2000)fail(400,'Escolha uma agenda da conta autorizada.');if(!nativeCalendarAdapter)fail(503,'A conexão nativa de agenda não está disponível.');member(userId);const config={native:true,provider:data.provider,oauthAccountId:data.oauthAccountId,remoteCalendarId:data.remoteCalendarId,writable:data.writable!==false,conferenceProvider:data.conferenceProvider||null,email:data.email||null,name:text(data.name,100,'Nome','Agenda conectada'),color:color(data.color),timezone:zone(data.timezone),shared:data.shared===true,active:true,syncEnabled:true,lastSyncAt:null,lastError:null};nativeCalendarAdapter({...config,ownerUserId:userId});for(const previous of calendars(actor)){if(previous.native&&previous.ownerUserId===userId&&previous.oauthAccountId===config.oauthAccountId&&previous.remoteCalendarId===config.remoteCalendarId){db.prepare('UPDATE op_calendars SET active=1,shared=?,encrypted=?,updated_at=? WHERE id=?').run(Number(config.shared),encrypt({...calendarInternal(previous.id),...config}),timestamp(),previous.id);onUpdate();return calendar(previous.id);}}const id=randomUUID(),at=timestamp();db.prepare('INSERT INTO op_calendars VALUES(?,?,?,?,?,?,?,?)').run(id,userId,Number(config.shared),config.provider,1,encrypt(config),at,at);onUpdate();return calendar(id);}
  async function externalCalendarCall(selected,operation,payload,options={}){if(selected.native){if(!nativeCalendarAdapter)fail(503,'A conexão nativa de agenda não está disponível.');try{return await nativeCalendarAdapter(selected).call(operation,payload,options.idempotencyKey);}catch(error){if(error.code==='oauth_operation_uncertain')error.code='calendar_uncertain';throw error;}}return callCalendarConnector(selected.connector,operation,payload,{transport:connectorTransport,...options});}
  function updateCalendar(id,data,actor){const previous=calendarInternal(id);if(previous.ownerUserId!==actorId(actor)&&!cap(actor,'calendar.view_team'))fail(403,'Esta agenda não está liberada para edição.','permission_denied');const config=calendarConfig(data,previous);db.prepare('UPDATE op_calendars SET shared=?,provider=?,active=?,encrypted=?,updated_at=? WHERE id=?').run(Number(config.shared),config.provider,Number(config.active),encrypt(config),timestamp(),id);onUpdate();return calendar(id);}
  function removeCalendar(id,actor){const previous=calendarInternal(id);if(previous.ownerUserId!==actorId(actor)&&!cap(actor,'calendar.view_team'))fail(403,'Esta agenda não está liberada para edição.','permission_denied');if(db.prepare("SELECT count(*) AS count FROM op_events WHERE calendar_id=? AND status<>'cancelled'").get(id).count)fail(409,'Cancele ou transfira os eventos antes de arquivar a agenda.');return updateCalendar(id,{active:false},actor);}
  function eventDto(row){if(!row)return null;const value=JSON.parse(row.payload);delete value._requestFingerprint;return{...value,id:row.id,calendarId:row.calendar_id,leadId:row.lead_id,ownerUserId:row.owner_user_id,start:row.start_at,end:row.end_at,status:row.status,externalId:row.external_id,createdAt:row.created_at,updatedAt:row.updated_at};}
  function event(id){const row=db.prepare('SELECT * FROM op_events WHERE id=?').get(id);if(!row)fail(404,'Reunião não encontrada.');return eventDto(row);}
  function events(query={},actor){const allowed=new Set(calendars(actor).map(value=>value.id));let values=db.prepare('SELECT * FROM op_events ORDER BY start_at,id').all().map(eventDto).filter(value=>allowed.has(value.calendarId));if(query.calendarId)values=values.filter(value=>value.calendarId===query.calendarId);if(query.leadId!==undefined)values=values.filter(value=>value.leadId===Number(query.leadId));if(query.from){const from=Date.parse(query.from);if(!Number.isFinite(from))fail(400,'Período de agenda inválido.');values=values.filter(value=>Date.parse(value.end)>from);}if(query.to){const to=Date.parse(query.to);if(!Number.isFinite(to))fail(400,'Período de agenda inválido.');values=values.filter(value=>Date.parse(value.start)<to);}if(query.status)values=values.filter(value=>value.status===query.status);return values.slice(0,1000);}
  function eventConfig(data,previous={}){if(!plain(data))fail(400,'Preencha uma reunião válida.');const calendarId=data.calendarId??previous.calendarId;if(typeof calendarId!=='string')fail(400,'Escolha uma agenda.');const selected=calendarInternal(calendarId);if(!selected.active)fail(409,'Esta agenda está arquivada.');const title=text(data.title,200,'Título',previous.title||'');if(!title)fail(400,'Dê um título à reunião.');const start=data.start===undefined?previous.start:iso(data.start,'Início'),end=data.end===undefined?previous.end:iso(data.end,'Fim');if(!start||!end||Date.parse(end)<=Date.parse(start)||Date.parse(end)-Date.parse(start)>31*86400000)fail(400,'Defina um início e fim válidos, com duração de até 31 dias.');const timezone=zone(data.timezone??previous.timezone??selected.timezone);const lead=data.leadId===undefined?leadFor(previous.leadId):leadFor(data.leadId);const status=data.status??previous.status??'scheduled';if(!['scheduled','tentative','cancelled'].includes(status))fail(400,'Status de reunião inválido.');const inputAttendees=data.attendees??previous.attendees??[];if(!Array.isArray(inputAttendees)||inputAttendees.length>50)fail(400,'Convide até 50 participantes.');const attendees=inputAttendees.map(value=>typeof value==='string'?{name:'',email:email(value)}:{name:text(value?.name,100,'Nome do participante'),email:email(value?.email)});for(const flag of ['recordingRequested','transcriptionRequested'])if(data[flag]!==undefined&&typeof data[flag]!=='boolean')fail(400,'Confira as opções de gravação e transcrição.');return{calendarId,title,description:text(data.description,10000,'Descrição',previous.description||''),start,end,timezone,leadId:lead?.id??null,attendees:[...new Map(attendees.map(value=>[value.email,value])).values()],meetingUrl:meetingUrl(data.meetingUrl??previous.meetingUrl??''),location:text(data.location,500,'Local',previous.location||''),status,recordingRequested:data.recordingRequested??previous.recordingRequested??false,transcriptionRequested:data.transcriptionRequested??previous.transcriptionRequested??true,syncStatus:previous.syncStatus||'local',syncError:previous.syncError||null,icsUid:previous.icsUid||null};}
  function requireCalendarActor(id,actor){const value=calendarInternal(id);if(!canSeeCalendar(actor,value))fail(404,'Agenda indisponível para este acesso.');return value;}
  function availability(calendarId,{start,end,excludeId}={}){calendarInternal(calendarId);start=iso(start,'Início');end=iso(end,'Fim');if(Date.parse(end)<=Date.parse(start))fail(400,'O fim deve ocorrer após o início.');const conflicts=db.prepare("SELECT * FROM op_events WHERE calendar_id=? AND status<>'cancelled' AND start_at<? AND end_at>? AND id<>?").all(calendarId,end,start,excludeId||'').map(eventDto);return{available:conflicts.length===0,conflicts};}
  function saveEvent(value){
    const existing=db.prepare('SELECT id,lead_id,payload FROM op_events WHERE id=?').get(value.id),payload={...value},leadId=value.leadId??null;
    if(existing&&payload._requestFingerprint===undefined){const previousFingerprint=JSON.parse(existing.payload)._requestFingerprint;if(previousFingerprint)payload._requestFingerprint=previousFingerprint;}
    for(const key of ['id','calendarId','leadId','ownerUserId','start','end','status','externalId','createdAt','updatedAt','requestId'])delete payload[key];
    if(existing){
      const persist=()=>{
        db.prepare('UPDATE op_events SET calendar_id=?,lead_id=?,start_at=?,end_at=?,status=?,external_id=?,payload=?,updated_at=? WHERE id=?').run(value.calendarId,leadId,value.start,value.end,value.status,value.externalId||null,JSON.stringify(payload),timestamp(),value.id);
        // Existing recordings belong to the meeting; relinking moves their archive without copying its contents.
        if(existing.lead_id!==leadId)db.prepare('UPDATE op_transcripts SET lead_id=? WHERE event_id=?').run(leadId,value.id);
      };
      if(existing.lead_id!==leadId)transaction(persist);else persist();
    }else db.prepare('INSERT INTO op_events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(value.id,value.calendarId,leadId,value.ownerUserId,value.start,value.end,value.status,value.externalId||null,value.requestId||null,JSON.stringify(payload),value.createdAt||timestamp(),timestamp());
    return event(value.id);
  }
  const eventLocks=new Set();
  async function synchronizeMutation(value, operation, calendarValue) {
    if (calendarValue.provider !== 'connector' && !calendarValue.native) return value;

    const lockKey = value.id + ':' + operation;
    if (eventLocks.has(lockKey)) fail(409, 'Esta operação de agenda está em andamento.');
    if (value.syncStatus === 'uncertain') {
      fail(409, 'Esta operação ficou sem confirmação. Confira a agenda antes de tentar novamente.', 'calendar_uncertain');
    }

    const pending = saveEvent({ ...value, syncStatus: 'pending', syncError: null });
    eventLocks.add(lockKey);
    let result;
    try {
      const eventFingerprint = JSON.stringify([value.start, value.end, value.title, value.status]);
      const idempotencyKey = 'flz-calendar-' + digest(workspaceId + ':' + lockKey + ':' + eventFingerprint);
      result = await externalCalendarCall(calendarValue, operation, {
        calendarId: calendarValue.id,
        event: pending,
        externalId: pending.externalId,
        transcriptionRequested: pending.transcriptionRequested,
        recordingRequested: pending.recordingRequested,
      }, { idempotencyKey });
      const returned = result.event || {};
      return saveEvent({
        ...pending,
        externalId: result.externalId || pending.externalId,
        syncStatus: 'synced',
        syncError: null,
        ...(returned.meetingUrl ? { meetingUrl: meetingUrl(returned.meetingUrl) } : {}),
      });
    } catch (error) {
      return saveEvent({
        ...pending,
        externalId: result?.externalId || pending.externalId,
        syncStatus: result || error.code === 'calendar_uncertain' ? 'uncertain' : 'failed',
        syncError: result
          ? 'A confirmação da agenda não foi registrada. Sincronize a agenda antes de tentar novamente.'
          : error.message || 'A agenda não confirmou a operação.',
      });
    } finally {
      eventLocks.delete(lockKey);
      onUpdate();
    }
  }
  async function createEvent(data,actor){const userId=actorId(actor);const fingerprint=digest(JSON.stringify(Object.fromEntries(['calendarId','title','description','leadId','start','end','timezone','attendees','meetingUrl','location','status','recordingRequested','transcriptionRequested'].filter(field=>Object.hasOwn(data||{},field)).map(field=>[field,data[field]]))));if(data?.requestId){const requestId=text(data.requestId,200,'Identificador da operação');const existing=db.prepare('SELECT * FROM op_events WHERE request_id=?').get(requestId);if(existing){const value=eventDto(existing);requireCalendarActor(value.calendarId,actor);const previousFingerprint=JSON.parse(existing.payload)._requestFingerprint;if(previousFingerprint&&previousFingerprint!==fingerprint)fail(409,'Este identificador já foi usado para outra configuração de reunião. Atualize a reunião existente ou inicie uma nova operação.','calendar_request_changed');return value;}}const config=eventConfig(data),selected=requireCalendarActor(config.calendarId,actor);if(!availability(config.calendarId,config).available)fail(409,'Este horário conflita com outro evento desta agenda.','calendar_conflict');const id=randomUUID();let value=saveEvent({...config,id,_requestFingerprint:fingerprint,ownerUserId:userId,requestId:data.requestId?text(data.requestId,200,'Identificador'):null,externalId:null,createdAt:timestamp()});value=await synchronizeMutation(value,'create',selected);onUpdate();return value;}
  async function updateEvent(id,data,actor){
    const previous=event(id);requireCalendarActor(previous.calendarId,actor);
    if(previous.ownerUserId!==actorId(actor)&&!cap(actor,'calendar.view_team'))fail(403,'Esta reunião não está liberada para edição.','permission_denied');
    if(data.calendarId&&data.calendarId!==previous.calendarId)fail(400,'Crie a reunião na agenda desejada; a transferência entre agendas não é automática.');
    const config=eventConfig(data,previous),remoteFields=['title','description','start','end','timezone','attendees','meetingUrl','location','status','recordingRequested','transcriptionRequested'];
    const externalChange=remoteFields.some(field=>JSON.stringify(config[field])!==JSON.stringify(previous[field]));
    if(externalChange&&['uncertain','pending'].includes(previous.syncStatus))fail(409,'Esta reunião tem uma operação sem confirmação. Sincronize e confira a agenda antes de editar.');
    const timingChanged=config.start!==previous.start||config.end!==previous.end||previous.status==='cancelled'&&config.status!=='cancelled';
    if(timingChanged&&config.status!=='cancelled'&&!availability(config.calendarId,{...config,excludeId:id}).available)fail(409,'Este horário conflita com outro evento desta agenda.','calendar_conflict');
    let value=saveEvent({...previous,...config});
    // Relating a meeting to a CRM lead changes its local archive, not the external calendar event.
    if(externalChange)value=await synchronizeMutation(value,config.status==='cancelled'?'cancel':value.externalId?'update':'create',calendarInternal(config.calendarId));
    onUpdate();return value;
  }
  async function cancelEvent(id,actor){return updateEvent(id,{status:'cancelled'},actor);}
  function matchEventLead(value,selected){const members=typeof team==='function'?team():team;const excluded=new Set([selected?.email,members.find(person=>person.id===selected?.ownerUserId)?.email].filter(Boolean).map(value=>String(value).toLowerCase()));const candidates=new Map();for(const attendee of value.attendees||[]){const address=typeof attendee==='string'?attendee:attendee.email;if(!address||excluded.has(String(address).toLowerCase()))continue;for(const lead of crm?.leadsByEmail?.(String(address).toLowerCase())||[])candidates.set(lead.id,lead);}return candidates.size===1?[...candidates.keys()][0]:null;}
  async function syncCalendar(id,actor,{from,to}={}){const selected=requireCalendarActor(id,actor);if(selected.provider!=='connector'&&!selected.native)return{calendar:calendar(id),events:events({calendarId:id},actor),synced:0};const range={calendarId:id,from:from||new Date(Number(now())-30*86400000).toISOString(),to:to||new Date(Number(now())+180*86400000).toISOString()};let synced=0;try{const result=await externalCalendarCall(selected,'list',range);if(selected.native&&result.complete===false)fail(409,'O período tem eventos demais para sincronizar completamente. Reduza o intervalo antes de consultar disponibilidade.','calendar_sync_incomplete');for(const raw of result.events){const suppliedExternal=raw.externalId??raw.id,externalId=text(typeof suppliedExternal==='number'?String(suppliedExternal):suppliedExternal,300,'Identificador do evento');if(!externalId)continue;const reference=raw.crmEventId||raw.clientReference||raw.localEventId,previousRow=db.prepare('SELECT * FROM op_events WHERE calendar_id=? AND external_id=?').get(id,externalId)||(typeof reference==='string'?db.prepare('SELECT * FROM op_events WHERE calendar_id=? AND id=?').get(id,reference):null),previous=previousRow?eventDto(previousRow):{};if(raw.status==='cancelled'&&(!raw.start||!raw.end)){if(previous.id){saveEvent({...previous,status:'cancelled',syncStatus:'synced',syncError:null});synced++;}continue;}const config=eventConfig({...raw,calendarId:id,leadId:previous.leadId??matchEventLead(raw,selected),start:raw.start,end:raw.end},previous);saveEvent({...previous,...config,id:previous.id||randomUUID(),ownerUserId:previous.ownerUserId||selected.ownerUserId,externalId,syncStatus:'synced',syncError:null,createdAt:previous.createdAt||timestamp()});synced++;}if(selected.native&&result.complete===true){const seen=new Set(result.events.map(value=>String(value.externalId??value.id)));for(const previousRow of db.prepare("SELECT * FROM op_events WHERE calendar_id=? AND external_id IS NOT NULL AND status<>'cancelled' AND start_at<? AND end_at>?").all(id,range.to,range.from)){if(!seen.has(previousRow.external_id))saveEvent({...eventDto(previousRow),status:'cancelled',syncStatus:'synced',syncError:null});}}const stored=calendarInternal(id);db.prepare('UPDATE op_calendars SET encrypted=?,updated_at=? WHERE id=?').run(encrypt({...stored,lastSyncAt:timestamp(),lastError:null}),timestamp(),id);onUpdate();return{calendar:calendar(id),events:events({calendarId:id,...range},actor),synced};}catch(error){const stored=calendarInternal(id);db.prepare('UPDATE op_calendars SET encrypted=?,updated_at=? WHERE id=?').run(encrypt({...stored,lastError:error.message}),timestamp(),id);throw error;}}
  function importIcs(calendarId,content,actor){
    const selected=requireCalendarActor(calendarId,actor);if(selected.provider!=='local')fail(409,'Importe o iCalendar em uma agenda local. Para agendas externas, use a sincronização do conector.');
    const parsed=parseIcs(content,{timezone:selected.timezone}),imported=[],errors=[...parsed.errors];
    for(const raw of parsed.events)try{
      const previousRow=raw.icsUid?db.prepare('SELECT * FROM op_events WHERE calendar_id=? AND external_id=?').get(calendarId,'ics:'+raw.icsUid):null,previous=previousRow?eventDto(previousRow):{};
      const config=eventConfig({...raw,calendarId,leadId:previous.leadId??matchEventLead(raw,selected)},previous);
      imported.push(saveEvent({...previous,...config,id:previous.id||randomUUID(),ownerUserId:previous.ownerUserId||actorId(actor),externalId:raw.icsUid?'ics:'+raw.icsUid:null,icsUid:raw.icsUid||null,syncStatus:'local',createdAt:previous.createdAt||timestamp()}));
    }catch(error){errors.push(error.status?error.message:'Não foi possível importar um dos eventos.');}
    onUpdate();return{events:imported,imported:imported.length,skipped:errors.length,errors};
  }
  function exportIcs(calendarId,query={},actor){const selected=requireCalendarActor(calendarId,actor);return eventsToIcs(events({...query,calendarId},actor),{name:selected.name,now});}

  function transcript(id){const row=db.prepare('SELECT * FROM op_transcripts WHERE id=?').get(id);if(!row)fail(404,'Transcrição não encontrada.');const chunks=db.prepare('SELECT sequence,text,provider,started_at AS startedAt,ended_at AS endedAt FROM op_transcript_chunks WHERE transcript_id=? ORDER BY sequence').all(id);const content=chunks.map(value=>value.text).join('\n\n');return{id:row.id,eventId:row.event_id,leadId:row.lead_id,title:row.title,status:row.status,provider:row.provider,createdBy:row.created_by,createdAt:row.created_at,completedAt:row.completed_at,text:content,characters:content.length,chunks};}
  function transcriptSession(id){return transcript(id);}
  function listTranscripts(query={}){let sql='SELECT id FROM op_transcripts WHERE 1=1',args=[];if(query.leadId!==undefined){sql+=' AND lead_id=?';args.push(Number(query.leadId));}if(query.eventId){sql+=' AND event_id=?';args.push(query.eventId);}sql+=' ORDER BY created_at DESC LIMIT 200';return db.prepare(sql).all(...args).map(row=>{const value=transcript(row.id);return{...value,text:value.text.slice(0,2000),preview:value.text.slice(0,400),truncated:value.text.length>2000,chunks:undefined};});}
  function beginTranscriptSession(eventId,actor,options={}){const value=event(eventId);if(actor){requireCalendarActor(value.calendarId,actor);actorId(actor);}if(value.status==='cancelled')fail(409,'Esta reunião está cancelada.');const requestId=options.requestId?text(options.requestId,200,'Identificador da sessão'):null,sessionKey=requestId?value.id+':'+requestId:null;if(sessionKey){const existing=db.prepare('SELECT id FROM op_transcripts WHERE session_key=?').get(sessionKey);if(existing)return transcript(existing.id);}const id=randomUUID();db.prepare('INSERT INTO op_transcripts VALUES(?,?,?,?,?,?,?,?,?,NULL)').run(id,value.id,value.leadId,text(options.title,200,'Título',value.title), 'recording',text(options.provider,100,'Provedor',''),actor?.id||null,sessionKey,timestamp());onUpdate();return transcript(id);}
  function addTranscriptChunk(sessionId,data){const previous=transcript(sessionId);if(!plain(data)||!Number.isInteger(data.sequence)||data.sequence<0||data.sequence>5000)fail(400,'Informe uma sequência válida para o trecho.');const content=text(data.text,50000,'Transcrição');if(!content)fail(400,'O trecho da transcrição está vazio.');const existing=db.prepare('SELECT * FROM op_transcript_chunks WHERE transcript_id=? AND sequence=?').get(sessionId,data.sequence);if(existing){if(existing.text!==content)fail(409,'Este trecho já foi recebido com conteúdo diferente.');return previous;}if(previous.status!=='recording')fail(409,'Esta sessão de transcrição já foi encerrada.');if(previous.characters+content.length>1000000)fail(413,'Esta transcrição atingiu o limite de um milhão de caracteres.');const startedAt=data.startedAt?iso(data.startedAt,'Início do trecho'):null,endedAt=data.endedAt?iso(data.endedAt,'Fim do trecho'):null;if(startedAt&&endedAt&&Date.parse(endedAt)<Date.parse(startedAt))fail(400,'O fim do trecho deve ocorrer após o início.');const provider=text(data.provider,100,'Provedor',previous.provider);db.prepare('INSERT INTO op_transcript_chunks VALUES(?,?,?,?,?,?)').run(sessionId,data.sequence,content,provider,startedAt,endedAt);if(provider)db.prepare('UPDATE op_transcripts SET provider=? WHERE id=?').run(provider,sessionId);onUpdate();return transcript(sessionId);}
  function finishTranscriptSession(sessionId,data={}){const previous=transcript(sessionId),status=data.status||'complete';if(!['complete','failed'].includes(status))fail(400,'Escolha um estado válido para a transcrição.');if(previous.status!=='recording'){if(previous.status===status)return previous;fail(409,'Esta sessão de transcrição já foi encerrada.');}db.prepare('UPDATE op_transcripts SET status=?,provider=?,completed_at=? WHERE id=?').run(status,text(data.provider,100,'Provedor',previous.provider),timestamp(),sessionId);onUpdate();return transcript(sessionId);}
  function receiveMeetingEvent(payload){if(!plain(payload))fail(400,'Evento de reunião inválido.');const eventId=payload.eventId||payload.meetingId;let value;if(typeof eventId==='string'){try{value=event(eventId);}catch{}}
    if(!value&&typeof payload.calendarId==='string'&&typeof payload.externalId==='string'){const row=db.prepare('SELECT * FROM op_events WHERE calendar_id=? AND external_id=?').get(payload.calendarId,payload.externalId);if(row)value=eventDto(row);}
    if(!value)fail(404,'A reunião precisa estar cadastrada nesta empresa antes de receber sua transcrição.','meeting_not_found');
    const source=plain(payload.transcript)?payload.transcript:payload,content=text(source.text,1000000,'Transcrição');if(!content)fail(400,'Envie o texto da transcrição.');const provider=text(source.provider||payload.provider,100,'Provedor','Conector de reunião');const receiptKey=text(payload.idempotencyKey||payload.eventKey||source.externalId,300,'Identificador do evento')||digest(value.id+':'+provider+':'+content);const scopedKey=value.id+':'+receiptKey;const existing=db.prepare('SELECT transcript_id FROM op_meeting_receipts WHERE event_key=?').get(scopedKey);if(existing)return{accepted:true,replayed:true,transcript:transcript(existing.transcript_id)};
    const result=transaction(()=>{const id=randomUUID(),at=timestamp();db.prepare('INSERT INTO op_transcripts VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,value.id,value.leadId,text(source.title,200,'Título',value.title),'complete',provider,null,'callback:'+scopedKey,at,at);db.prepare('INSERT INTO op_transcript_chunks VALUES(?,?,?,?,?,?)').run(id,0,content,provider,null,null);db.prepare('INSERT INTO op_meeting_receipts VALUES(?,?,?)').run(scopedKey,id,at);return transcript(id);});onUpdate();return{accepted:true,replayed:false,transcript:result};
  }
  function webhookToken(){const row=db.prepare("SELECT value FROM op_meta WHERE key='meeting_webhook'").get();if(row)return decrypt(row.value).token;const token=randomBytes(32).toString('base64url');db.prepare("INSERT INTO op_meta VALUES('meeting_webhook',?)").run(encrypt({token}));return token;}
  function rotateWebhookToken(){const token=randomBytes(32).toString('base64url');db.prepare("INSERT OR REPLACE INTO op_meta VALUES('meeting_webhook',?)").run(encrypt({token}));onUpdate();return token;}

  const companyFields={name:160,description:6000,website:2048,services:12000,billingModels:6000,prospectingGoals:10000,idealCustomer:10000,differentiators:8000,objections:8000,tone:4000,guidelines:10000};
  function getCompany(){const row=db.prepare('SELECT * FROM op_company WHERE id=1').get();const defaults={...Object.fromEntries(Object.keys(companyFields).map(key=>[key,''])),shareWithAgents:false,logoId:null};return{...defaults,...(row?JSON.parse(row.payload):{}),updatedAt:row?.updated_at||null};}
  function updateCompany(data,actor){if(!plain(data))fail(400,'Preencha informações válidas para a empresa.');const previous=getCompany(),value={};for(const[field,max]of Object.entries(companyFields)){if(Array.isArray(data[field])&&data[field].some(item=>typeof item!=='string'))fail(400,'Use listas de texto nas informações da empresa.');const input=Array.isArray(data[field])?data[field].join('\n'):data[field];value[field]=text(input,max,'Informações da empresa',previous[field]);}if(value.website){let website;try{website=new URL(value.website);}catch{fail(400,'Informe um endereço HTTPS válido para a empresa.');}if(website.protocol!=='https:'||website.username||website.password)fail(400,'O site da empresa precisa usar HTTPS.');value.website=website.href;}if(data.shareWithAgents!==undefined&&typeof data.shareWithAgents!=='boolean')fail(400,'Confira a opção de compartilhar a inteligência com os agentes.');value.shareWithAgents=data.shareWithAgents??previous.shareWithAgents;value.logoId=data.logoId===undefined?previous.logoId:data.logoId;if(value.logoId){const file=companyFile(value.logoId);if(file.kind!=='logo')fail(400,'Escolha uma imagem de logo.');}if(Object.values(value).filter(item=>typeof item==='string').join('').length>64000)fail(400,'Use até 64 mil caracteres nas informações da empresa.');db.prepare('INSERT INTO op_company VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at').run(JSON.stringify({...value,updatedBy:actor?.id||null}),timestamp());onUpdate();return getCompany();}
  function fileDto(row){return{id:row.id,name:row.name,mime:row.mime,kind:row.kind,size:row.size,characters:row.extracted.length,createdAt:row.created_at};}
  function companyFiles(){return db.prepare('SELECT id,name,mime,kind,size,extracted,created_at FROM op_company_files ORDER BY created_at DESC').all().map(fileDto);}
  function companyFile(id){const row=db.prepare('SELECT * FROM op_company_files WHERE id=?').get(id);if(!row)fail(404,'Arquivo da empresa não encontrado.');return{...fileDto(row),bytes:Buffer.from(row.bytes),extracted:row.extracted};}
  async function addCompanyFile(upload,actor){if(!plain(upload))fail(400,'Envie um arquivo válido.');const name=text(upload.name,240,'Nome do arquivo').replace(/[\x00-\x1f\x7f/\\]/g,'_');if(!name)fail(400,'Informe o nome do arquivo.');if(typeof upload.data!=='string'||upload.data.length>4*Math.ceil(8*1024*1024/3)||upload.data.length%4||!/^[A-Za-z0-9+/]+={0,2}$/.test(upload.data))fail(400,'Envie um arquivo de até 8 MB.');const bytes=Buffer.from(upload.data,'base64');if(!bytes.length||bytes.length>8*1024*1024)fail(400,'Envie um arquivo de até 8 MB.');const kind=upload.kind==='logo'?'logo':'document',hash=digest(bytes),existing=db.prepare('SELECT * FROM op_company_files WHERE hash=? AND kind=?').get(hash,kind);if(existing){if(kind==='logo')updateCompany({logoId:existing.id},actor);return fileDto(existing);}if(companyFiles().length>=20)fail(400,'Use até 20 arquivos na inteligência da empresa.');let mime=text(upload.mime,150,'Tipo de arquivo','application/octet-stream'),extracted='';if(kind==='logo'){
      if(bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))mime='image/png';else if(bytes.subarray(0,3).equals(Buffer.from([255,216,255])))mime='image/jpeg';else if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')mime='image/webp';else fail(422,'Use PNG, JPG ou WebP para o logo.');
    }else if(extractKnowledge){const result=await extractKnowledge({...upload,name,data:upload.data});mime=result.mime||mime;extracted=String(result.extracted||'').slice(0,200000);}else{
      if(!/\.(txt|md|csv|json)$/i.test(name))fail(422,'A extração de documentos não está disponível. Use TXT, MD, CSV ou JSON.');extracted=bytes.toString('utf8').replace(/\x00/g,'').slice(0,200000);mime='text/plain';
    }
    if(companyFiles().length>=20)fail(400,'Use até 20 arquivos na inteligência da empresa.');const id=randomUUID();db.prepare('INSERT INTO op_company_files VALUES(?,?,?,?,?,?,?,?,?)').run(id,name,mime,kind,bytes.length,bytes,extracted,hash,timestamp());if(kind==='logo')updateCompany({logoId:id},actor);onUpdate();return fileDto(db.prepare('SELECT * FROM op_company_files WHERE id=?').get(id));}
  function removeCompanyFile(id,actor){const value=companyFile(id);db.prepare('DELETE FROM op_company_files WHERE id=?').run(id);if(getCompany().logoId===id)updateCompany({logoId:null},actor);onUpdate();return{deleted:true,id:value.id};}
  function companyContext(){
    const value=getCompany();if(!value.shareWithAgents)return'';
    const fields=[
      ['name','Empresa',160],['website','Site',300],['guidelines','Orientações aprovadas',3400],['tone','Tom de comunicação',1000],
      ['billingModels','Formas de faturamento',1400],['prospectingGoals','Objetivos de prospecção',1400],['idealCustomer','Perfil ideal de cliente',1400],
      ['services','Serviços e produtos',1800],['differentiators','Diferenciais',800],['objections','Objeções e respostas',800],['description','Sobre a empresa',600]
    ];
    const excerpt=(content,limit)=>content.length<=limit?content:content.slice(0,Math.max(0,limit-4))+' […]';
    // Fixed per-category allowances leave room for every filled category; one long services list cannot hide approved rules.
    const sections=fields.filter(([field])=>value[field]).map(([field,label,limit])=>label+': '+excerpt(value[field],limit));
    const profile=sections.length?'Dados da empresa (resumo de referência):\n'+sections.join('\n\n'):'';
    const files=db.prepare("SELECT name,extracted FROM op_company_files WHERE kind='document' AND extracted<>'' ORDER BY created_at,id").all();
    const headers=files.map(file=>'Documento '+excerpt(file.name,64)+':\n');
    const documentBudget=Math.min(4000,Math.max(0,18000-profile.length-(profile?2:0)));
    const contentBudget=Math.max(0,documentBudget-headers.join('').length-Math.max(0,files.length-1)*2);
    const documents=files.map((file,index)=>headers[index]+excerpt(file.extracted,Math.floor(contentBudget/files.length)));
    return[profile,...documents].filter(Boolean).join('\n\n');
  }
  const calendarSyncs=new Set(),nextSync=new Map();
  async function syncAllDue(){if(closed)return{synced:0};let synced=0;for(const selected of calendars().filter(value=>value.active&&(value.provider==='connector'||value.native)&&value.syncEnabled!==false)){if(calendarSyncs.has(selected.id)||Number(now())<(nextSync.get(selected.id)||0))continue;calendarSyncs.add(selected.id);nextSync.set(selected.id,Number(now())+60000);try{await syncCalendar(selected.id,{id:selected.ownerUserId,permissions:['calendar.view_team']});synced++;}catch{}finally{calendarSyncs.delete(selected.id);}}return{synced};}
  try {
    initializeDatabase();
    webhookToken();
  } catch (error) {
    try { db.close(); } catch { /* Preserve the initialization error. */ }
    throw error;
  }
  return{tasks,task,createTask,updateTask,suggestionsForLead,acceptSuggestion,checkDue,notifications,acknowledgeNotification,calendars,calendar,createCalendar,createNativeCalendar,updateCalendar,removeCalendar,events,event,createEvent,updateEvent,cancelEvent,syncCalendar,syncAllDue,availability,importIcs,exportIcs,beginTranscriptSession,transcriptSession,addTranscriptChunk,finishTranscriptSession,listTranscripts,transcript,receiveMeetingEvent,webhookToken,rotateWebhookToken,getCompany,updateCompany,companyContext,companyFiles,companyFile,addCompanyFile,removeCompanyFile,close(){if(!closed){closed=true;db.close();}}};
}
