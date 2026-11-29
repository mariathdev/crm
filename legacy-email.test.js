import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { createAuth } from './auth.js';
import { openCrm } from './crm.js';
import { createEmailService } from './email-service.js';
import { legacyEmailPlanSha256, planLegacyEmail } from './storage/legacy-email.js';
import { inspectAcceptedLegacyEmail, inventoryLegacyCopy } from './storage/legacy-inventory.js';
import { at, edit } from './tests/legacy-calendar-fixture.js';
import { temporaryDirectory } from './tests/private-storage-fixture.js';

const filename = 'email.sqlite';
const marker = 'MIG47_PRIVADO';
const owner = { id: 'owner', name: marker };
const clientAddress = 'mig47-client@example.test';
const mailbox = 'mig47-mailbox@example.test';
const sharedAddress = 'mig47-native@example.test';
const rfcId = '<mig47-message@example.test>';
const remoteId = `${marker}-remote-message`;
const cursor = `https://graph.microsoft.com/v1.0/me/messages?skiptoken=${marker}`;
const folder = `${marker}-Sent`;
const attachment = { filename: `${marker}.txt`, content: `${marker} anexo` };
const settings = {
  name: marker, email: mailbox,
  imap: { host: 'imap.mig47.example.com', user: mailbox, port: 993, secure: true, password: `${marker}-imap` },
  smtp: { host: 'smtp.mig47.example.com', user: mailbox, port: 587, secure: false, password: `${marker}-smtp` }
};

async function workspaceMail(directory, workspaceId, nativeOwner,
  { custom = false, finishBackfill = false, sentFolder = folder, reuseLeadId = false } = {}) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  const lead = crm.captureLead({ name: marker, channel: 'email', address: clientAddress, email: clientAddress, createdAt: at(1) });
  const raw = await new MailComposer({ from: clientAddress, to: mailbox, subject: marker, text: marker,
    messageId: rfcId, date: new Date(at(2)), attachments: [attachment] }).compile().build();
  const providerCalls = [];
  const service = createEmailService({
    directory, workspaceId, crm, now: () => Date.parse(at(3)),
    transportFactory: () => ({ async verify() { return true; }, async sendMail() { providerCalls.push('send'); return { accepted: [clientAddress] }; } }),
    imapFactory: () => ({
      async connect() {}, async logout() {}, async list() { return [{ path: 'INBOX' }, { path: sentFolder, specialUse: '\\Sent' }]; },
      async getMailboxLock(path) { this.mailbox = { uidValidity: '3471703518', exists: Number(path === 'INBOX') }; return { release() {} }; },
      async fetchAll() { providerCalls.push('fetch'); return this.mailbox.exists ? [{ uid: 520321, size: raw.length }] : []; },
      async fetchOne() { return { source: raw }; }, async search() { return []; }, async append() { providerCalls.push('append'); }
    }),
    nativeAdapter: () => ({
      async list(options) {
        providerCalls.push('list');
        if (finishBackfill && options.cursor) return { items: [] };
        return { items: [{ id: remoteId }], nextCursor: cursor };
      },
      async raw() { return raw; },
      async send() { providerCalls.push('native_send'); return { accepted: true, sentCopyStatus: 'pending', asynchronous: true }; }
    })
  });
  try {
    const native = await service.createNativeAccount({ provider: 'microsoft', email: sharedAddress, name: marker,
      oauthAccountId: `${marker}-oauth`, shared: true }, nativeOwner);
    assert.equal((await service.syncAccount(native.id)).imported, 1);
    if (finishBackfill) assert.equal((await service.syncAccount(native.id)).remainingBackfill, 0);
    const nativeReceived = service.listMessages({ accountId: native.id }).messages[0];
    let imap, imapReceived, outgoing, pending;
    if (custom) {
      imap = await service.createAccount(settings, owner);
      assert.equal((await service.syncAccount(imap.id)).imported, 1);
      imapReceived = service.listMessages({ accountId: imap.id }).messages[0];
      outgoing = (await service.send({ accountId: imap.id, leadId: lead.id, subject: marker, text: marker, inReplyTo: imapReceived.id }, owner)).message;
      pending = (await service.send({ accountId: native.id, leadId: lead.id, subject: marker, text: marker }, nativeOwner)).message;
      service.removeAccount(native.id);
      if (reuseLeadId) {
        const address = '5511999999999@s.whatsapp.net';
        const alternate = '56912@lid';
        const input = { channel: 'whatsapp', body: marker, createdAt: at(1) };
        const retained = crm.receive({ ...input, address, externalId: 'mig47-primary' });
        const mergedAway = crm.receive({ ...input, address: alternate, externalId: 'mig47-alternate' });
        const sent = (await service.send({ accountId: imap.id, leadId: mergedAway.id, to: clientAddress, subject: marker, text: marker }, owner)).message;
        assert.equal(crm.receive({ ...input, address, alternate, externalId: 'mig47-merge', createdAt: at(4) }).id, retained.id);
        assert.equal(crm.get(mergedAway.id), undefined);
        const reused = crm.captureLead({ channel: 'email', address: 'mig47-other-lead@example.test', createdAt: at(5) });
        assert.equal(reused.id, mergedAway.id);
        assert.equal(service.getMessage(sent.id).leadId, reused.id);
      }
    }
    return { lead, native, nativeReceived, imap, imapReceived, outgoing, pending, providerCalls };
  } finally {
    service.close();
    crm.close();
  }
}

