import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readLegacyInboxAuthority } from '../../src/db/legacy/inbox-authority.js';

test('o leitor arquivado preserva IDs de 64 bits, canal, supressão e etiqueta do contato', () => {
  const source = new DatabaseSync(':memory:');
  const id = 9007199254740993n;
  try {
    source.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT, address TEXT, assigned_user_id TEXT,
      assigned_user_name TEXT, handoff INTEGER, draft TEXT, created_at TEXT, created_source TEXT);
      CREATE TABLE opt_out (lead_id INTEGER PRIMARY KEY);
      CREATE TABLE lead_labels (lead_id INTEGER, label_key TEXT, label TEXT);
    `);
    source.prepare("INSERT INTO leads VALUES (?,'whatsapp','551155550200@s.whatsapp.net','owner','Proprietário',0,NULL,NULL,'import')")
      .run(id);
    source.prepare('INSERT INTO opt_out VALUES (?)').run(id);
    source.prepare("INSERT INTO lead_labels VALUES (?,'prioridade','Prioridade')").run(id);
    const [contact] = readLegacyInboxAuthority(source);
    assert.equal(contact.id, id);
    assert.equal(contact.channel, 'whatsapp');
    assert.deepEqual(contact.authority, { assignedUserId: 'owner', assignedUserName: 'Proprietário', suppressed: true });
    assert.equal(contact.presentation.handoff, false);
    assert.deepEqual(contact.presentation.labels, ['Prioridade']);
  } finally {
    source.close();
  }
});
