import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../../src/auth/index.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyMessageBatches } from '../../src/db/legacy/message-batches.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const marker = 'MIG07 histórico sintético privado';
const ownerEmail = 'mig07-proprietaria@example.test';
const largeId = 9_223_372_036_854_775_807n;
const firstTime = '2026-11-28T12:00:00.000Z';
const nextTime = '2026-11-28T12:00:00.001Z';

function seedInbox(filename, withMedia) {
  const database = new DatabaseSync(filename);
  try {
    database.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER,
        created_at TEXT, body TEXT${withMedia ? ', audio_id INTEGER' : ''});`);
    const lead = database.prepare('INSERT INTO leads VALUES (?, ?)');
    lead.run(5, marker);
    if (withMedia) {
      lead.run(6, marker);
      const insert = database.prepare('INSERT INTO messages VALUES (?, 5, ?, ?, ?)');
      insert.run(3, nextTime, marker, 17);
      insert.run(largeId, firstTime, marker, null);
      insert.run(2, firstTime, marker, 17);
    } else {
      database.prepare('INSERT INTO messages VALUES (2, 5, ?, ?)').run(firstTime, marker);
    }
  } finally { database.close(); }
}

function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-plan-messages-');
  const auth = createAuth({ directory, ownerEmail });
  let workspace;
  const database = join(directory, 'inbox.sqlite');
  try {
    const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email: ownerEmail, password: 'Senha sintética da MIG-07', token }, peer);
    const request = { ...peer, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    workspace = auth.createWorkspace({ name: 'Empresa secundária sintética' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(workspace), { recursive: true });
    seedInbox(join(auth.workspaceDirectory(workspace), 'inbox.sqlite'), false);
    seedInbox(database, true);
  } finally { auth.close(); }
  return { directory, workspace, database };
}

async function origin(directory) {
  const inventory = await inventoryLegacyCopy(directory);
  const plan = await planLegacyInboxBatches(directory, inventory, { batchSize: 2 });
  return { inventory, selection: { workspaceId: 'default', batchNumber: 1, batchSize: 2, planSha256: plan.planSha256 } };
}

function modify(filename, statement, ...values) {
  const database = new DatabaseSync(filename);
  try { database.prepare(statement).run(...values); } finally { database.close(); }
}

test('forma páginas limitadas por contato e empresa com referência numérica e contagens de mídia', async t => {
  const { directory, workspace } = fixture(t);
  const { inventory, selection } = await origin(directory);
  const result = await planLegacyMessageBatches(directory, inventory, selection, { pageSize: 2 });
  assert.deepEqual(await planLegacyMessageBatches(directory, inventory, selection, { pageSize: 2 }), result);
  assert.equal(result.inboxPlanSha256, selection.planSha256);
  assert.equal(result.messageCount, '3');
  assert.equal(result.attachmentCount, '2');
  assert.deepEqual(result.contacts, [
    { contactId: '5', messageCount: '3', attachmentCount: '2', pages: [
      { pageNumber: 1, messageIds: ['2', String(largeId)], attachmentCount: 1 },
      { pageNumber: 2, messageIds: ['3'], attachmentCount: 1 }
    ] },
    { contactId: '6', messageCount: '0', attachmentCount: '0', pages: [] }
  ]);
  const smaller = await planLegacyMessageBatches(directory, inventory, selection, { pageSize: 1 });
  assert.notEqual(smaller.planSha256, result.planSha256);
  const secondary = await planLegacyMessageBatches(directory, inventory, { ...selection, workspaceId: workspace }, { pageSize: 2 });
  assert.equal(secondary.messageCount, '1');
  assert.equal(secondary.attachmentCount, '0');
  assert.notEqual(secondary.planSha256, result.planSha256);
  assert.deepEqual(secondary.contacts[0].pages, [{ pageNumber: 1, messageIds: ['2'], attachmentCount: 0 }]);
  for (const forbidden of [marker, ownerEmail, firstTime, 'audio_id', 'body']) {
    assert.equal(JSON.stringify(result).includes(forbidden), false);
  }
});

test('recusa mudança da origem, posição inexistente e tamanho inválido', async t => {
  const { directory, database } = fixture(t);
  const { inventory, selection } = await origin(directory);
  await assert.rejects(planLegacyMessageBatches(directory, inventory, selection, { pageSize: 81 }), TypeError);
  await assert.rejects(planLegacyMessageBatches(directory, inventory, { ...selection, batchNumber: 2 }),
    { code: 'LEGACY_INBOX_INVALID' });
  modify(database, "UPDATE messages SET body = 'outro conteúdo privado sintético'");
  await assert.rejects(planLegacyMessageBatches(directory, inventory, selection), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('exige que a ordem legada preserve UTC e o desempate por ID através das páginas', async t => {
  const { directory, database } = fixture(t);
  modify(database, 'UPDATE messages SET created_at = ? WHERE id = 3', '2026-11-28T13:00:00.000+03:00');
  const { inventory, selection } = await origin(directory);
  await assert.rejects(planLegacyMessageBatches(directory, inventory, selection, { pageSize: 2 }),
    { code: 'LEGACY_INBOX_INVALID', message: /cronologia UTC/ });
  modify(database, 'UPDATE messages SET created_at = ? WHERE id = 3', '2026-11-28T13:00:00.000+01:00');
  const tie = await origin(directory);
  await assert.rejects(planLegacyMessageBatches(directory, tie.inventory, tie.selection, { pageSize: 2 }),
    { code: 'LEGACY_INBOX_INVALID', message: /cronologia UTC/ });
});

test('recusa datas normalizadas pelo JavaScript e aceita dia bissexto com fuso', async t => {
  const { directory, database } = fixture(t);
  modify(database, 'UPDATE messages SET created_at = ? WHERE id = 3', '2026-02-30T12:00:00.000Z');
  const invalid = await origin(directory);
  await assert.rejects(planLegacyMessageBatches(directory, invalid.inventory, invalid.selection),
    { code: 'LEGACY_INBOX_INVALID', message: /horário legado inválido/ });
  modify(database, 'UPDATE messages SET created_at = ? WHERE id = 3', '2024-02-29T12:00:00.000-03:00');
  const valid = await origin(directory);
  const result = await planLegacyMessageBatches(directory, valid.inventory, valid.selection);
  assert.deepEqual(result.contacts[0].pages[0].messageIds, ['3', '2', String(largeId)]);
});
