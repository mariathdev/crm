import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { importLegacyContactPair, readLegacyContactPair } from '../../src/db/legacy/snapshot.js';

function legacy(t) {
  const directory = mkdtempSync(join(tmpdir(), 'follow-crm-legacy-contact-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'inbox.sqlite');
  const database = new DatabaseSync(filename);
  try {
    database.exec(`
      CREATE TABLE leads(id INTEGER PRIMARY KEY, name TEXT, channel TEXT, address TEXT, email TEXT);
      CREATE TABLE messages(id INTEGER PRIMARY KEY, lead_id INTEGER, created_at TEXT, direction TEXT, body TEXT, external_id TEXT, audio_id INTEGER);
      INSERT INTO leads VALUES (1, 'João', 'email', 'qa@example.test', 'qa@example.test');
      INSERT INTO leads VALUES (2, 'Letícia', 'whatsapp', 'teste@s.whatsapp.net', NULL);
      INSERT INTO messages VALUES (9, 1, '2026-10-10T14:20:00.000Z', 'out', 'Segunda mensagem', 'demo-second', 7);
      INSERT INTO messages VALUES (7, 1, '2026-10-10T14:19:00.000Z', 'in', 'Olá, João', 'demo-first', NULL);
    `);
  } finally {
    database.close();
  }
  return filename;
}

test('reads the first persisted message in order and retains contact IDs and channel', t => {
  const filename = legacy(t);
  const unchanged = readFileSync(filename);
  const pair = readLegacyContactPair({ filename, contactId: 1 });
  assert.deepEqual(pair, {
    status: 'ready',
    contact: { id: '1', channel: 'email', name: 'João', address: 'qa@example.test', email: 'qa@example.test' },
    message: { id: '7', direction: 'in', createdAt: '2026-10-10T14:19:00.000Z', body: 'Olá, João', externalId: 'demo-first' }
  });
  assert.deepEqual(readFileSync(filename), unchanged);
});

test('marks unimportable attachment and missing rows explicitly before any repository write', async t => {
  const filename = legacy(t);
  const repository = { createContactWithMessage() { assert.fail('Unexpected write'); } };
  assert.deepEqual(await importLegacyContactPair(repository, 'default', { filename, contactId: 1, messageId: 9 }), {
    status: 'requires_attachment', contactId: '1', messageId: '9'
  });
  assert.deepEqual(await importLegacyContactPair(repository, 'default', { filename, contactId: 2 }), {
    status: 'missing_message', contactId: '2'
  });
  assert.deepEqual(await importLegacyContactPair(repository, 'default', { filename, contactId: 3 }), {
    status: 'missing_contact'
  });
});

test('reconciles a repeated SQLite pair only when every stored field agrees', async t => {
  const source = { filename: legacy(t), contactId: '1' };
  let stored;
  const repository = {
    async createContactWithMessage(workspaceId, { contact, message }) {
      assert.equal(workspaceId, 'default');
      if (stored) throw Object.assign(new Error('conflict'), { code: '23505' });
      stored = { contact, message: { ...message, contactId: contact.id } };
    },
    async getContactWithMessage(workspaceId) {
      assert.equal(workspaceId, 'default');
      return stored;
    }
  };
  assert.equal((await importLegacyContactPair(repository, 'default', source)).status, 'imported');
  assert.equal((await importLegacyContactPair(repository, 'default', source)).status, 'already_imported');
  stored.message.body = 'Outro conteúdo';
  await assert.rejects(importLegacyContactPair(repository, 'default', source), /difere da cópia/);
});
