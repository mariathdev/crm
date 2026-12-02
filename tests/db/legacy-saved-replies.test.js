import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { prepareLegacySavedReplies } from '../../src/db/legacy/saved-replies.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

test('preserves document MIME, rejects corrupt text and clears borrowed bytes', async t => {
  const { directory } = temporaryDirectory(t, 'crm-saved-reply-fixture-');
  const ownerEmail = 'owner-fixture@example.test';
  const auth = createAuth({ directory, ownerEmail });
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    await auth.setup({ email:ownerEmail, token, password:'Senha sintética usada apenas para a biblioteca.' },
      { headers:{}, socket:{ remoteAddress:'127.0.0.1' } });
  } finally { auth.close(); }
  const inbox = join(directory, 'inbox.sqlite');
  const sample = Buffer.from('id,tipo\n1,sintético\n');
  const crm = openCrm(inbox);
  try {
    crm.addQuickReply('Resposta de teste','Texto preservado');
    crm.addQuickReply('Documento sintético','CSV de teste',{ kind:'document',mime:'text/csv',name:'planilha.csv',bytes:sample });
  } finally { crm.close(); }
  const sqlite = new DatabaseSync(inbox);
  try {
    sqlite.exec(`PRAGMA foreign_keys=OFF;
      INSERT INTO quick_replies VALUES (3,'Referência inexistente','Aguardando revisão',999);
      INSERT INTO quick_replies VALUES (4,CAST(X'FF' AS TEXT),'Aguardando revisão',NULL)`);
  } finally { sqlite.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const source = await prepareLegacySavedReplies(directory, inventory, 'default');
  const collected = [];
  let borrowed;
  await source.withReplies(async item => {
    if (item.bytes) {
      borrowed = item.bytes;
      assert.ok(item.bytes.equals(sample));
    }
    collected.push([item.ordinal, item.id, item.attachment?.mime, item.issue]);
  });
  assert.deepEqual(collected, [
    [1,'1',undefined,undefined], [2,'2','text/csv',undefined],
    [3,undefined,undefined,'saved_reply_attachment_unverified'], [4,undefined,undefined,'saved_reply_content_invalid']
  ]);
  assert.ok(borrowed.every(byte => byte === 0));
  assert.deepEqual(await inventoryLegacyCopy(directory), inventory);
});
