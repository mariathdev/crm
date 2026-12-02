import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { openCrm } from '../../src/crm.js';
import { createArchivedEmailReader } from '../../src/db/email/messages.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { legacyContactBatchMetadata } from '../../src/db/legacy/contact-import.js';
import { importLegacyEmail } from '../../src/db/legacy/email-import.js';
import { importLegacyEmailContactAuthority, reconcileLegacyEmailLeads } from '../../src/db/legacy/email-leads.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { clientAddress, filename, legacyEmailFixture, marker as mailMarker, messageOrdinal } from '../fixtures/legacy-email-fixture.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const runtimePassword = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG54_LEAD_PRIVADO';
const peerEmail = 'mig54-peer@example.test';
const coordinate = { batchSize: 2 };

test('rejects invalid email lead options before reading the destination', async () => {
  const ports = { get pool() { assert.fail('A origem inválida acessou o banco.'); } };
  const privateOptions = { get workspaceId() { throw new Error(marker, { cause: new Error(marker) }); } };
  for (const options of [{ workspaceId: 'default', batchSize: 0 }, privateOptions]) {
    await assert.rejects(reconcileLegacyEmailLeads(ports, null, null, options), error => {
      assert.equal(error.code, 'EMAIL_LEAD_RECONCILIATION_FAILED');
      assert.deepEqual(error.position, { stage: 'source' });
      assert.equal(error.cause, undefined);
      assert.ok(!error.message.includes(marker));
      return true;
    });
  }
});

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

async function fixture(t) {
  const source = await legacyEmailFixture(t, { reuseLeadId: true });
  const { directory, peerDirectory, peerMail, defaultMail } = source;
  const inbox = openCrm(join(directory, 'inbox.sqlite'));
  const ambiguous = 'mig54-ambiguous@example.test';
  const estimated = 'mig54-estimated@example.test';
  let estimatedLead, ambiguousLead, lateLead;
  try {
    const capture = (channel, address, email, createdAt = at(1)) =>
      inbox.captureLead({ channel, address, email, createdAt, name: marker });
    ambiguousLead = capture('email', ambiguous, ambiguous);
    capture('demo', 'test-ambiguous', ambiguous);
    estimatedLead = capture('email', estimated, estimated);
    lateLead = capture('email', 'mig54-late@example.test', 'mig54-late@example.test', at(5));
  } finally { inbox.close(); }
  const merged = 'mig54-merged@example.test';
  const mergedId = edit(directory, 'inbox.sqlite', database => {
    database.prepare("UPDATE leads SET created_source='legacy_estimate' WHERE id=?").run(estimatedLead.id);
    const row = database.prepare("SELECT lead_id AS id FROM lead_events WHERE type='created' GROUP BY lead_id HAVING count(*)>1").get();
    assert.ok(row);
    database.prepare('UPDATE leads SET email=? WHERE id=?').run(merged, row.id);
    return row.id;
  });
  edit(peerDirectory, 'inbox.sqlite', database => {
    database.prepare('UPDATE leads SET address=?, email=?, name=? WHERE id=?').run(peerEmail, peerEmail, marker, peerMail.lead.id);
  });
  edit(peerDirectory, filename, database => {
    database.prepare('UPDATE email_messages SET from_json=? WHERE id=?')
      .run(JSON.stringify([{ address: peerEmail, name: marker }]), peerMail.nativeReceived.id);
  });
  const additional = edit(directory, filename, database => {
    const base = database.prepare('SELECT * FROM email_messages WHERE id=?').get(defaultMail.outgoing.id);
    function clone(leadId, peers) {
      const id = randomUUID();
      const values = { ...base, id, lead_id: leadId, to_json: JSON.stringify(peers.map(address => ({ address, name: marker }))),
        uid: null, message_id: null, in_reply_to: null, attachment_count: 0, subject: marker };
      const fields = Object.keys(values);
      database.prepare(`INSERT INTO email_messages (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')})`)
        .run(...Object.values(values));
      return id;
    }
    const linkedLater = clone(null, [clientAddress]);
    database.prepare('UPDATE email_messages SET lead_id=? WHERE id=?').run(defaultMail.lead.id, linkedLater);
    return {
      linkedLater,
      unlinked: clone(null, [clientAddress]), missing: clone(999, [clientAddress]),
      wrong: clone(defaultMail.lead.id, ['mig54-wrong@example.test']),
      noPeer: clone(defaultMail.lead.id, []), ambiguous: clone(ambiguousLead.id, [ambiguous]),
      estimated: clone(estimatedLead.id, [estimated]), merged: clone(mergedId, [merged]),
      late: clone(lateLead.id, [lateLead.email])
    };
  });
  return { ...source, additional };
}

