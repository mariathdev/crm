import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createWorkflowHttpDispatch } from '../../src/db/workflow/http-dispatch.js';
import { createWorkflowHttpOutbox } from '../../src/db/workflow/http-outbox.js';
import { createOperationWorkflowDrafts } from '../../src/db/operations/workflow-drafts.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createInboxContactAuthority } from '../../src/db/inbox/contact-authority.js';
import { createInboxContactDisplay } from '../../src/db/inbox/contact-display.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';

const password=process.env.CRM_TEST_PG_PASSWORD;

function writer(pool,audit) {
  return { async connect() {
    const client=await pool.connect();
    return {
      release:discard=>client.release(discard),
      async query(sql,args){
        const result=await client.query(sql,args);
        if(sql==='BEGIN')await client.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
        audit?.(sql,result);
        return result;
      }
    };
  }};
}

test('workflow commits one authorized HTTPS intention by company and pauses it when restoring PostgreSQL', {
  skip:!password&&'Requer PostgreSQL no verificador Compose.',timeout:85000
}, async t=>{
  const connection=database=>new pg.Pool({host:'postgres-fixture',database,user:'crm_runtime',password,max:4,
    connectionTimeoutMillis:5000,statement_timeout:15000});
  const source=connection('crm_workflow_http_fixture'),target=connection('crm_workflow_http_restore');
  t.after(()=>Promise.all([source.end(),target.end()]));
  const primary=writer(source),restored=writer(target);
  const master=randomBytes(32),keyId='workflow-http-fixture';
  t.after(()=>master.fill(0));
  const key=({workspaceId,purpose})=>createHmac('sha256',master).update(JSON.stringify([workspaceId,purpose])).digest();
  const keyProvider={
    getActiveKey:scope=>({id:keyId,key:key(scope)}),
    getKey:scope=>scope.keyId===keyId?key(scope):undefined
  };
  const crypto=createRecordEncryption(keyProvider);
  const outbox=createWorkflowHttpOutbox(keyProvider),drafts=createOperationWorkflowDrafts(keyProvider,outbox);
  const repository=createContactMessageRepository({pool:primary,keyProvider});
  const authority=createInboxContactAuthority({pool:primary,keyProvider});
  const display=createInboxContactDisplay({pool:primary,keyProvider});
  const member={id:'owner',permissions:['automations.manage','integrations.manage','inbox.view']};
  const withoutIntegration={...member,permissions:['automations.manage','inbox.view']};
  const other=randomUUID(),contact='27';
  const url='https://workflow-validation.example.org/event';
  const destination={connectionId:randomUUID(),registrationRevision:randomUUID(),signal:'qualification.validation'};
  const select=expected=>scope=>scope.workspaceId===expected&&scope.actorId===member.id&&scope.url===url&&scope.signal===destination.signal
    ? destination : null;
  const permissions=async(workspaceId,target,actor,command,choice=select(workspaceId),reauthorizePublication=()=>actor,lead={id:27,channel:"demo"})=>withWorkspaceTransaction(target,workspaceId,tx=>
    drafts.runLocalInTransaction(tx,workspaceId,actor,command,{lead,selectPublication:choice,reauthorizePublication}));
  const scope=(workspaceId,run)=>withWorkspaceTransaction(primary,workspaceId,run);

  await scope('default',async tx=>{
    await tx.query("SELECT pg_catalog.set_config('crm.auth_actor','owner',true)");
    const identity=await crypto.seal({workspaceId:'test',purpose:'auth-user',recordId:'owner'},{synthetic:true});
    await tx.query(`INSERT INTO crm.auth_identity(id,login_digest,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [member.id,randomBytes(32).toString('hex'),identity.version,identity.keyId,identity.nonce,identity.tag,identity.ciphertext]);
  });
  const graph={start:'publish',nodes:[{id:'publish',type:'http',method:'POST',url,headers:{},
    body:'{"signal":"qualification.validation"}',next:'finish'},{id:'finish',type:'stop'}]};
  const installations=new Map();
  for(const workspaceId of ['default',other]){
    await scope(workspaceId,async tx=>{
      const workspace=await crypto.seal({workspaceId,purpose:'test-workspace',recordId:'name'},{synthetic:true});
      const values=[workspace.version,workspace.keyId,workspace.nonce,workspace.tag,workspace.ciphertext];
      await tx.query(`INSERT INTO crm.auth_workspace_catalog(id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6)`,[workspaceId,...values]);
      await tx.query(`INSERT INTO crm.auth_workspace_membership(workspace_id,user_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`,[workspaceId,member.id,...values]);
      await repository.createContactInTransaction(tx,workspaceId,{id:contact,channel:'demo',
        address:'WORKFLOW_OUTBOX_SYNTHETIC_CONTACT',name:'Contato de teste'});
      await authority.registerInTransaction(tx,workspaceId,contact,{assignedUserId:member.id,assignedUserName:"Owner",suppressed:false});
      await display.importInTransaction(tx,workspaceId,contact,{handoff:false,labels:[],draft:null,
        created_at:new Date().toISOString(),created_source:'postgres:demo'});
      const saved=await drafts.mutateInTransaction(tx,workspaceId,member,{
        commandId:randomUUID(),input:{name:'WORKFLOW_OUTBOX_SYNTHETIC_DRAFT',trigger:{type:'manual'},graph}
      });
      installations.set(workspaceId,saved);
    });
  }

  const commandId=randomUUID(),flow=installations.get('default');
  const command={id:flow.id,leadId:27,version:flow.version,commandId};
  await assert.rejects(permissions('default',primary,withoutIntegration,command),{status:403});
  await assert.rejects(permissions('default',primary,member,command,()=>null),{status:409});
  await assert.rejects(permissions('default',primary,member,command,async()=>destination),
    {code:'WORKFLOW_HTTP_EFFECT_INVALID'});
  await assert.rejects(permissions('default',primary,member,command,undefined,()=>withoutIntegration),{status:403});
  await assert.rejects(permissions('default',primary,member,command,undefined,undefined,{id:27,channel:'demo',handoff:true}),{status:409});
  const firsts=await Promise.all([permissions('default',primary,member,command),permissions('default',writer(source),member,command)]);
  assert.deepEqual(firsts[0],firsts[1]);
  assert.equal(firsts[0].publicationPending,true);
  assert.deepEqual(Object.keys(firsts[0]).sort(),['commandId','publicationPending','queuedAt']);
  await assert.rejects(permissions('default',primary,withoutIntegration,command),{status:403});
  await assert.rejects(permissions('default',primary,member,{...command,commandId:randomUUID(),version:999}),{status:409});

  const interrupted=writer(source,(sql,result)=>{
    if(sql.includes('INSERT INTO crm.workflow_http_outbox')&&result.rowCount===1)throw new Error('SYNTHETIC_WORKFLOW_COMMIT_INTERRUPTED');
  });
  await assert.rejects(permissions('default',interrupted,member,{...command,commandId:randomUUID()}),/SYNTHETIC_WORKFLOW_COMMIT_INTERRUPTED/);
  const names=await scope('default',async tx=>(await tx.query(
    'SELECT (SELECT count(*)::int FROM crm.operation_workflow_local_runs) AS runs, (SELECT count(*)::int FROM crm.workflow_http_outbox) AS queued'
  )).rows[0]);
  assert.deepEqual(names,{runs:1,queued:1});
  const peer=installations.get(other);
  assert.equal((await permissions(other,primary,member,{...command,id:peer.id,version:peer.version})).publicationPending,true);
  assert.equal((await scope(other,tx=>tx.query('SELECT 1 FROM crm.workflow_http_outbox WHERE workflow_id=$1',[flow.id]))).rowCount,0);


  const authorized=(tx,intent,configuration)=>drafts.selectCurrentHttpTarget(tx,'default',intent,member,select('default'))
    .then(current=>Boolean(current && Object.keys(configuration).every(key=>current[key]===configuration[key])));
  const dispatch=createWorkflowHttpDispatch({pool:primary,outbox,timeoutMs:1000});
  const competitor=createWorkflowHttpDispatch({pool:writer(source),outbox,timeoutMs:1000});
  const accepted=request=>({...request,accepted:true,reference:'provider-confirmation'});
  let calls=0;
  const send=async(request,allow)=>{
    assert.deepEqual(Object.keys(request).sort(),['attemptId','connectionId','id','registrationRevision','signal','workspaceId']);
    assert.equal(await allow(),true);
    assert.equal(await allow(),false);
    calls++;
    return accepted(request);
  };
  assert.deepEqual((await Promise.all([dispatch('default',authorized,send),competitor('default',authorized,send)]))
    .filter(Boolean),[{id:commandId,state:'confirmed'}]);
  assert.equal(calls,1);
  const enqueue=async()=>{
    const id=randomUUID();
    await permissions('default',primary,member,{...command,commandId:id});
    return id;
  };
  const wrongReceipt=await enqueue();
  assert.deepEqual(await dispatch('default',authorized,async(request,allow)=>{
    if(!await allow())return null;
    return {...accepted(request),attemptId:randomUUID()};
  }),{id:wrongReceipt,state:'uncertain'});

  const revoked=await enqueue();
  let allowAdmission=true;
  assert.deepEqual(await dispatch('default',(...args)=>allowAdmission && authorized(...args),async(request,allow)=>{
    allowAdmission=false;
    if(await allow())return accepted(request);
    return null;
  }),{id:revoked,state:'cancelled'});

  const timedOut=await enqueue();
  const shortDeadline=createWorkflowHttpDispatch({pool:primary,outbox,timeoutMs:250});
  assert.deepEqual(await shortDeadline('default',authorized,async(request,allow,signal)=>{
    if(!await allow())return null;
    await once(signal,'abort');
    return accepted(request);
  }),{id:timedOut,state:'uncertain'});

  const inFlight=await enqueue();
  const reserved=await scope('default',tx=>outbox.claim(tx,'default',authorized));
  assert.equal(reserved.id,inFlight);
  assert.equal(reserved.state,'started');
  await assert.rejects(scope('default',tx=>tx.query(`
    UPDATE crm.workflow_http_outbox SET state='paused', attempt_id=NULL, started_at=NULL, ended_at=NULL
    WHERE workspace_id='default' AND id=$1`,[inFlight])),{code:'23514'});
  await enqueue();
  const listener=await target.connect();
  try {
    await listener.query('LISTEN crm_workflow_http_copy_complete');
    const copied=once(listener,'notification',{signal:AbortSignal.timeout(50000)});
    console.log('PostgreSQL: efeito de automacao pronto para copia.');
    await copied;
  } finally { listener.release(); }
  const verify=db=>withWorkspaceTransaction(db,'default',tx=>drafts.verifyRestoredRuns(tx,'default'));
  const missing=writer(target,(sql,result)=>{
    if(sql.includes('AS "publicationPresent"')&&result.rows[0])result.rows[0].publicationPresent=false;
  });
  await assert.rejects(verify(missing),{code:'WORKFLOW_DRAFT_INVALID'});
  await verify(restored);
  const orphan=writer(target,(sql,result)=>{
    if(sql.includes('AS "runPresent"')&&result.rows[0])result.rows[0].runPresent=false;
  });
  await assert.rejects(withWorkspaceTransaction(orphan,'default',tx=>outbox.reconcile(tx,'default',{restored:true})),
    {code:'WORKFLOW_HTTP_EFFECT_INVALID'});
  const missingIntent=writer(target,(sql,result)=>{
    if(sql.includes('AND workflow_id=$3 AND workflow_revision=$4'))result.rows=[];
  });
  await assert.rejects(permissions('default',missingIntent,member,command),{code:'WORKFLOW_HTTP_EFFECT_INVALID'});
  const prepare=workspaceId=>withWorkspaceTransaction(restored,workspaceId,tx=>outbox.reconcile(tx,workspaceId,{restored:true}));
  assert.deepEqual(await prepare('default'),{paused:1,uncertain:1});
  assert.deepEqual(await prepare(other),{paused:1,uncertain:0});
  assert.deepEqual(await prepare('default'),{paused:0,uncertain:0});
  const afterRestore=createWorkflowHttpDispatch({pool:restored,outbox,timeoutMs:1000});
  assert.equal(await afterRestore('default',authorized,send),null);
  assert.equal(calls,1);
  assert.deepEqual(await permissions('default',restored,member,command,()=>{
    assert.fail('A repeticao restaurada tentou selecionar outro destino.');
  }),firsts[0]);
});
