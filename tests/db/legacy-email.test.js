import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { sealEmailConfiguration } from '../../src/email/vault.js';
import { legacyEmailPlanSha256, planLegacyEmail, withLegacyEmailAttachment, withLegacyEmailCursor, withLegacyEmailMailbox,
  withLegacyEmailMessage } from '../../src/db/legacy/email.js';
import { inspectAcceptedLegacyEmail, inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';

import { attachmentOrdinal, attachmentsFor, clientAddress, cursor, cursorOrdinal, filename, folder, legacyEmailFixture as fixture, mailbox,
  mailboxOrdinal, marker, messageOrdinal, remoteId, rfcId, sharedAddress } from '../fixtures/legacy-email-fixture.js';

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

test('mailbox custody opens legacy bytes only for the expected scope and clears the borrowed buffer', async t => {
  const { directory, peerDirectory, peer, absent, member, defaultMail, peerMail } = await fixture(t, { archiveCustom: true });
  const key = readFileSync(join(directory, 'email-vault.key'));
  const wrongKey = readFileSync(join(peerDirectory, 'email-vault.key'));
  t.after(() => { key.fill(0); wrongKey.fill(0); });
  const encoded = Buffer.from(JSON.stringify({ name: marker, email: mailbox, shared: false, createLeads: false, syncEnabled: true,
    imap: { host: 'imap.example.com', port: 993, secure: true, user: mailbox, authType: 'password', password: marker },
    smtp: { host: 'smtp.example.com', port: 587, secure: false, user: mailbox, authType: 'password', password: marker }
  }, null, 2) + '\n');
  t.after(() => encoded.fill(0));
  const iv = randomBytes(12);
  const original = createCipheriv('aes-256-gcm', key, iv);
  original.setAAD(Buffer.from('follow-leadz-email:default'));
  const data = Buffer.concat([original.update(encoded), original.final()]).toString('base64');
  const encrypted = JSON.stringify({ iv: iv.toString('base64'), tag: original.getAuthTag().toString('base64'), data });
  edit(directory, filename, db => db.prepare('UPDATE email_accounts SET encrypted=? WHERE id=?')
    .run(encrypted, defaultMail.imap.id));
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyEmail(directory, manifest);
  const select = (workspaceId, ordinal) => ({ workspaceId, ordinal, sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  const home = select('default', mailboxOrdinal(directory, defaultMail.imap.id));
  const centralCustody = t.mock.fn(scope => {
    assert.deepEqual(scope, { workspaceId: 'default', sourceManifestSha256: plan.manifestSha256 });
    return key;
  });
  const never = () => assert.fail('A caixa fora da custódia abriu material privado.');
  let borrowed;
  await withLegacyEmailMailbox(directory, manifest, home, { getLegacyEmailKey: centralCustody }, async ({ mailbox: entry }) => {
    assert.deepEqual(entry.bytes, encoded);
    assert.equal(entry.ownerId, 'owner');
    assert.equal(entry.connectionKind, 'imap_smtp');
    borrowed = entry.bytes;
    entry.bytes = Buffer.alloc(0);
  });
  assert.ok(borrowed.every(byte => byte === 0));
  assert.ok(key.some(byte => byte !== 0));
  assert.equal(centralCustody.mock.callCount(), 1);
  await assert.rejects(withLegacyEmailMailbox(directory, manifest, home, { getLegacyEmailKey: () => wrongKey }, never),
    { code: 'LEGACY_EMAIL_AUTHENTICATION_FAILED' });
  const missing = await withLegacyEmailMailbox(directory, manifest, home,
    { getLegacyEmailKey() { throw new Error(marker); } }, result => result);
  assert.deepEqual([missing.status, missing.mailbox, missing.diagnostics[0].code], ['awaiting_custody', null, 'account_key_unavailable']);
  const none = await withLegacyEmailMailbox(directory, manifest, select(absent, 1), { getLegacyEmailKey: never }, result => result);
  assert.equal(none.status, 'absent');
  const peerSelection = select(peer, mailboxOrdinal(peerDirectory, peerMail.native.id));
  await assert.rejects(withLegacyEmailMailbox(directory, manifest, peerSelection, { getLegacyEmailKey: () => key }, never),
    { code: 'LEGACY_EMAIL_AUTHENTICATION_FAILED' });
  await withLegacyEmailMailbox(directory, manifest, select('default', mailboxOrdinal(directory, defaultMail.native.id)),
    { getLegacyEmailKey: centralCustody }, async ({ mailbox: entry }) => {
      assert.deepEqual([entry.ownerId, entry.ownerState, entry.nativeGrant], [member.id, 'inactive', 'removed']);
      assert.equal(JSON.parse(entry.bytes.toString()).oauthAccountId, null);
    });
  await withLegacyEmailMailbox(directory, manifest, select('default', mailboxOrdinal(directory, defaultMail.archived.id)),
    { getLegacyEmailKey: centralCustody }, ({ mailbox: entry }) => {
      const archive = JSON.parse(entry.bytes.toString());
      assert.equal(entry.lifecycle, 'archived');
      for (const channel of [archive.imap, archive.smtp]) assert.deepEqual([channel.password, channel.accessToken], ['', '']);
    });
});

test('mailbox custody declines a foreign owner, a same-company binding collision and archived credentials', async t => {
  const { directory, peerDirectory, peer, member, defaultMail, peerMail } = await fixture(t);
  const duplicate = randomUUID();
  const key = readFileSync(join(directory, 'email-vault.key'));
  t.after(() => key.fill(0));
  edit(directory, filename, db => {
    db.prepare(`INSERT INTO email_accounts SELECT ?,name,email,?,shared,encrypted,active,verified,verified_at,last_sync_at,last_error,created_at,updated_at
      FROM email_accounts WHERE id=?`).run(duplicate, member.id, defaultMail.imap.id);
  });
  edit(peerDirectory, filename, db => db.prepare('UPDATE email_accounts SET owner_user_id=? WHERE id=?').run(member.id, peerMail.native.id));
  let manifest = await inventoryLegacyCopy(directory);
  let plan = await planLegacyEmail(directory, manifest);
  const inspect = (workspaceId, ordinal, getLegacyEmailKey) => withLegacyEmailMailbox(directory, manifest,
    { workspaceId, ordinal, sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 }, { getLegacyEmailKey }, result => result);
  const never = t.mock.fn(() => key);
  for (const [workspaceId, ordinal, issue] of [
    ['default', mailboxOrdinal(directory, defaultMail.imap.id), 'account_legacy_binding_ambiguous'],
    [peer, mailboxOrdinal(peerDirectory, peerMail.native.id), 'account_owner_outside_scope']
  ]) {
    const result = await inspect(workspaceId, ordinal, never);
    assert.equal(result.mailbox, null);
    assert.ok(result.diagnostics.some(({ code }) => code === issue));
  }
  assert.equal(never.mock.callCount(), 0);
  edit(directory, filename, db => db.prepare("UPDATE email_accounts SET owner_user_id='owner', encrypted=? WHERE id=?")
    .run(sealEmailConfiguration('default', key, { name: marker }), duplicate));
  manifest = await inventoryLegacyCopy(directory);
  plan = await planLegacyEmail(directory, manifest);
  const sameOwner = await inspect('default', mailboxOrdinal(directory, defaultMail.imap.id), never);
  assert.equal(sameOwner.mailbox, null);
  assert.equal(sameOwner.diagnostics[0].code, 'account_legacy_binding_ambiguous');
  assert.equal(never.mock.callCount(), 0);
  edit(directory, filename, db => {
    db.prepare('DELETE FROM email_accounts WHERE id=?').run(duplicate);
    db.prepare('UPDATE email_accounts SET active=0, verified=0 WHERE id=?').run(defaultMail.imap.id);
  });
  manifest = await inventoryLegacyCopy(directory);
  plan = await planLegacyEmail(directory, manifest);
  const archived = await inspect('default', mailboxOrdinal(directory, defaultMail.imap.id), () => key);
  assert.deepEqual([archived.status, archived.mailbox, archived.diagnostics[0].code], ['requires_review', null, 'account_configuration_invalid']);
  const invalidHost = sealEmailConfiguration('default', key, { name: marker, email: mailbox, shared: false,
    imap: { host: 'bad host/path', port: 993, user: mailbox, secure: true, authType: 'password', password: marker },
    smtp: { host: 'smtp.example.com', port: 587, user: mailbox, secure: true, authType: 'password', password: marker } });
  edit(directory, filename, db => db.prepare('UPDATE email_accounts SET active=1, encrypted=? WHERE id=?')
    .run(invalidHost, defaultMail.imap.id));
  manifest = await inventoryLegacyCopy(directory);
  plan = await planLegacyEmail(directory, manifest);
  const badConfiguration = await inspect('default', mailboxOrdinal(directory, defaultMail.imap.id), () => key);
  assert.deepEqual([badConfiguration.status, badConfiguration.mailbox, badConfiguration.diagnostics[0].code],
    ['requires_review', null, 'account_configuration_invalid']);
});

test('reads private cursor values from the accepted mailbox and leaves orphaned or malformed evidence pending', async t => {
  const source = await fixture(t, { finishBackfill: true, sentFolder: '$native' });
  const { directory, peerDirectory, defaultMail, peerMail, peer, absent, member } = source;
  const orphan = randomUUID();
  const unknownFolder = `${marker}-unknown`;
  const malformedFolder = `${marker}-malformed`;
  edit(directory, filename, db => {
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(defaultMail.imap.id, unknownFolder, 'unknown', 520321, 12);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(defaultMail.imap.id, malformedFolder, '0', 0, 0);
    db.prepare('INSERT INTO email_cursors VALUES(?,?,?,?,?)').run(orphan, folder, '10', 0, 0);
  });
  for (const path of [directory, peerDirectory]) renameSync(join(path, 'email-vault.key'), join(path, 'custodia-sintetica.key'));
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyEmail(directory, manifest);
  const select = (workspaceId, path, id, selectedFolder) => ({ workspaceId, ordinal: cursorOrdinal(path, id, selectedFolder),
    sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  const cases = [
    ['default', directory, defaultMail.imap.id, '$native', 'imap', 'caught_up', '3471703518', 0],
    ['default', directory, defaultMail.native.id, '$native', 'native', 'caught_up', '{"initialized":true}', 0],
    ['default', directory, defaultMail.imap.id, unknownFolder, 'imap', 'requires_review', 'unknown', 520321],
    [peer, peerDirectory, peerMail.native.id, '$native', 'native', 'pending', JSON.stringify({ nextCursor: cursor, initialized: true }), 0]
  ];
  for (const [id, path, accountId, selectedFolder, kind, backfill, uidValidity, lastUid] of cases) {
    const selection = select(id, path, accountId, selectedFolder);
    const borrowed = await withLegacyEmailCursor(directory, manifest, selection, ({ cursor: item, diagnostics }) => {
      assert.ok(item);
      assert.deepEqual([item.mailboxOrdinal, item.kind, item.backfill], [mailboxOrdinal(path, accountId), kind, backfill]);
      assert.deepEqual(JSON.parse(item.bytes.toString()), { accountId, folder: selectedFolder, uidValidity, lastUid,
        backfillBefore: backfill === 'requires_review' ? 12 : 0 });
      if (backfill === 'requires_review') assert.equal(diagnostics[0].code, 'cursor_uidvalidity_unknown');
      const bytes = item.bytes;
      item.bytes = Buffer.alloc(0);
      return bytes;
    });
    assert.ok(borrowed.every(byte => byte === 0));
  }
  const outcomes = [];
  for (const [accountId, selectedFolder, code] of [[orphan, folder, 'cursor_account_unresolved'],
    [defaultMail.imap.id, malformedFolder, 'cursor_shape_invalid']]) {
    const selection = select('default', directory, accountId, selectedFolder);
    const result = await withLegacyEmailCursor(directory, manifest, selection, entry => entry);
    assert.deepEqual([result.status, result.cursor, result.diagnostics[0].code], ['requires_review', null, code]);
    outcomes.push(result);
  }
  const missing = { workspaceId: absent, ordinal: 1, sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 };
  assert.equal((await withLegacyEmailCursor(directory, manifest, missing, item => item)).status, 'absent');
  assertPrivate(outcomes, source, [orphan, unknownFolder, malformedFolder]);
  edit(directory, filename, db => db.prepare("UPDATE email_cursors SET uidvalidity=? WHERE account_id=? AND folder='$native'")
    .run('{"nextCursor":"","initialized":true}', defaultMail.native.id));
  edit(peerDirectory, filename, db => db.prepare('UPDATE email_accounts SET owner_user_id=? WHERE id=?').run(member.id, peerMail.native.id));
  const edited = await inventoryLegacyCopy(directory);
  const editedPlan = await planLegacyEmail(directory, edited);
  const readEdited = (id, path, accountId) => withLegacyEmailCursor(directory, edited, {
    workspaceId: id, ordinal: cursorOrdinal(path, accountId, '$native'), sourceManifestSha256: editedPlan.manifestSha256,
    emailPlanSha256: editedPlan.planSha256
  }, item => {
    if (!item.cursor) return item;
    return { backfill: item.cursor.backfill, value: JSON.parse(item.cursor.bytes.toString()).uidValidity };
  });
  assert.deepEqual(await readEdited('default', directory, defaultMail.native.id),
    { backfill: 'caught_up', value: '{"nextCursor":"","initialized":true}' });
  const foreign = await readEdited(peer, peerDirectory, peerMail.native.id);
  assert.deepEqual([foreign.status, foreign.cursor, foreign.diagnostics[0].code],
    ['requires_review', null, 'cursor_mailbox_owner_outside_scope']);
  assertPrivate(foreign, source);
});

test('borrows the exact private message while preserving reply, attachment and lead evidence by ordinal', async t => {
  const source = await fixture(t, { reuseLeadId: true });
  const { directory, peerDirectory, defaultMail, peerMail, peer, member } = source;
  edit(directory, filename, db => {
    db.prepare("UPDATE email_messages SET status='uncertain', sent_copy_status=NULL WHERE id=?").run(defaultMail.pending.id);
    db.prepare('UPDATE email_messages SET attachment_count=3 WHERE id=?').run(defaultMail.imapReceived.id);
  });
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyEmail(directory, manifest);
  const choose = (workspaceId, path, id) => ({ workspaceId, ordinal: messageOrdinal(path, id),
    sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  const overview = [];
  for (const [id, path, value] of [['default', directory, defaultMail.imapReceived], ['default', directory, defaultMail.outgoing],
    ['default', directory, defaultMail.pending], ['default', directory, defaultMail.reusedLink], [peer, peerDirectory, peerMail.nativeReceived]]) {
    const pick = choose(id, path, value.id);
    const borrowed = await withLegacyEmailMessage(directory, manifest, pick, ({ message, diagnostics }) => {
      const { bytes, ...metadata } = message;
      const row = JSON.parse(bytes.toString());
      assert.equal(row.id, value.id);
      assert.equal(row.accountId, value.accountId);
      assert.equal(row.subject, value.subject);
      assert.deepEqual(JSON.parse(row.fromJson), value.from);
      if (value.id === defaultMail.pending.id) assert.equal(row.authorId, member.id);
      overview.push({ ...metadata, diagnostics });
      message.bytes = Buffer.alloc(0);
      return bytes;
    });
    assert.ok(borrowed.every(byte => byte === 0));
  }
  assert.deepEqual(overview.map(item => [item.origin, item.direction, item.delivery, item.authorState, item.leadState, item.replyState,
    item.attachmentCount, item.attachmentState]), [
    ['imap', 'in', 'received', 'none', 'candidate', 'none', 1, 'requires_review'],
    ['local', 'out', 'accepted', 'active', 'candidate', 'candidate', 0, 'matched'],
    ['local', 'out', 'uncertain', 'inactive', 'candidate', 'none', 0, 'matched'],
    ['local', 'out', 'accepted', 'active', 'requires_review', 'none', 0, 'matched'],
    ['native', 'in', 'received', 'none', 'candidate', 'none', 1, 'matched']
  ]);
  assertPrivate(overview, source);
});

test('withholds the private message when a mailbox owner or author is outside its workspace', async t => {
  const source = await fixture(t);
  const { directory, peerDirectory, peer, peerMail, member } = source;
  let updateOwner = false;
  for (const issue of ['message_author_outside_scope', 'message_mailbox_owner_outside_scope']) {
    edit(peerDirectory, filename, db => {
      if (updateOwner) db.prepare('UPDATE email_accounts SET owner_user_id=?').run(member.id);
      else db.prepare('UPDATE email_messages SET actor_user_id=?').run(member.id);
    });
    const manifest = await inventoryLegacyCopy(directory);
    const plan = await planLegacyEmail(directory, manifest);
    const outcome = await withLegacyEmailMessage(directory, manifest, { workspaceId: peer, ordinal: messageOrdinal(peerDirectory, peerMail.nativeReceived.id),
      sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 }, result => result);
    assert.equal(outcome.message, null);
    assert.ok(outcome.diagnostics.some(item => item.code === issue));
    assertPrivate(outcome, source);
    updateOwner = true;
  }
});

test('opens an attachment in historical order and withholds orphaned, invalid and foreign-scope files', async t => {
  const source = await fixture(t, { attachOutgoing: true });
  const { directory, peerDirectory, peer, member, defaultMail, peerMail } = source;
  const [received] = attachmentsFor(directory, defaultMail.imapReceived.id);
  const [sent] = attachmentsFor(directory, defaultMail.outgoing.id);
  const [foreign] = attachmentsFor(peerDirectory, peerMail.nativeReceived.id);
  const extra = '00000000-0000-0000-0000-000000000001';
  const orphan = randomUUID();
  const invalidPayload = randomUUID();
  const invalidName = randomUUID();
  edit(directory, filename, db => {
    const insert = db.prepare('INSERT INTO email_attachments VALUES(?,?,?,?,?,?)');
    const bytes = Buffer.from(marker);
    insert.run(extra, defaultMail.imapReceived.id, `${marker}.csv`, 'text/csv', bytes.length, bytes);
    insert.run(orphan, randomUUID(), marker, 'text/plain', bytes.length, bytes);
    insert.run(invalidPayload, defaultMail.imapReceived.id, marker, 'text/plain', bytes.length + 1, bytes);
    insert.run(invalidName, defaultMail.imapReceived.id, `../${marker}`, 'text/plain', bytes.length, bytes);
  });
  edit(peerDirectory, filename, db => db.prepare('UPDATE email_messages SET actor_user_id=? WHERE id=?').run(member.id, peerMail.nativeReceived.id));
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyEmail(directory, manifest);
  const select = (workspaceId, path, id) => ({ workspaceId, ordinal: attachmentOrdinal(path, id),
    sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 });
  assert.ok(attachmentOrdinal(directory, extra) < attachmentOrdinal(directory, received));
  for (const [id, messageId, partNumber, expectedCount, text] of [
    [received, defaultMail.imapReceived.id, 1, 4, `${marker} anexo`], [extra, defaultMail.imapReceived.id, 2, 4, marker],
    [sent, defaultMail.outgoing.id, 1, 1, `${marker} saída`]
  ]) {
    const borrowed = await withLegacyEmailAttachment(directory, manifest, select('default', directory, id), ({ attachment }) => {
      assert.deepEqual([attachment.id, attachment.messageId, attachment.messageOrdinal, attachment.partNumber, attachment.expectedCount],
        [id, messageId, messageOrdinal(directory, messageId), partNumber, expectedCount]);
      assert.equal(attachment.bytes.toString(), text);
      const bytes = attachment.bytes;
      attachment.bytes = Buffer.alloc(0);
      return bytes;
    });
    assert.ok(borrowed.every(byte => byte === 0));
  }
  for (const [id, path, asset, issue] of [
    ['default', directory, orphan, 'attachment_message_unresolved'], ['default', directory, invalidPayload, 'attachment_payload_invalid'],
    ['default', directory, invalidName, 'attachment_metadata_invalid'], [peer, peerDirectory, foreign, 'attachment_author_outside_scope']
  ]) {
    const result = await withLegacyEmailAttachment(directory, manifest, select(id, path, asset), item => item);
    assert.deepEqual([result.status, result.attachment, result.diagnostics[0].code], ['requires_review', null, issue]);
    assertPrivate(result, source, [orphan, invalidPayload, invalidName, foreign]);
  }
  edit(directory, filename, db => {
    // Ordem física diferente da ordem por id. O rowid nativo é gravável em qualquer versão do SQLite; o SQLite 3.54
    // recusa ADD COLUMN rowid ("cannot add rowid alias"), que era a forma anterior. Primeiro afasta todos para
    // evitar colisão, depois posiciona os dois anexos da mesma mensagem.
    db.exec('UPDATE email_attachments SET rowid=rowid+1000');
    db.prepare('UPDATE email_attachments SET rowid=2 WHERE id=?').run(received);
    db.prepare("UPDATE email_attachments SET name='   ',rowid=1 WHERE id=?").run(extra);
  });
  const historical = await inventoryLegacyCopy(directory);
  const historicalPlan = await planLegacyEmail(directory, historical);
  const older = await withLegacyEmailAttachment(directory, historical, { workspaceId: 'default', ordinal: attachmentOrdinal(directory, extra),
    sourceManifestSha256: historicalPlan.manifestSha256, emailPlanSha256: historicalPlan.planSha256 }, ({ attachment }) => ({
    partNumber: attachment.partNumber, name: attachment.name, order: attachment.partOrder
  }));
  assert.deepEqual(older, { partNumber: 1, name: '   ', order: 'recorded' });
  edit(directory, filename, db => db.exec(`
    ALTER TABLE email_attachments RENAME TO old_email_attachments;
    CREATE TABLE email_attachments(id TEXT PRIMARY KEY, message_id TEXT, name TEXT, mime TEXT, size INTEGER, bytes BLOB) WITHOUT ROWID;
    INSERT INTO email_attachments SELECT id,message_id,name,mime,size,bytes FROM old_email_attachments;
    DROP TABLE old_email_attachments;
  `));
  const fallback = await inventoryLegacyCopy(directory);
  const fallbackPlan = await planLegacyEmail(directory, fallback);
  const uncertainOrder = await withLegacyEmailAttachment(directory, fallback, { workspaceId: 'default', ordinal: attachmentOrdinal(directory, extra),
    sourceManifestSha256: fallbackPlan.manifestSha256, emailPlanSha256: fallbackPlan.planSha256 }, ({ attachment, diagnostics }) => ({
    partNumber: attachment.partNumber, name: attachment.name, order: attachment.partOrder, diagnostics
  }));
  assert.deepEqual([uncertainOrder.partNumber, uncertainOrder.name, uncertainOrder.order, uncertainOrder.diagnostics[0].code],
    [1, '   ', 'unverified', 'attachment_order_unverified']);
});
