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
import { createAdConversionConfigRepository, importLegacyAdConversionConfig, readArchivedAdConfig } from '../../src/db/ads/config.js';
import { planLegacyAdConversions, readLegacyAdConversionConfig } from '../../src/db/legacy/ad-conversions.js';
import { planLegacyCommercialEvents } from '../../src/db/legacy/commercial-events.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG21_PRIVADO';
const maximumId = '9223372036854775807';
const time = '2026-11-28T17:00:00.000Z';
const mismatch = { code: 'IMPORT_AD_CONVERSION_CONFIG_MISMATCH' };

function seed(directory, workspaceId, primary) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  let ads;
  let last;
  try {
    crm.captureLead({ channel: 'email', address: 'mig21-lead@example.test', createdAt: time });
    last = crm.latestLeadEventId();
    ads = createAdsConversions({ directory, workspaceId, crm, now: () => Date.parse(time), transport() { assert.fail('Envio externo inesperado.'); } });
    const active = primary
      ? ads.createConnection({ name: `${marker}-Meta`, provider: 'meta', datasetId: '123456789', accessToken: `${marker}-meta-access`, enabled: true })
      : ads.createConnection({ name: `${marker}-Google`, provider: 'google', customerId: '1234567890', conversionActionId: '987654321',
        clientId: `${marker}-client`, clientSecret: `${marker}-client-value`, refreshToken: `${marker}-refresh`, enabled: false });
    if (primary) {
      const archived = ads.createConnection({ name: `${marker}-Arquivada`, provider: 'meta', datasetId: '777333111', accessToken: `${marker}-archived-value` });
      ads.saveRules([
        { id: 'principal', name: `${marker}-Principal`, connectionId: active.id, enabled: true,
          conditions: [{ field: 'utm_campaign', operator: 'equals', value: `${marker}-campanha` }] },
        { id: 'arquivo', name: `${marker}-Arquivo`, connectionId: archived.id, enabled: false, conditions: [] }
      ]);
      ads.removeConnection(archived.id);
      ads.updateSettings({ enabled: true, automaticRouting: false, currency: 'EUR' });
    }
  } finally {
    ads?.close();
    crm.close();
  }
  if (!primary) {
    using adsDatabase = new DatabaseSync(join(directory, 'ads-conversions.sqlite'));
    using inbox = new DatabaseSync(join(directory, 'inbox.sqlite'));
    inbox.prepare('UPDATE lead_events SET id=? WHERE id=?').run(BigInt(maximumId), last);
    adsDatabase.prepare('UPDATE ads_connections SET active_after_event_id=?').run(BigInt(maximumId));
    adsDatabase.prepare("UPDATE ads_meta SET value=? WHERE key='cursor'").run(maximumId);
  }
  const file = join(directory, 'ads-vault.key');
  const key = readFileSync(file);
  renameSync(file, join(directory, 'fixture-key-outside-runtime.key'));
  return key;
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig21-');
  const email = 'mig21-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let second, absent, secondDirectory;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password: 'Senha sintética da configuração de conversões' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    second = auth.createWorkspace({ name: 'Segunda empresa' }, request).workspace.id;
    absent = auth.createWorkspace({ name: 'Empresa sem configuração' }, request).workspace.id;
    secondDirectory = auth.workspaceDirectory(second);
    mkdirSync(secondDirectory, { recursive: true });
    mkdirSync(auth.workspaceDirectory(absent), { recursive: true });
    openCrm(join(auth.workspaceDirectory(absent), 'inbox.sqlite')).close();
  } finally { auth.close(); }
  const keys = new Map([['default', seed(directory, 'default', true)], [second, seed(secondDirectory, second, false)]]);
  t.after(() => { for (const key of keys.values()) key.fill(0); });
  const { inventory, plan, positions } = await accepted(directory, ['default', second, absent]);
  const scopes = [];
  const custody = { getLegacyKey(scope) {
    scopes.push(scope);
    assert.equal(scope.sourceManifestSha256, plan.manifestSha256);
    return keys.get(scope.workspaceId);
  } };
  return { directory, inventory, positions, custody, scopes, keys };
}