async function fixture(t, options) {
  const { directory } = temporaryDirectory(t, 'follow-crm-legacy-email-');
  const ownerEmail = 'mig47-owner@example.test';
  const password = 'Senha sintética usada só na massa de e-mail';
  const auth = createAuth({ directory, ownerEmail });
  let member, peer, absent, unprovisioned, peerDirectory, defaultMail, peerMail;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const setup = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email: ownerEmail, token: setup, password }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    member = auth.createTeamMember({ name: marker, email: 'mig47-member@example.test', password, jobRole: 'sdr' }, request).member;
    peer = auth.createWorkspace({ name: 'Empresa com e-mail' }, request).workspace.id;
    absent = auth.createWorkspace({ name: 'Empresa sem e-mail' }, request).workspace.id;
    unprovisioned = auth.createWorkspace({ name: 'Empresa sem caixa de entrada' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    const empty = auth.workspaceDirectory(absent);
    for (const path of [peerDirectory, empty]) mkdirSync(path, { recursive: true });
    openCrm(join(empty, 'inbox.sqlite')).close();
    defaultMail = await workspaceMail(directory, 'default', member, { custom: true, ...options });
    peerMail = await workspaceMail(peerDirectory, peer, owner);
    auth.updateTeamMember(member.id, { active: false }, request);
  } finally { auth.close(); }
  return { directory, peerDirectory, peer, absent, unprovisioned, member, defaultMail, peerMail };
}

const view = (plan, workspaceId = 'default') => plan.workspaces.find(item => item.workspaceId === workspaceId);
const projection = async directory => planLegacyEmail(directory, await inventoryLegacyCopy(directory));
const diagnostic = (workspace, code, domain) => workspace.diagnostics.some(issue => issue.code === code && issue.domain === domain
  && Number.isSafeInteger(issue.ordinal) && issue.ordinal >= 1);

function assertPrivate(plan, source, extra = []) {
  const { member, defaultMail, peerMail } = source;
  const payload = JSON.stringify(plan);
  for (const value of [marker, clientAddress, mailbox, sharedAddress, rfcId, remoteId, cursor, folder, defaultMail.native.id,
    defaultMail.imap.id, defaultMail.outgoing.id, peerMail.native.id, member.id, '3471703518', '520321', 'imap.mig47.example.com', ...extra]) {
    assert.ok(!payload.includes(value));
  }
}

