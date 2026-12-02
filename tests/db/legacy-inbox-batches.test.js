import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../../src/auth/index.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const ownerEmail = 'proprietaria-lote@example.test';
const marker = 'Conteúdo sintético do lote';
const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const largeId = 9_223_372_036_854_775_807n;

function inbox(file, populate) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER, body TEXT);
      CREATE INDEX messages_lead ON messages(lead_id);`);
    const lead = db.prepare('INSERT INTO leads VALUES (?, ?)');
    const message = db.prepare('INSERT INTO messages(lead_id, body) VALUES (?, ?)');
    if (populate) populate(id => lead.run(id, marker), id => message.run(id, marker));
  } finally { db.close(); }
}

function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-plan-inbox-');
  const auth = createAuth({ directory, ownerEmail });
  let second;
  let empty;
  let pending;
  let other;
  const original = join(directory, 'inbox.sqlite');
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email: ownerEmail, password: 'Senha sintética de lote!', token }, peer);
    const request = { ...peer, headers: { cookie: owner.cookies.map(value => value.split(';')[0]).join('; ') } };
    second = auth.createWorkspace({ name: 'Segunda empresa' }, request).workspace.id;
    empty = auth.createWorkspace({ name: 'Empresa com caixa vazia' }, request).workspace.id;
    pending = auth.createWorkspace({ name: 'Empresa sem runtime' }, request).workspace.id;
    for (const id of [second, empty]) mkdirSync(auth.workspaceDirectory(id), { recursive: true });
    other = join(auth.workspaceDirectory(second), 'inbox.sqlite');
    inbox(join(auth.workspaceDirectory(empty), 'inbox.sqlite'));
    inbox(original, (lead, message) => {
      for (const id of [largeId, 50n, 1n]) lead(id);
      for (const id of [1n, largeId, 1n]) message(id);
    });
    inbox(other, (lead, message) => { lead(1n); message(1n); });
  } finally { auth.close(); }
  return { directory, second, empty, pending, original, other };
}

function modify(file, sql, ...parameters) {
  const db = new DatabaseSync(file);
  try { db.prepare(sql).run(...parameters); } finally { db.close(); }
}

test('planeja lotes reproduzíveis por empresa, com tamanho limitado e ID de 64 bits', async t => {
  const { directory, second, empty, pending, original } = fixture(t);
  const before = readFileSync(original);
  const inventory = await inventoryLegacyCopy(directory);
  const first = await planLegacyInboxBatches(directory, inventory, { batchSize: 2 });
  assert.deepEqual(await planLegacyInboxBatches(directory, inventory, { batchSize: 2 }), first);
  assert.equal(first.manifestSha256, createHash('sha256').update(JSON.stringify(inventory)).digest('hex'));
  assert.equal(first.batchSize, 2);
  const smaller = await planLegacyInboxBatches(directory, inventory, { batchSize: 1 });
  assert.equal(smaller.manifestSha256, first.manifestSha256);
  assert.notEqual(smaller.planSha256, first.planSha256);
  const byCompany = new Map(first.workspaces.map(value => [value.workspaceId, value]));
  assert.deepEqual(byCompany.get('default'), {
    workspaceId: 'default', status: 'ready', leadCount: '3', messageCount: '3', batches: [
      { batchNumber: 1, leadIds: ['1', '50'], messageCount: '2' },
      { batchNumber: 2, leadIds: [String(largeId)], messageCount: '1' }
    ]
  });
  assert.deepEqual(byCompany.get(second).batches, [{ batchNumber: 1, leadIds: ['1'], messageCount: '1' }]);
  assert.deepEqual(byCompany.get(empty), { workspaceId: empty, status: 'ready', leadCount: '0', messageCount: '0', batches: [] });
  assert.deepEqual(byCompany.get(pending), { workspaceId: pending, status: 'unprovisioned', leadCount: '0', messageCount: '0', batches: [] });
  assert.equal(JSON.stringify(first).includes(marker), false);
  assert.equal(JSON.stringify(first).includes(ownerEmail), false);
  assert.deepEqual(readFileSync(original), before);
  Object.defineProperty(inventory.workspaces, 'map', { value: () => [] });
  assert.deepEqual(await planLegacyInboxBatches(directory, inventory, { batchSize: 2 }), first);
  await assert.rejects(planLegacyInboxBatches(directory, inventory, { batchSize: 101 }), TypeError);
});

test('rejeita mudança de conteúdo que preserva as contagens do manifesto', async t => {
  const { directory, original } = fixture(t);
  const inventory = await inventoryLegacyCopy(directory);
  modify(original, "UPDATE messages SET body='outro conteúdo sintético'");
  await assert.rejects(planLegacyInboxBatches(directory, inventory), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('rejeita órfãs, inclusive quando o ID existe em outra empresa', async t => {
  const { directory, other } = fixture(t);
  modify(other, 'INSERT INTO messages(lead_id, body) VALUES (?, ?)', 50n, marker);
  const inventory = await inventoryLegacyCopy(directory);
  await assert.rejects(planLegacyInboxBatches(directory, inventory), { code: 'LEGACY_INBOX_INVALID' });
});

test('rejeita IDs de lead e mensagem fora da faixa legada', async t => {
  const { directory, other } = fixture(t);
  modify(other, 'INSERT INTO leads(id, name) VALUES (?, ?)', 0n, marker);
  const inventory = await inventoryLegacyCopy(directory);
  await assert.rejects(planLegacyInboxBatches(directory, inventory), { code: 'LEGACY_INBOX_INVALID' });
  modify(other, 'DELETE FROM leads WHERE id = 0');
  modify(other, 'UPDATE messages SET id = 0');
  await assert.rejects(planLegacyInboxBatches(directory, await inventoryLegacyCopy(directory)), { code: 'LEGACY_INBOX_INVALID' });
});
