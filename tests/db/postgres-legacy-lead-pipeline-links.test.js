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
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createLeadPipelineLinkRepository, importLegacyLeadPipelineLinks } from '../../src/db/pipelines/lead-links.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines, readLegacyLeadPipelineBatch } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG14_PRIVADO';
const oldRule = `${marker}_REGRA_REMOVIDA`;
const largeId = '9223372036854775807';
const mismatch = { code: 'IMPORT_LEAD_LINKS_MISMATCH' };
const contactMismatch = { code: 'IMPORT_CONTACTS_MISMATCH' };

function buildPrimary(file) {
  const crm = openCrm(file);
  let archivedId;
  try {
    const sales = crm.createPipeline({ name: 'Vendas', stages: [
      { id: 'vendas', name: 'Entrada' }, { id: 'perdida', name: 'Perdida', outcome: 'lost' }
    ] });
    const history = crm.createPipeline({ name: 'Histórico', stages: [{ id: 'antiga', name: 'Etapa antiga' }] });
    archivedId = crm.archivePipeline(history.id).id;
    crm.saveRoutingRules([{ id: oldRule, name: 'Regra anterior', pipelineId: sales.id, stageId: 'vendas', conditions: [
      { field: 'source', operator: 'equals', value: `${marker}_ORIGEM` }
    ] }]);
    const lost = crm.captureLead({ channel: 'email', address: 'mig14-lost@example.test', name: `${marker}_CONTATO`,
      source: `${marker}_ORIGEM`, channelId: `${marker}_CANAL`, emailAccountId: `${marker}_CAIXA` });
    crm.setOutcome(lost.id, { outcome: 'lost', lostReason: `${marker}_MOTIVO`, value: 912.25 });
    crm.saveRoutingRules([]);
    const transferred = crm.captureLead({ channel: 'email', address: 'mig14-transfer@example.test' });
    crm.moveLeadPipeline(transferred.id, sales.id, 'vendas');
  } finally { crm.close(); }
  const oldRace = new DatabaseSync(file);
  try {
    // Reproduz o resultado histórico anterior à serialização do arquivamento.
    oldRace.prepare(`INSERT INTO leads (id, channel, address, name, pipeline_id, stage, pipeline_routing_state)
      VALUES (?, 'email', 'mig14-archive@example.test', 'Histórico', ?, 'antiga', 'attributed')`).run(BigInt(largeId), archivedId);
  } finally { oldRace.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-lead-pipeline-links-');
  const email = 'mig14-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  let secondaryId;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email, password: 'Senha sintética MIG-14 vínculos', token }, peer);
    const request = { ...peer, headers: { cookie: owner.cookies.map(value => value.split(';')[0]).join('; ') } };
    secondaryId = auth.createWorkspace({ name: 'Empresa histórica' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(secondaryId), { recursive: true });
    const old = new DatabaseSync(join(auth.workspaceDirectory(secondaryId), 'inbox.sqlite'));
    try {
      old.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT NOT NULL, address TEXT NOT NULL, name TEXT NOT NULL, stage TEXT NOT NULL);
        INSERT INTO leads VALUES (1, 'email', 'mig14-old@example.test', 'Histórico', 'ganho');
        CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL);`);
    } finally { old.close(); }
    buildPrimary(join(directory, 'inbox.sqlite'));
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const { planSha256, manifestSha256: sourceManifestSha256 } = await planLegacyInboxBatches(directory, inventory, { batchSize: 2 });
  const { planSha256: catalogPlanSha256 } = await planLegacyPipelines(directory, inventory);
  const base = { planSha256, catalogPlanSha256, sourceManifestSha256, batchNumber: 1, batchSize: 2 };
  return { directory, inventory, first: { ...base, workspaceId: 'default' },
    second: { ...base, workspaceId: 'default', batchNumber: 2 }, legacy: { ...base, workspaceId: secondaryId } };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'lead-link-fixture';
  return {
    unavailable: false,
    async getActiveKey(scope) { return { id, key: await this.getKey({ ...scope, keyId: id }) }; },
    async getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id || (this.unavailable && purpose === 'lead-pipeline')) return null;
      const label = `${workspaceId}/${purpose}`;
      if (!keys.has(label)) keys.set(label, randomBytes(32));
      return keys.get(label);
    },
    readLookupKeyIds: () => [id]
  };
}

function beforeQuery(pool, observe) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), async query(sql, parameters) {
      await observe(sql);
      return client.query(sql, parameters);
    } };
  } };
}

test('seleciona leads por lote e preserva campos históricos e IDs de 64 bits', async t => {
  const { directory, inventory, first, second, legacy } = await fixture(t);
  const current = await readLegacyLeadPipelineBatch(directory, inventory, first);
  assert.deepEqual(current.links.map(link => link.leadId), ['1', '2']);
  const [lost, moved] = current.links;
  assert.equal(lost.outcome, 'lost');
  assert.equal(lost.stageId, 'perdida');
  assert.equal(lost.value, 912.25);
  assert.equal(lost.lostReason, `${marker}_MOTIVO`);
  assert.equal(lost.pipelineChannelId, `${marker}_CANAL`);
  assert.equal(lost.pipelineEmailAccountId, `${marker}_CAIXA`);
  assert.equal(lost.routedRuleId, oldRule);
  assert.equal(moved.routingState, 'manual');
  assert.equal(moved.pinned, true);
  assert.equal(moved.stageId, 'vendas');
  const mutable = { ...first };
  const selected = readLegacyLeadPipelineBatch(directory, inventory, mutable);
  mutable.workspaceId = legacy.workspaceId;
  assert.deepEqual(await selected, current);
  assert.equal((await readLegacyLeadPipelineBatch(directory, inventory, second)).links[0].leadId, largeId);
  const past = (await readLegacyLeadPipelineBatch(directory, inventory, legacy)).links[0];
  assert.deepEqual(past, { leadId: '1', pipelineId: 'default', stageId: 'ganho', outcome: 'won', pinned: false,
    routingState: 'legacy', routedRuleId: null, lostReason: null, value: null, pipelineSource: null,
    pipelineChannelId: null, pipelineEmailAccountId: null });
  const blocked = { applyLinkImport() { assert.fail('Seleção inválida alcançou o destino.'); } };
  await assert.rejects(importLegacyLeadPipelineLinks(blocked, directory, inventory, { ...first, batchNumber: 3 }),
    { code: 'LEGACY_INBOX_INVALID' });
  await assert.rejects(importLegacyLeadPipelineLinks(blocked, directory, inventory, { ...first, catalogPlanSha256: 'a'.repeat(64) }),
    { code: 'LEGACY_PIPELINES_INVALID' });
  const disconnected = createLeadPipelineLinkRepository({ pool: { connect() { assert.fail('Plano inválido alcançou o banco.'); } } });
  await assert.rejects(disconnected.applyLinkImport('default', { ...first, sourceManifestSha256: 'f'.repeat(64) }, current), mismatch);
  await assert.rejects(disconnected.applyLinkImport('default', { ...first, catalogPlanSha256: 'f'.repeat(64) }, current), mismatch);
});

test('carrega e restaura vínculos cifrados por empresa e lote de contatos', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_lead_links_fixture');
  const restorePool = connect('crm_lead_links_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restorePool.end()]); });
  const { directory, inventory, first, second, legacy } = await fixture(t);
  const keys = fixtureKeys();
  const repository = (db = pool) => createLeadPipelineLinkRepository({ pool: db, keyProvider: keys });
  const load = (chosen = first, db = pool) => importLegacyLeadPipelineLinks(repository(db), directory, inventory, chosen);
  const results = [];

  await t.test('exige catálogo, checkpoint e conteúdo de contato e reverte escrita parcial', async () => {
    await assert.rejects(load(), { code: 'IMPORT_PIPELINE_CATALOG_MISMATCH' });
    const catalog = createPipelineCatalogRepository({ pool, keyProvider: keys });
    for (const p of [first, legacy]) await importLegacyPipelineCatalog(catalog, directory, inventory,
      { workspaceId: p.workspaceId, planSha256: p.catalogPlanSha256 });
    await assert.rejects(load(), contactMismatch);
    const contacts = createContactMessageRepository({ pool, keyProvider: keys, readLookupKeyIds: keys.readLookupKeyIds });
    for (const p of [first, second, legacy]) await importLegacyContactBatch(contacts, directory, inventory, p);

    const source = await readLegacyLeadPipelineBatch(directory, inventory, first);
    const [contact] = source.contacts;
    const changeName = async name => {
      const { channel, address, email } = contact;
      const envelope = await createRecordEncryption(keys).seal({ workspaceId: 'default', purpose: 'contact', recordId: contact.id },
        { channel, address, email, name });
      await withWorkspaceTransaction(pool, 'default', tx => tx.query(
        'UPDATE crm.contacts SET nonce = $2, tag = $3, ciphertext = $4 WHERE id = $1', [contact.id, envelope.nonce, envelope.tag, envelope.ciphertext]));
    };
    let changed = false;
    try {
      await assert.rejects(load(first, beforeQuery(pool, async sql => {
        if (!changed && sql.includes('FOR SHARE OF c')) {
          changed = true;
          await changeName('Contato alterado durante a carga');
        }
      })), contactMismatch);
      assert.equal(changed, true);
      await assert.rejects(load(), contactMismatch);
    } finally { await changeName(contact.name); }

    keys.unavailable = true;
    try { await assert.rejects(load(), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keys.unavailable = false; }
    const partial = { async connect() {
      const client = await pool.connect();
      return { release: error => client.release(error), async query(sql, values) {
        const result = await client.query(sql, values);
        if (sql.includes('INSERT INTO crm.lead_pipeline_links')) throw new Error('Interrupção sintética após vínculos.');
        return result;
      } };
    } };
    await assert.rejects(load(first, partial), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      SELECT (SELECT count(*)::int FROM crm.lead_pipeline_links) AS links,
             (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'leads-funil') AS batches`));
    assert.deepEqual(rows, [{ links: 0, batches: 0 }]);
  });

  await t.test('reaplica em concorrência e preserva regra removida, estado e lead em funil arquivado', async () => {
    const duplicate = await Promise.all([load(), load()]);
    assert.deepEqual(duplicate.map(item => item.checkpoint.replayed).sort(), [false, true]);
    results.push(duplicate[0], await load(second), await load(legacy));
    assert.deepEqual(results.map(item => item.archivedLeadCount), [0, 1, 0]);
    assert.equal((await repository().readBatch('default', first)).links[0].routedRuleId, oldRule);
    const archived = await repository().readBatch('default', second);
    assert.equal(archived.links[0].leadId, largeId);
    assert.equal(archived.archivedLeadCount, 1);
    assert.equal((await repository().readBatch(legacy.workspaceId, legacy)).links[0].routingState, 'legacy');
  });

  await t.test('aplica RLS, protege relações e recusa replay com conteúdo divergente', async () => {
    const { rows } = await pool.query('SELECT 1 FROM crm.lead_pipeline_links');
    assert.deepEqual(rows, []);
    const invalidContact = (workspace, overrideRoot) => withWorkspaceTransaction(pool, workspace, tx => tx.query(`
      INSERT INTO crm.lead_pipeline_links (workspace_id, contact_id, batch_id, contact_batch_id, catalog_batch_id,
        manifest_sha256, inbox_plan_sha256, catalog_plan_sha256, source_manifest_sha256, inbox_batch_size,
        pipeline_id, stage_id, envelope_version, key_id, nonce, tag, ciphertext)
      SELECT workspace_id, 91, batch_id, contact_batch_id, catalog_batch_id, manifest_sha256, inbox_plan_sha256,
        catalog_plan_sha256, COALESCE($2::bytea, source_manifest_sha256), inbox_batch_size,
        pipeline_id, stage_id, envelope_version, key_id, nonce, tag, ciphertext
      FROM crm.lead_pipeline_links WHERE workspace_id = $1 AND contact_id = 1`, [workspace, overrideRoot ?? null]));
    await assert.rejects(invalidContact('default'), { code: '23503', constraint: 'lead_link_contact_fk' });
    await assert.rejects(invalidContact('default', Buffer.alloc(32, 255)), { code: '23514', constraint: 'lead_link_shared_manifest' });
    const altered = await readLegacyLeadPipelineBatch(directory, inventory, first);
    altered.links[0].value += 10;
    await assert.rejects(repository().applyLinkImport('default', first, altered), mismatch);
    await assert.rejects(repository().readBatch('default', { ...first, catalogPlanSha256: 'f'.repeat(64) }), mismatch);
  });

  await t.test('restaura vínculos, contatos e checkpoints e verifica o conteúdo com a custódia autorizada', async () => {
    const listener = await restorePool.connect();
    try {
      await listener.query('LISTEN crm_test_lead_links_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: vínculos de leads prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const [index, selection] of [first, second, legacy].entries()) {
      assert.deepEqual(await repository(restorePool).readBatch(selection.workspaceId, selection),
        await repository().readBatch(selection.workspaceId, selection));
      const replay = await load(selection, restorePool);
      assert.deepEqual(replay, { ...results[index], checkpoint: { ...results[index].checkpoint, replayed: true } });
    }
  });
});
