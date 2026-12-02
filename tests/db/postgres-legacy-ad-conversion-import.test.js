import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createAdsConversions } from '../../src/ads/conversions.js';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { importLegacyAdConversions } from '../../src/db/legacy/ad-conversion-import.js';
import { importLegacyCommercial } from '../../src/db/legacy/commercial-import.js';
import { importLegacyInbox } from '../../src/db/legacy/inbox-import.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createFilesystemAttachmentStore } from '../../src/db/inbox/message-attachments.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const marker = 'MIG24_PRIVADO';
const unknown = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const sizes = { inboxBatchSize: 4, inboxPageSize: 4, historyBatchSize: 4, salesBatchSize: 2, deliveryBatchSize: 1 };
const at = minute => `2026-11-28T19:${String(minute).padStart(2, '0')}:00.000Z`;
const rejected = (stage, reason, workspaceId) => ({ code: 'LEGACY_AD_IMPORT_FAILED', reason, position: workspaceId ? { stage, workspaceId } : { stage } });

async function seed(directory, workspaceId, primary) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let calls = 0;
  const ads = createAdsConversions({ directory, workspaceId, crm, now: () => Date.parse(at(20)), async transport() {
    calls += 1;
    if (calls > 1) throw new Error(`${marker}-sem-confirmacao`);
    return { ok: true, status: 200, data: { events_received: 1, fbtrace_id: `${marker}-recibo` } };
  } });
  try {
    const connection = ads.createConnection({ name: `${marker}-Conta`, provider: 'meta', datasetId: '123456789', accessToken: `${marker}-acesso`, enabled: true });
    ads.saveRules([{ id: 'regra', name: marker, connectionId: connection.id, conditions: [] }]);
    ads.updateSettings({ enabled: true });
    const sell = minute => {
      const lead = crm.captureLead({ channel: 'email', address: `mig24-venda-${minute}@example.test`, name: marker, createdAt: at(minute) });
      crm.setOutcome(lead.id, { outcome: 'won', value: 180 }, { createdAt: at(minute + 1), userId: 'owner' });
    };
    sell(0);
    if (primary) {
      await ads.processDue();
      sell(2);
      await ads.processDue();
      sell(4);
    }
    ads.scan();
  } finally { ads.close(); crm.close(); }
  const path = join(directory, 'ads-vault.key');
  const key = readFileSync(path);
  renameSync(path, join(directory, 'fixture-key-not-in-runtime.key'));
  return { key, calls: () => calls };
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig24-');
  const email = 'mig24-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, absent, unprovisioned, peerDirectory;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password: 'Senha sintética da carga de conversões' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    const workspace = name => auth.createWorkspace({ name }, request).workspace.id;
    peer = workspace('Empresa secundária');
    absent = workspace('Empresa sem anúncios');
    unprovisioned = workspace('Empresa sem caixa');
    peerDirectory = auth.workspaceDirectory(peer);
    mkdirSync(peerDirectory, { recursive: true });
    const absentDirectory = auth.workspaceDirectory(absent);
    mkdirSync(absentDirectory, { recursive: true });
    openCrm(join(absentDirectory, 'inbox.sqlite')).close();
  } finally { auth.close(); }
  const root = await seed(directory, 'default', true);
  const other = await seed(peerDirectory, peer, false);
  const keys = new Map([['default', root.key], [peer, other.key]]);
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const requested = [];
  const legacyCustody = { getLegacyKey({ workspaceId }) {
    requested.push(workspaceId);
    assert.ok(keys.has(workspaceId));
    return keys.get(workspaceId);
  } };
  return { directory, inventory: await inventoryLegacyCopy(directory), legacyCustody, requested, root, other, peer, absent, unprovisioned };
}

