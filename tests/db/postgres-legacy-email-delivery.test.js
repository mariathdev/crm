import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { openEmailConfiguration, sealEmailConfiguration } from '../../src/email/vault.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { importLegacyEmail } from '../../src/db/legacy/email-import.js';
import { reconcileLegacyEmailDelivery } from '../../src/db/legacy/email-remote.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { filename, legacyEmailFixture, marker as mailMarker, messageOrdinal } from '../fixtures/legacy-email-fixture.js';

const runtimePassword = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG57_COPIA_PRIVADA';
const folder = marker + '-arquivo';
const reference = label => `<${marker}.${label}@example.test>`;
const address = 'mig57-secondary@example.test';
const validity = '1759507313';

function insert(db, table, row) {
  const fields = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`).run(...Object.values(row));
}

async function fixture(t) {
  const source = await legacyEmailFixture(t);
  const { directory, peerDirectory, peer, defaultMail, peerMail } = source;
  const mailKeys = new Map([['default', directory], [peer, peerDirectory]].map(([id, path]) =>
    [id, readFileSync(join(path, 'email-vault.key'))]));
  t.after(() => { for (const key of mailKeys.values()) key.fill(0); });
  const cases = edit(directory, filename, db => {
    const outgoing = db.prepare('SELECT * FROM email_messages WHERE id=?').get(defaultMail.outgoing.id);
    const mailbox = db.prepare('SELECT * FROM email_accounts WHERE id=?').get(defaultMail.imap.id);
    const key = mailKeys.get('default');
    const plaintext = openEmailConfiguration('default', key, mailbox.encrypted);
    const otherBox = randomUUID();
    try {
      const encrypted = sealEmailConfiguration('default', key, { ...JSON.parse(plaintext), name: marker, email: address });
      insert(db, 'email_accounts', { ...mailbox, id: otherBox, name: marker, email: address, encrypted });
    } finally { plaintext.fill(0); }
    for (const box of [mailbox.id, otherBox]) {
      db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(box, folder, validity, 100, 0);
    }
    db.prepare("UPDATE email_cursors SET last_uid=520322 WHERE account_id=? AND folder='INBOX'").run(mailbox.id);
    let uid = 1;
    const copyPosition = () => ({ folder, uidvalidity: validity, uid: uid++ });
    const add = (label, change) => {
      const id = randomUUID();
      insert(db, 'email_messages', { ...outgoing, id, message_id: reference(label), subject: marker, text: marker,
        status: 'accepted', sent_copy_status: 'pending', in_reply_to: null, ...change });
      return id;
    };
    const remote = (label, change) => add(label, { status: 'sent', sent_copy_status: null, actor_user_id: null,
      actor_user_name: null, lead_id: null, ...copyPosition(), ...change });
    return {
      linked: add('linked'), remote: remote('linked'),
      sameRow: add('same-row', copyPosition()),
      failedCopy: add('failed-copy', { ...copyPosition(), sent_copy_status: 'failed' }),
      interrupted: add('interrupted', { status: 'sending', sent_copy_status: null }),
      uncertain: add('uncertain', { status: 'uncertain', sent_copy_status: null }), uncertainRemote: remote('uncertain'),
      failed: add('failed', { status: 'failed', sent_copy_status: null }),
      failedConflict: add('failed-conflict', { status: 'failed', ...copyPosition() }),
      failedRecordedCopy: add('failed-record', { status: 'failed' }),
      duplicate: add('duplicate'), duplicateRemote: remote('duplicate'),
      withheld: remote('duplicate', { status: 'unknown-source' }),
      mismatch: add('mismatch'), mismatchRemote: remote('mismatch', { text: marker + '-diferente' }),
      time: add('time'), timeRemote: remote('time', { date: at(2) }),
      inbox: add('inbox', { folder: 'INBOX', uidvalidity: '3471703518', uid: 520322 }),
      sender: remote('sender', { from_json: JSON.stringify([{ address }]) }),
      otherBox: add('other-box'),
      otherBoxRemote: remote('other-box', { account_id: otherBox, from_json: JSON.stringify([{ address }]) }),
      otherCompany: add('other-company'),
      inboundConflict: add('inbound', { direction: 'in', status: 'received', sent_copy_status: 'stored' }),
      localSent: add('local-sent', { status: 'sent', sent_copy_status: null })
    };
  });
  edit(peerDirectory, filename, db => db.prepare('UPDATE email_messages SET message_id=?, direction=?, status=? WHERE id=?')
    .run(reference('other-company'), 'out', 'sent', peerMail.nativeReceived.id));
  return { ...source, mailKeys, cases };
}

test('reconciles a send only in its authenticated mailbox and replays the evidence after restore', {
  skip: !(runtimePassword && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, password) => new pg.Pool({ host: 'postgres-fixture', database, user, password, max: 1,
      connectionTimeoutMillis: 5000, statement_timeout: 15000 });
    return { pool: connect('crm_runtime', runtimePassword), auditPool: connect('crm_backup', backupPassword) };
  };
  const main = ports('crm_email_delivery_fixture'), restored = ports('crm_email_delivery_restore_fixture');
  t.after(() => Promise.all([...Object.values(main), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, defaultMail, peerMail, mailKeys, cases } = await fixture(t);
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const key = randomBytes(32);
  t.after(() => key.fill(0));
  const getKey = ({ keyId }) => { assert.equal(keyId, 'historical-delivery'); return key; };
  const getActiveKey = t.mock.fn(() => assert.fail('A prova abriu a chave ativa.'));
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A prova consultou um provedor.'));
  const transports = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const load = (workspaceId, ports = main) => reconcileLegacyEmailDelivery({ ...ports, keyProvider: { getKey, getActiveKey } },
    directory, manifest, { workspaceId, asOf: Date.parse(at(4)) });
  const result = (report, id, path = directory) => report.messages.find(row => row.ordinal === messageOrdinal(path, id));
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => mailKeys.get(workspaceId) };

  await assert.rejects(load('default', { ...main, auditPool: restored.auditPool }), error => {
    assert.equal(error.code, 'EMAIL_DELIVERY_RECONCILIATION_FAILED');
    assert.equal(error.reason, 'EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH');
    assert.equal(error.cause, undefined);
    return true;
  });
  for (const workspaceId of ['default', peer]) await importLegacyMemberships(main.pool, identity, workspaceId);
  const incomplete = await load('default');
  assert.equal(result(incomplete, cases.interrupted).delivery, 'unverified');
  assert.equal(result(incomplete, cases.interrupted).recordedDelivery, 'sending');
  await importLegacyEmail({ ...main, keyProvider: { getKey, getActiveKey: () => ({ id: 'historical-delivery', key }) }, legacyCustody },
    directory, manifest);

  const report = await load('default'), other = await load(peer);
  const find = id => result(report, id);
  assert.deepEqual(report.totals, { source: 28, archived: 27, cursors: 5, cursorsArchived: 5, corroborated: 5,
    pending: 19, not_applicable: 2, recorded: 2 });
  assert.deepEqual(find(defaultMail.outgoing.id), { ordinal: messageOrdinal(directory, defaultMail.outgoing.id),
    delivery: 'accepted', recordedDelivery: 'accepted', recordedCopy: 'stored', status: 'recorded' });
  assert.equal(find(defaultMail.pending.id).delivery, 'accepted');
  assert.equal(find(defaultMail.pending.id).code, 'sent_copy_not_corroborated');
  assert.deepEqual(find(cases.linked), { ordinal: messageOrdinal(directory, cases.linked), delivery: 'accepted',
    recordedDelivery: 'accepted', recordedCopy: 'pending', status: 'corroborated', copyOrdinal: messageOrdinal(directory, cases.remote),
    copyObservation: 'imap', historicalSentFolder: 'unrecorded' });
  assert.equal(find(cases.remote).delivery, 'sent_observed');
  assert.equal(find(cases.sameRow).remotePosition, 'imap');
  assert.equal(find(cases.sameRow).copyOrdinal, undefined);
  assert.equal(find(cases.failedCopy).remotePosition, 'imap');
  assert.equal(find(cases.failedCopy).recordedCopy, 'failed');
  assert.equal(find(cases.interrupted).delivery, 'interrupted');
  assert.equal(find(cases.uncertain).delivery, 'uncertain');
  assert.equal(find(cases.failed).delivery, 'failed');
  assert.equal(find(cases.failed).status, 'recorded');
  const reasons = { sameRow: 'sent_copy_payload_unrecorded', failedCopy: 'sent_copy_payload_unrecorded',
    interrupted: 'delivery_result_inconclusive',
    uncertain: 'sent_copy_delivery_conflict', failedConflict: 'sent_copy_delivery_conflict',
    failedRecordedCopy: 'sent_copy_delivery_conflict', duplicate: 'sent_copy_ambiguous',
    withheld: 'delivery_message_archive_missing', mismatch: 'sent_copy_content_mismatch', time: 'sent_copy_time_mismatch',
    inbox: 'sent_copy_inbox', sender: 'sent_copy_sender_unverified', otherBox: 'sent_copy_outside_mailbox',
    otherCompany: 'sent_copy_not_corroborated', inboundConflict: 'sent_copy_direction_conflict', localSent: 'sent_copy_position_unverified' };
  for (const [label, code] of Object.entries(reasons)) assert.equal(find(cases[label]).code, code, label);
  assert.equal(find(cases.otherBox).copyOrdinal, undefined);
  assert.equal(result(other, peerMail.nativeReceived.id, peerDirectory).code, 'native_grant_unverified');
  for (const proof of [report, other]) {
    assert.ok(proof.sendPaused && proof.synchronizationPaused && proof.nativeActivationPaused && proof.publicationPaused);
    for (const value of [marker, mailMarker, address, validity, defaultMail.imap.id, peerMail.native.id, 'historical-delivery']) {
      assert.ok(!JSON.stringify(proof).includes(value));
    }
  }

  const pool = { async connect() {
    const client = await main.pool.connect();
    return { release: discard => client.release(discard), async query(sql, args) {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.email_messages m') && result.rows[0]?.tag) result.rows[0].tag[0] ^= 1;
      return result;
    } };
  } };
  await assert.rejects(load('default', { ...main, pool }), error => {
    assert.equal(error.reason, 'RECORD_ENVELOPE_INVALID');
    assert.equal(error.position.stage, 'message');
    assert.equal(error.position.workspaceId, 'default');
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  });
  const listener = await restored.pool.connect();
  try {
    await listener.query('LISTEN crm_test_email_delivery_restore_complete');
    const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
    console.log('PostgreSQL: histórico de envio de e-mail pronto para exportação.');
    await ready;
  } finally { listener.release(); }
  assert.deepEqual(await load('default', restored), report);
  assert.deepEqual(await load(peer, restored), other);
  assert.equal(getActiveKey.mock.callCount(), 0);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], transports);
});
