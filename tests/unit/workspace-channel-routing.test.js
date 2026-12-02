import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createWorkspaceRuntime} from '../../src/workspace/runtime.js';

test('email contacts never enter the WhatsApp sender or create a fictional WhatsApp conversation',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'crm-channel-guard-'));
 const runtime=createWorkspaceRuntime({workspaceId:'default',directory,auth:{team:()=>[]},port:3340,whatsappEnabled:false});
 t.after(async()=>{await runtime.close();rmSync(directory,{recursive:true,force:true});});
 const lead=runtime.incomingContact({channel:'email',address:'client@example.com',name:'Email lead'},true);
 assert.equal(lead.channel,'email');assert.equal(runtime.crm.messages(lead.id).length,0);
 assert.equal(runtime.readyForSend(lead,{channelId:'primary'}),false);
 assert.throws(()=>runtime.deliveryFor(lead,{channelId:'primary'}),{status:409});
 await assert.rejects(runtime.sendToLead(lead,{body:'Do not send by WhatsApp',channelId:'primary'}),{status:409});
 assert.throws(()=>runtime.incomingContact({channel:'email',address:'client@example.com',body:'Not an IMAP message'},false),{status:400});
 assert.equal(runtime.crm.messages(lead.id).length,0);
});