test('inventory reconciles real mail shapes and keeps private content out without keys or network access', async t => {
  const source = await fixture(t);
  const { directory, peerDirectory, peer, absent, unprovisioned, defaultMail, peerMail } = source;
  const observed = [defaultMail.providerCalls.length, peerMail.providerCalls.length];
  for (const path of [directory, peerDirectory]) renameSync(join(path, 'email-vault.key'), join(path, 'custodia-sintetica.key'));
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O inventário abriu uma conexão com provedor.'));
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyEmail(directory, manifest);
  assert.equal(plan.manifestSha256, createHash('sha256').update(JSON.stringify(manifest)).digest('hex'));
  assert.equal(plan.planSha256, legacyEmailPlanSha256(plan.manifestSha256));
  assert.ok(plan.synchronizationPaused && plan.sendPaused);
  assert.deepEqual(await planLegacyEmail(directory, manifest), plan);
  const home = view(plan);
  assert.deepEqual(home.tables, { accounts: 'present', cursors: 'present', messages: 'present', attachments: 'present' });
  const privateAccount = home.accounts.find(item => item.visibility === 'private');
  const sharedAccount = home.accounts.find(item => item.visibility === 'shared');
  assert.deepEqual([privateAccount.lifecycle, privateAccount.owner, privateAccount.verification, privateAccount.envelope, privateAccount.connection],
    ['active', 'active', 'verified', 'shaped', 'awaiting_custody']);
  assert.deepEqual([sharedAccount.lifecycle, sharedAccount.owner, sharedAccount.verification, sharedAccount.envelope],
    ['archived', 'inactive', 'unverified', 'shaped']);
  assert.deepEqual(privateAccount.cursorCounts, { imap: 2, native: 0, unknown: 0 });
  assert.deepEqual(sharedAccount.cursorCounts, { imap: 0, native: 1, unknown: 0 });
  assert.ok(home.cursors.every(item => item.shape === 'shaped'));
  assert.deepEqual(home.cursors.filter(item => item.accountOrdinal === privateAccount.ordinal).map(item => item.kind), ['imap', 'imap']);
  assert.deepEqual(home.cursors.filter(item => item.accountOrdinal === sharedAccount.ordinal).map(item => item.kind), ['native']);
  assert.deepEqual([home.messages.total, home.messages.directions.in, home.messages.directions.out, home.messages.delivery.accepted], [4, 2, 2, 2]);
  assert.deepEqual([home.messages.origins.local, home.messages.origins.imap, home.messages.origins.native], [2, 1, 1]);
  assert.deepEqual([home.messages.replies.candidate, home.messages.invalidContent, home.messages.leadLinks.present], [1, 0, 4]);
  assert.deepEqual([home.messages.sentCopies.pending, home.messages.sentCopiesToReconcile], [1, 1]);
  assert.deepEqual(home.attachments, { total: 2, linked: 2, orphaned: 0, invalidPayload: 0, invalidMetadata: 0 });
  assert.equal(view(plan, peer).messages.leadLinks.present, 1);
  assert.equal(view(plan, peer).accounts[0].owner, 'active');
  assert.equal(view(plan, absent).status, 'absent');
  assert.equal(view(plan, unprovisioned).status, 'unprovisioned');
  assert.deepEqual([defaultMail.providerCalls.length, peerMail.providerCalls.length], observed);
  assert.equal(network.mock.callCount(), 0);
  assertPrivate(plan, source);
});

