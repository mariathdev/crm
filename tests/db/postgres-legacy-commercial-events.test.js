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
import { createCommercialEventRepository, importLegacyCommercialEvents } from '../../src/db/commercial/events.js';
import { createCommercialTouchRepository, importLegacyCommercialTouches } from '../../src/db/commercial/touches.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { createLeadPipelineLinkRepository, importLegacyLeadPipelineLinks } from '../../src/db/pipelines/lead-links.js';
import { planLegacyCommercialEvents, readLegacyCommercialEventBatch } from '../../src/db/legacy/commercial-events.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG17_PRIVADO';
const maximumId = '9223372036854775807';
const mismatch = { code: 'IMPORT_COMMERCIAL_EVENTS_MISMATCH' };
const at = minute => `2026-11-28T10:${String(minute).padStart(2, '0')}:00.000Z`;
const actor = minute => ({ createdAt: at(minute), userId: 'owner', userName: `${marker}_AUTOR`, channelId: `${marker}_CANAL` });

function buildPrimary(file, member) {
  const crm = openCrm(file);
  try {
    const sales = crm.createPipeline({ name: `${marker}_FUNIL`, stages: [
      { id: `${marker}_ETAPA`, name: 'Entrada' }, { id: 'encerrado', name: 'Encerrado', outcome: 'won' }
    ] });
    const lead = crm.captureLead({ channel: 'email', address: 'mig17-lead@example.test', pipelineId: sales.id, createdAt: at(0) });
    crm.assignLead(lead.id, member, actor(1));
    crm.setOutcome(lead.id, { outcome: 'won', value: 110 }, actor(2));
    crm.moveLeadPipeline(lead.id, 'default', 'novo', actor(3));
    crm.archivePipeline(sales.id);
    const mobile = '5511890000011@s.whatsapp.net';
    const alternate = '8170001@lid';
    const receive = (address, externalId, pair) => crm.receive({ channel: 'whatsapp', address, externalId, body: 'Mensagem sintética',
      createdAt: at(4), ...(pair && { alternate: pair }) });
    const first = receive(mobile, 'first');
    const second = receive(alternate, 'second');
    const eventId = `${marker}_IDEXTERNO`;
    crm.recordTouch(first.id, { utm_campaign: `${marker}_CAMPANHA`, eventId, occurredAt: at(5) });
    crm.recordTouch(second.id, { utm_campaign: 'Outro toque', eventId, occurredAt: at(6) });
    assert.equal(receive(mobile, 'merge', alternate).id, first.id);
    crm.recordTouch(lead.id, { utm_source: 'sem chave externa', occurredAt: at(7) });
    return { conversionIds: crm.conversionEventsAfter().map(event => String(event.id)), salesId: sales.id };
  } finally { crm.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-commercial-events-import-');
  const ownerEmail = 'mig17-owner@example.test';
  const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  const auth = createAuth({ directory, ownerEmail });
  let legacy, member, expected;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email: ownerEmail, token, password: 'Senha sintética dos eventos' }, peer);
    const request = { ...peer, headers: { cookie: owner.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    member = auth.createTeamMember({ name: `${marker}_MEMBRO`, email: 'mig17-member@example.test',
      password: 'Senha sintética do membro', jobRole: 'sdr', permissions: [] }, request).member;
    const other = auth.createWorkspace({ name: 'Empresa histórica' }, request).workspace;
    legacy = other.id;
    mkdirSync(auth.workspaceDirectory(legacy), { recursive: true });
    const old = new DatabaseSync(join(auth.workspaceDirectory(legacy), 'inbox.sqlite'));
    try {
      old.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT, address TEXT, name TEXT, stage TEXT);
        INSERT INTO leads VALUES (1, 'email', 'mig17-antigo@example.test', 'Histórico', 'novo');
        CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL);
        CREATE TABLE lead_events (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL, outcome TEXT);`);
      const insert = old.prepare('INSERT INTO lead_events VALUES (?, 1, ?, ?, ?)');
      insert.run(1n, 'created', at(0), null);
      insert.run(BigInt(maximumId), 'outcome', '2026-11-28T11:02:00+01:00', 'won');
    } finally { old.close(); }
    expected = buildPrimary(join(directory, 'inbox.sqlite'), member);
  } finally { auth.close(); }
  const inventory = await inventoryLegacyCopy(directory);
  const inbox = await planLegacyInboxBatches(directory, inventory, { batchSize: 4 });
  const catalog = await planLegacyPipelines(directory, inventory);
  const plan = await planLegacyCommercialEvents(directory, inventory, { catalogPlanSha256: catalog.planSha256, batchSize: 4 });
  const base = { catalogPlanSha256: catalog.planSha256, commercialPlanSha256: plan.planSha256,
    sourceManifestSha256: plan.manifestSha256, batchSize: 4 };
  const positions = plan.workspaces.flatMap(({ workspaceId, events }) => events.map(({ batchNumber }) => ({ ...base, workspaceId, batchNumber })));
  return { directory, inventory, inbox, catalog, plan, base, positions, legacy, member, expected };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'commercial-event-fixture';
  return {
    unavailable: false,
    async getActiveKey(scope) { return { id, key: await this.getKey({ ...scope, keyId: id }) }; },
    async getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id || (this.unavailable && purpose === 'commercial-event')) return null;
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

test('lê a página de eventos com autores, campos antigos e referências exatas ou deduplicadas', async t => {
  const { directory, inventory, positions, legacy, member, expected } = await fixture(t);
  const read = async selected => (await readLegacyCommercialEventBatch(directory, inventory, selected)).events;
  const root = (await Promise.all(positions.filter(item => item.workspaceId === 'default').map(read))).flat();
  const gains = root.filter(event => event.outcome === 'won');
  assert.deepEqual(gains.map(event => event.id), expected.conversionIds);
  assert.equal(gains[0].pipelineId, expected.salesId);
  assert.equal(gains[0].userName, `${marker}_AUTOR`);
  const assigned = root.find(event => event.type === 'assignment');
  assert.equal(JSON.parse(assigned.details).userId, member.id);
  const changes = root.filter(event => event.type === 'attribution');
  assert.ok(changes[0].touchId);
  assert.equal(changes[1].canonicalTouchId, changes[0].touchId);
  assert.deepEqual([changes[2].touchId, changes[2].canonicalTouchId], [null, null]);
  const old = await read(positions.find(item => item.workspaceId === legacy));
  assert.equal(old[0].id, '1');
  assert.equal(old[1].id, maximumId);
  assert.equal(old[1].at, at(2));
  assert.equal(old[1].details, '{}');
  assert.equal(old[1].userId, null);
  const { batchNumber } = positions[0];
  await assert.rejects(read({ ...positions[0], batchNumber: batchNumber + 10 }), { code: 'LEGACY_COMMERCIAL_INVALID' });
});

test('carrega e restaura eventos, autoria e cursor de conversão no PostgreSQL', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_commercial_events_fixture');
  const restorePool = connect('crm_commercial_events_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restorePool.end()]); });
  const { directory, inventory, catalog, inbox, plan, base, positions, legacy, member, expected } = await fixture(t);
  const keys = fixtureKeys();
  const repository = (db = pool) => createCommercialEventRepository({ pool: db, keyProvider: keys });
  const load = (selected = positions[0], db = pool) => importLegacyCommercialEvents(repository(db), directory, inventory, selected);
  const checkpoints = [];

  await t.test('confere autoria e escopo e reverte os eventos junto ao checkpoint', async () => {
    const parentOptions = { pool, keyProvider: keys };
    const catalogs = createPipelineCatalogRepository(parentOptions);
    const contacts = createContactMessageRepository({ ...parentOptions, readLookupKeyIds: keys.readLookupKeyIds });
    const links = createLeadPipelineLinkRepository(parentOptions);
    const touches = createCommercialTouchRepository(parentOptions);
    const identity = await reconcileLegacyIdentity(directory, inventory);
    for (const workspaceId of ['default', legacy]) {
      await importLegacyMemberships(pool, identity, workspaceId);
      await importLegacyPipelineCatalog(catalogs, directory, inventory, { workspaceId, planSha256: catalog.planSha256 });
      const selected = { workspaceId, planSha256: inbox.planSha256, catalogPlanSha256: catalog.planSha256, batchSize: 4, batchNumber: 1 };
      await importLegacyContactBatch(contacts, directory, inventory, selected);
      await importLegacyLeadPipelineLinks(links, directory, inventory, selected);
      for (const { batchNumber } of plan.workspaces.find(item => item.workspaceId === workspaceId).touches) {
        await importLegacyCommercialTouches(touches, directory, inventory, { ...base, workspaceId, batchNumber });
      }
    }
    const older = positions.find(item => item.workspaceId === legacy);
    const foreign = (await readLegacyCommercialEventBatch(directory, inventory, older)).events;
    foreign[0].userId = member.id;
    await assert.rejects(repository().applyEventImport(legacy, older, foreign), mismatch);

    const noWrites = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO')) assert.fail('Chave ausente permitiu escrita.');
      return result;
    });
    keys.unavailable = true;
    try { await assert.rejects(load(positions[0], noWrites), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keys.unavailable = false; }
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.commercial_events')) throw new Error('Interrupção sintética depois dos eventos.');
      return result;
    });
    await assert.rejects(load(positions[0], interrupted), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      SELECT (SELECT count(*)::int FROM crm.commercial_events) AS events,
             (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'eventos-comerciais') AS batches`));
    assert.deepEqual(rows, [{ events: 0, batches: 0 }]);
  });

  await t.test('reaplica em concorrência e conserva conteúdo, renovação de funil e toques', async () => {
    const replays = await Promise.all([load(), load()]);
    assert.deepEqual(replays.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(replays[0]);
    for (const position of positions.slice(1)) checkpoints.push(await load(position));
    for (const position of positions) {
      const source = await readLegacyCommercialEventBatch(directory, inventory, position);
      assert.deepEqual(await repository().readBatch(position.workspaceId, position), source.events);
    }
    assert.deepEqual((await pool.query('SELECT event_id FROM crm.commercial_events')).rows, []);
    const currentAttribution = positions.find(item => item.workspaceId === 'default' && item.batchNumber === 3);
    const changed = (await readLegacyCommercialEventBatch(directory, inventory, currentAttribution)).events;
    changed.find(event => event.touchId).touchId = '2';
    await assert.rejects(repository().applyEventImport('default', currentAttribution, changed), mismatch);
  });

  await t.test('restaura o backup cifrado e recupera o cursor por ID original em cada empresa', async () => {
    const listener = await restorePool.connect();
    try {
      await listener.query('LISTEN crm_test_commercial_events_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: eventos comerciais prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const [index, position] of positions.entries()) {
      const { workspaceId } = position;
      assert.deepEqual(await repository(restorePool).readBatch(workspaceId, position), await repository().readBatch(workspaceId, position));
      assert.deepEqual(await load(position, restorePool), { ...checkpoints[index], replayed: true });
    }
    const cursor = (workspaceId, id) => withWorkspaceTransaction(restorePool, workspaceId, async tx => (
      await tx.query('SELECT event_id::text AS id FROM crm.commercial_events WHERE conversion AND event_id > $1 ORDER BY event_id', [id])
    ).rows.map(row => row.id));
    assert.deepEqual(await cursor('default', '0'), expected.conversionIds);
    assert.deepEqual(await cursor('default', expected.conversionIds[0]), []);
    assert.deepEqual(await cursor(legacy, '1'), [maximumId]);
  });
});