test('confirms frozen email lead evidence against the correct encrypted contact batch and restores it', {
  skip: !(runtimePassword && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const ports = database => {
    const connect = (user, password) => new pg.Pool({ host: 'postgres-fixture', database, user, password, max: 1,
      connectionTimeoutMillis: 5000, statement_timeout: 15000 });
    return { pool: connect('crm_runtime', runtimePassword), auditPool: connect('crm_backup', backupPassword) };
  };
  const main = ports('crm_email_lead_fixture');
  const restored = ports('crm_email_lead_restore_fixture');
  t.after(() => Promise.all([...Object.values(main), ...Object.values(restored)].map(pool => pool.end())));
  const { directory, peerDirectory, peer, unprovisioned, defaultMail, peerMail, additional } = await fixture(t);
  assert.equal(defaultMail.lead.id, peerMail.lead.id);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('A conciliação chamou um provedor.'));
  const providerCalls = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const oldKeys = new Map([['default', directory], [peer, peerDirectory]]
    .map(([id, path]) => [id, readFileSync(join(path, 'email-vault.key'))]));
  const keys = new Map();
  t.after(() => { for (const key of [...oldKeys.values(), ...keys.values()]) key.fill(0); });
  const getKey = ({ workspaceId, purpose, keyId }) => {
    const key = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(key)) keys.set(key, randomBytes(32));
    return keys.get(key);
  };
  const keyProvider = { getKey, getActiveKey: scope => ({ id: 'first', key: getKey({ ...scope, keyId: 'first' }) }) };
  const unexpectedActive = t.mock.fn(() => assert.fail('A prova consultou a chave ativa.'));
  const history = { getKey, getActiveKey: unexpectedActive };
  const legacyCustody = { getLegacyEmailKey: ({ workspaceId }) => oldKeys.get(workspaceId) };
  const load = (workspaceId, target = main, options = coordinate) =>
    reconcileLegacyEmailLeads({ ...target, keyProvider: history }, directory, manifest, { workspaceId, ...options });
  const order = id => messageOrdinal(directory, id);
  const resultFor = (report, id) => report.messages.find(row => row.ordinal === order(id));
  const rejected = (reason, stage) => error => {
    assert.equal(error.code, 'EMAIL_LEAD_RECONCILIATION_FAILED');
    assert.equal(error.reason, reason);
    assert.equal(error.position.stage, stage);
    assert.equal(error.cause, undefined);
    assert.ok(!JSON.stringify(error).includes(marker));
    return true;
  };

  await t.test('attests the database and distinguishes missing mail and contacts from verified batches', async () => {
    for (const override of [{ pool: restored.pool }, { auditPool: restored.auditPool }]) {
      await assert.rejects(load('default', { ...main, ...override }), rejected('EMAIL_IMPORT_AUDIT_DESTINATION_MISMATCH', 'destination'));
    }
    assert.ok((await load('default')).messages.every(row => row.code === 'message_archive_missing'));
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(main.pool, identity, workspaceId);
    await importLegacyEmail({ ...main, keyProvider, legacyCustody }, directory, manifest);
    assert.equal(resultFor(await load('default'), defaultMail.imapReceived.id).code, 'contact_archive_missing');
    const store = await createFilesystemAttachmentStore(temporaryDirectory(t, 'follow-crm-mig54-media-').directory);
    await importLegacyInbox({ ...main, keyProvider, readLookupKeyIds: () => ['first'], store }, directory, manifest, coordinate);
    assert.equal(resultFor(await load('default', main, { batchSize: 100 }), defaultMail.imapReceived.id).code, 'contact_checkpoint_missing');
  });

  let reports;
  await t.test('corroborates exact peers and retains evidence of late creation, fused identities and reused IDs', async () => {
    reports = await Promise.all(['default', peer, unprovisioned].map(id => load(id)));
    const [mainReport, peerReport, absent] = reports;
    assert.deepEqual(mainReport.totals, { source: 14, archived: 14, corroborated: 5, pending: 8, unlinked: 1 });
    for (const id of [defaultMail.imapReceived.id, defaultMail.nativeReceived.id, defaultMail.outgoing.id, defaultMail.pending.id,
      additional.linkedLater]) {
      assert.deepEqual(resultFor(mainReport, id), { ordinal: order(id), status: 'corroborated', historicalBinding: 'unrecorded',
        contactBatchNumber: 1 });
    }
    assert.deepEqual(peerReport.messages, [{ ordinal: 1, status: 'corroborated', historicalBinding: 'unrecorded', contactBatchNumber: 1 }]);
    assert.deepEqual(absent.messages, []);
    const reasons = {
      missing: 'message_lead_missing', wrong: 'message_lead_email_mismatch', noPeer: 'message_lead_email_evidence_missing',
      ambiguous: 'message_lead_email_ambiguous', estimated: 'lead_creation_unverified', merged: 'lead_creation_ambiguous',
      late: 'message_lead_newer_than_record'
    };
    for (const [label, code] of Object.entries(reasons)) {
      assert.deepEqual(resultFor(mainReport, additional[label]), { ordinal: order(additional[label]), status: 'pending', code }, label);
    }
    assert.equal(resultFor(mainReport, defaultMail.reusedLink.id).code, 'message_lead_newer_than_record');
    assert.equal(resultFor(mainReport, additional.unlinked).status, 'unlinked');
    assert.ok(reports.every(report => report.deliveryPaused));
    for (const value of [marker, mailMarker, peerEmail, clientAddress, defaultMail.reusedLink.id, peerMail.nativeReceived.id,
      'leadId', 'ciphertext', 'keyId', 'participants']) assert.ok(!JSON.stringify(reports).includes(value));
  });

  await t.test('rejects substituted ciphertexts and a changed contact or membership projection', async () => {
    for (const table of ['email_messages m', 'contacts c']) {
      const pool = intercept(main.pool, async (client, sql, args) => {
        const result = await client.query(sql, args);
        const row = result.rows[0];
        if (sql.includes('FROM crm.' + table) && (row?.tag || row?.contact_tag)) (row.tag ?? row.contact_tag)[0] ^= 1;
        return result;
      });
      await assert.rejects(load('default', { ...main, pool }), rejected('RECORD_ENVELOPE_INVALID', 'message'));
    }
    for (const field of ['contacts', 'mailboxes', 'actors', 'checkpoints']) {
      let reads = 0;
      const auditPool = intercept(main.auditPool, async (client, sql, args) => {
        const result = await client.query(sql, args);
        const proof = result.rows[0]?.workspaces;
        if (proof?.messages && ++reads === 2) proof[field] = null;
        return result;
      });
      await assert.rejects(load('default', { ...main, auditPool }), rejected('EMAIL_LEAD_DESTINATION_MISMATCH', 'destination'));
      assert.equal(reads, 2);
    }
  });

  const importAuthority = (workspaceId, target = main, provider = keyProvider) =>
    importLegacyEmailContactAuthority({ ...target, keyProvider: provider }, directory, manifest, { workspaceId, ...coordinate });
  const archiveReader = createArchivedEmailReader({
    getActiveKey: unexpectedActive,
    getKey(scope) {
      assert.ok(['email-mailbox-directory', 'email-contact-authority', 'email-message'].includes(scope.purpose));
      return getKey(scope);
    }
  });
  const authorized = (db, workspaceId, query, contactId) => withWorkspaceTransaction(db, workspaceId, tx =>
    archiveReader.readInTransaction(tx, workspaceId, { id: 'owner', permissions: ['email.view'] }, query,
      async id => id === String(contactId)));

  await t.test('persists only corroborated links and scopes candidate ciphertext before reading it', async () => {
    const first = await importAuthority('default');
    assert.deepEqual(first.bindings, { written: 5, replayed: 0 });
    assert.deepEqual((await importAuthority(peer)).bindings, { written: 1, replayed: 0 });
    assert.deepEqual((await importAuthority('default', main, history)).bindings, { written: 0, replayed: 5 });
    const query = { accountId: defaultMail.imap.id, leadId: String(defaultMail.lead.id) };
    const list = await authorized(main.pool, 'default', query, defaultMail.lead.id);
    assert.ok(list.messages.some(message => message.id === defaultMail.imapReceived.id));
    assert.ok(list.messages.every(message => message.leadId === defaultMail.lead.id));
    assert.ok(!list.messages.some(message => message.id === defaultMail.reusedLink.id));
    await assert.rejects(authorized(main.pool, 'default', query, null), { status: 404 });
    const inspect = intercept(main.pool, (client, sql, args) => {
      if (sql.includes('JOIN crm.email_contact_authority proof')) assert.ok(!sql.includes('m.ciphertext'));
      if (sql.includes('budget.total')) assert.deepEqual(args[5], []);
      return client.query(sql, args);
    });
    assert.equal(await authorized(inspect, 'default', { id: defaultMail.imapReceived.id }, null), null);
    const detail = await authorized(main.pool, 'default', { accountId: defaultMail.imap.id, id: defaultMail.imapReceived.id }, defaultMail.lead.id);
    assert.equal(detail.message.text.trim(), mailMarker);
    assert.equal(await authorized(main.pool, peer, { id: detail.message.id }, peerMail.lead.id), null);
  });

  await t.test('restores exact link results with historical keys and rejects an unexpected contact checkpoint', async () => {
    assert.ok(reports);
    const listener = await restored.pool.connect();
    try {
      await listener.query('LISTEN crm_test_email_lead_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: vínculos de lead do e-mail prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const report of reports) assert.deepEqual(await load(report.workspaceId, restored), report);
    const query = { leadId: String(defaultMail.lead.id) };
    assert.deepEqual(await authorized(restored.pool, 'default', query, defaultMail.lead.id),
      await authorized(main.pool, 'default', query, defaultMail.lead.id));
    assert.deepEqual((await importAuthority('default', restored, history)).bindings, { written: 0, replayed: 5 });
    const extra = legacyContactBatchMetadata('default', reports[0].inboxPlanSha256, 999, 1);
    await applyImportBatch(restored.pool, 'default', extra, () => 1);
    await assert.rejects(load('default', restored), rejected('EMAIL_LEAD_DESTINATION_MISMATCH', 'destination'));
    assert.equal(unexpectedActive.mock.callCount(), 0);
    assert.equal(network.mock.callCount(), 0);
    assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], providerCalls);
  });
});