function destinationKeys() {
  const keys = new Map();
  const recordId = 'ad-import-fixture';
  const ids = ['ad-import-index-first', 'ad-import-index-second'];
  return {
    index: 0,
    getActiveKey(scope) {
      const id = scope.purpose === 'ad-delivery-identity' ? ids[this.index] : recordId;
      return { id, key: this.getKey({ ...scope, keyId: id }) };
    },
    getKey({ workspaceId, purpose, keyId }) {
      if (purpose === 'ad-delivery-identity' ? !ids.includes(keyId) : keyId !== recordId) return null;
      const label = `${workspaceId}/${purpose}/${keyId}`;
      if (!keys.has(label)) keys.set(label, randomBytes(32));
      return keys.get(label);
    },
    readLookupKeyIds: () => [recordId]
  };
}

function intercept(pool, observe) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), async query(sql, values) {
      return observe(sql, await client.query(sql, values));
    } };
  } };
}

test('valida manifesto e tamanhos da instalação antes de acessar a base ou a custódia', async t => {
  const { directory, inventory, requested, legacyCustody } = await fixture(t);
  const options = { pool: { connect() { assert.fail('Uma origem rejeitada abriu a base.'); } }, legacyCustody };
  await assert.rejects(importLegacyAdConversions(options, directory, inventory, { ...sizes, salesBatchSize: 101 }), TypeError);
  const changed = structuredClone(inventory);
  changed.workspaces[0].databases[0].sha256 = 'd'.repeat(64);
  await assert.rejects(importLegacyAdConversions(options, directory, changed, sizes), rejected('source', 'LEGACY_INVENTORY_MISMATCH'));
  assert.deepEqual(requested, []);
});