test('inventory enumerates orphaned links, ambiguous replies, malformed cursors and uncertain sends locally', async t => {
  const source = await fixture(t);
  const { directory, peerDirectory, peer, member, defaultMail, peerMail } = source;
  const invalidAccount = randomUUID();
  const invalidAttachment = randomUUID();
  edit(directory, filename, db => {
    db.prepare("UPDATE email_messages SET status='sending', sent_copy_status='pending' WHERE id=?").run(defaultMail.outgoing.id);
    db.prepare("UPDATE email_messages SET status='uncertain' WHERE id=?").run(defaultMail.pending.id);
    db.prepare(`INSERT INTO email_messages SELECT ?,account_id,lead_id,direction,from_json,to_json,cc_json,subject,text,date,
      message_id,in_reply_to,NULL,NULL,NULL,status,0,import_status,sent_copy_status,actor_user_id,actor_user_name,created_at
      FROM email_messages WHERE id=?`).run(randomUUID(), defaultMail.imapReceived.id);
    db.prepare("UPDATE email_cursors SET uidvalidity='unknown' WHERE account_id=? AND folder='INBOX'").run(defaultMail.imap.id);
    db.prepare("UPDATE email_cursors SET uidvalidity=? WHERE account_id=? AND folder='$native'").run(`{${marker}`, defaultMail.native.id);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(invalidAccount, marker, '1', 0, 0);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(defaultMail.native.id, folder, '2', 0, 0);
    db.prepare('INSERT INTO email_attachments VALUES(?,?,?,?,?,?)').run(invalidAttachment, randomUUID(), marker, 'text/plain', 50, Buffer.from(marker));
    db.prepare('UPDATE email_messages SET attachment_count=3 WHERE id=?').run(defaultMail.nativeReceived.id);
  });
  edit(peerDirectory, filename, db => {
    const { encrypted } = db.prepare('SELECT encrypted FROM email_accounts WHERE id=?').get(peerMail.native.id);
    const duplicated = encrypted.slice(0, -1) + ',"data":null}';
    db.prepare('UPDATE email_accounts SET owner_user_id=?, shared=3, encrypted=? WHERE id=?').run(member.id, duplicated, peerMail.native.id);
    db.prepare(`UPDATE email_messages SET account_id=?, lead_id=9007199254740993, actor_user_id=?, direction=?, from_json=?,
      in_reply_to=? WHERE id=?`).run(defaultMail.imap.id, member.id, marker, '[42]', rfcId, peerMail.nativeReceived.id);
  });
  const plan = await projection(directory);
  const home = view(plan);
  const other = view(plan, peer);
  assert.equal(home.messages.delivery.sending, 1);
  assert.equal(home.messages.delivery.uncertain, 1);
  assert.equal(home.messages.sendsToReconcile, 2);
  assert.equal(home.messages.replies.ambiguous, 1);
  assert.equal(home.messages.attachmentCountMismatches, 1);
  assert.deepEqual(home.attachments, { total: 3, linked: 2, orphaned: 1, invalidPayload: 1, invalidMetadata: 0 });
  for (const [code, domain] of [['cursor_account_unresolved', 'cursors'], ['cursor_uidvalidity_unknown', 'cursors'],
    ['cursor_shape_invalid', 'cursors'], ['account_cursor_kinds_mixed', 'accounts'], ['message_reply_ambiguous', 'messages'],
    ['message_send_requires_reconciliation', 'messages'], ['attachment_message_unresolved', 'attachments']]) {
    assert.ok(diagnostic(home, code, domain), code);
  }
  assert.equal(other.accounts[0].owner, 'outside_scope');
  assert.deepEqual([other.messages.leadLinks.missing, other.messages.authors.outside_scope, other.messages.orphanedAccounts,
    other.messages.invalidContent, other.messages.replies.unresolved], [1, 1, 1, 1, 1]);
  assert.ok(diagnostic(other, 'account_envelope_invalid', 'accounts'));
  assert.ok(diagnostic(other, 'message_direction_invalid', 'messages'));
  assertPrivate(plan, source, [invalidAccount, invalidAttachment, '9007199254740993']);
});