async function accepted(directory, workspaces) {
  const inventory = await inventoryLegacyCopy(directory);
  const catalog = await planLegacyPipelines(directory, inventory);
  const historyBatchSize = 3;
  const history = await planLegacyCommercialEvents(directory, inventory, { catalogPlanSha256: catalog.planSha256, batchSize: historyBatchSize });
  const plan = await planLegacyAdConversions(directory, inventory, { catalogPlanSha256: catalog.planSha256, commercialPlanSha256: history.planSha256, historyBatchSize });
  const positions = workspaces.map(workspaceId => ({ workspaceId, catalogPlanSha256: catalog.planSha256,
    commercialPlanSha256: history.planSha256, adPlanSha256: plan.planSha256, sourceManifestSha256: plan.manifestSha256, historyBatchSize }));
  return { inventory, plan, positions };
}

function destinationKeys() {
  const keys = new Map();
  const id = 'ad-config-fixture';
  return {
    unavailable: false,
    getActiveKey(scope) { return { id, key: this.getKey({ ...scope, keyId: id }) }; },
    getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id || (this.unavailable && purpose.startsWith('ad-conversion-'))) return null;
      const scope = `${workspaceId}/${purpose}`;
      if (!keys.has(scope)) keys.set(scope, randomBytes(32));
      return keys.get(scope);
    }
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

test('lê somente a configuração autorizada, preserva o legível do cofre e distingue ausência', async t => {
  const { directory, inventory, positions, custody, scopes, keys } = await fixture(t);
  const [root, second, absent] = positions;
  const read = async (position, provider = custody) => (await readLegacyAdConversionConfig(directory, inventory, position, provider)).config;
  const originalKey = Buffer.from(keys.get('default'));
  const config = await read(root);
  assert.deepEqual(keys.get('default'), originalKey);
  originalKey.fill(0);
  assert.deepEqual([config.present, config.enabled, config.automaticRouting, config.currency, config.dispatchPaused], [true, true, false, 'EUR', true]);
  assert.deepEqual(config.rules.map(({ id, priority }) => [id, priority]), [['principal', '0'], ['arquivo', '1']]);
  const live = config.connections[config.rules[0].connectionOrdinal - 1];
  assert.equal(live.configuration.accessToken, `${marker}-meta-access`);
  const archived = config.connections[config.rules[1].connectionOrdinal - 1];
  assert.equal(archived.archived, true);
  assert.equal(archived.configuration.accessToken, undefined);
  assert.deepEqual(scopes, [{ workspaceId: 'default', sourceManifestSha256: root.sourceManifestSha256 }]);
  await assert.rejects(read(root, { getLegacyKey: () => keys.get(second.workspaceId) }), { code: 'LEGACY_AD_VAULT_INVALID' });
  await assert.rejects(read(root, { getLegacyKey() { throw new Error(marker); } }), error => {
    assert.equal(error.code, 'LEGACY_AD_KEY_UNAVAILABLE');
    assert.doesNotMatch(error.message, /MIG21_PRIVADO/);
    return true;
  });
  await assert.rejects(read({ ...root, adPlanSha256: 'd'.repeat(64) }), { code: 'LEGACY_AD_CONVERSIONS_INVALID' });
  assert.equal(scopes.length, 1);
  const peer = await read(second);
  assert.deepEqual([peer.cursor, peer.maximumEventId, peer.connections[0].activeAfterEventId], [maximumId, maximumId, maximumId]);
  assert.equal(peer.connections[0].configuration.refreshToken, `${marker}-refresh`);
  assert.deepEqual(await read(absent), { present: false, cursor: null, maximumEventId: null, enabled: null,
    automaticRouting: null, currency: null, dispatchPaused: true, connections: [], rules: [] });
  assert.equal(scopes.length, 2);
  {
    using database = new DatabaseSync(join(directory, 'ads-conversions.sqlite'));
    database.prepare("UPDATE ads_rules SET conditions = '[{}]' WHERE id = 'principal'").run();
  }
  const changed = await accepted(directory, ['default']);
  await assert.rejects(readLegacyAdConversionConfig(directory, changed.inventory, changed.positions[0], {
    getLegacyKey() { assert.fail('Uma regra inválida acionou a custódia.'); }
  }), { code: 'LEGACY_AD_CONVERSIONS_INVALID' });
});

