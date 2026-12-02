import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { DEFAULT_CONNECTION_CONFIG, DisconnectReason, generateRegistrationNode, initAuthCreds, proto } from 'baileys';
import { openCrm } from '../../src/crm.js';
import QRCode from 'qrcode';
import { createWhatsApp } from '../../src/whatsapp/index.js';

async function waitFor(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await setTimeout(10);
  }
  assert.fail('O adaptador não atingiu o estado esperado.');
}

test('renderiza o QR, preserva as credenciais no reinício e recebe texto após parear', async () => {
  const authDir = await mkdtemp(join(tmpdir(), 'inbox-whatsapp-'));
  const sockets = [];
  const crm = openCrm(':memory:');
  let writes = 0;
  const adapter = createWhatsApp({
    authDir,
    retryDelay: 1,
    sync: crm.sync,
    load: async () => ({
      DisconnectReason, DEFAULT_CONNECTION_CONFIG,
      renderQr: value => QRCode.toDataURL(value),
      useMultiFileAuthState: async () => ({
        state: { creds: { registered: writes > 0 } },
        saveCreds: async () => { await setTimeout(10); writes++; }
      }),
      makeSocket: ({ auth, browser, syncFullHistory, shouldSyncHistoryMessage }) => {
        const socket = {
          auth, browser, syncFullHistory, shouldSyncHistoryMessage, ev: new EventEmitter(),
          sendMessage: async () => ({ key: { id: 'outbound' } })
        };
        sockets.push(socket);
        return socket;
      }
    })
  });
  try {
    await Promise.all([adapter.connect(), adapter.connect()]);
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].browser[1], 'Chrome');
    const registration = generateRegistrationNode(initAuthCreds(), {
      ...DEFAULT_CONNECTION_CONFIG,
      browser: sockets[0].browser,
      syncFullHistory: sockets[0].syncFullHistory
    });
    assert.equal(registration.webInfo.webSubPlatform, proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER);
    assert.equal(proto.DeviceProps.decode(registration.devicePairingData.deviceProps).requireFullSync, true);
    assert.equal(sockets[0].syncFullHistory, true);
    assert.ok(sockets[0].shouldSyncHistoryMessage({ syncType: proto.HistorySync.HistorySyncType.FULL }));
    await assert.rejects(adapter.send('5511999999999@s.whatsapp.net', 'Oi'));
    sockets[0].ev.emit('connection.update', { qr: 'DADO FICTÍCIO PARA TESTE' });
    await waitFor(() => adapter.status().state === 'pairing');
    assert.match(adapter.status().qr, /^data:image\/png;base64,/);
    sockets[0].ev.emit('creds.update', {});
    sockets[0].ev.emit('connection.update', {
      connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } }
    });
    await waitFor(() => sockets.length === 2);
    assert.equal(writes, 1);
    assert.equal(sockets[1].auth.creds.registered, true);
    sockets[1].ev.emit('connection.update', { connection: 'open' });
    assert.equal(adapter.status().state, 'online');
    const address = '5511999999999@s.whatsapp.net';
    const lid = '123456789@lid';
    const historical = {
      key: { remoteJid: address, id: 'history' },
      messageTimestamp: 1700000000,
      message: { conversation: 'Qual o valor do orçamento?' }
    };
    sockets[1].ev.emit('messaging-history.set', {
      chats: [{ id: lid }],
      contacts: [{ id: lid, phoneNumber: address, name: 'Lead de teste' }],
      lidPnMappings: [{ lid, pn: address }],
      messages: [historical],
      progress: 100
    });
    assert.equal(adapter.status().history.state, 'received');
    const [lead] = crm.leads();
    assert.equal(lead.stage, 'novo');
    assert.equal(lead.name, 'Lead de teste');
    sockets[1].ev.emit('messages.upsert', { type: 'append', messages: [
      historical,
      { key: { remoteJid: lid, id: 'mobile', fromMe: true }, messageTimestamp: 1700000030,
        message: { extendedTextMessage: { text: 'Enviado pelo celular' } } }
    ] });
    sockets[1].ev.emit('messages.upsert', { type: 'notify', messages: [
      { key: { remoteJid: address, id: 'inbound' }, messageTimestamp: 1700000050,
        message: { conversation: 'Qual o orçamento?' } },
      { key: { remoteJid: lid, id: 'media' }, messageTimestamp: 1700000060,
        message: { imageMessage: { caption: 'Referência' } } },
      { key: { remoteJid: '123@g.us', id: 'group' }, message: { conversation: 'Oi' } }
    ] });
    assert.equal(crm.leads().length, 1);
    assert.equal(crm.get(lead.id).stage, 'qualificacao');
    assert.deepEqual(crm.messages(lead.id).map(item => [item.direction, item.body]), [
      ['in', 'Qual o valor do orçamento?'], ['out', 'Enviado pelo celular'],
      ['in', 'Qual o orçamento?'], ['in', '[Imagem] Referência']
    ]);
    assert.equal(await adapter.send(address, 'Olá'), 'outbound');
    const menu = { prompt: 'Quer ver o catálogo?', rows: [{ title: 'Sim', rowId: 'inbox:1:1' }] };
    assert.equal(await adapter.send(address, '1. Sim', null, menu), 'outbound');
    sockets[1].user = { id: '5511000000000@s.whatsapp.net' };
    let relayedId;
    sockets[1].relayMessage = async (jid, message, { messageId }) => {
      assert.equal(jid, address);
      assert.equal(message.listMessage.buttonText, 'Ver opções');
      assert.equal(message.listMessage.sections[0].rows[0].rowId, 'inbox:1:1');
      relayedId = messageId;
    };
    assert.equal(await adapter.send(address, '1. Sim', null, menu), relayedId);
    assert.ok(relayedId);

    sockets[1].ev.emit('connection.update', {
      connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } }
    });
    await waitFor(() => adapter.status().state === 'offline');
    assert.match(adapter.status().detail, /desvinculado/);
    assert.equal(sockets.length, 2);
  } finally {
    crm.close();
    await rm(authDir, { recursive: true, force: true });
  }
});

