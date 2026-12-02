import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../../src/crm.js';
import { createCalendarEffectDispatch } from '../../src/db/calendar/effect-dispatch.js';
import { createCalendarEffectOutbox } from '../../src/db/calendar/effect-outbox.js';
import { createEmailImapInbound } from '../../src/db/email/imap-inbound.js';
import { createEmailImapHistory } from '../../src/db/email/imap-history.js';
import { createEmailOutbound } from '../../src/db/email/outbound.js';
import { validationImapAccountId } from '../../src/db/email/imap-validation-profile.js';
import { createOperationCalendarEvents } from '../../src/db/operations/calendar-events.js';
import { createOperationCalendarRecords } from '../../src/db/operations/calendar-records.js';
import { createOperationWorkflowDrafts } from '../../src/db/operations/workflow-drafts.js';
import { createDemoAuthIdentity } from '../../src/db/demo/auth-identity.js';
import { openDemoPostgresWriter } from '../../src/db/demo/postgres-writer.js';
import { vpsValidationIdentity } from '../../src/db/core/validation-provision.js';
import { createWorkflowHttpDispatch } from '../../src/db/workflow/http-dispatch.js';
import { createWorkflowHttpOutbox } from '../../src/db/workflow/http-outbox.js';
import { importLegacyAiActions } from '../../src/db/ai/action-archive.js';
import { importLegacyAiActionRuns, withArchivedAiActionRun } from '../../src/db/ai/action-run-archive.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createInboxContactAuthority } from '../../src/db/inbox/contact-authority.js';
import { createInboxContactDisplay } from '../../src/db/inbox/contact-display.js';
import { createInboxContactAddresses, nativeDemoContactSource } from '../../src/db/inbox/contact-addresses.js';
import { createPipelineCatalogRepository } from '../../src/db/pipelines/catalog.js';
import { createLeadPipelineLinkRepository } from '../../src/db/pipelines/lead-links.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore, createMessageAttachmentRepository } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { importLegacyWhatsAppChannels } from '../../src/db/whatsapp/channels.js';
import { importLegacyWorkflowDefinitions } from '../../src/db/workflow/definitions.js';
import { importLegacyWorkflowEvents } from '../../src/db/workflow/events.js';
import { importLegacyWorkflowRuns } from '../../src/db/workflow/runs.js';
import { keyFile as actionKeyFile, marker as actionMarker, runId as actionRunId, seed as seedActionHistory } from '../fixtures/legacy-ai-action-history-fixture.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { channelsFile, inboxFile, legacyWorkflowFixture } from '../fixtures/legacy-workflow-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'CUTOVER_REHEARSAL_PRIVATE';
const nativeMarker = 'CUTOVER_REHEARSAL_NATIVE_PRIVATE';

const effectsMarker='CUTOVER_REHEARSAL_EFFECT_TEST';
const runNode=promisify(execFile);
const suppressionIndex='MIG59_AUTOMACAO_PRIVADA-closed';
function recoveryCommand(directory,...argumentsForServer) {
  return runNode(process.execPath,['src/server.js',...argumentsForServer],{
    timeout:30_000,
    env:{...process.env,DATA_DIR:directory,CRM_BIND_ADDRESS:'127.0.0.1',CRM_DEMO_POSTGRES:'1',
      CRM_REQUIRE_POSTGRES:'1',WHATSAPP_ENABLED:'0',CRM_OWNER_EMAIL:ownerEmail}
  });
}
const ownerEmail='cutover-owner@example.test';
const writerLock="SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))";

function publicationWriter(pool) {
  return {async connect(){
    const client=await pool.connect();
    return {release:discard=>client.release(discard),async query(sql,args){
      const result=await client.query(sql,args);
      if(sql==='BEGIN')await client.query(writerLock);
      return result;
    }};
  }};
}