test('carrega e restaura configuração cifrada em três empresas com a execução pausada', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_ad_configs_fixture');
  const restored = connect('crm_ad_configs_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restored.end()]); });
  const { directory, inventory, positions, custody } = await fixture(t);
  const [root, second, absent] = positions;
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createAdConversionConfigRepository({ pool: db, keyProvider });
  const importConfig = (position = root, db = pool, provider = custody) => importLegacyAdConversionConfig(repository(db), directory, inventory, position, provider);
  const archive = (workspaceId, showRules = true, db = pool) => withWorkspaceTransaction(db, workspaceId, tx =>
    readArchivedAdConfig(tx, keyProvider, workspaceId, { showRules }), { readOnlySnapshot: true });
  const checkpoint = [];

  await t.test('exige chaves autorizadas, valida a raiz e reverte a configuração e o checkpoint juntos', async () => {
    const catalogs = createPipelineCatalogRepository({ pool, keyProvider });
    for (const { workspaceId, catalogPlanSha256 } of positions) {
      await importLegacyPipelineCatalog(catalogs, directory, inventory, { workspaceId, planSha256: catalogPlanSha256 });
    }
    const untouched = { connect() { assert.fail('A chave legada ausente abriu o PostgreSQL.'); } };
    await assert.rejects(importConfig(root, untouched, {}), { code: 'LEGACY_AD_KEY_UNAVAILABLE' });
    const noWrites = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO')) assert.fail('Chave de destino indisponível permitiu escrita.');
      return result;
    });
    keyProvider.unavailable = true;
    try { await assert.rejects(importConfig(root, noWrites), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.unavailable = false; }
    const { config } = await readLegacyAdConversionConfig(directory, inventory, root, custody);
    await assert.rejects(repository().applyConfigImport('default', { ...root, sourceManifestSha256: 'f'.repeat(64) }, config), mismatch);
    await assert.rejects(repository().applyConfigImport('default', root, { ...config, dispatchPaused: false }), mismatch);
    const invalid = { ...config, rules: [{ ...config.rules[0], conditions: [{}] }, config.rules[1]] };
    await assert.rejects(repository(untouched).applyConfigImport('default', root, invalid), mismatch);
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.ad_conversion_rules')) throw new Error('Interrupção sintética após gravar a regra.');
      return result;
    });
    await assert.rejects(importConfig(root, interrupted), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`SELECT
      (SELECT count(*)::int FROM crm.ad_conversion_configs) AS configs,
      (SELECT count(*)::int FROM crm.ad_conversion_connections) AS connections,
      (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'config-conversoes') AS batches`));
    assert.deepEqual(rows, [{ configs: 0, connections: 0, batches: 0 }]);
  });

  await t.test('compara a configuração em replay concorrente e recusa regras de outro escopo', async () => {
    const runs = await Promise.all([importConfig(), importConfig()]);
    assert.deepEqual(runs.map(result => result.replayed).sort(), [false, true]);
    checkpoint.push(runs[0], await importConfig(second), await importConfig(absent));
    assert.deepEqual(checkpoint.map(batch => batch.expectedCount), [5, 2, 1]);
    assert.deepEqual((await pool.query('SELECT workspace_id FROM crm.ad_conversion_configs')).rows, []);
    await assert.rejects(withWorkspaceTransaction(pool, absent.workspaceId, tx => tx.query(`
      INSERT INTO crm.ad_conversion_rules (workspace_id, id, config_batch_id, connection_id, priority, enabled, envelope_version, key_id, nonce, tag, ciphertext)
      VALUES ($1, 1, $2, 1, 0, true, 1, 'fixture', $3, $4, $5)`,
    [absent.workspaceId, checkpoint[0].batchId, Buffer.alloc(12), Buffer.alloc(16), Buffer.alloc(1)])), { code: '23503', constraint: 'ad_rule_connection_fk' });
    for (const position of positions) {
      const { config } = await readLegacyAdConversionConfig(directory, inventory, position, custody);
      assert.deepEqual(await repository().readConfig(position.workspaceId, position), config);
    }
    const tampered = intercept(pool, (sql, result) => {
      if (sql.includes('WITH records AS')) result.rows[0].dispatchPaused = false;
      return result;
    });
    await assert.rejects(repository(tampered).readConfig('default', root), { code: 'RECORD_ENVELOPE_INVALID' });
  });

  await t.test('restaura a configuração cifrada e mantém o cursor e a pausa', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_ad_configs_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: configurações de conversões prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const [index, position] of positions.entries()) {
      const read = await repository(restored).readConfig(position.workspaceId, position);
      assert.deepEqual(read, await repository().readConfig(position.workspaceId, position));
      assert.equal(read.dispatchPaused, true);
      assert.deepEqual(await importConfig(position, restored), { ...checkpoint[index], replayed: true });
      assert.deepEqual(await archive(position.workspaceId, true, restored), await archive(position.workspaceId));
    }
  });

  await t.test('projeta somente metadados e recusa um recorte incompleto ou adulterado', async () => {
    const view = await archive(root.workspaceId);
    assert.deepEqual(view, {
      archiveOnly: true, archivePresent: true, dispatchPaused: true, showRules: true, historicalEnabled: true,
      connections: view.connections.map(connection => {
        const archived = connection.name === marker + '-Arquivada';
        return { ordinal: connection.ordinal, name: marker + (archived ? '-Arquivada' : '-Meta'),
          provider: 'meta', enabled: !archived, archived };
      }),
      rules: [
        { name: marker + '-Principal', connectionOrdinal: view.connections.find(connection => connection.enabled).ordinal, enabled: true },
        { name: marker + '-Arquivo', connectionOrdinal: view.connections.find(connection => connection.archived).ordinal, enabled: false }
      ]
    });
    assert.equal(view.connections.length, 2);
    assert.deepEqual((await archive(root.workspaceId, false)).rules, []);
    const peer = await archive(second.workspaceId);
    assert.deepEqual(peer.connections, [{ ordinal: 1, name: marker + '-Google', provider: 'google', enabled: false, archived: false }]);
    assert.deepEqual(peer.rules, []);
    const absentConfig = await archive(absent.workspaceId);
    assert.equal(absentConfig.archivePresent, false);
    assert.deepEqual(absentConfig.connections, []);
    const missing = intercept(pool, (sql, result) => {
      if (sql.includes('WITH records AS')) result.rows.pop();
      return result;
    });
    await assert.rejects(archive(root.workspaceId, true, missing), mismatch);
    const orphan = intercept(pool, (sql, result) => {
      if (sql.includes('FROM crm.ad_conversion_configs WHERE workspace_id = $1') && !sql.includes('WITH records AS')) result.rows = [];
      return result;
    });
    await assert.rejects(archive(root.workspaceId, true, orphan), mismatch);
    const forged = intercept(pool, (sql, result) => {
      if (sql.includes('WITH records AS')) result.rows[1].enabled = !result.rows[1].enabled;
      return result;
    });
    await assert.rejects(archive(root.workspaceId, true, forged), { code: 'RECORD_ENVELOPE_INVALID' });
    const oversized = intercept(pool, (sql, result) => {
      if (sql.includes('WITH records AS')) result.rows[0].ciphertext = null;
      return result;
    });
    await assert.rejects(archive(root.workspaceId, true, oversized), { status: 422 });
  });
});
