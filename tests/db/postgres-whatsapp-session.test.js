import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_CONNECTION_CONFIG, DisconnectReason, proto } from 'baileys';
import { createWhatsApp } from '../../src/whatsapp/index.js';
import test from 'node:test';
import pg from 'pg';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createWhatsAppChannelConfiguration } from '../../src/db/whatsapp/channel-configuration.js';
import { createPostgresWhatsAppAuth } from '../../src/db/whatsapp/postgres-auth.js';
import { createWhatsAppManualDelivery } from '../../src/db/whatsapp/manual-delivery.js';
import { createDurableManualSend } from '../../src/db/send/durable-manual.js';
import { createManualSendAuthorization, createManualSendWorker } from '../../src/db/send/manual-worker.js';
import { createSendIntentRepository } from '../../src/db/send/intents.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { createWhatsAppInboxProjector, createWhatsAppInboundReceipts } from '../../src/db/whatsapp/inbound-receipts.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createInboxContactAuthority } from '../../src/db/inbox/contact-authority.js';
import { createInboxContactAddresses } from '../../src/db/inbox/contact-addresses.js';
import { canAccessLead } from '../../src/auth/permissions.js';

const password = process.env.CRM_TEST_PG_PASSWORD;

function writerWithLock(pool, beforeQuery, afterQuery) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: discard => client.release(discard),
      async query(sql, values) {
        beforeQuery?.(sql);
        const result = await client.query(sql, values);
        if (sql === 'BEGIN') await client.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
        afterQuery?.(sql, result);
        return result;
      }
    };
  } };
}

