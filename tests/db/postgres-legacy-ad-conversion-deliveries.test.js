import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAdsConversions } from '../../src/ads/conversions.js';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createAdConversionConfigRepository, importLegacyAdConversionConfig } from '../../src/db/ads/config.js';
import { createAdConversionDeliveriesRepository, importLegacyAdDeliveries, readLinkedAdDeliveries } from '../../src/db/ads/deliveries.js';
import { createAdConversionSalesRepository, importLegacyAdSales } from '../../src/db/ads/sales.js';
import { legacyAdDeliveryPlanSha256, legacyAdSalesPlanSha256, planLegacyAdConversions, readLegacyAdDeliveryBatch } from '../../src/db/legacy/ad-conversions.js';
import { planLegacyCommercialEvents } from '../../src/db/legacy/commercial-events.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG23_PRIVADO';
const mismatch = { code: 'IMPORT_AD_DELIVERIES_MISMATCH' };
const at = minute => `2026-11-28T19:${String(minute).padStart(2, '0')}:00.000Z`;
const rawAttempt = '2026-11-28T16:20:00-03:00';
const rawNext = '2026-11-28T16:25:00-03:00';

async function seed(directory, workspaceId, primary) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let calls = 0;
  const ads = createAdsConversions({ directory, workspaceId, crm, now: () => Date.parse(at(20)), async transport() {
    if (!primary) assert.fail('O provedor foi chamado durante a projeção.');
    calls += 1;
    if (calls > 1) throw new Error(`${marker}-timeout`);
    return { ok: true, status: 200, data: { events_received: 1, fbtrace_id: `${marker}-recibo` } };
  } });
  let sendingId, pendingId;
  try {
    const config = ads.createConnection({ name: `${marker}-conta`, provider: 'meta', datasetId: '123456789',
      accessToken: `${marker}-acesso`, enabled: true });
    ads.saveRules([{ name: `${marker}-regra`, connectionId: config.id, conditions: [] }]);
    ads.updateSettings({ enabled: true });
    const sell = minute => {
      const lead = crm.captureLead({ channel: 'email', address: `mig23-venda-${minute}@example.test`, name: marker, createdAt: at(minute) });
      crm.setOutcome(lead.id, { outcome: 'won', value: 180 }, { createdAt: at(minute + 1), userId: 'owner' });
      return lead.id;
    };
    sell(0);
    if (primary) {
      await ads.processDue();
      sell(2);
      await ads.processDue();
      const sending = sell(4);
      const pending = sell(6);
      ads.scan();
      sendingId = ads.listDeliveries({ leadId: sending })[0].id;
      pendingId = ads.listDeliveries({ leadId: pending })[0].id;
      assert.deepEqual(ads.listDeliveries().map(row => row.status).sort(), ['pending', 'pending', 'sent', 'uncertain']);
    } else ads.scan();
  } finally { ads.close(); crm.close(); }
  {
    using database = new DatabaseSync(join(directory, 'ads-conversions.sqlite'));
    if (primary) {
      database.exec('PRAGMA foreign_keys=OFF');
      database.prepare("UPDATE ads_deliveries SET target_key=NULL,connection_id=NULL WHERE status='sent'").run();
      database.prepare("UPDATE ads_deliveries SET status='sending', attempts=1,last_attempt_at=? WHERE id=?").run(rawAttempt, sendingId);
      database.prepare('UPDATE ads_deliveries SET attempts=1,last_attempt_at=?,next_attempt_at=? WHERE id=?').run(rawAttempt, rawNext, pendingId);
      database.prepare(`INSERT INTO ads_deliveries (id, sale_id, event_key, status, message, created_at, updated_at)
        VALUES ('orfa', 'venda-ausente', ?, 'blocked', ?, ?, ?)`).run(`${marker}-orfa`, `${marker}-motivo`, at(20), at(20));
    } else database.prepare("UPDATE ads_deliveries SET target_key='meta:777333111'").run();
  }
  const path = join(directory, 'ads-vault.key');
  const key = readFileSync(path);
  renameSync(path, join(directory, 'delivery-fixture-key-not-in-runtime.key'));
  return { key, requests: () => calls };
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig23-');
  const email = 'mig23-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, peerDirectory;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password: 'Senha sintética de entrega' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    peer = auth.createWorkspace({ name: 'Empresa secundária' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    mkdirSync(peerDirectory, { recursive: true });
  } finally { auth.close(); }
  const root = await seed(directory, 'default', true);
  const other = await seed(peerDirectory, peer, false);
  t.after(() => { root.key.fill(0); other.key.fill(0); });
  const inventory = await inventoryLegacyCopy(directory);
  const catalog = await planLegacyPipelines(directory, inventory);
  const historyBatchSize = 4;
  const history = await planLegacyCommercialEvents(directory, inventory, { catalogPlanSha256: catalog.planSha256, batchSize: historyBatchSize });
  const base = { catalogPlanSha256: catalog.planSha256, commercialPlanSha256: history.planSha256, historyBatchSize };
  const plan = await planLegacyAdConversions(directory, inventory, base);
  const config = { ...base, adPlanSha256: plan.planSha256, sourceManifestSha256: plan.manifestSha256 };
  const salesBatchSize = 2;
  const salesPlanSha256 = legacyAdSalesPlanSha256(config.adPlanSha256, salesBatchSize);
  const salesPositions = plan.workspaces.flatMap(({ workspaceId, sales }) => sales.filter(({ ordinal }) => (ordinal - 1) % salesBatchSize === 0)
    .map(({ ordinal }) => ({ ...config, workspaceId, salesPlanSha256, batchSize: salesBatchSize, batchNumber: Math.ceil(ordinal / salesBatchSize) })));
  const batchSize = 1;
  const deliveriesPlanSha256 = legacyAdDeliveryPlanSha256(salesPlanSha256, batchSize);
  const positions = plan.workspaces.flatMap(({ workspaceId, deliveries }) => deliveries.map(({ ordinal }) => ({ ...config, workspaceId,
    salesPlanSha256, salesBatchSize, deliveriesPlanSha256, batchSize, batchNumber: ordinal })));
  const custody = { getLegacyKey: ({ workspaceId, sourceManifestSha256 }) => {
    assert.equal(sourceManifestSha256, plan.manifestSha256);
    return workspaceId === 'default' ? root.key : workspaceId === peer ? other.key : null;
  } };
  return { directory, inventory, config, positions, salesPositions, custody, peer, root, other };
}

