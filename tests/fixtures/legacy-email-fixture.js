import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createEmailService } from '../../src/email/service.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { temporaryDirectory } from './private-storage-fixture.js';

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
  { custom = false, finishBackfill = false, sentFolder = folder, reuseLeadId = false, archiveCustom = false, attachOutgoing = false } = {}) {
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
    let imap, imapReceived, outgoing, pending, archived, reusedLink;
    if (custom) {
      imap = await service.createAccount(settings, owner);
      assert.equal((await service.syncAccount(imap.id)).imported, 1);
      imapReceived = service.listMessages({ accountId: imap.id }).messages[0];
      const sentFiles = attachOutgoing ? [{ name: `${marker} saída.txt`, mime: 'text/plain',
        base64: Buffer.from(`${marker} saída`).toString('base64') }] : [];
      outgoing = (await service.send({ accountId: imap.id, leadId: lead.id, subject: marker, text: marker,
        inReplyTo: imapReceived.id, attachments: sentFiles }, owner)).message;
      pending = (await service.send({ accountId: native.id, leadId: lead.id, subject: marker, text: marker }, nativeOwner)).message;
      service.removeAccount(native.id);
      if (archiveCustom) {
        archived = await service.createAccount({ ...settings, name: `${marker} arquivada`,
          email: 'mig48-archived@example.test' }, owner);
        service.removeAccount(archived.id);
      }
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
        reusedLink = sent;
      }
    }
    return { lead, native, nativeReceived, imap, imapReceived, outgoing, pending, archived, reusedLink, providerCalls };
  } finally {
    service.close();
    crm.close();
  }
}

async function legacyEmailFixture(t, options) {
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

function mailboxOrdinal(directory, mailboxId) {
  return edit(directory, filename, db => db.prepare(`SELECT id FROM email_accounts ORDER BY id COLLATE BINARY`)
    .all().findIndex(({ id }) => id === mailboxId) + 1);
}

function cursorOrdinal(directory, mailboxId, selectedFolder) {
  return edit(directory, filename, db => db.prepare(`SELECT account_id, folder FROM email_cursors ORDER BY account_id COLLATE BINARY, folder COLLATE BINARY`)
    .all().findIndex(row => row.account_id === mailboxId && row.folder === selectedFolder) + 1);
}

function messageOrdinal(directory, id) {
  return edit(directory, filename, db => db.prepare('SELECT id FROM email_messages ORDER BY id COLLATE BINARY')
    .all().findIndex(row => row.id === id) + 1);
}

function attachmentOrdinal(directory, id) {
  return edit(directory, filename, db => db.prepare('SELECT id FROM email_attachments ORDER BY id COLLATE BINARY')
    .all().findIndex(row => row.id === id) + 1);
}

function attachmentsFor(directory, messageId) {
  return edit(directory, filename, db => db.prepare('SELECT id FROM email_attachments WHERE message_id=? ORDER BY rowid')
    .all(messageId).map(({ id }) => id));
}

export { attachmentOrdinal, attachmentsFor, clientAddress, cursor, cursorOrdinal, filename, folder, legacyEmailFixture, mailbox,
  mailboxOrdinal, marker, remoteId, rfcId, settings, sharedAddress, messageOrdinal };
