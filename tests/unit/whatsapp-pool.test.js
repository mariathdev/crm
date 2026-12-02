import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_CONNECTION_CONFIG, DisconnectReason } from 'baileys';
import { createWhatsAppPool } from '../../src/whatsapp/pool.js';
import { createWhatsApp } from '../../src/whatsapp/index.js';

function fixture() {
  const adapters = [];
  return {
    adapters,
    createChannel(options) {
      let state = { state: 'offline', history: { state: 'waiting' } }, identity;
      const sent = [];
      const adapter = {
        options, sent, connects: 0, disconnects: 0,
        status: () => ({ ...state }), account: () => state.state === 'online' ? identity : undefined,
        async connect() { this.connects++; state = { ...state, state: 'connecting' }; options.onState(state); },
        async disconnect() { this.disconnects++; state = { ...state, state: 'offline' }; options.onState(state); },
        online(number) { identity = number + '@s.whatsapp.net'; state = { state: 'online', history: { state: 'received' } }; options.onState(state, identity); },
        qr(value) { state = { state: 'pairing', qr: value }; options.onState(state); },
        sync(events) { options.sync(events, identity); },
        label(change) { options.onNativeLabel(identity, change); },
        async send(...args) { assert.equal(state.state, 'online'); sent.push(args); return 'sent-' + adapters.length + '-' + sent.length; },
        async changeNativeLabel(address, id, active) { return address; }
      };
      adapters.push(adapter);
      return adapter;
    }
  };
}
async function setup(options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'crm-wa-pool-'));
  const mocks = fixture();
  const pool = createWhatsAppPool({ directory, createChannel: mocks.createChannel, ...options });
  return { directory, mocks, pool, async close() { await pool.close(); await rm(directory, { recursive: true, force: true }); } };
}

test('preserves the legacy primary session path and separates new channel credentials', async () => {
  const context = await setup();
  try {
    assert.equal(context.pool.defaultId(), 'primary');
    assert.equal(context.pool.listChannels().length, 1);
    const extra = context.pool.create({ name: 'Equipe comercial' });
    await Promise.all([context.pool.connect('primary'), context.pool.connect(extra.id)]);
    assert.equal(context.mocks.adapters[0].options.authDir, join(context.directory, 'whatsapp-session'));
    assert.equal(context.mocks.adapters[1].options.authDir, join(context.directory, 'whatsapp-channels', extra.id, 'session'));
    assert.notEqual(context.mocks.adapters[0].options.authDir, context.mocks.adapters[1].options.authDir);
  } finally { await context.close(); }
});

test('independent QR codes, identities, media decisions and sends stay on the selected number', async () => {
  const seen = [], labels = [], mediaCalls = [];
  const context = await setup({ onSync: (...args) => seen.push(args), onNativeLabel: (...args) => labels.push(args), wantsMedia: (...args) => { mediaCalls.push(args); return true; } });
  try {
    const second = context.pool.create({ name: 'Pós-venda' });
    await context.pool.connect('primary'); await context.pool.connect(second.id);
    const [one,two] = context.mocks.adapters;
    one.qr('data:image/png;base64,primeiro'); two.qr('data:image/png;base64,segundo');
    assert.notEqual(context.pool.status('primary').qr, context.pool.status(second.id).qr);
    assert.ok(context.pool.listChannels().every(channel => !Object.hasOwn(channel, 'qr')));
    one.online('551100000001'); two.online('551100000002');
    one.sync([{ channel:'whatsapp', address:'551199999999@s.whatsapp.net', externalId:'a', body:'Um' }]);
    two.sync([{ channel:'whatsapp', address:'551199999999@s.whatsapp.net', externalId:'b', body:'Dois' }]);
    assert.deepEqual(seen.map(([events,account,id]) => [events[0].channelId,account,id]), [['primary','551100000001@s.whatsapp.net','primary'],[second.id,'551100000002@s.whatsapp.net',second.id]]);
    two.label({ kind:'edit',id:'vip',name:'VIP' });
    assert.equal(labels[0][2], second.id);
    assert.equal(two.options.wantsMedia(two.account()), true);
    assert.deepEqual(mediaCalls[0], [second.id, '551100000002@s.whatsapp.net']);
    await context.pool.resolve({ channelId: second.id }).send('551199999999@s.whatsapp.net', 'Resposta pelo pós-venda');
    assert.equal(one.sent.length, 0); assert.equal(two.sent.length, 1);
    assert.equal(context.pool.findByAccount('551100000001@s.whatsapp.net').id, 'primary');
    assert.equal(context.pool.findByAccount('551100000002:42@s.whatsapp.net').id, second.id);
    assert.throws(() => context.pool.resolve({ channelId: 'primary', account: two.account() }), { code:'channel_account_changed' });
  } finally { await context.close(); }
});

test('an explicitly offline channel never falls back to another connected number', async () => {
  const context = await setup();
  try {
    const extra = context.pool.create({ name:'Canal desconectado' });
    await context.pool.connect('primary'); context.mocks.adapters[0].online('551100000001');
    assert.throws(() => context.pool.resolve({ channelId: extra.id }), { status:409, code:'channel_offline' });
    assert.equal(context.pool.resolve({ channelId: extra.id, requireOnline:false }).id, extra.id);
    assert.throws(() => context.pool.resolve({ account:'551100000099@s.whatsapp.net' }), { status:409 });
    assert.throws(() => context.pool.channel('../../other-workspace'), { status:404 });
    assert.equal(context.mocks.adapters[0].sent.length, 0);
  } finally { await context.close(); }
});