test('renova o QR após desvincular e arquiva apenas a sessão antiga', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'inbox-pairing-'));
  const authDir = join(directory, 'whatsapp-session');
  const database = join(directory, 'inbox.sqlite');
  const credentials = join(authDir, 'creds.json');
  const sockets = [];
  try {
    await mkdir(authDir);
    await writeFile(credentials, '{"registered":true}');
    await writeFile(database, 'banco preservado');
    const adapter = createWhatsApp({
      authDir,
      sync() {},
      load: async () => ({
        DisconnectReason, DEFAULT_CONNECTION_CONFIG,
        renderQr: value => QRCode.toDataURL(value),
        async useMultiFileAuthState() {
          const creds = await readFile(credentials, 'utf8')
            .then(JSON.parse, error => { if (error.code !== 'ENOENT') throw error; return {}; });
          return { state: { creds }, saveCreds: async () => {} };
        },
        makeSocket({ auth, browser, syncFullHistory }) {
          const socket = { ev: new EventEmitter(), auth, browser, syncFullHistory };
          sockets.push(socket);
          return socket;
        }
      })
    });
    await adapter.connect();
    assert.equal(sockets[0].auth.creds.registered, true);
    await assert.rejects(adapter.connect({ fresh: true }), { code: 'SESSION_BUSY' });
    sockets[0].ev.emit('connection.update', {
      connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } }
    });
    await waitFor(() => adapter.status().state === 'offline');
    assert.equal(adapter.status().code, 401);
    assert.equal(adapter.status().savedSession, true);
    await adapter.connect({ fresh: true });
    assert.deepEqual(sockets[1].auth.creds, {});
    assert.equal(sockets[1].browser[1], 'Chrome');
    assert.equal(sockets[1].syncFullHistory, true);
    const backup = (await readdir(directory)).find(name => name.startsWith('whatsapp-session-anterior-'));
    assert.equal(await readFile(join(directory, backup, 'creds.json'), 'utf8'), '{"registered":true}');
    assert.equal(await readFile(database, 'utf8'), 'banco preservado');
    sockets[1].ev.emit('connection.update', { qr: 'pareamento novo simulado' });
    await waitFor(() => adapter.status().state === 'pairing');
    assert.match(adapter.status().qr, /^data:image\/png;base64,/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test('closes a managed session if disconnect cancels initialization or the socket throws', async () => {
  const opened = Promise.withResolvers(), requested = Promise.withResolvers();
  let releases = 0, made = 0;
  const credentials = {
    state: { creds: {}, keys: { get() {}, set() {} } },
    close() { releases++; return Promise.resolve(); }
  };
  const create = (open, makeSocket) => createWhatsApp({
    sessionStore: { open },
    sync: () => assert.fail('Unexpected sync'),
    load: async () => ({
      DisconnectReason, DEFAULT_CONNECTION_CONFIG, makeSocket,
      useMultiFileAuthState: () => assert.fail('Unexpected file storage')
    })
  });
  const adapter = create(() => { requested.resolve(); return opened.promise; }, () => { made++; return {}; });
  const starting = adapter.connect();
  await requested.promise;
  const closing = adapter.disconnect();
  await assert.rejects(adapter.connect(), { code: 'SESSION_BUSY' });
  opened.resolve(credentials);
  await assert.rejects(starting, { code: 'CONNECTION_CANCELLED' });
  await closing;
  assert.equal(made, 0);
  assert.equal(releases, 1);

  const failed = create(async () => credentials, () => { throw new Error('local socket failure'); });
  await assert.rejects(failed.connect(), /local socket failure/);
  assert.equal(failed.status().state, 'offline');
  assert.equal(releases, 2);

  let ended = 0, viewed = 0;
  const partial = create(async () => credentials, () => {
    viewed++;
    return { ev: { on: () => { throw new Error('listener refused'); } }, end: () => { ended++; } };
  });
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(partial.connect(), /listener refused/);
  assert.equal(ended, 2);
  assert.equal(viewed, 2);
  assert.equal(releases, 4);
});


test('stops managed transport while a credential write is still draining and skips stale label lookups', async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers(), ended = Promise.withResolvers();
  const sockets = [];
  let authorized = true;
  const mapping = t.mock.fn(async () => '123@lid');
  const adapter = createWhatsApp({
    sessionStore: { async open() {
      return {
        state: { creds: {}, keys: { get() {}, set() {} } },
        async assertCurrent() { if (!authorized) throw new Error('stale-session'); },
        async saveCreds() { started.resolve(); await pending.promise; },
        async close() {}
      };
    } },
    sync: () => assert.fail('Unexpected sync'),
    load: async () => ({
      DisconnectReason, DEFAULT_CONNECTION_CONFIG,
      makeSocket() {
        const socket = { ev: new EventEmitter(),
          signalRepository: { lidMapping: { getLIDForPN: mapping } },
          end: () => ended.resolve()
        };
        sockets.push(socket);
        return socket;
      }
    })
  });
  await adapter.connect();
  const socket = sockets[0];
  socket.ev.emit('connection.update', { connection: 'open' });
  socket.ev.emit('creds.update');
  await started.promise;
  authorized = false;
  await assert.rejects(adapter.changeNativeLabel('5511000000000@s.whatsapp.net', 'label', true), /stale-session/);
  const stopped = adapter.disconnect();
  try {
    await Promise.race([ended.promise, setTimeout(250).then(() => assert.fail('socket waited for PostgreSQL'))]);
    assert.equal(adapter.status().state, 'offline');
    assert.equal(mapping.mock.callCount(), 0);
  } finally {
    pending.resolve();
    await stopped;
  }
});