test('inventories terminal native backfill and an IMAP folder named like the native marker', async t => {
  const source = await fixture(t, { finishBackfill: true, sentFolder: '$native' });
  const { directory, defaultMail } = source;
  edit(directory, filename, db => {
    db.exec('DROP INDEX email_message_uid');
    db.prepare(`INSERT INTO email_messages SELECT ?,account_id,lead_id,direction,from_json,to_json,cc_json,subject,text,date,
      message_id,in_reply_to,'$native',uidvalidity,uid,status,0,import_status,sent_copy_status,actor_user_id,actor_user_name,created_at
      FROM email_messages WHERE id=?`).run(randomUUID(), defaultMail.imapReceived.id);
    db.prepare(`INSERT INTO email_messages SELECT ?,account_id,lead_id,direction,from_json,to_json,cc_json,subject,text,date,
      message_id,in_reply_to,folder,uidvalidity,uid,status,0,import_status,sent_copy_status,actor_user_id,actor_user_name,created_at
      FROM email_messages WHERE id=?`).run(randomUUID(), defaultMail.nativeReceived.id);
  });
  const plan = await projection(directory);
  const home = view(plan);
  assert.deepEqual(home.cursors.map(({ kind, shape, backfill }) => [kind, shape, backfill]).sort(),
    [['imap', 'shaped', 'caught_up'], ['imap', 'shaped', 'caught_up'], ['native', 'shaped', 'caught_up']]);
  assert.equal(home.messages.origins.imap, 2);
  assert.equal(home.messages.origins.native, 2);
  assert.equal(home.messages.remoteCoordinateConflicts, 2);
  assert.equal(home.diagnostics.filter(item => item.code === 'message_remote_coordinate_duplicate').length, 2);
  assert.ok(!diagnostic(home, 'account_cursor_kinds_mixed', 'accounts'));
  assertPrivate(plan, source);
});

test('records uncertainty when a merge frees a local lead ID that an older email still references', async t => {
  const source = await fixture(t, { reuseLeadId: true });
  const plan = await projection(source.directory);
  const home = view(plan);
  assert.equal(home.messages.total, 5);
  assert.deepEqual(home.messages.leadLinks, { none: 0, present: 4, missing: 0, invalid: 0, requires_review: 1 });
  assert.ok(diagnostic(home, 'message_lead_newer_than_record', 'messages'));
  assertPrivate(plan, source, ['mig47-other-lead@example.test']);
});

test('inventory distinguishes historical optional fields and rejects incompatible tables, duplicates and switched copies', async t => {
  const { directory, peerDirectory, peer } = await fixture(t);
  edit(directory, filename, db => db.exec(`
    DROP TABLE email_cursors;
    DROP INDEX email_message_uid;
    ALTER TABLE email_accounts DROP COLUMN verified;
    ALTER TABLE email_messages DROP COLUMN folder;
    ALTER TABLE email_messages DROP COLUMN uidvalidity;
    ALTER TABLE email_messages DROP COLUMN uid;
    ALTER TABLE email_messages DROP COLUMN sent_copy_status;
    ALTER TABLE email_messages DROP COLUMN import_status;
    ALTER TABLE email_messages DROP COLUMN actor_user_id;
  `));
  const manifest = await inventoryLegacyCopy(directory);
  const home = view(await planLegacyEmail(directory, manifest));
  assert.equal(home.tables.cursors, 'absent');
  assert.equal(home.accounts[0].verification, 'unrecorded');
  assert.deepEqual([home.messages.origins.unrecorded, home.messages.sentCopies.unrecorded, home.messages.content.unrecorded], [4, 4, 4]);
  const accepted = manifest.workspaces[0].databases.find(item => item.file === filename);
  await assert.rejects(inspectAcceptedLegacyEmail(directory, peer, accepted, () => assert.fail('A origem cruzada abriu o arquivo.')),
    { code: 'LEGACY_PATH_INVALID' });

  edit(directory, filename, db => db.exec('CREATE VIEW email_cursors AS SELECT 1'));
  await assert.rejects(projection(directory), { code: 'LEGACY_EMAIL_INVALID' });
  edit(directory, filename, db => db.exec(`
    DROP VIEW email_cursors;
    CREATE TABLE email_cursors(account_id, folder, uidvalidity, last_uid, backfill_before);
    INSERT INTO email_cursors VALUES('x', 'y', '1', 0, 0), ('x', 'y', '1', 0, 0);
  `));
  await assert.rejects(projection(directory), { code: 'LEGACY_EMAIL_INVALID' });
  copyFileSync(join(peerDirectory, filename), join(directory, filename));
  await assert.rejects(planLegacyEmail(directory, manifest), error => error.code === 'LEGACY_INVENTORY_MISMATCH'
    && !error.message.includes(directory) && error.cause === undefined);
});
