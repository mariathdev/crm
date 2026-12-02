import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../../src/crm.js';
import { emailMessageCheckpoint, emailMessagePosition } from '../../src/db/email/messages.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyEmail } from '../../src/db/legacy/email-import.js';
import { reconcileLegacyEmailReplies } from '../../src/db/legacy/email-leads.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { clientAddress, filename, legacyEmailFixture, marker as mailMarker, messageOrdinal } from '../fixtures/legacy-email-fixture.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const runtimePassword = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG55_RESPOSTA_PRIVADA';
const reference = label => `<${label}.${marker}@example.test>`;
const batchSize = 2;

test('sanitizes a malformed reply request before reading any destination port', async () => {
  const ports = { get pool() { assert.fail('A seleção inválida consultou o destino.'); } };
  const options = { get workspaceId() { throw new Error(marker, { cause: new Error(marker) }); } };
  await assert.rejects(reconcileLegacyEmailReplies(ports, null, null, options), error => {
    assert.equal(error.code, 'EMAIL_REPLY_RECONCILIATION_FAILED');
    assert.deepEqual(error.position, { stage: 'source' });
    assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes(marker));
    return true;
  });
});

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), query: (sql, args) => query(client, sql, args) };
  } };
}

function copyMessage(database, original, changes) {
  const id = randomUUID();
  const row = { ...original, id, message_id: null, in_reply_to: null, uid: null, uidvalidity: null, folder: null,
    attachment_count: 0, subject: marker, text: marker, ...changes };
  const fields = Object.keys(row);
  database.prepare(`INSERT INTO email_messages (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
    .run(...Object.values(row));
  return id;
}

async function fixture(t) {
  const source = await legacyEmailFixture(t);
  const { directory, peerDirectory, defaultMail, peerMail } = source;
  const contactEmail = 'mig55-second@example.test';
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let alternate;
  try {
    alternate = crm.captureLead({ channel: 'email', address: contactEmail, email: contactEmail, name: marker, createdAt: at(1) });
  } finally { crm.close(); }
  const peerReference = reference('peer-only');
  const peerReply = edit(peerDirectory, filename, database => {
    database.prepare('UPDATE email_messages SET message_id=? WHERE id=?').run(peerReference, peerMail.nativeReceived.id);
    const parent = database.prepare('SELECT * FROM email_messages WHERE id=?').get(peerMail.nativeReceived.id);
    return copyMessage(database, parent, { in_reply_to: peerReference, date: at(4), created_at: at(4) });
  });
  const cases = edit(directory, filename, database => {
    const base = database.prepare('SELECT * FROM email_messages WHERE id=?').get(defaultMail.outgoing.id);
    const peers = email => JSON.stringify([{ address: email, name: marker }]);
    const parent = (header, changes) => copyMessage(database, base, {
      message_id: header, date: at(2), created_at: at(2), ...changes
    });
    const response = (reply, changes) => copyMessage(database, base, {
      in_reply_to: reply, date: at(3), created_at: at(3), ...changes
    });
    const outside = reference('other-mailbox');
    const wrongLead = reference('other-lead');
    const duplicate = reference('duplicate');
    const unavailable = reference('unavailable');
    const unverified = reference('no-lead-proof');
    const future = reference('future');
    const invalid = '<malformed..header@example.test>';
    const self = reference('self');
    parent(outside, { account_id: defaultMail.native.id });
    parent(wrongLead, { lead_id: alternate.id, to_json: peers(contactEmail) });
    parent(duplicate);
    const invalidDuplicate = parent(duplicate, { status: 'unknown-source-state' });
    parent(unavailable, { status: 'unknown-source-state' });
    parent(unverified, { to_json: peers('mig55-unlinked@example.test') });
    parent(future, { date: at(6), created_at: at(6) });
    parent(invalid);
    return {
      invalidDuplicate, absent: response(reference('absent')), wrongMailbox: response(outside), wrongWorkspace: response(peerReference),
      wrongLead: response(wrongLead), duplicate: response(duplicate), missingArchive: response(unavailable),
      unverifiedLead: response(unverified), future: response(future), invalid: response(invalid), self: response(self, { message_id: self })
    };
  });
  return { ...source, cases, peerReply };
}

test('corroborates same-mailbox replies under exact archive, contact and checkpoint proofs', {
  skip: !(runtimePassword && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, password) => new pg.Pool({ host: 'postgres-fixture', database, user, password, max: 1,
      connectionTimeoutMillis: 5000, statement_timeout: 15000 });
    return { pool: connect('crm_runtime', runtimePassword), auditPool: connect('crm_backup', backupPassword) };
  };
  const main = ports('crm_email_reply_fixture');
  const restored = ports('crm_email_reply_restore_fixture');
  t.after(() => Promise.all([...Object.values(main), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, unprovisioned, defaultMail, peerMail, cases, peerReply } = await fixture(t);
  const providerCalls = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A conciliação consultou um provedor.'));
  const manifest = await inventoryLegacyCopy(directory);
  const oldKeys = new Map([['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'email-vault.key'))]));
  const keys = new Map();
  t.after(() => { for (const key of [...oldKeys.values(), ...keys.values()]) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: 'first', key: getKey({ ...scope, keyId: 'first' }) }) };
  const noActive = t.mock.fn(() => assert.fail('A leitura consultou uma chave ativa.'));
  const readKeys = { getKey, getActiveKey: noActive };
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => oldKeys.get(workspaceId) };
  const load = (workspaceId, target = main) => reconcileLegacyEmailReplies({ ...target, keyProvider: readKeys },
    directory, manifest, { workspaceId, batchSize });
  const order = id => messageOrdinal(directory, id);
  const find = (report, id) => report.replies.find(row => row.ordinal === order(id));
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'EMAIL_REPLY_RECONCILIATION_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };
  let reports;

  await t.test('keeps unarchived messages pending and requires the audited database', async () => {
    await assert.rejects(load('default', { ...main, auditPool: restored.auditPool }),
      rejected('EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
    const partial = await load('default');
    assert.equal(partial.replies.length, 22);
    assert.ok(partial.replies.every(row => row.code === 'reply_source_archive_missing'));
    const store = await createFilesystemAttachmentStore(temporaryDirectory(t, 'follow-crm-mig55-media-').directory);
    await importLegacyInbox({ ...main, keyProvider, readLookupKeyIds: () => ['first'], store }, directory, manifest, { batchSize });
    await importLegacyEmail({ ...main, keyProvider, legacyCustody }, directory, manifest);
  });

  await t.test('returns exact target ordinals and retains ambiguous, cross-scope, malformed and future references', async () => {
    reports = await Promise.all(['default', peer, unprovisioned].map(workspaceId => load(workspaceId)));
    const [primary, other, empty] = reports;
    assert.deepEqual(primary.totals, { source: 22, archived: 20, corroborated: 1, pending: 12, unlinked: 9 });
    assert.deepEqual(find(primary, defaultMail.outgoing.id), { ordinal: order(defaultMail.outgoing.id), status: 'corroborated',
      targetOrdinal: order(defaultMail.imapReceived.id) });
    const peerOrdinal = id => messageOrdinal(peerDirectory, id);
    assert.deepEqual(other.replies.find(row => row.ordinal === peerOrdinal(peerReply)), {
      ordinal: peerOrdinal(peerReply), status: 'corroborated', targetOrdinal: peerOrdinal(peerMail.nativeReceived.id)
    });
    assert.deepEqual(empty.replies, []);
    const reasons = {
      absent: 'reply_target_missing', wrongWorkspace: 'reply_target_missing', wrongMailbox: 'reply_target_outside_mailbox',
      wrongLead: 'reply_target_lead_mismatch', duplicate: 'reply_reference_ambiguous', missingArchive: 'reply_target_archive_missing',
      unverifiedLead: 'reply_lead_proof_missing', future: 'reply_chronology_incompatible', invalid: 'reply_reference_invalid',
      self: 'reply_self_reference', invalidDuplicate: 'reply_source_archive_missing'
    };
    for (const [label, code] of Object.entries(reasons)) {
      assert.deepEqual(find(primary, cases[label]), { ordinal: order(cases[label]), status: 'pending', code }, label);
    }
    for (const value of [marker, mailMarker, clientAddress, reference('peer-only'), defaultMail.imapReceived.id, cases.self,
      'messageId', 'inReplyTo', 'leadId', 'keyId']) assert.ok(!JSON.stringify(reports).includes(value));
    assert.ok(reports.every(report => report.deliveryPaused));
  });

  await t.test('rejects a replaced envelope on the referenced message and changed proof before publication', async () => {
    const targetOrdinal = order(defaultMail.imapReceived.id);
    const pool = intercept(main.pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.email_messages m') && args[3] === targetOrdinal && result.rows[0]?.tag) result.rows[0].tag[0] ^= 1;
      return result;
    });
    await assert.rejects(load('default', { ...main, pool }), rejected('RECORD_ENVELOPE_INVALID', 'message'));
    let reads = 0;
    const auditPool = intercept(main.auditPool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      const proof = result.rows[0]?.workspaces;
      if (proof?.messages && ++reads === 2) proof.contacts = null;
      return result;
    });
    await assert.rejects(load('default', { ...main, auditPool }), rejected('EMAIL_LEAD_DESTINATION_MISMATCH', 'destination'));
    assert.equal(reads, 2);
  });

  await t.test('reconciles the restored relations under historical keys and rejects an extra checkpoint', async () => {
    assert.ok(reports);
    const listener = await restored.pool.connect();
    try {
      await listener.query('LISTEN crm_test_email_reply_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: respostas de e-mail prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const report of reports) assert.deepEqual(await load(report.workspaceId, restored), report);
    const extra = emailMessageCheckpoint(emailMessagePosition({ ...reports[0], ordinal: 999 }));
    await applyImportBatch(restored.pool, 'default', extra, () => 1);
    await assert.rejects(load('default', restored), rejected('EMAIL_LEAD_DESTINATION_MISMATCH', 'destination'));
    assert.equal(noActive.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], providerCalls);
  });
});