function publicationRehearsal(live,restored,keyProvider,workspaces,contactId) {
  const suppressionContactId=String(contactId);
  const calendarQueue=createCalendarEffectOutbox(keyProvider);
  const calendar=createOperationCalendarRecords(keyProvider);
  const events=createOperationCalendarEvents(keyProvider,calendarQueue);
  const workflowQueue=createWorkflowHttpOutbox(keyProvider);
  const workflows=createOperationWorkflowDrafts(keyProvider,workflowQueue);
  const ids=new Map();
  const source=publicationWriter(live.pool),copied=publicationWriter(restored.pool);
  const reception=createEmailImapInbound({pool:source,keyProvider});
  const mailbox=createEmailImapHistory(keyProvider,reception);
  const ports={pool:source,keyProvider};
  const authority=createInboxContactAuthority(ports);
  const display=createInboxContactDisplay(ports);
  const calendarWorker=pool=>createCalendarEffectDispatch({pool,keyProvider,outbox:calendarQueue});
  const workflowWorker=pool=>createWorkflowHttpDispatch({pool,outbox:workflowQueue});
  const seen=new Map(workspaces.map(workspaceId=>[workspaceId,{calendar:0,workflow:0,email:0}]));
  const effect=(workspaceId,name)=>{seen.get(workspaceId)[name]++;};
  const mainId=workspaces[0];
  const smtp=async(command,beforeSmtp)=>{
    if(!await beforeSmtp())return null;
    effect(command.workspaceId,'email');
    return command.workspaceId===mainId ? {accepted:true,messageId:command.messageId} : null;
  };
  const outbound=pool=>createEmailOutbound({pool,keyProvider,relay:smtp});
  const member={id:'owner',permissions:['calendar.manage','calendar.view','automations.manage','integrations.manage']};
  const destination={connectionId:randomUUID(),registrationRevision:randomUUID(),resourceId:'cutover-controlled-calendar'};
  const workflowTarget={connectionId:randomUUID(),registrationRevision:randomUUID(),signal:'qualification.validation'};
  const selectPublication=()=>workflowTarget;
  const graph={start:'publish',nodes:[{id:'publish',type:'http',method:'POST',headers:{},
    url:'https://workflow-validation.example.org/event',body:'{"signal":"qualification.validation"}'}]};
  const fromAddress='cutover-sender@example.test',to='cutover-recipient@example.test',mailboxRevision='a'.repeat(64);
  const scope=(pool,id,operation)=>withWorkspaceTransaction(pool,id,operation);
  const rights=(tx,workspaceId)=>({lockCalendars:()=>{},lockLeads:()=>{},canReadLead:()=>true,
    canEditEvent:record=>record.writable,readCalendar:id=>calendar.readInTransaction(tx,workspaceId,member,id),
    selectPublication:()=>destination});
  const authorizeCalendar=async(tx,workspaceId,proof)=>{
    const event=await events.readPublicationForDispatch(tx,workspaceId,proof,rights(tx,workspaceId));
    return event && {event,destination};
  };
  const authorizeWorkflow=(workspaceId)=>(tx,intent)=>workflows.selectCurrentHttpTarget(tx,workspaceId,intent,member,selectPublication)
    .then(current=>Boolean(current));
  const authorizeMail=async(tx,pending)=>Boolean(pending.accountId===validationImapAccountId &&
    pending.fromAddress===fromAddress && pending.mailboxRevision===mailboxRevision);
  return {
    async prepare(){
      const createdAt=Date.now();
      const snapshot=vpsValidationIdentity(ownerEmail,{createdAt,password:randomBytes(32).toString('base64url'),
        salt:randomBytes(16).toString('hex')});
      snapshot.workspaces.push({id:workspaces[1],name:'Segunda empresa do ensaio',createdAt});
      snapshot.memberships.push({...snapshot.memberships[0],workspaceId:workspaces[1],protectedOwner:false});
      snapshot.workspaces.sort((a,b)=>a.id.localeCompare(b.id,'en'));
      await createDemoAuthIdentity({pool:live.pool,writePool:live.pool,keyProvider,ownerEmail})
        .importSnapshot(snapshot,null,{beforeFirstWrite:tx=>tx.query(writerLock)});
      for(const workspaceId of workspaces){
        const state={events:[],email:[]};
        ids.set(workspaceId,state);
        await scope(source,workspaceId,async tx=>{
          await authority.registerInTransaction(tx,workspaceId,contactId,{assignedUserId:member.id,assignedUserName:'Owner',suppressed:false});
          await display.importInTransaction(tx,workspaceId,contactId,{handoff:false,labels:[],draft:null,
            created_at:new Date().toISOString(),created_source:"legacy:cutover"});
          const schedule=await calendar.mutateInTransaction(tx,workspaceId,member,{commandId:randomUUID(),
            input:{name:effectsMarker+'-AGENDA'}},()=>member);
          const workflow=await workflows.mutateInTransaction(tx,workspaceId,member,{commandId:randomUUID(),
            input:{name:effectsMarker+'-WORKFLOW',trigger:{type:'manual'},graph}});
          state.workflow=workflow;
          for(const day of [10,11]){
            const {event}=await events.mutateInTransaction(tx,workspaceId,member,{commandId:randomUUID(),input:{calendarId:schedule.id,title:effectsMarker,
              start:`2031-04-${day}T12:00:00.000Z`,end:`2031-04-${day}T13:00:00.000Z`}},rights(tx,workspaceId));
            state.events.push(event.id);
            await workflows.runLocalInTransaction(tx,workspaceId,member,
              {id:workflow.id,version:workflow.version,leadId:Number(contactId),commandId:randomUUID()},
              {lead:{id:contactId,channel:'demo'},selectPublication,reauthorizePublication:()=>member});
          }
        });
        const raw=Buffer.from(['From: cutover-recipient@example.test','To: cutover-sender@example.test',
          'Message-ID: <cutover-reception@example.test>','Subject: '+effectsMarker,'','Test message in the cutover copy',''].join('\r\n'));
        const received=await reception.commitBatch(workspaceId,validationImapAccountId,null,{
          uidValidity:41,throughUid:1,messages:[{uid:1,internalDate:new Date(),source:raw}]
        },{
          authorize:tx=>mailbox.bindMailbox(tx,workspaceId,{id:validationImapAccountId,ownerUserId:member.id,
            email:fromAddress,name:effectsMarker+'-EMAIL',shared:false,syntheticInbound:true}),
          project:(tx,generation,message)=>mailbox.project(tx,workspaceId,validationImapAccountId,generation,message)
        });
        assert.deepEqual(received,{status:'committed',imported:1});
        for(let i=0;i<2;i++){
          const {message}=await outbound(source).enqueue(workspaceId,{accountId:validationImapAccountId,leadId:Number(contactId),
            commandId:randomUUID(),to,subject:effectsMarker,text:effectsMarker},()=>({actorId:'owner',fromAddress,mailboxRevision}));
          state.email.push(message.id);
        }
        const expected=workspaceId===mainId?'confirmed':'uncertain';
        const results=await Promise.all([
          calendarWorker(source).dispatch(workspaceId,authorizeCalendar,async(request,allow)=>{
            if(!await allow())return null;
            effect(workspaceId,'calendar');
            const {id,eventId,revision,attemptId,target}=request;
            return workspaceId===mainId ? {accepted:true,publicationId:id,eventId,revision,attemptId,workspaceId,
              ...target,providerReference:'cutover-confirmed-calendar'} : null;
          }),
          workflowWorker(source)(workspaceId,authorizeWorkflow(workspaceId),async(request,allow)=>{
            if(!await allow())return null;
            effect(workspaceId,'workflow');
            return workspaceId===mainId ? {...request,accepted:true,reference:'cutover-confirmed-workflow'} : null;
          }),
          outbound(source).dispatch(workspaceId,authorizeMail)
        ]);
        assert.deepEqual(results.map(result=>result?.state??result),[expected,expected,true]);
      }
    },
    async openWriter(directory,objectDirectory,secret,keyId,proofFile){
      await mkdir(directory,{mode:0o700});
      await writeFile(join(directory,'postgres-demo-writer.json'),JSON.stringify({
        host:'postgres-fixture',port:5432,database:'crm_cutover_restore_fixture',password,
        secret:secret.toString('base64url'),keyId,objectDirectory
      }),{mode:0o600,flag:'wx'});
      const proof=JSON.parse(await readFile(proofFile,'utf8'));
      const wrongWorkspace=join(directory,'wrong-workspace-proof.json');
      await writeFile(wrongWorkspace,JSON.stringify({...proof,workspaceId:workspaces[1]}),{mode:0o600,flag:'wx'});
      await assert.rejects(recoveryCommand(directory,'--prepare-restored-auth','--restore-suppression-file='+wrongWorkspace));
      await assert.rejects(recoveryCommand(directory,'--prepare-restored-auth','--restore-suppression-file',proofFile));
      const prepare=async()=>JSON.parse((await recoveryCommand(directory,
        '--prepare-restored-auth','--restore-suppression-file='+proofFile)).stdout);
      const prepared=await prepare();
      assert.equal(prepared.suppressionApplied,true);
      assert.equal((await prepare()).suppressionApplied,false);
      const runtime=await openDemoPostgresWriter({directory,setting:'1',bindAddress:'127.0.0.1',whatsappEnabled:false,ownerEmail});
      try{
        assert.equal(await runtime.readiness(),true);
        assert.equal(prepared.authenticationPrepared,true);
        assert.equal(prepared.calendarPublicationsPaused,2);
        assert.equal(prepared.workflowEffectsPaused,2);
        assert.equal(prepared.outboundHeld,2);
        assert.equal(prepared.imap.verifiedGenerations,2);
        assert.equal(prepared.imap.verifiedMessages,2);
        const auth=await runtime.openAuth();
        assert.deepEqual(auth.allWorkspaces().map(workspace=>workspace.id).sort(),[...workspaces].sort());
        for(const workspaceId of workspaces){
          const data=runtime.attach({workspaceId,auth});
          const actor=tx=>auth.workspaceUser(workspaceId,member.id,tx);
          const candidate=await data.loadLead(Number(suppressionContactId),{commercial:false});
          assert.equal(candidate.optedOut,workspaceId===mainId);
          if(workspaceId===mainId) {
            await assert.rejects(data.durableManualSend({
              commandId:randomUUID(),actorId:member.id,leadId:suppressionContactId,channelId:'demo',body:'envio que deve ser bloqueado',
              resolveDelivery:()=>({account:'demo',channelId:'demo'}),assertCurrent:()=>{}
            }),{code:'SEND_NOT_AUTHORIZED'});
          }
          const projection=await data.crm.page(Number(suppressionContactId));
          assert.ok(!projection.messages.some(({external_id,body})=>external_id==='oposicao-posterior' || body==='envio que deve ser bloqueado'));
          const {events,workflow,email}=ids.get(workspaceId);
          const states=[];
          for(const id of events){
            const [item]=await data.readCalendarArchive({id},actor);
            states.push(item.publication.state);
          }
          assert.deepEqual(states.sort(),[workspaceId===mainId?'confirmed':'uncertain','paused'].sort());
          const effect=await data.readLocalWorkflowRun({id:workflow.id,version:workflow.version,leadId:Number(contactId),publication:true},actor);
          assert.equal(effect.publicationState,'paused');
          const incoming=await data.readArchivedEmail({accountId:validationImapAccountId,direction:'in'},actor);
          assert.equal(incoming.messages[0].subject,effectsMarker);
          const mailStates=[];
          for(const id of email){
            const {message}=await data.readArchivedEmail({accountId:validationImapAccountId,id},actor);
            mailStates.push(message.status);
          }
          assert.deepEqual(mailStates.sort(),[workspaceId===mainId?'accepted':'uncertain','paused'].sort());
          const added = await data.mutateCalendar({commandId:randomUUID(),input:{name:'Agenda do corte'}},actor);
          assert.equal((await data.readCalendarCatalog(added.id,actor))[0].name,'Agenda do corte');
        }
      } finally { await runtime.close(); }
    },
    async verifyRestored(){
      for(const workspaceId of workspaces){
        const terminal=workspaceId===mainId?'confirmed':'uncertain';
        const smtpTerminal=workspaceId===mainId?'accepted':'uncertain';
        await scope(copied,workspaceId,async tx=>{
          await events.verifyRestoredRevisions(tx,workspaceId);
          assert.equal(await calendarWorker(copied).reconcile(tx,workspaceId,true),0);
          assert.equal(await calendarQueue.pauseRestored(tx,workspaceId,events.verifyPublicationRevision),0);
          await workflows.verifyRestoredRuns(tx,workspaceId);
          assert.deepEqual(await workflowQueue.reconcile(tx,workspaceId,{restored:true}),{paused:0,uncertain:0});
          assert.equal(await outbound(copied).prepareRestore(tx,workspaceId,mailbox.readMailbox),0);
          const {rows:[outcomes]}=await tx.query(`SELECT
            (SELECT array_agg(state ORDER BY state) FROM crm.calendar_effect_outbox) AS "calendarQueue",
            (SELECT state FROM crm.calendar_effect_attempts) AS calendar,
            (SELECT array_agg(state ORDER BY state) FROM crm.workflow_http_outbox) AS workflow,
            (SELECT array_agg(state ORDER BY state) FROM crm.email_outbound_attempts) AS email`);
          assert.deepEqual(outcomes,{calendarQueue:['paused','queued'],calendar:terminal,
            workflow:[terminal,'paused'].sort(),email:[smtpTerminal,'paused'].sort()});
        });
        const shouldStayPaused=()=>assert.fail('A cópia restaurada repetiu um efeito.');
        assert.equal(await calendarWorker(copied).dispatch(workspaceId,authorizeCalendar,shouldStayPaused),null);
        assert.equal(await workflowWorker(copied)(workspaceId,authorizeWorkflow(workspaceId),shouldStayPaused),null);
        assert.equal(await outbound(copied).dispatch(workspaceId,authorizeMail),false);
        assert.deepEqual(seen.get(workspaceId),{calendar:1,workflow:1,email:1});
      }
    }
  };
}