test('a disconnect triggered while retry is announced cancels the scheduled connection', async () => {
  const sockets = [];
  const stopped = Promise.withResolvers();
  const adapter = createWhatsApp({
    sessionStore: { async open() {
      return { state: { creds: {}, keys: { get() {}, set() {} } }, async close() {} };
    } },
    onState({ state }) {
      if (state === 'reconnecting') stopped.resolve(adapter.disconnect());
    },
    sync() {},
    retryDelay: 1,
    load: async () => ({
      DisconnectReason, DEFAULT_CONNECTION_CONFIG,
      makeSocket() {
        const socket = { ev: new EventEmitter() };
        sockets.push(socket);
        return socket;
      }
    })
  });
  await adapter.connect();
  sockets[0].ev.emit('connection.update', {
    connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } }
  });
  await stopped.promise;
  await setTimeout(20);
  assert.equal(adapter.status().state, 'offline');
  assert.equal(sockets.length, 1);
});


test('transport and inbound persistence stop if disconnect wins after the database check', async () => {
  for (const effect of ['send', 'receive']) {
    const disconnected = Promise.withResolvers();
    const socket = new EventEmitter();
    let sends = 0, received = 0;
    const adapter = createWhatsApp({
      sessionStore: { async open() {
        return {
          state: { creds: {}, keys: { get() {}, set() {} } },
          async assertCurrent() {
            queueMicrotask(() => queueMicrotask(() => disconnected.resolve(adapter.disconnect())));
          },
          async close() {}
        };
      } },
      sync() { received++; },
      load: async () => ({
        DisconnectReason, DEFAULT_CONNECTION_CONFIG,
        makeSocket: () => ({ ev: socket, async sendMessage() { sends++; return { key: { id: 'simulated' } }; } })
      })
    });
    await adapter.connect();
    socket.emit('connection.update', { connection: 'open' });
    const address = '5511000000000@s.whatsapp.net';
    if (effect === 'send') await assert.rejects(adapter.send(address, 'test'), /Canal indispon/);
    else socket.emit('messages.upsert', { type: 'notify', messages: [
      { key: { id: 'incoming', remoteJid: address }, message: { conversation: 'test' } }
    ] });
    await disconnected.promise;
    assert.equal(adapter.status().state, 'offline');
    assert.equal(sends, 0);
    assert.equal(received, 0);
  }
});
