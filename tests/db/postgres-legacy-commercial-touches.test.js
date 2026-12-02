import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createCommercialTouchRepository, importLegacyCommercialTouches } from '../../src/db/commercial/touches.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createLeadPipelineLinkRepository, importLegacyLeadPipelineLinks } from '../../src/db/pipelines/lead-links.js';
import { planLegacyCommercialEvents, readLegacyCommercialTouchBatch } from '../../src/db/legacy/commercial-events.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG16_PRIVADO';
const maximumId = '9223372036854775807';
const mismatch = { code: 'IMPORT_COMMERCIAL_TOUCHES_MISMATCH' };

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-commercial-touches-');
  const ownerEmail = 'mig16-owner@example.test';
  const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  const auth = createAuth({ directory, ownerEmail });
  const main = join(directory, 'inbox.sqlite');
  let secondary;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email: ownerEmail, token, password: 'Senha sintética para toques' }, peer);
    const request = { ...peer, headers: { cookie: owner.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    secondary = auth.createWorkspace({ name: 'Empresa do esquema antigo' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(secondary), { recursive: true });
    const old = new DatabaseSync(join(auth.workspaceDirectory(secondary), 'inbox.sqlite'));
    try {
      old.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT, address TEXT, name TEXT, stage TEXT);
        INSERT INTO leads VALUES (1, 'email', 'mig16-antigo@example.test', 'Histórico', 'novo');
        CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL);
        CREATE TABLE lead_touches (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, occurred_at TEXT NOT NULL, utm_source TEXT);`);
      const touch = old.prepare('INSERT INTO lead_touches VALUES (?, 1, ?, ?)');
      touch.run(1n, '-010000-01-01T00:00:00Z', `${marker}_ANTIGO`);
      touch.run(BigInt(maximumId), '2026-11-28T11:10:00+01:00', `${marker}_64`);
    } finally { old.close(); }
    const crm = openCrm(main);
    try {
      const lead = crm.captureLead({ channel: 'email', address: 'mig16-contato@example.test', createdAt: '2026-11-28T10:00:00Z' });
      crm.recordTouch(lead.id, {
        occurredAt: '2026-11-28T10:12:00Z', ctwa_clid: `${marker}_CLICK`, fbc: `${marker}_FBC`,
        wa_ad_title: `${marker}_ANUNCIO`, wa_ad_id: `${marker}_ID_ANUNCIO`, utm_id: `${marker}_CAMPANHA`,
        channelId: `${marker}_CANAL`, eventId: `${marker}_EVENTO`, landing_url: `https://example.test/${marker}_URL`
      });
      crm.recordTouch(lead.id, { occurredAt: '2026-11-28T10:10:00Z', utm_campaign: `${marker}_PRIMEIRO` });
      crm.recordTouch(lead.id, { occurredAt: '2026-11-28T10:10:00Z', utm_medium: `${marker}_EMPATE`, eventId: '' });
    } finally { crm.close(); }
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const inbox = await planLegacyInboxBatches(directory, inventory, { batchSize: 2 });
  const catalog = await planLegacyPipelines(directory, inventory);
  const plan = await planLegacyCommercialEvents(directory, inventory, { catalogPlanSha256: catalog.planSha256, batchSize: 2 });
  const base = { catalogPlanSha256: catalog.planSha256, commercialPlanSha256: plan.planSha256,
    sourceManifestSha256: plan.manifestSha256, batchSize: 2 };
  const positions = [{ ...base, workspaceId: 'default', batchNumber: 1 }, { ...base, workspaceId: 'default', batchNumber: 2 },
    { ...base, workspaceId: secondary, batchNumber: 1 }];
  return { directory, main, inventory, inbox, catalog, positions };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'commercial-touch-fixture';
  return {
    unavailable: false,
    async getActiveKey(scope) { return { id, key: await this.getKey({ ...scope, keyId: id }) }; },
    async getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id || (this.unavailable && purpose === 'commercial-touch')) return null;
      const label = `${workspaceId}/${purpose}`;
      if (!keys.has(label)) keys.set(label, randomBytes(32));
      return keys.get(label);
    },
    readLookupKeyIds: () => [id]
  };
}