test('reconcilia a mesma cópia de duas empresas antes e depois do restauro conjunto', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const { directory, peerDirectory, peer, leads, calls } = await legacyWorkflowFixture(t, { preservePeerLead: true });
  const sourceCount = calls.length;
  const history = new Map();
  const actionKeys = new Map();
  t.after(() => { for (const key of actionKeys.values()) key.fill(0); });
  for (const [workspaceId, path, suffix] of [['default', directory, 'principal'], [peer, peerDirectory, 'secundaria']]) {
    const body = `${marker}-${suffix}`;
    const file = join(path, inboxFile);
    edit(path, inboxFile, db => {
      db.prepare('INSERT INTO audio_clips (id,bytes) VALUES (77,?)').run(Buffer.from(body));
      db.prepare("INSERT INTO attachment_details VALUES (77,'document','rehearsal.pdf','application/pdf')").run();
      db.prepare(`INSERT INTO messages (id,lead_id,external_id,direction,body,created_at,audio_id)
        VALUES (71,?,'rehearsal-inbound','in',?,?,77)`).run(leads.closed, body, at(2));
    });
    edit(path, channelsFile, db => {
      db.exec(`ALTER TABLE whatsapp_channels ADD COLUMN name TEXT;
        CREATE TABLE channel_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO channel_settings VALUES ('default','primary')`);
      db.prepare("UPDATE whatsapp_channels SET name=? WHERE id='primary'").run(body);
    });
    const source = openCrm(file, { externalAutomations: true });
    try {
      source.setOutcome(leads.closed, { outcome: 'won', value: workspaceId === 'default' ? 100 : 200 }, { userId: 'owner', createdAt: at(5) });
    } finally { source.close(); }
    await seedActionHistory(path, workspaceId, { peer: workspaceId !== 'default' });
    actionKeys.set(workspaceId, await readFile(join(path, actionKeyFile)));
    history.set(workspaceId, { body, file });
  }
  const workspaces = ['default', peer];
  const manifest = await inventoryLegacyCopy(directory);
  const connect = (database, user, secret) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const databases = ['crm_cutover_fixture', 'crm_cutover_restore_fixture', 'crm_cutover_selective_fixture'].map(database => ({
    pool: connect(database, 'crm_runtime', password), auditPool: connect(database, 'crm_backup', backupPassword)
  }));
  t.after(() => Promise.all(databases.flatMap(({ pool, auditPool }) => [pool.end(), auditPool.end()])));
  const [live, restored, selective] = databases;
  const keyId='fixture-cutover-key',master=randomBytes(32);
  t.after(()=>master.fill(0));
  const getKey=({workspaceId,purpose,keyId:requested})=>requested===keyId ?
    createHmac('sha256',master).update(`${workspaceId}/${purpose}`).digest():null;
  const keyProvider = { getKey, getActiveKey: scope => ({ id: keyId, key: getKey({ ...scope, keyId }) }) };
  const legacyCustody = { getLegacyAiActionKey: ({ workspaceId }) => actionKeys.get(workspaceId) };
  const readLookupKeyIds = () => [keyId];
  // Historical recovery can open restored content before an importer obtains an active key.
  const historicalKeys = { getKey, getActiveKey() { assert.fail('O restauro tentou gravar com uma chave ativa.'); } };
  const selectedWorkspace = 'default';
  const selectiveKeys = { ...historicalKeys, getKey({ workspaceId, purpose, keyId: requested }) {
    return workspaceId === selectedWorkspace && requested === keyId
      ? getKey({workspaceId,purpose,keyId:requested}) : null;
  } };
  const assetRoot = await mkdtemp('/var/lib/crm-attachment-fixture/cutover-');
  await mkdir(join(assetRoot, 'live'), { mode: 0o700 });
  live.store = await createFilesystemAttachmentStore(join(assetRoot, 'live'));
  const remote = t.mock.method(globalThis, 'fetch', () => assert.fail('O ensaio alcançou uma integração externa.'));
  const nativeId = '9901';
  const nativeName = nativeMarker + '-CONTATO';
  const nativeBody = workspaceId => workspaceId === selectedWorkspace ? 'CANCELAR INSCRIÇÃO' : nativeMarker + '-ENTRADA';
  const nativeMessages = new Map();

  async function verifyContent(target, workspaceId, custody = historicalKeys) {
    const ports = { ...target, keyProvider: custody, readLookupKeyIds };
    const repository = createContactMessageRepository(ports);
    const media = createMessageAttachmentRepository(ports);
    const { message } = await repository.getContactWithMessage(workspaceId, { contactId: String(leads.closed), messageId: '71' });
    const { rows } = await withWorkspaceTransaction(target.pool, workspaceId,
      tx => tx.query('SELECT id, workspace_id FROM crm.message_attachments WHERE message_id=71'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].workspace_id, workspaceId);
    const [{ id }] = rows;
    const attachment = await media.get(workspaceId, { id, messageId: '71' });
    assert.equal(message.body, history.get(workspaceId).body);
    assert.equal(attachment.bytes.toString(), history.get(workspaceId).body);
    attachment.bytes.fill(0);
  }

  async function verifyNativeEntry(target, workspaceId, custody = historicalKeys) {
    const ports = { ...target, keyProvider: custody, readLookupKeyIds };
    const repository = createContactMessageRepository(ports);
    const authority = createInboxContactAuthority(ports);
    const messageId = nativeMessages.get(workspaceId);
    const pair = await repository.getContactWithMessage(workspaceId, { contactId: nativeId, messageId });
    assert.equal(pair.contact.name, nativeName);
    assert.equal(pair.message.body, nativeBody(workspaceId));
    const access = await withWorkspaceTransaction(target.pool, workspaceId, tx =>
      authority.getInTransaction(tx, workspaceId, nativeId));
    assert.deepEqual(access, { assignedUserId: 'owner', assignedUserName: 'Operador sintético',
      suppressed: workspaceId === selectedWorkspace });
  }

  async function reconcile(target, { replay = false } = {}) {
    const ports = { ...target, keyProvider, readLookupKeyIds, legacyCustody };
    const inbox = await importLegacyInbox(ports, directory, manifest);
    const commercial = await importLegacyCommercial(ports, directory, manifest);
    assert.deepEqual((await target.pool.query('SELECT id FROM crm.message_attachments WHERE message_id=71')).rows, []);
    const archivePorts = replay ? { ...ports, keyProvider: historicalKeys } : ports;
    const reports = [];
    for (const workspaceId of workspaces) {
      const options = { workspaceId };
      const channel = await importLegacyWhatsAppChannels(archivePorts, directory, manifest, options);
      const definitions = await importLegacyWorkflowDefinitions(archivePorts, directory, manifest, options);
      const runs = await importLegacyWorkflowRuns(archivePorts, directory, manifest, options);
      const events = await importLegacyWorkflowEvents(archivePorts, directory, manifest, options);
      const actionDefinitions = await importLegacyAiActions(archivePorts, directory, manifest, options);
      const actionRuns = await importLegacyAiActionRuns(archivePorts, directory, manifest, options);
      assert.equal(inbox.workspaces.find(row => row.workspaceId === workspaceId).totals.attachments, 1);
      assert.ok(commercial.workspaces.find(row => row.workspaceId === workspaceId).totals.events > 0);
      const catalog = await createPipelineCatalogRepository(archivePorts).readOperationalCatalog(workspaceId);
      const links = createLeadPipelineLinkRepository(archivePorts);
      const commercialLead = await withWorkspaceTransaction(target.pool, workspaceId,
        tx => links.readContactInTransaction(tx, workspaceId, leads.closed, catalog));
      assert.equal(commercialLead.outcome, 'won');
      assert.equal(commercialLead.value, workspaceId === 'default' ? 100 : 200);
      assert.ok(catalog.catalog.stages.some(({ id, pipelineId }) => id === commercialLead.stageId && pipelineId === commercialLead.pipelineId));
      await verifyContent(target, workspaceId);
      for (const domain of [definitions, runs, events, channel.catalog, actionDefinitions, actionRuns]) {
        assert.ok(domain.archived.length > 0, 'Cada domínio da amostra precisa de registros arquivados.');
      }
      assert.ok(runs.workersPaused && runs.effectsPaused && events.effectsPaused);
      assert.ok(actionRuns.actionsPaused && actionRuns.workersPaused && actionRuns.effectsPaused);
      const { sourceManifestSha256, aiActionRunPlanSha256 } = actionRuns;
      assert.equal(actionRuns.archived.length, workspaceId === 'default' ? 4 : 1);
      await withArchivedAiActionRun({ ...archivePorts, keyProvider: historicalKeys },
        { workspaceId, sourceManifestSha256, aiActionRunPlanSha256, ordinal: 1 }, ({ bytes, envelopeBinding }) => {
          const opened = JSON.parse(bytes);
          assert.equal(opened.id, actionRunId);
          assert.equal(opened.result.reference, actionMarker + '-' + workspaceId);
          assert.equal(envelopeBinding, 'workspace_only');
        });
      const archives = [channel.catalog, channel.selection, definitions, runs, events, actionDefinitions, actionRuns];
      if (replay) for (const { archived, replayed } of archives) assert.equal(replayed, archived.length);
      reports.push(archives.map(({ archived, pending }) => ({ archived, pending })));
    }
    if (replay) {
      for (const { replayed, totals } of [...inbox.workspaces, ...commercial.workspaces]) assert.equal(replayed, totals.checkpoints);
    }
    const totalsByWorkspace = report => report.workspaces.map(({ workspaceId, totals }) => [workspaceId, totals]);
    return { inbox: totalsByWorkspace(inbox), commercial: totalsByWorkspace(commercial), reports };
  }

  const before = await reconcile(live);
  const publications=publicationRehearsal(live,restored,keyProvider,workspaces,leads.closed);
  await publications.prepare();
  const nativePorts = { ...live, keyProvider, readLookupKeyIds };
  const nativeRepository = createContactMessageRepository(nativePorts);
  const nativeAuthority = createInboxContactAuthority(nativePorts);
  const addressIndex = createInboxContactAddresses(keyProvider);
  const suppressionContactId=String(leads.closed);
  for(const workspaceId of workspaces) {
    await withWorkspaceTransaction(live.pool,workspaceId,async tx=>{
      await tx.query(writerLock);
      const {channel,address}=await nativeRepository.readContactInTransaction(tx,workspaceId,suppressionContactId);
      assert.equal(address,suppressionIndex);
      await addressIndex.insert(tx,workspaceId,suppressionContactId,channel,address);
    });
  }
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_cutover_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60000) });
    console.log('PostgreSQL: cópia conjunta do ensaio pronta para exportação.');
    await ready;
  } finally { listener.release(); }
  await cp(join(assetRoot, 'live'), join(assetRoot, 'restore'), { recursive: true });
  restored.store = await createFilesystemAttachmentStore(join(assetRoot, 'restore'));
  for (const workspaceId of workspaces) await verifyContent(restored, workspaceId);
  assert.deepEqual(await reconcile(restored, { replay: true }), before);
  for(const workspaceId of workspaces) {
    await withWorkspaceTransaction(live.pool,workspaceId,async tx=>{
      await tx.query(writerLock);
      const body=workspaceId===selectedWorkspace ? 'CANCELAR INSCRIÇÃO' : 'Mensagem com acesso em outra empresa';
      const {messageId}=await nativeRepository.appendMessageInTransaction(tx,workspaceId,suppressionContactId,{
        createdAt:at(7),body,externalId:'oposicao-posterior',direction:'in',metadata:{receivedKind:nativeDemoContactSource}
      },{nativeInbound:true});
      await nativeAuthority.recordInboundInTransaction(tx,workspaceId,suppressionContactId,messageId,body);
    });
  }
  const capture=join(assetRoot,'capture');
  await mkdir(capture,{mode:0o700});
  await writeFile(join(capture,'postgres-demo-writer.json'),JSON.stringify({
    host:'postgres-fixture',port:5432,database:'crm_cutover_fixture',password,secret:master.toString('base64url'),
    keyId,objectDirectory:join(assetRoot,'live')
  }),{mode:0o600,flag:'wx'});
  const requestFile=join(capture,'request.json'),outputFile=join(capture,'proof.json');
  await writeFile(requestFile,JSON.stringify({workspaceId:selectedWorkspace,contactId:suppressionContactId,outputFile}),{mode:0o600,flag:'wx'});
  const captureArgument='--capture-restore-suppression='+requestFile;
  await assert.rejects(recoveryCommand(capture,'--capture-restore-suppression',requestFile));
  assert.deepEqual(JSON.parse((await recoveryCommand(capture,captureArgument)).stdout),{suppressionCaptured:true});
  assert.equal((await stat(outputFile)).mode&0o777,0o600);
  const transferred=await readFile(outputFile,'utf8');
  assert.ok(!transferred.includes(suppressionIndex) && !transferred.includes('CANCELAR'));
  await assert.rejects(recoveryCommand(capture,captureArgument));
  await publications.openWriter(join(assetRoot,'runtime'),join(assetRoot,'restore'),master,keyId,outputFile);
  await publications.verifyRestored();
  await withWorkspaceTransaction(restored.pool,peer,async tx=>{
    const {rows}=await tx.query('SELECT contact_id FROM crm.inbox_restore_suppressions');
    assert.deepEqual(rows,[]);
  });
  const {rows:retained}=await restored.auditPool.query('SELECT workspace_id FROM crm.inbox_restore_suppressions');
  assert.deepEqual(retained,[{workspace_id:selectedWorkspace}]);
  console.log('PostgreSQL: a oposicao posterior ao backup bloqueou o envio no destino sem transportar a mensagem.');
  for (const workspaceId of workspaces) {
    const messageId = await withWorkspaceTransaction(live.pool, workspaceId, async tx => {
      await tx.query(writerLock);
      await nativeRepository.createContactInTransaction(tx, workspaceId,
        { id: nativeId, channel: 'demo', address: 'recebimento-nativo', name: nativeName });
      await nativeAuthority.registerInTransaction(tx, workspaceId, nativeId,
        { assignedUserId: 'owner', assignedUserName: 'Operador sintético', suppressed: false });
      const body = nativeBody(workspaceId);
      const message = await nativeRepository.appendMessageInTransaction(tx, workspaceId, nativeId, {
        createdAt: at(6), body, externalId: 'entrada-nativa', direction: 'in', metadata: { receivedKind: nativeDemoContactSource }
      }, { nativeInbound: true });
      await nativeAuthority.recordInboundInTransaction(tx, workspaceId, nativeId, message.messageId, body);
      return message.messageId;
    });
    nativeMessages.set(workspaceId, messageId);
    await verifyNativeEntry(live, workspaceId);
  }
  assert.equal(nativeMessages.get(selectedWorkspace), nativeMessages.get(peer));
  const selectiveListener = await selective.pool.connect();
  try {
    await selectiveListener.query('LISTEN crm_test_selective_restore_complete');
    const ready = once(selectiveListener, 'notification', { signal: AbortSignal.timeout(60000) });
    console.log('PostgreSQL: caixa mista pronta para extração seletiva.');
    await ready;
  } finally { selectiveListener.release(); }
  await mkdir(join(assetRoot, 'selective'), { mode: 0o700 });
  selective.store = await createFilesystemAttachmentStore(join(assetRoot, 'selective'));
  await assert.rejects(verifyContent(selective, selectedWorkspace, selectiveKeys), { code: 'ATTACHMENT_OBJECT_MISSING' });
  const { rows } = await withWorkspaceTransaction(selective.pool, selectedWorkspace, tx => tx.query(
    'SELECT object_version AS "objectVersion" FROM crm.message_attachments ORDER BY object_version'));
  assert.equal(rows.length, 1);
  for (const { objectVersion } of rows) {
    const scope = { workspaceId: selectedWorkspace, objectVersion };
    const ciphertext = await live.store.read(scope);
    try { await selective.store.publish(scope, ciphertext); }
    finally { ciphertext.fill(0); }
  }
  await verifyContent(selective, selectedWorkspace, selectiveKeys);
  await verifyNativeEntry(selective, selectedWorkspace, selectiveKeys);
  const selectiveHistory = createContactMessageRepository({ ...selective, keyProvider: selectiveKeys, readLookupKeyIds });
  assert.equal(await selectiveHistory.getContactWithMessage(peer, { contactId: String(leads.closed), messageId: '71' }), null);
  assert.equal(await selectiveHistory.getContactWithMessage(peer, { contactId: nativeId, messageId: nativeMessages.get(peer) }), null);
  const selectiveAuthority = createInboxContactAuthority({ ...selective, keyProvider: selectiveKeys });
  const excluded = await withWorkspaceTransaction(selective.pool, peer, tx => selectiveAuthority.getInTransaction(tx, peer, nativeId));
  assert.equal(excluded, null);
  assert.deepEqual(await selective.store.list(peer), []);
  await withWorkspaceTransaction(selective.pool,selectedWorkspace,tx=>selectiveAuthority.verifyRestoredSuppressions(tx,selectedWorkspace));
  const {rows:selectiveMarks}=await selective.auditPool.query('SELECT workspace_id FROM crm.inbox_restore_suppressions');
  assert.deepEqual(selectiveMarks,[{workspace_id:selectedWorkspace}]);
  await assert.rejects(recoveryCommand(join(assetRoot,'runtime'),'--prepare-restored-auth'), error=>
    error.code===1 && /RECORD_ENVELOPE_INVALID/.test(error.stderr));
  for (const table of ['contacts', 'contact_identifiers', 'messages', 'message_attachments',
    'inbox_contact_authority', 'inbox_contact_addresses', 'inbox_postgres_inbound']) {
    const digest = target => withWorkspaceTransaction(target.pool, selectedWorkspace, async tx => (await tx.query(`
      SELECT count(*)::int AS count,
        pg_catalog.sha256(pg_catalog.convert_to(string_agg(payload, E'\\n' ORDER BY payload COLLATE "C"), 'UTF8')) AS digest
      FROM (SELECT to_jsonb(entry)::text AS payload FROM crm.${table} entry) scoped`)).rows[0]);
    assert.deepEqual(await digest(selective), await digest(live), table);
    const { rowCount } = await selective.auditPool.query(
      `SELECT 1 FROM crm.${table} WHERE workspace_id<>$1 LIMIT 1`, [selectedWorkspace]);
    assert.equal(rowCount, 0, table);
  }
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  for (const { body, file } of history.values()) {
    const sqlite = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(sqlite.prepare('SELECT body FROM messages WHERE id=71 AND lead_id=?').get(leads.closed).body, body); }
    finally { sqlite.close(); }
  }
  assert.equal(remote.mock.callCount(), 0);
  assert.equal(calls.length, sourceCount);
});
