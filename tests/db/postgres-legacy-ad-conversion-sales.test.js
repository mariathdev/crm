import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAdsConversions } from '../../src/ads/conversions.js';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createAdConversionConfigRepository, importLegacyAdConversionConfig } from '../../src/db/ads/config.js';
import { createAdConversionSalesRepository, importLegacyAdSales } from '../../src/db/ads/sales.js';
import { createCommercialEventRepository, importLegacyCommercialEvents } from '../../src/db/commercial/events.js';
import { createCommercialTouchRepository, importLegacyCommercialTouches } from '../../src/db/commercial/touches.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { createLeadPipelineLinkRepository, importLegacyLeadPipelineLinks } from '../../src/db/pipelines/lead-links.js';
import { legacyAdSalesPlanSha256, planLegacyAdConversions, readLegacyAdSaleBatch } from '../../src/db/legacy/ad-conversions.js';
import { planLegacyCommercialEvents } from '../../src/db/legacy/commercial-events.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG22_PRIVADO';
const maxId = '9223372036854775807';
const mismatch = { code: 'IMPORT_AD_SALES_MISMATCH' };
const at = minute => `2026-11-28T17:${String(minute).padStart(2, '0')}:00.000Z`;

function seed(directory, workspaceId, primary) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  const ads = createAdsConversions({ directory, workspaceId, crm, now: () => Date.parse(at(20)), transport() { assert.fail('Envio externo inesperado.'); } });
  let firstEvent, mergedEvent, missingEvent, lead, survivor, merged;
  try {
    const connection = ads.createConnection({ name: `${marker}-conta`, provider: 'meta', datasetId: '123456789',
      accessToken: `${marker}-acesso`, currency: 'EUR', enabled: true });
    ads.saveRules([{ name: `${marker}-regra`, connectionId: connection.id, conditions: [] }]);
    ads.updateSettings({ enabled: true });
    const capture = minute => crm.captureLead({ channel: 'email', address: `venda-${minute}@example.test`, name: marker, createdAt: at(minute) });
    const win = (id, minute) => {
      crm.setOutcome(id, { outcome: 'won', value: 180 }, { createdAt: at(minute), userId: 'owner' });
      return crm.conversionEventsAfter().filter(event => event.lead_id === id).at(-1).id;
    };
    lead = capture(0).id;
    crm.recordTouch(lead, { utm_campaign: `${marker}-campanha`, eventId: `${marker}-externo`, occurredAt: at(1) });
    firstEvent = win(lead, 2);
    assert.equal(ads.scan().added, 1);
    if (primary) {
      const destination = crm.createPipeline({ name: `${marker}-novo-funil` });
      crm.moveLeadPipeline(lead, destination.id, undefined, { createdAt: at(3), userId: 'owner' });
      const mobile = '5511890000022@s.whatsapp.net';
      const lid = '8170022@lid';
      const receive = (address, externalId, alternate) => crm.receive({ channel: 'whatsapp', address, externalId,
        body: marker, createdAt: at(4), ...(alternate && { alternate }) });
      survivor = receive(mobile, 'original').id;
      merged = receive(lid, 'alias').id;
      mergedEvent = win(merged, 5);
      assert.equal(ads.scan().added, 1);
      missingEvent = win(capture(7).id, 8);
      assert.equal(ads.scan().added, 1);
      assert.equal(receive(mobile, 'mesclado', lid).id, survivor);
    }
  } finally { ads.close(); crm.close(); }

  {
    using database = new DatabaseSync(join(directory, 'ads-conversions.sqlite'));
    if (primary) database.prepare('UPDATE ads_sales SET source_event_id=999 WHERE source_event_id=?').run(missingEvent);
    else {
      using inbox = new DatabaseSync(join(directory, 'inbox.sqlite'));
      inbox.prepare('UPDATE lead_events SET id=? WHERE id=?').run(BigInt(maxId), firstEvent);
      database.prepare('UPDATE ads_sales SET source_event_id=? WHERE source_event_id=?').run(BigInt(maxId), firstEvent);
      database.prepare("UPDATE ads_meta SET value=? WHERE key='cursor'").run(maxId);
    }
  }
  const keyPath = join(directory, 'ads-vault.key');
  const key = readFileSync(keyPath);
  renameSync(keyPath, join(directory, 'sale-fixture-key-not-in-runtime.key'));
  return { key, firstEvent: String(primary ? firstEvent : maxId), lead: String(lead), mergedEvent: String(mergedEvent),
    merged: String(merged), survivor: String(survivor) };
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig22-');
  const email = 'mig22-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, peerDirectory;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password: 'Senha sintética para a migração de vendas' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    peer = auth.createWorkspace({ name: 'Empresa secundária' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    mkdirSync(peerDirectory, { recursive: true });
  } finally { auth.close(); }
  const root = seed(directory, 'default', true);
  const other = seed(peerDirectory, peer, false);
  t.after(() => { root.key.fill(0); other.key.fill(0); });
  const inventory = await inventoryLegacyCopy(directory);
  const inbox = await planLegacyInboxBatches(directory, inventory, { batchSize: 4 });
  const catalog = await planLegacyPipelines(directory, inventory);
  const historyBatchSize = 4;
  const history = await planLegacyCommercialEvents(directory, inventory, { catalogPlanSha256: catalog.planSha256, batchSize: historyBatchSize });
  const base = { catalogPlanSha256: catalog.planSha256, commercialPlanSha256: history.planSha256, historyBatchSize };
  const ads = await planLegacyAdConversions(directory, inventory, base);
  const config = { ...base, adPlanSha256: ads.planSha256, sourceManifestSha256: ads.manifestSha256 };
  const batchSize = 1;
  const salesPlanSha256 = legacyAdSalesPlanSha256(config.adPlanSha256, batchSize);
  const positions = ads.workspaces.flatMap(({ workspaceId, sales }) => sales.map(({ ordinal }) => ({ ...config, workspaceId,
    salesPlanSha256, batchSize, batchNumber: ordinal })));
  const scopes = [];
  const custody = { getLegacyKey(scope) {
    scopes.push(scope);
    assert.equal(scope.sourceManifestSha256, ads.manifestSha256);
    return scope.workspaceId === 'default' ? root.key : scope.workspaceId === peer ? other.key : null;
  } };
  return { directory, inventory, inbox, catalog, history, config, positions, custody, scopes, root, other, peer };
}

