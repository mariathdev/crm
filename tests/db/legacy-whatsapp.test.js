import assert from 'node:assert/strict';
import { appendFileSync, linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openCrm } from '../../src/crm.js';
import { inspectAcceptedLegacyChannelSources, inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { inventoryLegacyWhatsApp } from '../../src/db/legacy/whatsapp.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { channelsFile, inboxFile, legacyWorkflowFixture, mailbox } from '../fixtures/legacy-workflow-fixture.js';

const marker = 'MIG65_CANAL_PRIVADO';
const secondary = '11111111-1111-4111-8111-111111111111';
const archived = '22222222-2222-4222-8222-222222222222';
const peerOnly = '33333333-3333-4333-8333-333333333333';
const ownAccount = '5511987600065@s.whatsapp.net';
const peerAccount = '5511987600165@s.whatsapp.net';

function savedSession(directory, id) {
  const path = id === 'primary' ? join(directory, 'whatsapp-session') : join(directory, 'whatsapp-channels', id, 'session');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'creds.json'), `Conteúdo sintético incompatível com JSON. ${marker}`);
  return path;
}

function recordHistory(directory, rows) {
  const crm = openCrm(join(directory, inboxFile));
  try {
    for (const [id, [channelId, account]] of rows.entries()) {
      crm.receive({ channel: 'whatsapp', address: `55119876011${id}@s.whatsapp.net`, body: marker,
        channelId, account, externalId: `${marker}:${id}`, createdAt: at(1), suppressAutomation: true });
    }
    crm.receive({ channel: 'demo', address: 'demo-ignore', account: 'demo', channelId: 'demo', body: marker,
      externalId: 'demo:message', createdAt: at(1), suppressAutomation: true });
  } finally { crm.close(); }
}

