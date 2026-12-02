import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createEmailImapHistory } from '../../src/db/email/imap-history.js';
import { createEmailOutbound, validateEmailOutbound } from '../../src/db/email/outbound.js';
import { validationImapAccountId } from '../../src/db/email/imap-validation-profile.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';

const password=process.env.CRM_TEST_PG_PASSWORD;
const mailboxRevision='a'.repeat(64);

function writer(pool) {
  return { async connect() {
    const client=await pool.connect();
    return {
      release:discard=>client.release(discard),
      async query(sql,args){
        const result=await client.query(sql,args);
        if(sql==='BEGIN')await client.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
        return result;
      }
    };
  }};
}

test('a provisioned SMTP attempt retains its encrypted mailbox binding across PostgreSQL restoration', {
  skip:!password&&'Requer PostgreSQL no verificador Compose.',timeout:85000
}, async t=>{
  const connection=database=>new pg.Pool({host:'postgres-fixture',database,user:'crm_runtime',password,max:4,
    connectionTimeoutMillis:5000,statement_timeout:15000});
  const source=connection('crm_provisioned_mail_fixture'),target=connection('crm_provisioned_mail_restore');
  t.after(()=>Promise.all([source.end(),target.end()]));
  const primary=writer(source),restored=writer(target);
  const master=randomBytes(32),keyId='provisioned-mail-fixture';
  t.after(()=>master.fill(0));
  const key=({workspaceId,purpose})=>createHmac('sha256',master).update(JSON.stringify([workspaceId,purpose])).digest();
  const keyProvider={
    getActiveKey:scope=>({id:keyId,key:key(scope)}),
    getKey:scope=>scope.keyId===keyId?key(scope):undefined
  };
  const crypto=createRecordEncryption(keyProvider);
  const repository=createContactMessageRepository({pool:primary,keyProvider});
  const imap=createEmailImapHistory(keyProvider);
  const sent=[];
  const relay=async (command,beforeSmtp)=>{
    if(!await beforeSmtp())return null;
    sent.push(command);
    return {accepted:true,messageId:command.messageId};
  };
  const sender=createEmailOutbound({pool:primary,keyProvider,relay});
  const recovered=createEmailOutbound({pool:restored,keyProvider,relay});
  const accountId=validationImapAccountId,other=randomUUID(),leadId=27;
  const sourceAddress=new Map([['default','provisioned-email-fixture@example.test'],[other,'other-mailbox@example.test']]);
  const scope=(pool,workspaceId,run)=>withWorkspaceTransaction(pool,workspaceId,run);
  const seal=async(workspaceId,purpose,recordId)=>{
    const proof=await crypto.seal({workspaceId,purpose,recordId},{synthetic:true});
    return [proof.version,proof.keyId,proof.nonce,proof.tag,proof.ciphertext];
  };

  await scope(primary,'default',async tx=>{
    await tx.query("SELECT pg_catalog.set_config('crm.auth_actor','owner',true)");
    await tx.query(`INSERT INTO crm.auth_identity(id,login_digest,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ('owner',$1,$2,$3,$4,$5,$6)`,[randomBytes(32).toString('hex'),...await seal('test','auth-user','owner')]);
  });
  for(const workspaceId of sourceAddress.keys()){
    await scope(primary,workspaceId,async tx=>{
      const workspace=await seal(workspaceId,'test-workspace','provisioned-mail');
      await tx.query(`INSERT INTO crm.auth_workspace_catalog(id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6)`,[workspaceId,...workspace]);
      await tx.query(`INSERT INTO crm.auth_workspace_membership(workspace_id,user_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,'owner',$2,$3,$4,$5,$6)`,[workspaceId,...workspace]);
      await repository.createContactInTransaction(tx,workspaceId,{id:leadId,channel:'demo',
        address:'PROVISIONED_EMAIL_SYNTHETIC_CONTACT',name:'Contato de teste'});
      await imap.bindMailbox(tx,workspaceId,{id:accountId,ownerUserId:'owner',email:sourceAddress.get(workspaceId),
        name:'PROVISIONED_EMAIL_SYNTHETIC_MAILBOX',shared:false,syntheticInbound:true});
    });
  }

  const enqueue=(workspaceId, commandId=randomUUID(), revision=mailboxRevision)=>sender.enqueue(workspaceId,validateEmailOutbound({
    accountId,leadId,to:'provisioned-recipient@example.test',subject:'[CRM] [CRM] Validação',
    text:'PROVISIONED_EMAIL_SYNTHETIC_TEXT'
  },commandId),async tx=>{
    const mailbox=await imap.readMailbox(tx,workspaceId,accountId);
    return {actorId:'owner',fromAddress:mailbox.email,mailboxRevision:revision};
  });
  const canSend=workspaceId=>async(tx,pending)=>{
    const mailbox=await imap.readMailbox(tx,workspaceId,accountId);
    return pending.accountId===mailbox.id && pending.fromAddress===mailbox.email && pending.mailboxRevision===mailboxRevision;
  };
  const commandId=randomUUID();
  const first=await enqueue('default',commandId);
  assert.deepEqual(await enqueue('default',commandId),{...first,replayed:true});
  assert.equal(first.message.subject,'[CRM] Validação');
  await assert.rejects(enqueue('default',commandId,'b'.repeat(64)),{status:409});
  assert.equal(await sender.dispatch('default',canSend('default')),true);
  assert.equal(sent.length,1);
  assert.equal(sent[0].accountId,accountId);
  assert.equal(sent[0].workspaceId,'default');
  assert.equal(sent[0].fromAddress,sourceAddress.get('default'));
  const peer=await enqueue(other,commandId);
  assert.notEqual(peer.message.id,first.message.id);
  const read=(store,pool,workspaceId,id)=>scope(pool,workspaceId,tx=>store.read(tx,workspaceId,{accountId,id},()=>true));
  assert.equal(await read(sender,primary,other,first.message.id),null);

  const replaced=await enqueue('default',randomUUID(),'b'.repeat(64));
  assert.equal(await sender.dispatch('default',canSend('default')),true);
  assert.equal((await read(sender,primary,'default',replaced.message.id)).status,'blocked');
  const revoked=await enqueue('default');
  let authorizations=0;
  assert.equal(await sender.dispatch('default',async(tx,pending)=>++authorizations===1 && await canSend('default')(tx,pending)),true);
  assert.equal((await read(sender,primary,'default',revoked.message.id)).status,'blocked');
  assert.equal(sent.length,1);
  const inFlight=await enqueue('default');
  await scope(primary,'default',tx=>tx.query(`UPDATE crm.email_outbound_attempts SET state='started',
    reserved_at=GREATEST(started_at,clock_timestamp()) WHERE workspace_id='default' AND id=$1`,[inFlight.message.id]));
  const waiting=await enqueue('default');

  const listener=await target.connect();
  try {
    await listener.query('LISTEN crm_provisioned_mail_copy_complete');
    const copied=once(listener,'notification',{signal:AbortSignal.timeout(50000)});
    console.log('PostgreSQL: caixa provisionada pronta para copia.');
    await copied;
  } finally { listener.release(); }
  const prepare=(workspaceId,readMailbox=imap.readMailbox)=>scope(restored,workspaceId,tx=>
    recovered.prepareRestore(tx,workspaceId,readMailbox));
  await assert.rejects(prepare('default',()=>null),{code:'EMAIL_OUTBOUND_MAILBOX_INVALID'});
  assert.equal(await prepare('default'),2);
  assert.equal(await prepare(other),1);
  assert.equal(await prepare('default'),0);
  assert.equal((await read(recovered,restored,'default',inFlight.message.id)).status,'uncertain');
  assert.equal((await read(recovered,restored,'default',waiting.message.id)).status,'paused');
  assert.equal((await read(recovered,restored,'default',first.message.id)).status,'accepted');
  const unreadable=createEmailOutbound({pool:restored,keyProvider:{...keyProvider,getKey:()=>Buffer.alloc(32,0x5a)},relay});
  const query={accountId,leadId};
  const exportOptions={exportMaximumBytes:8192,checkAccess:async()=>{}};
  const exported=await scope(restored,'default',tx=>recovered.read(tx,'default',query,async()=>true,exportOptions));
  assert.deepEqual(exported.map(message=>message.id),[first.message.id]);
  await assert.rejects(scope(restored,'default',tx=>unreadable.read(tx,'default',query,async()=>true,exportOptions)),{status:409});
  assert.equal((await read(recovered,restored,other,peer.message.id)).status,'paused');
  assert.equal(await recovered.dispatch('default',canSend('default')),false);
  assert.equal(sent.length,1);
});