function destinationKeys() {
  const keys = new Map();
  const id = 'ad-sales-fixture';
  return {
    blockedPurpose: null,
    getActiveKey(scope) { return { id, key: this.getKey({ ...scope, keyId: id }) }; },
    getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id || purpose === this.blockedPurpose) return null;
      const scope = `${workspaceId}/${purpose}`;
      if (!keys.has(scope)) keys.set(scope, randomBytes(32));
      return keys.get(scope);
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

test('abre somente a página autorizada e conserva venda transferida, mesclada e sem evento', async t => {
  const { directory, inventory, positions, custody, scopes, root, other } = await fixture(t);
  const read = async (position, provider = custody) => (await readLegacyAdSaleBatch(directory, inventory, position, provider)).sales;
  const [first] = await read(positions[0]);
  assert.equal(first.ordinal, 1);
  assert.deepEqual(scopes, [{ workspaceId: 'default', sourceManifestSha256: positions[0].sourceManifestSha256 }]);
  await assert.rejects(read({ ...positions[0], batchNumber: 77 }), { code: 'LEGACY_AD_CONVERSIONS_INVALID' });
  assert.equal(scopes.length, 1);
  await assert.rejects(read(positions[0], { getLegacyKey: () => other.key }), { code: 'LEGACY_AD_VAULT_INVALID' });
  const all = [first, ...(await Promise.all(positions.slice(1).map(position => read(position)))).flat()];
  const exact = all.find(sale => sale.sourceEventId === root.firstEvent);
  const merged = all.find(sale => sale.sourceEventId === root.mergedEvent);
  const missing = all.find(sale => sale.sourceEventId === '999');
  assert.deepEqual([exact.leadId, exact.matchesHistory, exact.currentLeadMatches], [root.lead, true, false]);
  assert.deepEqual([exact.snapshot.currency, exact.snapshot.value, exact.snapshot.touch.utm_campaign], ['EUR', 180, `${marker}-campanha`]);
  assert.deepEqual([merged.leadId, merged.historicalEventLeadId, merged.matchesHistory], [root.merged, root.survivor, false]);
  assert.deepEqual([missing.sourceEventPresent, missing.historicalEventLeadId], [false, null]);
  assert.equal(all.at(-1).sourceEventId, maxId);
});

test('carrega e restaura vendas com referência exata e mantém divergências sem vínculo', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_ad_sales_fixture');
  const restored = connect('crm_ad_sales_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restored.end()]); });
  const { directory, inventory, inbox, catalog, history, config, positions, custody, root, peer } = await fixture(t);
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createAdConversionSalesRepository({ pool: db, keyProvider });
  const readSource = async position => (await readLegacyAdSaleBatch(directory, inventory, position, custody)).sales;
  const load = (position = positions[0], db = pool) => importLegacyAdSales(repository(db), directory, inventory, position, custody);
  const checkpoints = [];

  await t.test('confere configuração, ganho e chaves e reverte a página com o checkpoint', async () => {
    const options = { pool, keyProvider };
    const configs = createAdConversionConfigRepository(options);
    const catalogs = createPipelineCatalogRepository(options);
    const contacts = createContactMessageRepository({ ...options, readLookupKeyIds: keyProvider.readLookupKeyIds });
    const links = createLeadPipelineLinkRepository(options);
    const touches = createCommercialTouchRepository(options);
    const events = createCommercialEventRepository(options);
    const identity = await reconcileLegacyIdentity(directory, inventory);
    for (const workspaceId of ['default', peer]) {
      await importLegacyMemberships(pool, identity, workspaceId);
      await importLegacyPipelineCatalog(catalogs, directory, inventory, { workspaceId, planSha256: catalog.planSha256 });
      const selected = { workspaceId, planSha256: inbox.planSha256, catalogPlanSha256: catalog.planSha256, batchNumber: 1, batchSize: 4 };
      await importLegacyContactBatch(contacts, directory, inventory, selected);
      await importLegacyLeadPipelineLinks(links, directory, inventory, selected);
      const workspace = history.workspaces.find(item => item.workspaceId === workspaceId);
      const position = { ...config, workspaceId, batchSize: history.batchSize };
      for (const { batchNumber } of workspace.touches) await importLegacyCommercialTouches(touches, directory, inventory, { ...position, batchNumber });
      for (const { batchNumber } of workspace.events) await importLegacyCommercialEvents(events, directory, inventory, { ...position, batchNumber });
    }
    await assert.rejects(load(), { code: 'IMPORT_AD_CONVERSION_CONFIG_MISMATCH' });
    for (const workspaceId of ['default', peer]) await importLegacyAdConversionConfig(configs, directory, inventory, { ...config, workspaceId }, custody);
    const source = (await readSource(positions[0]))[0];
    await assert.rejects(repository().applySaleImport('default', positions[0], [{ ...source, sourceEventPresent: true, sourceEventId: maxId }]), mismatch);
    const noWrites = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO')) assert.fail('Chave de destino indisponível permitiu escrita.');
      return result;
    });
    keyProvider.blockedPurpose = 'ad-conversion-sale';
    try { await assert.rejects(load(positions[0], noWrites), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.blockedPurpose = null; }
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.ad_conversion_sales')) throw new Error('Interrupção sintética após gravar a página.');
      return result;
    });
    await assert.rejects(load(positions[0], interrupted), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`SELECT
      (SELECT count(*)::int FROM crm.ad_conversion_sales) AS sales,
      (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'vendas-conversoes') AS batches`));
    assert.deepEqual(rows, [{ sales: 0, batches: 0 }]);
  });

  await t.test('reaplica em concorrência e preserva vínculos e casos que exigem conciliação', async () => {
    const results = await Promise.all([load(), load()]);
    assert.deepEqual(results.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(results[0]);
    for (const position of positions.slice(1)) checkpoints.push(await load(position));
    assert.deepEqual((await pool.query('SELECT sale_ordinal FROM crm.ad_conversion_sales')).rows, []);
    for (const position of positions) {
      const [source] = await readSource(position);
      const requiresReview = !source.matchesHistory;
      assert.deepEqual(await repository().readBatch(position.workspaceId, position), [{ ...source, requiresReview }]);
    }
    const stored = scope => withWorkspaceTransaction(pool, scope, async tx => (await tx.query(`SELECT requires_review AS review,
      event_id::text AS event, event_contact_id::text AS lead FROM crm.ad_conversion_sales ORDER BY event_id NULLS LAST`)).rows);
    assert.deepEqual(await stored('default'), [{ review: false, event: root.firstEvent, lead: root.lead },
      { review: true, event: null, lead: null }, { review: true, event: null, lead: null }]);
    assert.deepEqual(await stored(peer), [{ review: false, event: maxId, lead: root.lead }]);
    const sources = await Promise.all(positions.filter(position => position.workspaceId === 'default').map(readSource));
    const exact = sources.flat().find(sale => sale.sourceEventId === root.firstEvent);
    await assert.rejects(repository().applySaleImport('default', { ...positions[0], batchNumber: 4 },
      [{ ...exact, id: 'venda-sintetica-duplicada', ordinal: 4 }]), { code: '23505', constraint: 'ad_sale_unique_linked_position' });
    await assert.rejects(repository().readBatch('default', { ...positions[0], batchNumber: 4 }), mismatch);
    const tampered = intercept(pool, (sql, result) => {
      if (sql.includes('FROM crm.ad_conversion_sales') && result.rows[0]?.requiresReview !== undefined) {
        result.rows[0].requiresReview = !result.rows[0].requiresReview;
      }
      return result;
    });
    await assert.rejects(repository(tampered).readBatch('default', positions[0]), { code: 'RECORD_ENVELOPE_INVALID' });
  });

  await t.test('restaura o conteúdo e os vínculos e confirma o replay', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_ad_sales_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: vendas de conversões prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const [index, position] of positions.entries()) {
      assert.deepEqual(await repository(restored).readBatch(position.workspaceId, position), await repository().readBatch(position.workspaceId, position));
      assert.deepEqual(await load(position, restored), { ...checkpoints[index], replayed: true });
    }
  });
});