function intercept(pool, observe) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), async query(sql, parameters) {
      return observe(sql, await client.query(sql, parameters));
    } };
  } };
}

test('lê a página aceita, preserva a ordem UTC e preenche colunas opcionais antigas', async t => {
  const { directory, inventory, main, positions: [first, second, legacy] } = await fixture(t);
  const read = selected => readLegacyCommercialTouchBatch(directory, inventory, selected);
  const root = (await read(first)).touches;
  assert.deepEqual(root.map(touch => touch.id), ['2', '3']);
  assert.deepEqual(root.map(touch => touch.signals.event_id), [null, '']);
  const campaign = (await read(second)).touches[0];
  assert.equal(campaign.signals.ctwa_clid, `${marker}_CLICK`);
  assert.equal(campaign.signals.channel_id, `${marker}_CANAL`);
  const historic = (await read(legacy)).touches;
  assert.equal(historic[0].id, '1');
  assert.equal(historic[0].at, '-010000-01-01T00:00:00.000Z');
  assert.equal(historic[1].id, maximumId);
  assert.equal(historic[1].at, '2026-11-28T10:10:00.000Z');
  assert.equal(historic[1].sourceOccurredAt, '2026-11-28T11:10:00+01:00');
  assert.equal(historic[1].signals.event_id, null);
  assert.equal(historic[1].signals.ctwa_clid, null);
  const mutable = { ...first };
  const selected = read(mutable);
  mutable.workspaceId = legacy.workspaceId;
  assert.deepEqual((await selected).touches, root);
  await assert.rejects(read({ ...first, batchNumber: 3 }), { code: 'LEGACY_COMMERCIAL_INVALID' });
  await assert.rejects(read({ ...first, commercialPlanSha256: 'f'.repeat(64) }), { code: 'LEGACY_COMMERCIAL_INVALID' });
  const stop = createCommercialTouchRepository({ pool: { connect() { assert.fail('Manifesto inválido abriu conexão.'); } } });
  await assert.rejects(stop.applyTouchImport('default', { ...first, sourceManifestSha256: 'f'.repeat(64) }, root), mismatch);
  const changed = new DatabaseSync(main);
  try { changed.prepare('UPDATE lead_touches SET utm_campaign = ? WHERE id = 2').run(`${marker}_OUTRO`); }
  finally { changed.close(); }
  await assert.rejects(read(first), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('carrega e restaura campanhas e identificadores de atribuição cifrados por empresa', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_commercial_touches_fixture');
  const restorePool = connect('crm_commercial_touches_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restorePool.end()]); });
  const { directory, inventory, catalog, inbox, positions } = await fixture(t);
  const [first, second, legacy] = positions;
  const keys = fixtureKeys();
  const repository = (db = pool) => createCommercialTouchRepository({ pool: db, keyProvider: keys });
  const load = (selected = first, db = pool) => importLegacyCommercialTouches(repository(db), directory, inventory, selected);
  const results = [];

  await t.test('requer lead da mesma origem, chave habilitada e commit do checkpoint junto aos toques', async () => {
    await assert.rejects(load(), mismatch);
    const parentOptions = { pool, keyProvider: keys };
    const catalogs = createPipelineCatalogRepository(parentOptions);
    const contacts = createContactMessageRepository({ ...parentOptions, readLookupKeyIds: keys.readLookupKeyIds });
    const links = createLeadPipelineLinkRepository(parentOptions);
    for (const { workspaceId } of [first, legacy]) {
      await importLegacyPipelineCatalog(catalogs, directory, inventory, { workspaceId, planSha256: catalog.planSha256 });
      const selected = { workspaceId, planSha256: inbox.planSha256, catalogPlanSha256: catalog.planSha256, batchSize: 2, batchNumber: 1 };
      await importLegacyContactBatch(contacts, directory, inventory, selected);
      await importLegacyLeadPipelineLinks(links, directory, inventory, selected);
    }
    keys.unavailable = true;
    const disconnected = { connect() { assert.fail('Chave indisponível abriu conexão.'); } };
    try { await assert.rejects(load(first, disconnected), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keys.unavailable = false; }
    const partial = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.commercial_touches')) throw new Error('Interrupção sintética depois dos toques.');
      return result;
    });
    await assert.rejects(load(first, partial), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      SELECT (SELECT count(*)::int FROM crm.commercial_touches) AS touches,
             (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'toques-comerciais') AS batches`));
    assert.deepEqual(rows, [{ touches: 0, batches: 0 }]);
  });

  await t.test('reaplica em concorrência e mantém desempate, escopo e valores opcionais', async () => {
    const replays = await Promise.all([load(), load()]);
    assert.deepEqual(replays.map(result => result.replayed).sort(), [false, true]);
    results.push(replays[0], await load(second), await load(legacy));
    assert.deepEqual(results.map(result => result.expectedCount), [2, 1, 2]);
    for (const position of positions) {
      const source = await readLegacyCommercialTouchBatch(directory, inventory, position);
      assert.deepEqual(await repository().readBatch(position.workspaceId, position), source.touches);
    }
    const unscoped = await pool.query('SELECT touch_id FROM crm.commercial_touches');
    assert.deepEqual(unscoped.rows, []);
    await withWorkspaceTransaction(pool, 'default', async tx => {
      const { rows } = await tx.query(`SELECT touch_id::text AS id FROM crm.commercial_touches WHERE contact_id = 1
        ORDER BY occurred_at_ms, touch_id`);
      assert.deepEqual(rows.map(row => row.id), ['2', '3', '1']);
    });
  });

  await t.test('a chave estrangeira recusa outro lead e a cifra autentica posição e horário', async () => {
    const insert = withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      INSERT INTO crm.commercial_touches (workspace_id, touch_id, contact_id, batch_id, source_manifest_sha256,
        catalog_plan_sha256, history_plan_sha256, batch_size, batch_position, occurred_at_ms, envelope_version, key_id, nonce, tag, ciphertext)
      SELECT workspace_id, 99, 99, batch_id, source_manifest_sha256, catalog_plan_sha256, history_plan_sha256, batch_size, 2,
        occurred_at_ms, envelope_version, key_id, nonce, tag, ciphertext FROM crm.commercial_touches WHERE touch_id = 1`));
    await assert.rejects(insert, { code: '23503', constraint: 'commercial_touch_lead_fk' });
    const changedTime = intercept(pool, (sql, result) => {
      if (sql.includes('FROM crm.commercial_touches') && result.rows.length) {
        result.rows[0].atMs = String(BigInt(result.rows[0].atMs) + 1n);
      }
      return result;
    });
    await assert.rejects(repository(changedTime).readBatch('default', first), { code: 'RECORD_ENVELOPE_INVALID' });
    const source = await readLegacyCommercialTouchBatch(directory, inventory, first);
    source.touches[0].signals.utm_campaign += '_alterada';
    await assert.rejects(repository().applyTouchImport('default', first, source.touches), mismatch);
  });

  await t.test('restaura o backup e confere conteúdo e sequência com a custódia autorizada', async () => {
    const listener = await restorePool.connect();
    try {
      await listener.query('LISTEN crm_test_commercial_touches_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: toques de atribuição prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const [index, position] of positions.entries()) {
      const { workspaceId } = position;
      assert.deepEqual(await repository(restorePool).readBatch(workspaceId, position), await repository().readBatch(workspaceId, position));
      assert.deepEqual(await load(position, restorePool), { ...results[index], replayed: true });
    }
  });
});