test('coordena, retoma e concilia configurações, vendas e entregas pausadas', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 75_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_ad_import_fixture');
  const auditPool = connect('crm_ad_import_fixture', 'crm_backup', backupPassword);
  const wrongAudit = connect('crm_inbox_wrong_fixture', 'crm_backup', backupPassword);
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), wrongAudit.end()]); });
  const { directory, inventory, legacyCustody, requested, root, other, peer, absent, unprovisioned } = await fixture(t);
  const keyProvider = destinationKeys();
  const ports = { pool, auditPool, keyProvider, legacyCustody };
  const run = (db = pool, audit = auditPool) => importLegacyAdConversions({ ...ports, pool: db, auditPool: audit }, directory, inventory, sizes);
  const checkOptions = { batchSize: sizes.inboxBatchSize, pageSize: sizes.inboxPageSize, historyBatchSize: sizes.historyBatchSize };

  await t.test('recusa auditor externo e pré-requisito incompleto ou adulterado sem gravar anúncios', async () => {
    await assert.rejects(run(pool, pool), rejected('destination', 'AD_IMPORT_AUDIT_REQUIRED'));
    await assert.rejects(run(pool, wrongAudit), rejected('destination', 'AD_IMPORT_AUDIT_DESTINATION_MISMATCH'));
    const store = await createFilesystemAttachmentStore(await mkdtemp('/var/lib/crm-attachment-fixture/mig24-'));
    await importLegacyInbox({ ...ports, readLookupKeyIds: keyProvider.readLookupKeyIds, store }, directory, inventory, checkOptions);
    await assert.rejects(run(), rejected('commercial', 'COMMERCIAL_DESTINATION_MISMATCH', 'default'));
    assert.deepEqual(requested, []);
    await importLegacyCommercial(ports, directory, inventory, checkOptions);
    const tampered = intercept(pool, (sql, result) => {
      if (sql.includes('FROM crm.commercial_events') && result.rows[0]?.ciphertext) {
        const source = result.rows[0].ciphertext;
        result.rows[0].ciphertext = (source[0] === '0' ? '1' : '0') + source.slice(1);
      }
      return result;
    });
    await assert.rejects(run(tampered), rejected('commercial', 'RECORD_ENVELOPE_INVALID', 'default'));
    assert.deepEqual(requested, []);
    assert.deepEqual((await auditPool.query('SELECT workspace_id FROM crm.ad_conversion_configs')).rows, []);
  });

  await t.test('interrompe a segunda página de entregas e conserva os checkpoints anteriores', async () => {
    let deliveries = 0;
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.ad_conversion_deliveries') && ++deliveries === 2) throw Object.assign(new Error(marker), { code: marker });
      return result;
    });
    await assert.rejects(run(interrupted), error => {
      assert.equal(error.code, 'LEGACY_AD_IMPORT_FAILED');
      assert.equal(error.reason, 'IMPORT_FAILED');
      assert.deepEqual(error.position, { workspaceId: 'default', stage: 'deliveries', batchNumber: 2 });
      assert.doesNotMatch(error.message, /MIG24_PRIVADO/);
      assert.equal(error.cause, undefined);
      return true;
    });
    const { rows } = await auditPool.query(`SELECT (SELECT count(*)::int FROM crm.ad_conversion_configs) AS configs,
      (SELECT count(*)::int FROM crm.ad_conversion_sales) AS sales, (SELECT count(*)::int FROM crm.ad_conversion_deliveries) AS deliveries,
      (SELECT count(*)::int FROM crm.import_batches WHERE domain IN ('config-conversoes','vendas-conversoes','entregas-conversoes')) AS checkpoints`);
    assert.deepEqual(rows, [{ configs: 1, sales: 3, deliveries: 1, checkpoints: 4 }]);
  });

  let report;
  await t.test('retoma após rotação e relata somente estados e contagens', async () => {
    keyProvider.index = 1;
    report = await run();
    assert.equal(report.dispatchPaused, true);
    const items = new Map(report.workspaces.map(workspace => [workspace.workspaceId, workspace]));
    assert.deepEqual(items.get('default').totals, { configs: 1, connections: 1, rules: 1, sales: 3, deliveries: 3, identityKeys: 1, checkpoints: 6 });
    assert.deepEqual(items.get('default').continuation, { terminal: 1, requires_reconciliation: 1, pending_requires_release: 1, requires_operator: 0 });
    assert.deepEqual(items.get('default').deliveryStates, { pending: 1, sending: 0, sent: 1, blocked: 0, failed: 0, uncertain: 1, cancelled: 0 });
    assert.equal(items.get('default').replayed, 4);
    assert.equal(items.get(peer).totals.deliveries, 1);
    assert.equal(items.get(absent).status, 'absent');
    assert.equal(items.get(absent).totals.configs, 1);
    assert.equal(items.get(unprovisioned).status, 'unprovisioned');
    assert.equal(items.get(unprovisioned).totals.configs, 0);
    assert.doesNotMatch(JSON.stringify(report), /MIG24_PRIVADO|example\.test|flcrm_|123456789|ad-import-index/);
    assert.deepEqual((await run()).workspaces, report.workspaces.map(item => ({ ...item, replayed: item.totals.checkpoints })));
    assert.deepEqual(await auditPool.query('SELECT identity_key_id FROM crm.ad_delivery_import_keys ORDER BY identity_key_id').then(result => result.rows), [
      { identity_key_id: 'ad-import-index-first' }, { identity_key_id: 'ad-import-index-second' }
    ]);
    assert.deepEqual([root.calls(), other.calls()], [2, 0]);
  });

  await t.test('detecta checkpoint excedente no fim, na retomada e fora da instalação', async () => {
    const extra = { batchId: unknown, domain: 'entregas-conversoes', batchNumber: 500, transformVersion: 1,
      manifestSha256: report.deliveriesPlanSha256, expectedCount: 0 };
    let audits = 0;
    const late = { async query(sql, parameters) {
      if (sql.includes("'allPaused'") && ++audits === 2) await applyImportBatch(pool, absent, extra, () => 0);
      return auditPool.query(sql, parameters);
    } };
    await assert.rejects(run(pool, late), rejected('reconcile', 'AD_IMPORT_DESTINATION_MISMATCH', absent));
    await assert.rejects(run(), rejected('preflight', 'AD_IMPORT_DESTINATION_MISMATCH', absent));
    await applyImportBatch(pool, unknown, extra, () => 0);
    await assert.rejects(run(), rejected('destination', 'AD_IMPORT_DESTINATION_MISMATCH'));
  });
});