async function fixture(t) {
  const source = await legacyWorkflowFixture(t);
  const { directory, peerDirectory, absent } = source;
  for (const [path, account] of [[directory, ownAccount], [peerDirectory, peerAccount]]) {
    edit(path, channelsFile, database => {
      database.exec(`ALTER TABLE whatsapp_channels ADD COLUMN name TEXT;
        CREATE TABLE channel_settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
      database.prepare("UPDATE whatsapp_channels SET name=?,paused=1 WHERE id='primary'").run(marker);
      const channel = database.prepare('INSERT INTO whatsapp_channels(id,account,archived,paused,created_at,updated_at,name) VALUES (?,?,?,?,?,?,?)');
      channel.run(secondary, account, 0, 0, at(0), at(4), marker);
      channel.run(archived, mailbox, 1, 1, at(0), at(4), marker);
      if (path === peerDirectory) channel.run(peerOnly, ownAccount, 0, 0, at(0), at(4), marker);
      database.prepare('INSERT INTO channel_settings VALUES (?,?)').run('default', secondary);
    });
  }
  recordHistory(directory, [[secondary, ownAccount], [secondary, peerAccount], [peerOnly, ownAccount], [undefined, mailbox],
    [undefined, ownAccount], [secondary, undefined], ['primary', mailbox], [archived, mailbox]]);
  recordHistory(peerDirectory, [[secondary, ownAccount], [secondary, peerAccount], [peerOnly, ownAccount]]);
  edit(directory, inboxFile, database => {
    const { lead_id: leadId } = database.prepare("SELECT lead_id FROM messages WHERE channel_id=? AND account=? LIMIT 1").get(secondary, ownAccount);
    database.prepare('INSERT INTO scheduled_messages(lead_id,due_at,body,account,channel_id) VALUES (?,?,?,?,?)')
      .run(leadId, at(6), marker, ownAccount, secondary);
    database.prepare('INSERT INTO whatsapp_scoped_addresses(scope,address,lead_id) VALUES (?,?,?)')
      .run(secondary, '1234567890@lid', leadId);
  });
  const primary = savedSession(directory, 'primary');
  savedSession(peerDirectory, secondary);
  savedSession(join(directory, 'workspaces', absent), 'primary');
  return { ...source, primary };
}

test('reconciles channel, account and historical route evidence within each accepted workspace', async t => {
  const { directory, peer, absent, unprovisioned } = await fixture(t);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O inventário acionou um provedor.'));
  const manifest = await inventoryLegacyCopy(directory);
  const report = await inventoryLegacyWhatsApp(directory, manifest);
  const [root] = report.workspaces, other = report.workspaces.find(row => row.workspaceId === peer);
  assert.ok(report.connectionsPaused && report.effectsPaused);
  assert.equal(root.source, 'present');
  assert.deepEqual(root.defaultSelection, { status: 'recorded', ordinal: 1 });
  assert.deepEqual(root.channels.map(row => [row.ordinal, row.kind, row.state, row.session]), [
    [1, 'secondary', 'active', 'missing'], [2, 'secondary', 'archived', 'missing'], [3, 'primary', 'paused', 'present_unverified']
  ]);
  assert.equal(other.channels[0].session, 'present_unverified');
  assert.equal(other.channels.at(-1).session, 'missing');
  assert.equal(root.legacyPrimarySession, null);
  assert.deepEqual(root.history.messages, { source: 'present', corroborated: 3, requiresReview: 5, issues: {
    reference_account_mismatch: 1, reference_channel_missing: 1, reference_account_ambiguous: 1,
    reference_account_only: 1, reference_account_unrecorded: 1
  } });
  assert.deepEqual(other.history.messages, { source: 'present', corroborated: 2, requiresReview: 1, issues: {
    reference_account_mismatch: 1
  } });
  assert.equal(root.channels[0].history.messages, 1);
  assert.equal(root.channels[0].history.scheduled, 1);
  assert.ok(root.channels[0].history.recipientScopes >= 1);
  assert.deepEqual(report.workspaces.find(row => row.workspaceId === absent).channels, []);
  assert.equal(report.workspaces.find(row => row.workspaceId === absent).legacyPrimarySession, 'present_unverified');
  assert.equal(report.workspaces.find(row => row.workspaceId === unprovisioned).source, 'unprovisioned');
  for (const value of [marker, ownAccount, peerAccount, mailbox, secondary, archived, peerOnly, directory, 'creds.json']) {
    assert.ok(!JSON.stringify(report).includes(value));
  }
  assert.deepEqual(await inventoryLegacyWhatsApp(directory, manifest), report);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  assert.equal(network.mock.callCount(), 0);
});

test('holds duplicate current accounts, invalid defaults and changed channel manifests', async t => {
  const { directory } = await fixture(t);
  const original = await inventoryLegacyCopy(directory);
  edit(directory, channelsFile, database => {
    database.prepare('UPDATE whatsapp_channels SET account=? WHERE id=?').run(mailbox, secondary);
    database.prepare("UPDATE channel_settings SET value=? WHERE key='default'").run(archived);
  });
  await assert.rejects(inventoryLegacyWhatsApp(directory, original), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const [report] = (await inventoryLegacyWhatsApp(directory, await inventoryLegacyCopy(directory))).workspaces;
  assert.deepEqual(report.defaultSelection, { status: 'requires_review' });
  assert.ok(report.channels[0].codes.includes('channel_active_account_ambiguous'));
  assert.ok(report.channels[2].codes.includes('channel_active_account_ambiguous'));
  assert.ok(!report.channels[1].codes.includes('channel_active_account_ambiguous'));
});

test('ignores redirected and multiply-linked session files and expires the metadata reader', async t => {
  const { directory, peerDirectory, primary } = await fixture(t);
  const redirected = join(directory, 'whatsapp-channels', secondary, 'session');
  mkdirSync(join(directory, 'whatsapp-channels', secondary), { recursive: true });
  symlinkSync(join(peerDirectory, 'whatsapp-channels', secondary, 'session'), redirected, 'junction');
  linkSync(join(primary, 'creds.json'), join(directory, 'credential-test-link'));
  const manifest = await inventoryLegacyCopy(directory);
  const [report] = (await inventoryLegacyWhatsApp(directory, manifest)).workspaces;
  assert.equal(report.channels[0].session, 'unverified');
  assert.equal(report.channels[2].session, 'unverified');
  const files = name => manifest.workspaces[0].databases.find(row => row.file === name);
  let expired;
  await inspectAcceptedLegacyChannelSources(directory, 'default', { channels: files(channelsFile), inbox: files(inboxFile) },
    (_, session) => { expired = session; assert.equal(session('../peer/credentials'), 'unverified'); });
  assert.throws(() => expired('primary'), { code: 'LEGACY_PATH_INVALID' });
});

test('refuses a session that changes during the filesystem evidence lease', async t => {
  const { directory, primary } = await fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const files = name => manifest.workspaces[0].databases.find(row => row.file === name);
  await assert.rejects(inspectAcceptedLegacyChannelSources(directory, 'default', { channels: files(channelsFile), inbox: files(inboxFile) },
    (_, session) => {
      assert.equal(session('primary'), 'present_unverified');
      appendFileSync(join(primary, 'creds.json'), ' mudança sintética');
      assert.throws(() => session('primary'), { code: 'LEGACY_COPY_CHANGED' });
    }), { code: 'LEGACY_COPY_CHANGED' });
});

test('keeps old imported dates and holds contradictory lead, schedule and recipient evidence', async t => {
  const { directory } = await fixture(t);
  edit(directory, inboxFile, database => {
    const received = database.prepare('SELECT lead_id FROM messages WHERE channel_id=? AND account=? ORDER BY id LIMIT 1').get(secondary, ownAccount);
    const archivedMessage = database.prepare('SELECT lead_id FROM messages WHERE channel_id=? LIMIT 1').get(archived);
    database.prepare("UPDATE messages SET created_at=?,received_kind='import' WHERE lead_id=?").run('2026-11-28T20:00:00.000Z', received.lead_id);
    database.prepare("UPDATE leads SET channel='demo' WHERE id=?").run(archivedMessage.lead_id);
    database.prepare('UPDATE scheduled_messages SET due_at=? WHERE lead_id=?').run('2026-11-28T20:00:00.000Z', received.lead_id);
    database.exec(`ALTER TABLE whatsapp_scoped_addresses RENAME TO previous_scopes;
      CREATE TABLE whatsapp_scoped_addresses(scope TEXT,address TEXT,lead_id INTEGER);
      INSERT INTO whatsapp_scoped_addresses SELECT * FROM previous_scopes;
      DROP TABLE previous_scopes;`);
    const add = database.prepare('INSERT INTO whatsapp_scoped_addresses VALUES (?,?,?)');
    add.run(secondary, '', received.lead_id);
    add.run(secondary, '1234567890@lid', received.lead_id);
  });
  const manifest = await inventoryLegacyCopy(directory);
  const [report] = (await inventoryLegacyWhatsApp(directory, manifest)).workspaces;
  assert.equal(report.channels[0].history.messages, 1);
  assert.equal(report.channels[1].history.messages, 0);
  assert.equal(report.history.messages.issues.reference_lead_unverified, 1);
  assert.equal(report.history.scheduled.issues.reference_predates_channel, 1);
  assert.equal(report.history.recipientScopes.issues.reference_recipient_invalid, 1);
  assert.equal(report.history.recipientScopes.issues.reference_recipient_ambiguous, 2);
  edit(directory, channelsFile, database => database.prepare('UPDATE whatsapp_channels SET created_at=? WHERE id=?').run(marker, secondary));
  const [invalid] = (await inventoryLegacyWhatsApp(directory, await inventoryLegacyCopy(directory))).workspaces;
  assert.ok(invalid.channels[0].codes.includes('channel_time_invalid'));
  assert.equal(invalid.history.messages.issues.reference_channel_time_unverified, 1);
});

test('exposes only an allowed diagnostic code from opaque source errors', async () => {
  let reads = 0;
  const manifest = { get formatVersion() { throw { get code() {
    return ++reads === 1 ? 'LEGACY_PATH_INVALID' : marker;
  } }; } };
  await assert.rejects(inventoryLegacyWhatsApp('', manifest), { code: 'LEGACY_PATH_INVALID' });
  assert.equal(reads, 1);
});