test('duplicate pairing cannot import or send the same account through two channel sessions', async () => {
  const events = [];
  const context = await setup({ onSync: (...args) => events.push(args) });
  try {
    const extra = context.pool.create({ name:'Duplicado' });
    await context.pool.connect('primary'); await context.pool.connect(extra.id);
    const [one,two] = context.mocks.adapters; one.online('551100000001'); two.online('551100000001');
    await Promise.resolve();
    assert.equal(two.disconnects,1);
    const state = context.pool.get(extra.id);
    assert.equal(state.state,'offline'); assert.equal(state.duplicateOf,'primary');
    two.sync([{ body:'Não deve ser importado duas vezes' }]);
    assert.equal(events.length,0);
    await assert.rejects(context.pool.channel(extra.id).send('551199999999@s.whatsapp.net','Não enviar'), { status:409 });
    assert.equal(context.pool.findByAccount(one.account()).id,'primary');
  } finally { await context.close(); }
});

test('rename, default selection, pause and archival survive restart without deleting credentials', async () => {
  const context = await setup();
  try {
    const extra = context.pool.create({ name:'Nome anterior' });
    context.pool.update(extra.id,{name:'Vendas',isDefault:true});
    await context.pool.connect(extra.id); const adapter=context.mocks.adapters[0];adapter.online('551100000002');
    await mkdir(adapter.options.authDir,{recursive:true}); await writeFile(join(adapter.options.authDir,'creds.json'),'fixture-session-preserved');
    await context.pool.disconnect(extra.id);
    assert.equal(context.pool.get(extra.id).paused,true);
    await context.pool.close();
    const reopenedMocks=fixture(), reopened=createWhatsAppPool({directory:context.directory,createChannel:reopenedMocks.createChannel});
    try {
      assert.equal(reopened.defaultId(),extra.id);assert.equal(reopened.get(extra.id).name,'Vendas');assert.equal(reopened.get(extra.id).number,'551100000002');
      await reopened.restore();assert.equal(reopenedMocks.adapters.length,0,'user-paused sessions are not restored automatically');
      await reopened.remove(extra.id);
      assert.equal(reopened.defaultId(),'primary');assert.equal(reopened.listChannels().length,1);assert.equal(reopened.listChannels({includeArchived:true}).length,2);
      assert.equal(await readFile(join(adapter.options.authDir,'creds.json'),'utf8'),'fixture-session-preserved');
      assert.throws(()=>reopened.channel(extra.id),{status:404});
    } finally { await reopened.close(); }
  } finally { await context.close(); }
});

test('restore reconnects each saved unpaused session independently, without touching other workspace pools', async () => {
  const context = await setup(), other = await setup();
  try {
    const extra=context.pool.create({name:'Segundo número'});
    for(const id of ['primary',extra.id]) { const path=id==='primary'?join(context.directory,'whatsapp-session'):join(context.directory,'whatsapp-channels',id,'session');await mkdir(path,{recursive:true});await writeFile(join(path,'creds.json'),'{}'); }
    const result=await context.pool.restore();assert.equal(result.length,2);assert.ok(result.every(item=>item.status==='fulfilled'));assert.equal(context.mocks.adapters.length,2);
    assert.equal(other.pool.listChannels().length,1);assert.equal(other.mocks.adapters.length,0);
  } finally { await context.close();await other.close(); }
});

test('disabled installations expose safe demo metadata and never create a network adapter', async () => {
  const context=await setup({enabled:false});
  try {
    assert.equal(context.pool.get('primary').state,'demo');
    await assert.rejects(context.pool.connect('primary'),{status:409,code:'channel_disabled'});
    assert.throws(()=>context.pool.resolve({channelId:'primary'}),{status:409,code:'channel_disabled'});
    assert.deepEqual(await context.pool.restore(),[]);assert.equal(context.mocks.adapters.length,0);
    const second=context.pool.create({name:'Número de demonstração'});assert.equal(context.pool.get(second.id).state,'demo');
  } finally { await context.close(); }
});

test('low-level disconnect cancels an in-flight startup and late events cannot reopen the channel', async () => {
  const directory=await mkdtemp(join(tmpdir(),'crm-wa-disconnect-'));
  let release;const gate=new Promise(resolve=>{release=resolve;});const sockets=[];let loads=0;
  const adapter=createWhatsApp({authDir:directory,sync(){},retryDelay:1,load:async()=>{
    if(++loads===1)await gate;
    return {DisconnectReason,DEFAULT_CONNECTION_CONFIG,renderQr:async()=> 'data:image/png;base64,fixture',useMultiFileAuthState:async()=>({state:{creds:{}},saveCreds:async()=>{}}),makeSocket:()=>{const socket={ev:new EventEmitter(),user:{id:'551100000001@s.whatsapp.net'},sendMessage:async()=>({key:{id:'sent'}}),end(){this.ev.emit('connection.update',{connection:'close'});}};sockets.push(socket);return socket;}};
  }});
  try {
    const pending=adapter.connect();const paused=adapter.disconnect();release();await assert.rejects(pending,{code:'CONNECTION_CANCELLED'});await paused;
    assert.equal(sockets.length,0);assert.equal(adapter.status().state,'offline');
    await adapter.connect();sockets[0].ev.emit('connection.update',{connection:'open'});assert.equal(adapter.status().state,'online');
    await adapter.disconnect();sockets[0].ev.emit('connection.update',{qr:'late-qr',connection:'open'});await sleep(5);
    assert.equal(adapter.status().state,'offline');assert.equal(adapter.account(),undefined);
  } finally {await adapter.disconnect();await rm(directory,{recursive:true,force:true});}
});