function destinationKeys() {
  const keys = new Map();
  const recordId = 'ad-deliveries-fixture';
  const identityIds = ['ad-delivery-index-first', 'ad-delivery-index-second'];
  const read = ({ workspaceId, purpose, keyId }) => {
    const label = `${workspaceId}/${purpose}/${keyId}`;
    if (!keys.has(label)) keys.set(label, randomBytes(32));
    return keys.get(label);
  };
  return {
    identityVersion: 0,
    blockedPurpose: null,
    omitHistoricalIdentity: false,
    replaceIdentityMaterial: false,
    getActiveKey(scope) {
      const id = scope.purpose === 'ad-delivery-identity' ? identityIds[this.identityVersion] : recordId;
      return { id, key: scope.purpose === this.blockedPurpose ? null : read({ ...scope, keyId: id }) };
    },
    getKey({ workspaceId, purpose, keyId }) {
      if (purpose === this.blockedPurpose || (purpose === 'ad-delivery-identity' ? !identityIds.includes(keyId) : keyId !== recordId)) return null;
      if (purpose === 'ad-delivery-identity' && this.omitHistoricalIdentity) return null;
      return read({ workspaceId, purpose, keyId: purpose === 'ad-delivery-identity' && this.replaceIdentityMaterial ? `${keyId}-different` : keyId });
    },
    readLookupKeyIds: () => [recordId]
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

test('lê recibos, chaves originais e horários de uma página sem custodiar o cofre', async t => {
  const { directory, inventory, positions, root, other } = await fixture(t);
  const read = async position => (await readLegacyAdDeliveryBatch(directory, inventory, position)).deliveries;
  const rows = (await Promise.all(positions.map(read))).flat();
  const sent = rows.find(row => row.status === 'sent');
  const sending = rows.find(row => row.status === 'sending');
  const pending = rows.find(row => row.status === 'pending' && row.nextAttemptAt !== null);
  assert.equal(sent.providerId, `${marker}-recibo`);
  assert.match(sent.eventKey, /^flcrm_[0-9a-f]{48}$/);
  assert.equal(sent.dispatch, 'terminal');
  assert.deepEqual([sending.status, sending.resumeStatus, sending.lastAttemptAt, sending.sourceLastAttemptAt], ['sending', 'uncertain', at(20), rawAttempt]);
  assert.deepEqual([pending.attempts, pending.nextAttemptAt, pending.sourceNextAttemptAt], ['1', at(25), rawNext]);
  assert.equal(rows.find(row => row.id === 'orfa').saleOrdinal, null);
  assert.equal(rows.at(-1).targetKey, 'meta:777333111');
  assert.deepEqual([root.requests(), other.requests()], [2, 0]);
  await assert.rejects(read({ ...positions[0], batchNumber: 20 }), { code: 'LEGACY_AD_CONVERSIONS_INVALID' });
  await assert.rejects(read({ ...positions[0], salesBatchSize: 4 }), { code: 'LEGACY_AD_CONVERSIONS_INVALID' });
});

test('carrega e restaura entregas, vinculando o destino e mantendo todos os efeitos pausados', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 75_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_ad_deliveries_fixture');
  const auditPool = connect('crm_ad_deliveries_fixture', 'crm_backup', backupPassword);
  const restored = connect('crm_ad_deliveries_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end()]); });
  const { directory, inventory, config, positions, salesPositions, custody, peer, root, other } = await fixture(t);
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createAdConversionDeliveriesRepository({ pool: db, keyProvider });
  const importPage = (position = positions[0], db = pool) => importLegacyAdDeliveries(repository(db), directory, inventory, position);
  const readSource = async position => (await readLegacyAdDeliveryBatch(directory, inventory, position)).deliveries;
  const linked = (workspaceId, contactId, database = pool) => withWorkspaceTransaction(database, workspaceId,
    tx => readLinkedAdDeliveries(tx,keyProvider,workspaceId,contactId), { readOnlySnapshot:true });
  const checkpoints = [];

  await t.test('confere vendas e configuração, exige chaves e reverte registros e pinagem', async () => {
    const options = { pool, keyProvider, auditPool };
    const batchOptions = { batchSize: 4, pageSize: 4, historyBatchSize: config.historyBatchSize };
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig23-'));
    await importLegacyInbox({ ...options, readLookupKeyIds: keyProvider.readLookupKeyIds, store }, directory, inventory, batchOptions);
    await importLegacyCommercial(options, directory, inventory, batchOptions);
    const configs = createAdConversionConfigRepository(options);
    const sales = createAdConversionSalesRepository(options);
    for (const workspaceId of ['default', peer]) await importLegacyAdConversionConfig(configs, directory, inventory, { ...config, workspaceId }, custody);
    for (const position of salesPositions) await importLegacyAdSales(sales, directory, inventory, position, custody);
    const [source] = await readSource(positions[0]);
    await assert.rejects(repository().applyDeliveryImport('default', positions[0], [{ ...source, connectionOrdinal: 1, connectionId: 'foreign' }]), mismatch);
    const noWrites = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO')) assert.fail('Chave indisponível permitiu escrita.');
      return result;
    });
    for (const purpose of ['ad-delivery-identity', 'ad-conversion-delivery']) {
      keyProvider.blockedPurpose = purpose;
      try { await assert.rejects(importPage(positions[0], noWrites), { code: 'RECORD_KEY_UNAVAILABLE' }); }
      finally { keyProvider.blockedPurpose = null; }
    }
    keyProvider.omitHistoricalIdentity = true;
    try { await assert.rejects(importPage(positions[0], noWrites), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.omitHistoricalIdentity = false; }
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.ad_conversion_deliveries')) throw new Error('Interrupção sintética após gravar a entrega.');
      return result;
    });
    await assert.rejects(importPage(positions[0], interrupted), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`SELECT
      (SELECT count(*)::int FROM crm.ad_conversion_deliveries) AS deliveries, (SELECT count(*)::int FROM crm.ad_delivery_import_keys) AS pins,
      (SELECT count(*)::int FROM crm.import_batches WHERE domain='entregas-conversoes') AS batches`));
    assert.deepEqual(rows, [{ deliveries: 0, pins: 0, batches: 0 }]);
  });

  await t.test('reaplica em concorrência e mantém a deduplicação quando muda a chave ativa', async () => {
    const parallel = await Promise.all([importPage(), importPage()]);
    assert.deepEqual(parallel.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(parallel[0]);
    keyProvider.identityVersion = 1;
    keyProvider.replaceIdentityMaterial = true;
    try { await assert.rejects(importPage(positions[1]), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.replaceIdentityMaterial = false; }
    const [original] = await readSource(positions[0]);
    await assert.rejects(repository().applyDeliveryImport('default', positions[1], [{ ...original, id: 'duplicata', ordinal: 2,
      saleOrdinal: null, saleId: 'venda-ausente' }]), { code: '23505', constraint: 'ad_delivery_event_identity_key' });
    for (const position of positions.slice(1)) checkpoints.push(await importPage(position));
    const pins = (await auditPool.query('SELECT workspace_id, identity_key_id FROM crm.ad_delivery_import_keys ORDER BY identity_key_id')).rows;
    assert.deepEqual(pins, [{ workspace_id: 'default', identity_key_id: 'ad-delivery-index-first' },
      { workspace_id: peer, identity_key_id: 'ad-delivery-index-second' }]);
    assert.deepEqual((await pool.query('SELECT delivery_ordinal FROM crm.ad_conversion_deliveries')).rows, []);
    const decoded = (await Promise.all(positions.map(position => repository().readBatch(position.workspaceId, position)))).flat();
    assert.ok(decoded.every(row => row.dispatchPaused));
    const sent = decoded.find(row => row.status === 'sent');
    assert.deepEqual([sent.dispatch, sent.connectionOrdinal, sent.requiresReview], ['terminal', null, true]);
    assert.equal(decoded.find(row => row.status === 'sending').resumeStatus, 'uncertain');
    assert.equal(decoded.find(row => row.status === 'uncertain').dispatch, 'requires_reconciliation');
    assert.equal(decoded.find(row => row.nextAttemptAt !== null).dispatch, 'pending_requires_release');
    assert.equal(decoded.find(row => row.id === 'orfa').requiresReview, true);
    assert.deepEqual([decoded.at(-1).sourceDispatch, decoded.at(-1).dispatch], ['pending_requires_release', 'requires_operator']);
    const tampered = intercept(pool, (sql, result) => {
      if (sql.includes('FROM crm.ad_conversion_deliveries') && result.rows[0]?.dispatchPaused !== undefined) result.rows[0].dispatchPaused = false;
      return result;
    });
    await assert.rejects(repository(tampered).readBatch('default', positions[0]), { code: 'RECORD_ENVELOPE_INVALID' });
  });

  await t.test('restaura recibos, estados, tentativas e chaves originais com as versões pinadas', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_ad_deliveries_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: entregas de conversões prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const [index, position] of positions.entries()) {
      assert.deepEqual(await repository(restored).readBatch(position.workspaceId, position), await repository().readBatch(position.workspaceId, position));
      assert.deepEqual(await importPage(position, restored), { ...checkpoints[index], replayed: true });
    }
    assert.deepEqual([root.requests(), other.requests()], [2, 0]);
  });

  await t.test('consulta apenas a entrega vinculada ao ganho do contato na empresa ativa', async () => {
    const views = await Promise.all(['1','2','3','4'].map(id => linked('default',id)));
    assert.deepEqual(views.map(rows => rows.map(row=>row.status)), [['sent'],['uncertain'],['sending'],['pending']]);
    assert.deepEqual(views[0], [{ status:'sent', occurredAt:at(1), attempts:'1', lastAttemptAt:at(20), requiresReview:true }]);
    assert.deepEqual(views[2], [{ status:'sending', occurredAt:at(5), attempts:'1', lastAttemptAt:at(20), requiresReview:true }]);
    assert.deepEqual((await linked(peer,'1')).map(row=>[row.status,row.requiresReview]), [['pending',true]]);
    assert.deepEqual(await linked(peer,'2'), []);
    assert.deepEqual(await linked('default','99999'), []);
    assert.deepEqual(await linked('default','1',restored), views[0]);
    assert.deepEqual(await linked('default','3',restored), views[2]);
    const mutate = patch => intercept(pool,(sql,result)=>{
      if (sql.includes('WITH linked AS MATERIALIZED')) patch(result.rows[0]);
      return result;
    });
    await assert.rejects(linked('default','1',mutate(row=>{row.status='pending';})),{code:'RECORD_ENVELOPE_INVALID'});
    await assert.rejects(linked('default','1',mutate(row=>{row.sale.tag='00'.repeat(16);})),{code:'RECORD_ENVELOPE_INVALID'});
    await assert.rejects(linked('default','1',mutate(row=>{row.expectedCount+=1;})),mismatch);
    await assert.rejects(linked('default','1',mutate(row=>{row.saleExpectedCount=null;})),mismatch);
    keyProvider.omitHistoricalIdentity = true;
    try { await assert.rejects(linked('default','1'),{code:'RECORD_KEY_UNAVAILABLE'}); }
    finally { keyProvider.omitHistoricalIdentity=false; }
    assert.deepEqual([root.requests(),other.requests()], [2,0]);
  });
});