test('persists scoped Baileys credentials and fenced key batches through PostgreSQL restore', {
  skip: !password && 'Requer o PostgreSQL do verificador Compose.', timeout: 95000
}, async t => {
  const connect = database => new pg.Pool({
    host: 'postgres-fixture', database, user: 'crm_runtime', password, max: 5,
    connectionTimeoutMillis: 5000, statement_timeout: 15000
  });
  const primary = connect('crm_whatsapp_catalog_fixture');
  const backup = connect('crm_whatsapp_catalog_restore_fixture');
  t.after(() => Promise.all([primary.end(), backup.end()]));
  const master = randomBytes(32);
  t.after(() => master.fill(0));
  const keyId = 'synthetic-session-fixture';
  const key = ({ workspaceId, purpose }) => createHmac('sha256', master).update(JSON.stringify([workspaceId, purpose])).digest();
  const keyProvider = { getActiveKey: scope => ({ id: keyId, key: key(scope) }), getKey: scope => scope.keyId === keyId ? key(scope) : undefined };
  const local = createWhatsAppChannelConfiguration(keyProvider);
  const encryption = createRecordEncryption(keyProvider);
  const inbound = createWhatsAppInboundReceipts(keyProvider);
  const auth = (pool, withInbound = false) => createPostgresWhatsAppAuth({ pool, keyProvider, requireChannel: local.requireAvailable,
    ...(withInbound && { receiveInbound: inbound.receive }) });
  const writer = writerWithLock(primary), restoredWriter = writerWithLock(backup);
  const peer = randomUUID(), channelId = randomUUID(), emptyChannel = randomUUID();
  const firstRecord = 'WA_SESSION_SYNTHETIC_CREDS';
  const firstKeyId = 'WA_SESSION_SYNTHETIC_KEY_ID';
  const firstKey = Buffer.from('WA_SESSION_SYNTHETIC_PAYLOAD');
  const secondKey = Buffer.from('WA_SESSION_SYNTHETIC_OTHER');
  const privateLabel = 'WA_SESSION_SYNTHETIC_LID';
  const live = auth(writer);

  for (const workspace of ['default', peer]) {
    await withWorkspaceTransaction(writer, workspace, async tx => {
      const proof = await encryption.seal({ workspaceId: workspace, purpose: 'test-workspace', recordId: 'name' }, { synthetic: true });
      await tx.query(`INSERT INTO crm.auth_workspace_catalog (id,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6)`,
        [workspace, proof.version, proof.keyId, proof.nonce, proof.tag, proof.ciphertext]);
      await local.mutate(tx, workspace, { action: 'create', id: channelId, input: { name: 'Sessao sintetica' } }, new Set());
      if (workspace === 'default') await local.mutate(tx, workspace,
        { action: 'create', id: emptyChannel, input: { name: 'Sessao a renovar' } }, new Set());
    });
  }
  await assert.rejects(live.open('default', randomUUID()), { status: 409 });
  const first = await live.open('default', channelId);
  assert.equal(first.state.creds.registered, false);
  first.state.creds.platform = firstRecord;
  await first.saveCreds();
  await first.state.keys.set({ session: { [firstKeyId]: firstKey },
    'lid-mapping': { [privateLabel]: 'WA_SESSION_SYNTHETIC_NUMBER' },
    'app-state-sync-key': { custom: { keyData: firstKey } } });
  assert.deepEqual((await first.state.keys.get('app-state-sync-key', ['custom'])).custom.keyData, firstKey);

  const replacement = await live.open('default', channelId);
  assert.equal(replacement.state.creds.platform, firstRecord);
  await assert.rejects(first.saveCreds(), { code: 'WHATSAPP_SESSION_STALE' });
  await assert.rejects(first.state.keys.set({ session: { [firstKeyId]: secondKey } }), { code: 'WHATSAPP_SESSION_STALE' });
  await first.close();
  assert.deepEqual((await replacement.state.keys.get('session', [firstKeyId]))[firstKeyId], firstKey);
  assert.equal((await replacement.state.keys.get('lid-mapping', [privateLabel]))[privateLabel], 'WA_SESSION_SYNTHETIC_NUMBER');
  const peerPort = await live.open(peer, channelId);
  assert.equal((await peerPort.state.keys.get('session', [firstKeyId]))[firstKeyId], null);
  await peerPort.state.keys.set({ session: { [firstKeyId]: secondKey } });
  await withWorkspaceTransaction(writer, 'default', async tx => {
    await local.mutate(tx, 'default', { action: 'update', id: channelId, input: { paused: true } }, new Set());
    await live.suspendChannel(tx, 'default', channelId);
  });
  await assert.rejects(replacement.state.keys.get('session', [firstKeyId]), { code: 'WHATSAPP_SESSION_STALE' });
  await assert.rejects(live.open('default', channelId), { status: 409 });
  await withWorkspaceTransaction(writer, 'default', tx => local.mutate(tx, 'default',
    { action: 'update', id: channelId, input: { paused: false } }, new Set()));
  await assert.rejects(replacement.saveCreds(), { code: 'WHATSAPP_SESSION_STALE' });

  let writes = 0;
  const interrupt = auth(writerWithLock(primary, sql => {
    if (sql.includes('INSERT INTO crm.whatsapp_session_keys') && ++writes === 2) throw new Error('interrupted batch');
  }));
  const newer = await interrupt.open('default', channelId);
  await assert.rejects(newer.state.keys.set({ session: { [firstKeyId]: secondKey, aborted: secondKey } }), /interrupted batch/);
  assert.deepEqual(await newer.state.keys.get('session', [firstKeyId, 'aborted']),
    { [firstKeyId]: firstKey, aborted: null });
  await newer.state.keys.set({ session: { removed: secondKey } });
  await newer.state.keys.set({ session: { removed: null } });
  assert.equal((await newer.state.keys.get('session', ['removed'])).removed, null);

  const { rows: [snapshot] } = await withWorkspaceTransaction(writer, 'default', async tx => {
    const proof = await tx.query(`SELECT owner_id AS "ownerId", generation, restore_paused AS "held"
      FROM crm.whatsapp_session_state WHERE channel_id=$1`, [channelId]);
    const { rows } = await tx.query('SELECT DISTINCT workspace_id FROM crm.whatsapp_session_keys');
    assert.deepEqual(rows, [{ workspace_id: 'default' }]);
    return proof;
  });
  const registeredAccount = '5511000000020@s.whatsapp.net';
  const activate = async session => {
    session.state.creds.me = { id: '5511000000020:7@s.whatsapp.net' };
    session.state.creds.account = proto.ADVSignedDeviceIdentity.create({
      accountSignatureKey: Buffer.alloc(32, 1), accountSignature: Buffer.alloc(64, 2),
      deviceSignature: Buffer.alloc(64, 3), details: Buffer.from([1])
    });
    session.state.creds.signalIdentities = [{ identifier: { name: '5511000000020', deviceId: 0 }, identifierKey: Buffer.alloc(32, 4) }];
    await session.saveCreds();
  };
  const received = { channel: 'whatsapp', direction: 'in', textOnly: true, address: '5511000000021@s.whatsapp.net',
    externalId: 'WA_INBOUND_SYNTHETIC_PROVIDER_ID', body: 'WA_INBOUND_SYNTHETIC_TEXT',
    createdAt: '2025-03-10T00:00:00.000Z', live: true };
  const incoming = auth(writer, true);
  const peerIn = await incoming.open(peer, channelId);
  await assert.rejects(peerIn.captureIncoming([received], registeredAccount), { code: 'WHATSAPP_SESSION_STALE' });
  await activate(peerIn);
  assert.deepEqual(await peerIn.captureIncoming([received], registeredAccount), { received: 1, duplicate: 0 });

  const renew = await incoming.open('default', emptyChannel);
  await activate(renew);
  await assert.rejects(renew.captureIncoming([received], '5511000000999@s.whatsapp.net'), { code: 'WHATSAPP_SESSION_STALE' });
  const parallel = await Promise.all([
    renew.captureIncoming([received], registeredAccount),
    renew.captureIncoming([received], registeredAccount)
  ]);
  assert.deepEqual(parallel.map(result => result.received).sort(), [0, 1]);
  const asLid = { ...received, address: '5511000000031@lid', alternate: received.address, live: false };
  const lidOnly = { ...asLid, alternate: undefined };
  await assert.rejects(renew.captureIncoming([lidOnly], registeredAccount), { code: 'WHATSAPP_INBOUND_ADDRESS_REVIEW' });
  assert.deepEqual(await renew.captureIncoming([asLid], registeredAccount), { received: 0, duplicate: 1 });
  assert.deepEqual(await renew.captureIncoming([lidOnly], registeredAccount), { received: 0, duplicate: 1 });
  assert.deepEqual(await renew.captureIncoming([...Array(65).fill({ channel: 'whatsapp' }), asLid], registeredAccount),
    { received: 0, duplicate: 1 });
  assert.deepEqual(await renew.captureIncoming(Array(66).fill(received), registeredAccount), { received: 0, duplicate: 66 });
  let connectedChecks = 0;
  assert.deepEqual(await renew.captureIncoming(Array(66).fill(received), registeredAccount, () => ++connectedChecks <= 3),
    { received: 0, duplicate: 64 });
  const second = { ...received, externalId: 'WA_INBOUND_SYNTHETIC_ROLLBACK' };
  await assert.rejects(renew.captureIncoming([second, { ...received, body: 'inconsistent' }], registeredAccount),
    { code: 'WHATSAPP_INBOUND_CONFLICT' });
  assert.deepEqual(await renew.captureIncoming([second], registeredAccount), { received: 1, duplicate: 0 });
  assert.deepEqual(await renew.captureIncoming([{ ...received, direction: 'out' }, { ...received, textOnly: false }], registeredAccount),
    { received: 0, duplicate: 0 });
  await renew.state.keys.set({ session: { discarded: secondKey } });
  const fresh = await incoming.open('default', emptyChannel, { fresh: true });
  await assert.rejects(renew.state.keys.get('session', ['discarded']), { code: 'WHATSAPP_SESSION_STALE' });
  await assert.rejects(renew.captureIncoming([received], registeredAccount), { code: 'WHATSAPP_SESSION_STALE' });
  assert.equal((await fresh.state.keys.get('session', ['discarded'])).discarded, null);
  await activate(fresh);
  assert.deepEqual(await fresh.captureIncoming([{ ...lidOnly, createdAt: undefined }], registeredAccount), { received: 0, duplicate: 1 });

  const contactAddresses = createInboxContactAddresses(keyProvider);
  const inbox = pool => ({
    contactAddresses,
    repository: createContactMessageRepository({ pool, keyProvider, readLookupKeyIds: () => [keyId] }),
    authority: createInboxContactAuthority({ pool, keyProvider })
  });
  const primaryInbox = inbox(writer), restoredInbox = inbox(restoredWriter);
  const contact = '92';
  const project = (pool, ports, workspaceId) => withWorkspaceTransaction(pool, workspaceId,
    tx => inbound.projectNext(tx, workspaceId, createWhatsAppInboxProjector({ workspaceId, ...ports })));
  const checkAuthority = (pool, ports, workspaceId) => withWorkspaceTransaction(pool, workspaceId,
    tx => ports.authority.getInTransaction(tx, workspaceId, contact));
  for (const workspace of ['default', peer]) {
    await withWorkspaceTransaction(writer, workspace, async tx => {
      await primaryInbox.repository.createContactInTransaction(tx, workspace, { id: contact, channel: 'whatsapp',
        address: received.address, name: 'WA_INBOUND_SYNTHETIC_CONTACT' });
      await primaryInbox.authority.registerInTransaction(tx, workspace, contact,
        { assignedUserId: 'owner', assignedUserName: 'Titular sintético', suppressed: false });
      await contactAddresses.insert(tx, workspace, contact, 'whatsapp', received.address);
    });
  }
  const projector = createWhatsAppInboxProjector({ workspaceId: 'default', ...primaryInbox });
  const denied = await withWorkspaceTransaction(writer, 'default', tx => inbound.projectNext(tx, 'default', async (operation, receipt) => {
    assert.ok(await projector(operation, receipt));
    throw Object.assign(new Error('interrupted projection'), { code: 'RECORD_ENVELOPE_INVALID' });
  }));
  assert.equal(denied, false);
  assert.equal(await primaryInbox.repository.countMessages('default', contact), 0);
  assert.equal(await project(writer, primaryInbox, 'default'), true);
  await withWorkspaceTransaction(writer, 'default', async tx => {
    const rescheduled = await tx.query(`UPDATE crm.whatsapp_inbound_receipts SET projection_due_at=statement_timestamp()
      WHERE workspace_id='default' AND projection_failure='record_invalid' RETURNING workspace_id`);
    assert.equal(rescheduled.rowCount, 1);
  });
  const retries = await Promise.all([project(writer, primaryInbox, 'default'), project(writer, primaryInbox, 'default')]);
  assert.deepEqual(retries.sort(), [false, true]);
  assert.equal(await project(writer, primaryInbox, peer), true);
  assert.equal(await primaryInbox.repository.countMessages('default', contact), 2);
  assert.equal(await primaryInbox.repository.countMessages(peer, contact), 1);
  const historyOptOut = { ...received, externalId: 'WA_INBOUND_SYNTHETIC_STOP_OLD', body: 'sair', live: false };
  await fresh.captureIncoming([historyOptOut], registeredAccount);
  assert.equal(await project(writer, primaryInbox, 'default'), true);
  assert.equal((await checkAuthority(writer, primaryInbox, 'default')).suppressed, false);
  await fresh.captureIncoming([{ ...historyOptOut, externalId: 'WA_INBOUND_SYNTHETIC_STOP_LIVE', live: true }], registeredAccount);
  assert.equal(await project(writer, primaryInbox, 'default'), true);
  assert.equal((await checkAuthority(writer, primaryInbox, 'default')).suppressed, true);
  assert.equal((await checkAuthority(writer, primaryInbox, peer)).suppressed, false);
  const ambiguousLocalId = '5511000000132@lid';
  await withWorkspaceTransaction(writer, 'default', async tx => {
    await primaryInbox.repository.createContactInTransaction(tx, 'default', { id: '93', channel: 'whatsapp',
      address: ambiguousLocalId, name: 'WA_INBOUND_SYNTHETIC_LID_CONTACT' });
    await primaryInbox.authority.registerInTransaction(tx, 'default', '93',
      { assignedUserId: 'owner', assignedUserName: 'Titular sintético', suppressed: false });
    await contactAddresses.insert(tx, 'default', '93', 'whatsapp', ambiguousLocalId);
  });
  await fresh.captureIncoming([{ ...received, externalId: 'WA_INBOUND_SYNTHETIC_UNMATCHED',
    address: ambiguousLocalId }], registeredAccount);
  assert.equal(await project(writer, primaryInbox, 'default'), false);
  assert.equal(await primaryInbox.repository.countMessages('default', '93'), 0);
  await fresh.close();

  const member = { id: randomUUID(), permissions: ['inbox.view'] };
  const operator = { id: 'owner', permissions: ['inbox.view'] };
  const mayRead = (user, authority) => canAccessLead(user, { id: Number(contact), assigned_user_id: authority.assignedUserId });
  let portfolio = await checkAuthority(writer, primaryInbox, 'default');
  assert.equal(mayRead(operator, portfolio), true);
  assert.equal(mayRead(member, portfolio), false);
  await withWorkspaceTransaction(writer, 'default', tx => primaryInbox.authority.assignInTransaction(tx, 'default',
    contact, 'owner', { id: member.id, name: 'Membro sintético' }));
  portfolio = await checkAuthority(writer, primaryInbox, 'default');
  assert.equal(mayRead(operator, portfolio), false);
  assert.equal(mayRead(member, portfolio), true);

  const listener = await backup.connect();
  try {
    await listener.query('LISTEN crm_test_whatsapp_session_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(55_000) });
    console.log('PostgreSQL: sessoes de WhatsApp prontas para exportacao.');
    await ready;
  } finally { listener.release(); }

  const restored = auth(restoredWriter);
  const readFence = () => withWorkspaceTransaction(restoredWriter, 'default',
    async tx => (await tx.query(`SELECT owner_id AS "ownerId", generation, restore_paused AS "held"
      FROM crm.whatsapp_session_state WHERE channel_id=$1`, [channelId])).rows[0]);
  assert.deepEqual(await readFence(), snapshot);
  assert.equal(await withWorkspaceTransaction(restoredWriter, 'default', tx => inbound.verifyRestored(tx, 'default')), 5);
  const history = await restoredInbox.repository.page('default', contact);
  assert.equal(history.messages.length, 4);
  assert.equal(history.messages.filter(message => message.metadata.receivedKind === 'postgres:whatsapp-history').length, 1);
  assert.equal(mayRead(member, await checkAuthority(restoredWriter, restoredInbox, 'default')), true);
  assert.equal((await checkAuthority(restoredWriter, restoredInbox, 'default')).suppressed, true);
  const tamperedProof = writerWithLock(backup, null, (sql, result) => {
    if (sql.includes('JOIN crm.inbox_postgres_inbound i') && result.rows[0]) result.rows[0].tag[0] ^= 1;
  });
  await assert.rejects(withWorkspaceTransaction(tamperedProof, 'default', tx => inbound.verifyRestored(tx, 'default')),
    { code: 'RECORD_ENVELOPE_INVALID' });
  assert.equal(await withWorkspaceTransaction(restoredWriter, peer, tx => inbound.verifyRestored(tx, peer)), 1);
  const missing = connect('crm_whatsapp_inbound_missing');
  try {
    await assert.rejects(withWorkspaceTransaction(writerWithLock(missing), 'default',
      tx => inbound.verifyRestored(tx, 'default')), { code: 'WHATSAPP_INBOUND_INVALID' });
  } finally { await missing.end(); }
  const detached = connect('crm_whatsapp_inbound_detached');
  try {
    await assert.rejects(withWorkspaceTransaction(writerWithLock(detached), 'default',
      tx => inbound.verifyRestored(tx, 'default')), { code: 'RECORD_ENVELOPE_INVALID' });
  } finally { await detached.end(); }
  await assert.rejects(withWorkspaceTransaction(restoredWriter, 'default', async tx => {
    await tx.query('DELETE FROM crm.whatsapp_session_keys WHERE channel_id=$1', [channelId]);
    await restored.pauseRestored(tx, 'default');
  }), { code: 'WHATSAPP_SESSION_INVALID' });
  await assert.rejects(withWorkspaceTransaction(restoredWriter, 'default', async tx => {
    await tx.query(`UPDATE crm.whatsapp_session_keys SET tag=pg_catalog.set_byte(tag,0,pg_catalog.get_byte(tag,0)#1)
      WHERE channel_id=$1`, [channelId]);
    await restored.pauseRestored(tx, 'default');
  }), { code: 'RECORD_ENVELOPE_INVALID' });
  assert.deepEqual(await readFence(), snapshot);
  for (const workspace of ['default', peer]) {
    const count = workspace === 'default' ? 2 : 1;
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal(await withWorkspaceTransaction(restoredWriter, workspace, tx => restored.pauseRestored(tx, workspace)), count);
    }
  }
  assert.deepEqual(await readFence(), { generation: snapshot.generation, ownerId: null, held: true });
  await assert.rejects(restored.open('default', channelId), { code: 'WHATSAPP_SESSION_RESTORE_HELD' });
  await assert.rejects(restored.open('default', channelId, { fresh: true }), { code: 'WHATSAPP_SESSION_RESTORE_HELD' });
  const opened = await restored.open('default', channelId, { resumeRestored: true });
  assert.equal(opened.state.creds.platform, firstRecord);
  assert.deepEqual((await opened.state.keys.get('session', [firstKeyId]))[firstKeyId], firstKey);
  const other = await auth(restoredWriter, true).open(peer, channelId, { resumeRestored: true });
  assert.deepEqual(await other.captureIncoming([received], registeredAccount), { received: 0, duplicate: 1 });
  assert.deepEqual((await other.state.keys.get('session', [firstKeyId]))[firstKeyId], secondKey);
  await withWorkspaceTransaction(restoredWriter, 'default', tx => tx.query(`UPDATE crm.whatsapp_session_keys
    SET tag=pg_catalog.set_byte(tag,0,pg_catalog.get_byte(tag,0)#1) WHERE channel_id=$1`, [channelId]));
  await assert.rejects(opened.state.keys.get('session', [firstKeyId]), { code: 'RECORD_ENVELOPE_INVALID' });
  await withWorkspaceTransaction(restoredWriter, 'default', tx => tx.query(`UPDATE crm.whatsapp_session_state
    SET tag=pg_catalog.set_byte(tag,0,pg_catalog.get_byte(tag,0)#1) WHERE channel_id=$1`, [channelId]));
  await assert.rejects(withWorkspaceTransaction(restoredWriter, 'default', tx => restored.pauseRestored(tx, 'default')),
    { code: 'RECORD_ENVELOPE_INVALID' });
  assert.ok((await readFence()).ownerId);

  const sockets = [], cleanups = [], deliveries = [];
  const firstInbound = Promise.withResolvers();
  const adapter = createWhatsApp({
    sessionStore: { open: options => restored.open(peer, channelId, options) },
    retryDelay: 1,
    sync: events => { deliveries.push(...events); firstInbound.resolve(); },
    load: async () => ({
      DisconnectReason, DEFAULT_CONNECTION_CONFIG,
      useMultiFileAuthState: () => assert.fail('Unexpected file storage'),
      makeSocket({ auth }) {
        const socket = { auth, ev: new EventEmitter(),
          sendMessage: t.mock.fn(async () => ({ key: { id: 'simulated-provider-message' } })),
          end: () => { cleanups.push(socket); } };
        sockets.push(socket);
        return socket;
      }
    })
  });
  try {
    await adapter.connect();
    const connected = sockets[0];
    assert.deepEqual((await connected.auth.keys.get('session', [firstKeyId]))[firstKeyId], secondKey);
    connected.auth.creds.registered = true;
    connected.auth.creds.platform = firstRecord;
    connected.ev.emit('creds.update');
    connected.ev.emit('connection.update', {
      connection: 'close', lastDisconnect: { error: { output: { statusCode: DisconnectReason.restartRequired } } }
    });
    for (let tries = 0; sockets.length !== 2 && tries < 100; tries++) await delay(10);
    assert.equal(sockets.length, 2);
    const reconnected = sockets[1];
    assert.equal(reconnected.auth.creds.platform, firstRecord);
    assert.equal(reconnected.auth.creds.registered, true);
    reconnected.ev.emit('connection.update', { connection: 'open' });
    const simulatedAddress = '5511000000000@s.whatsapp.net';
    const receive = (socket, id) => socket.ev.emit('messages.upsert', { type: 'notify', messages: [{
      key: { id, remoteJid: simulatedAddress }, message: { conversation: 'PostgreSQL synthetic' }
    }] });
    receive(reconnected, 'accepted-before-pause');
    await firstInbound.promise;
    assert.deepEqual(deliveries.map(item => item.externalId), ['accepted-before-pause']);
    assert.equal(await adapter.send(simulatedAddress, 'intent'), 'simulated-provider-message');
    await restored.open(peer, channelId);
    await assert.rejects(adapter.send(simulatedAddress, 'stale intent'), { code: 'WHATSAPP_SESSION_STALE' });
    await adapter.disconnect();
    assert.equal(adapter.status().state, 'offline');
    assert.deepEqual(cleanups, [reconnected]);
    assert.equal(reconnected.sendMessage.mock.callCount(), 1);

    await adapter.connect();
    const delayed = sockets[2];
    delayed.ev.emit('connection.update', { connection: 'open' });
    await restored.open(peer, channelId);
    await assert.rejects(delayed.auth.keys.set({ session: { [firstKeyId]: firstKey } }), { code: 'WHATSAPP_SESSION_STALE' });
    await adapter.disconnect();
    assert.deepEqual(cleanups, [reconnected, delayed]);
    assert.equal(delayed.sendMessage.mock.callCount(), 0);

    await adapter.connect();
    const unauthorized = sockets[3];
    unauthorized.ev.emit('connection.update', { connection: 'open' });
    await restored.open(peer, channelId);
    receive(unauthorized, 'ignored-after-pause');
    for (let tries = 0; adapter.status().state !== 'offline' && tries < 100; tries++) await delay(10);
    assert.equal(adapter.status().state, 'offline');
    await adapter.disconnect();
    assert.deepEqual(deliveries.map(item => item.externalId), ['accepted-before-pause']);
  } finally { await adapter.disconnect(); }

  const committed = Promise.withResolvers();
  const liveIngress = auth(restoredWriter, true);
  let connected, acknowledge;
  const ingestAdapter = createWhatsApp({
    sessionStore: { async open(options) {
      const port = await liveIngress.open(peer, channelId, options);
      return { ...port, async captureIncoming(...args) {
        const result = await port.captureIncoming(...args);
        committed.resolve(result);
        return result;
      } };
    } },
    sync: () => assert.fail('Managed receipts cannot fall back to the ordinary sync path'),
    load: async () => ({
      DisconnectReason, DEFAULT_CONNECTION_CONFIG,
      makeSocket() {
        const ws = new EventEmitter();
        return (connected = { ev: new EventEmitter(), ws, user: { id: registeredAccount },
          sendMessage: t.mock.fn(async (address, message, { messageId }) => {
            assert.equal(address, received.address);
            assert.deepEqual(message, { text: 'WA_OUTBOUND_SYNTHETIC_SOCKET', linkPreview: null });
            acknowledge({ tag: 'ack', attrs: { id: messageId, from: address, class: 'message' } });
            return { key: { id: messageId, fromMe: true, remoteJid: address } };
          })
        });
      }
    })
  });
  try {
    await ingestAdapter.connect();
    connected.ev.emit('connection.update', { connection: 'open' });
    connected.ev.emit('messages.upsert', { type: 'notify', messages: [{
      key: { id: 'WA_INBOUND_SYNTHETIC_DIRECT', remoteJid: received.address },
      message: { conversation: 'WA_INBOUND_SYNTHETIC_SOCKET' }
    }] });
    assert.deepEqual(await committed.promise, { received: 1, duplicate: 0 });
    assert.equal(await withWorkspaceTransaction(restoredWriter, peer, tx => inbound.verifyRestored(tx, peer)), 2);
    const command = { accountId: registeredAccount, whatsappRecipient: received.address, body: 'WA_OUTBOUND_SYNTHETIC_SOCKET' };
    await assert.rejects(ingestAdapter.sendBoundText({ ...command, accountId: received.address }),
      { code: 'WHATSAPP_OUTBOUND_UNAVAILABLE' });
    assert.equal(connected.sendMessage.mock.callCount(), 0);
    const emitAck = event => connected.ws.emit('CB:ack,class:message', event);
    acknowledge = event => {
      emitAck({ ...event, attrs: { ...event.attrs, from: '5511987654320@s.whatsapp.net' } });
      connected.ws.emit('close');
    };
    await assert.rejects(ingestAdapter.sendBoundText(command), { code: 'WHATSAPP_OUTBOUND_RECEIPT_INVALID' });
    acknowledge = event => emitAck({ ...event, attrs: { ...event.attrs, error: '479' } });
    await assert.rejects(ingestAdapter.sendBoundText(command), { code: 'WHATSAPP_OUTBOUND_RECEIPT_INVALID' });
    acknowledge = emitAck;
    const result = await ingestAdapter.sendBoundText(command);
    assert.deepEqual(result, {
      accountId: registeredAccount, whatsappRecipient: received.address,
      providerReference: connected.sendMessage.mock.calls.at(-1).arguments[2].messageId
    });
    assert.equal(connected.ws.listenerCount('CB:ack,class:message'), 0);
    assert.equal(connected.ws.listenerCount('close'), 0);
    assert.equal(connected.sendMessage.mock.callCount(), 3);

    const registry = (workspaceId, id) => workspaceId === peer && id === channelId ? ingestAdapter : undefined;
    const delivery = createWhatsAppManualDelivery({ workspaceId: peer, configuration: local, adapterFor: registry });
    const otherCompany = createWhatsAppManualDelivery({ workspaceId: 'default', configuration: local, adapterFor: registry });
    const replyAuthority = {
      findActor: ({ actorId }) => ({ id: actorId, active: true, permissions: ['inbox.view', 'inbox.reply'] }),
      async findLead({ tx, workspaceId, leadId }) {
        const row = await restoredInbox.repository.readContactInTransaction(tx, workspaceId, leadId, { lock: true });
        const access = row && await restoredInbox.authority.getInTransaction(tx, workspaceId, leadId);
        return access && { ...row, assignedUserId: access.assignedUserId, optedOut: access.suppressed };
      },
      findDestination: delivery.findDestination,
      isSuppressed: ({ lead }) => lead.optedOut
    };
    const authorize = createManualSendAuthorization(replyAuthority);
    const recordConfirmation = ({ tx, workspaceId, message }) =>
      restoredInbox.repository.appendMessageInTransaction(tx, workspaceId, message.leadId, () => ({
        direction: 'out', body: message.body, externalId: message.providerReference, createdAt: new Date().toISOString(),
        metadata: { account: message.accountId, channelId: message.channelId, senderUserId: message.actorId, senderKind: 'human' }
      }));
    const createService = () => createDurableManualSend({ workspaceId: peer, pool: restoredWriter, keyProvider,
      authorize, send: delivery.send, recordConfirmation });
    const service = createService();
    const acceptedCommand = { commandId: randomUUID(), actorId: 'owner', leadId: contact, body: command.body, assertCurrent: () => {},
      resolveDelivery: () => withWorkspaceTransaction(restoredWriter, peer, async tx =>
        delivery.resolve(tx, await replyAuthority.findLead({ tx, workspaceId: peer, leadId: contact }))) };
    await assert.rejects(withWorkspaceTransaction(restoredWriter, 'default', async tx =>
      otherCompany.resolve(tx, await replyAuthority.findLead({ tx, workspaceId: 'default', leadId: contact }), channelId)), { status: 409 });

    const settled = await service.accept(acceptedCommand);
    assert.equal(settled.state, 'confirmed');
    assert.deepEqual(await createService().accept(acceptedCommand), settled);
    const peerHistory = await restoredInbox.repository.page(peer, contact);
    assert.equal(peerHistory.messages.filter(message => message.externalId === settled.externalId && message.direction === 'out').length, 1);
    const otherHistory = await restoredInbox.repository.page('default', contact);
    assert.ok(otherHistory.messages.every(message => message.externalId !== settled.externalId));

    acknowledge = () => connected.ws.emit('close');
    const unanswered = { ...acceptedCommand, commandId: randomUUID() };
    assert.equal((await service.accept(unanswered)).state, 'uncertain');
    assert.equal((await createService().accept(unanswered)).state, 'uncertain');
    assert.equal(connected.sendMessage.mock.callCount(), 5);
    const afterUncertain = await restoredInbox.repository.page(peer, contact);
    assert.deepEqual(afterUncertain.messages.map(message => message.id), peerHistory.messages.map(message => message.id));

    const intents = createSendIntentRepository({ pool: restoredWriter, keyProvider, recordConfirmation });
    const paused = await intents.enqueue(peer, { kind: 'manual-message', commandId: randomUUID(),
      availableAt: '1970-01-01T00:00:00.000Z', actorId: 'owner', leadId: contact, channelId,
      accountId: registeredAccount, body: command.body, whatsappRecipient: command.whatsappRecipient }, async () => {});
    await withWorkspaceTransaction(restoredWriter, peer, tx => local.mutate(tx, peer,
      { action: 'update', id: channelId, input: { paused: true } }, new Set()));
    const run = createManualSendWorker({ repository: intents, authorize, send: delivery.send });
    assert.deepEqual(await run(peer, { jobId: paused.jobId }), { jobId: paused.jobId, state: 'blocked', reason: 'destination_unavailable' });
    assert.equal(connected.sendMessage.mock.callCount(), 5);
    await withWorkspaceTransaction(restoredWriter, peer, tx => local.mutate(tx, peer,
      { action: 'update', id: channelId, input: { paused: false } }, new Set()));

    connected.user.id = received.address;
    await assert.rejects(ingestAdapter.sendBoundText({ ...command, accountId: received.address }), { code: 'WHATSAPP_SESSION_STALE' });
    assert.equal(connected.sendMessage.mock.callCount(), 5);
  } finally { await ingestAdapter.disconnect(); }
});
