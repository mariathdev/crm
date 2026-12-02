import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAnalytics } from '../../src/analytics.js';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createHandlingSessionRepository, importLegacyHandlingSessions } from '../../src/db/inbox/handling-sessions.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { createLeadPipelineLinkRepository, importLegacyLeadPipelineLinks } from '../../src/db/pipelines/lead-links.js';
import { planLegacyCommercialEvents, readLegacyHandlingSessionBatch } from '../../src/db/legacy/commercial-events.js';
import { importLegacyContactBatch } from '../../src/db/legacy/contact-import.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { planLegacyInboxBatches } from '../../src/db/legacy/inbox-batches.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog } from '../../src/db/pipelines/catalog.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const marker = 'MIG18_PRIVADO';
const maxId = '9223372036854775807';
const mismatch = { code: 'IMPORT_HANDLING_SESSIONS_MISMATCH' };
const at = minute => `2026-11-28T10:${String(minute).padStart(2, '0')}:00.000Z`;
const offsetStart = '2026-11-28T11:02:00+01:00';

function buildPrimary(file, member) {
  const crm = openCrm(file);
  let pipelineId, snapshot;
  try {
    const lead = crm.captureLead({ channel: 'email', address: 'mig18-lead@example.test', createdAt: at(0) });
    pipelineId = crm.createPipeline({ name: `${marker}_FUNIL`, isDefault: true }).id;
    crm.handoff(lead.id, true, { createdAt: at(2), userId: member.id, userName: `${marker}_AUTORA`, channelId: `${marker}_CANAL` });
    crm.move(lead.id, 'qualificacao', { createdAt: at(4) });
    crm.moveLeadPipeline(lead.id, pipelineId, undefined, { createdAt: at(6), channelId: `${marker}_CANAL` });
    crm.archivePipeline('default');
    snapshot = crm.analyticsSnapshot();
  } finally { crm.close(); }
  const database = new DatabaseSync(file);
  try {
    database.prepare('UPDATE handling_sessions SET started_at = ? WHERE id = 1').run(offsetStart);
    database.prepare(`INSERT INTO handling_sessions (id, lead_id, user_id, pipeline_id, started_at, ended_at)
      VALUES (?, 1, 'owner', ?, ?, ?)`).run(BigInt(maxId), pipelineId, at(7), at(5));
    // The legacy analytics loader uses numeric IDs. Keep the original SQLite rows for the 64-bit session fixture.
    snapshot.sessions = rawSessions(database);
    return { pipelineId, snapshot };
  } finally { database.close(); }
}

function rawSessions(database) {
  const statement = database.prepare('SELECT * FROM handling_sessions');
  statement.setReadBigInts(true);
  return statement.all().map(({ lead_id, ...row }) => ({ ...row, lead_id: Number(lead_id) }));
}

function buildHistorical(file) {
  const database = new DatabaseSync(file);
  try {
    database.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT, address TEXT, name TEXT, stage TEXT, created_at TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL);
      CREATE TABLE handling_sessions (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, started_at TEXT NOT NULL);`);
    database.prepare("INSERT INTO leads VALUES (1, 'email', 'mig18-antigo@example.test', 'Histórico', 'novo', ?)").run(at(0));
    database.prepare('INSERT INTO handling_sessions VALUES (1, 1, ?), (2, 1, ?)').run(at(1), at(11));
    return { leads: database.prepare('SELECT * FROM leads').all(), messages: [], events: [], touches: [], stages: [['novo', 'Novo']],
      sessions: rawSessions(database) };
  } finally { database.close(); }
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-handling-sessions-import-');
  const ownerEmail = 'mig18-owner@example.test';
  const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  const auth = createAuth({ directory, ownerEmail });
  let legacy, member, pipelineId, snapshot, historical;
  const primaryFile = join(directory, 'inbox.sqlite');
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = auth.setup({ email: ownerEmail, token, password: 'Senha sintética de atendimento' }, peer);
    const request = { ...peer, headers: { cookie: owner.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    member = auth.createTeamMember({ name: `${marker}_MEMBRO`, email: 'mig18-member@example.test',
      password: 'Senha sintética de membro', jobRole: 'sdr', permissions: [] }, request).member;
    legacy = auth.createWorkspace({ name: 'Empresa histórica' }, request).workspace.id;
    mkdirSync(auth.workspaceDirectory(legacy), { recursive: true });
    historical = buildHistorical(join(auth.workspaceDirectory(legacy), 'inbox.sqlite'));
    ({ pipelineId, snapshot } = buildPrimary(primaryFile, member));
    auth.updateTeamMember(member.id, { active: false }, request);
  } finally { auth.close(); }

  const inventory = await inventoryLegacyCopy(directory);
  const inbox = await planLegacyInboxBatches(directory, inventory, { batchSize: 2 });
  const catalog = await planLegacyPipelines(directory, inventory);
  const plan = await planLegacyCommercialEvents(directory, inventory, { catalogPlanSha256: catalog.planSha256, batchSize: 2 });
  const base = { catalogPlanSha256: catalog.planSha256, commercialPlanSha256: plan.planSha256,
    sourceManifestSha256: plan.manifestSha256, batchSize: 2 };
  const positions = plan.workspaces.flatMap(({ workspaceId, sessions }) => sessions.map(({ batchNumber }) => ({ ...base, workspaceId, batchNumber })));
  return { directory, inventory, inbox, catalog, plan, positions, legacy, member, pipelineId, snapshots: new Map([['default', snapshot], [legacy, historical]]) };
}

function fixtureKeys() {
  const keys = new Map();
  const id = 'handling-session-fixture';
  return {
    unavailable: false,
    async getActiveKey(scope) { return { id, key: await this.getKey({ ...scope, keyId: id }) }; },
    async getKey({ workspaceId, purpose, keyId }) {
      if (keyId !== id || (this.unavailable && purpose === 'handling-session')) return null;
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

function metrics(snapshot, pipelineId, to) {
  const crm = { analyticsSnapshot: () => snapshot, getLeadChannels: () => [] };
  const analytics = createAnalytics({ crm, now: () => Date.parse(at(10)) });
  const query = { pipelineId, from: at(3), to, timezone: 'UTC' };
  const { handlingSeconds } = analytics.leadMetrics(1, query);
  const { attendants } = analytics.dashboard(query);
  return { handlingSeconds, attendants: attendants.map(({ id, name, handleSeconds }) => ({ id, name, handleSeconds })) };
}

function analyticsRows(sessions) {
  return sessions.map(({ leadId, pipelineId, sourceStartedAt, sourceEndedAt, userId, userName, channelId }) => ({
    lead_id: Number(leadId), pipeline_id: pipelineId, started_at: sourceStartedAt, ended_at: sourceEndedAt,
    user_id: userId, user_name: userName, channel_id: channelId
  }));
}

test('lê somente a página de atendimento, preservando autoria, fuso e colunas antigas ausentes', async t => {
  const { directory, inventory, plan, positions, legacy, member, pipelineId } = await fixture(t);
  assert.equal(plan.workspaces.find(item => item.workspaceId === 'default').reversedSessions, '1');
  assert.doesNotMatch(JSON.stringify(plan), /MIG18_PRIVADO/);
  const read = async position => (await readLegacyHandlingSessionBatch(directory, inventory, position)).sessions;
  const { sessions: [first, reopened] } = await readLegacyHandlingSessionBatch(directory, inventory, positions[0]);
  assert.deepEqual([first.id, first.pipelineId, first.at, first.endedAt, first.sourceStartedAt, first.userId, first.userName, first.channelId],
    ['1', 'default', at(2), at(6), offsetStart, member.id, `${marker}_AUTORA`, `${marker}_CANAL`]);
  assert.deepEqual([reopened.pipelineId, reopened.at, reopened.endedAt, reopened.userId], [pipelineId, at(6), null, member.id]);
  const [reversed] = await read(positions[1]);
  assert.deepEqual([reversed.id, reversed.at, reversed.endedAt], [maxId, at(7), at(5)]);
  const [old] = await read(positions.find(position => position.workspaceId === legacy));
  assert.deepEqual([old.id, old.pipelineId, old.sourceEndedAt, old.userId, old.userName, old.channelId], ['1', 'default', null, null, null, null]);
  await assert.rejects(read({ ...positions[0], batchNumber: 3 }), { code: 'LEGACY_COMMERCIAL_INVALID' });
});

test('carrega e restaura sessões cifradas com duração equivalente ao legado', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 65_000
}, async t => {
  const connect = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 6000 });
  const pool = connect('crm_handling_sessions_fixture');
  const restorePool = connect('crm_handling_sessions_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), restorePool.end()]); });
  const { directory, inventory, inbox, catalog, positions, legacy, member, pipelineId, snapshots } = await fixture(t);
  const keys = fixtureKeys();
  const repository = (db = pool) => createHandlingSessionRepository({ pool: db, keyProvider: keys });
  const load = (position = positions[0], db = pool) => importLegacyHandlingSessions(repository(db), directory, inventory, position);
  const readSource = async position => (await readLegacyHandlingSessionBatch(directory, inventory, position)).sessions;
  const checkpoints = [];

  await t.test('recusa chaves e referências indevidas e reverte sessões com o checkpoint', async () => {
    const options = { pool, keyProvider: keys };
    const catalogs = createPipelineCatalogRepository(options);
    const contacts = createContactMessageRepository({ ...options, readLookupKeyIds: keys.readLookupKeyIds });
    const links = createLeadPipelineLinkRepository(options);
    const identity = await reconcileLegacyIdentity(directory, inventory);
    for (const workspaceId of ['default', legacy]) {
      await importLegacyMemberships(pool, identity, workspaceId);
      await importLegacyPipelineCatalog(catalogs, directory, inventory, { workspaceId, planSha256: catalog.planSha256 });
      const selected = { workspaceId, planSha256: inbox.planSha256, catalogPlanSha256: catalog.planSha256, batchSize: 2, batchNumber: 1 };
      await importLegacyContactBatch(contacts, directory, inventory, selected);
      await importLegacyLeadPipelineLinks(links, directory, inventory, selected);
    }
    const old = positions.find(position => position.workspaceId === legacy);
    const [first, ...rest] = await readSource(old);
    const writeOld = patch => repository().applySessionImport(legacy, old, [{ ...first, ...patch }, ...rest]);
    await assert.rejects(writeOld({ userId: member.id }), mismatch);
    await assert.rejects(writeOld({ pipelineId }), mismatch);
    await assert.rejects(writeOld({ leadId: '999' }), { code: '23503', constraint: 'handling_session_lead_fk' });

    const noWrites = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO')) assert.fail('Chave ausente permitiu escrita.');
      return result;
    });
    keys.unavailable = true;
    try { await assert.rejects(load(positions[0], noWrites), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keys.unavailable = false; }
    const interrupted = intercept(pool, (sql, result) => {
      if (sql.includes('INSERT INTO crm.handling_sessions')) throw new Error('Interrupção sintética após inserir as sessões.');
      return result;
    });
    await assert.rejects(load(positions[0], interrupted), /Interrupção sintética/);
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      SELECT (SELECT count(*)::int FROM crm.handling_sessions) AS sessions,
             (SELECT count(*)::int FROM crm.import_batches WHERE domain = 'sessoes-atendimento') AS batches`));
    assert.deepEqual(rows, [{ sessions: 0, batches: 0 }]);
  });

  await t.test('reaplica em concorrência, compara dados e autentica o término da sessão', async () => {
    const results = await Promise.all([load(), load()]);
    assert.deepEqual(results.map(result => result.replayed).sort(), [false, true]);
    checkpoints.push(results[0]);
    for (const position of positions.slice(1)) checkpoints.push(await load(position));
    for (const position of positions) assert.deepEqual(await repository().readBatch(position.workspaceId, position), await readSource(position));
    assert.deepEqual((await pool.query('SELECT session_id FROM crm.handling_sessions')).rows, []);
    const tampered = intercept(pool, (sql, result) => {
      if (sql.includes('FROM crm.handling_sessions') && result.rows[0]) result.rows[0].endedMs = null;
      return result;
    });
    await assert.rejects(repository(tampered).readBatch('default', positions[0]), { code: 'RECORD_ENVELOPE_INVALID' });
    const [first, ...rest] = await readSource(positions[0]);
    await assert.rejects(repository().applySessionImport('default', positions[0], [{ ...first, userName: 'Nome divergente' }, ...rest]), mismatch);
  });

  await t.test('restaura intervalos e mantém duração por funil, atendente e período', async () => {
    const listener = await restorePool.connect();
    try {
      await listener.query('LISTEN crm_test_handling_sessions_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: sessões de atendimento prontas para exportação.');
      await ready;
    } finally { listener.release(); }
    const restored = new Map([['default', []], [legacy, []]]);
    for (const [index, position] of positions.entries()) {
      const sessions = await repository(restorePool).readBatch(position.workspaceId, position);
      assert.deepEqual(sessions, await readSource(position));
      assert.deepEqual(await load(position, restorePool), { ...checkpoints[index], replayed: true });
      restored.get(position.workspaceId).push(...sessions);
    }
    const cases = [['default', 'default', at(9), 180], ['default', pipelineId, at(9), 180],
      ['default', pipelineId, at(14), 240], [legacy, 'default', at(9), 360], [legacy, 'default', at(14), 420]];
    for (const [workspaceId, pipeline, end, seconds] of cases) {
      const snapshot = snapshots.get(workspaceId);
      const expected = metrics(snapshot, pipeline, end);
      assert.equal(expected.handlingSeconds, seconds);
      assert.deepEqual(metrics({ ...snapshot, sessions: analyticsRows(restored.get(workspaceId)) }, pipeline, end), expected);
    }
  });
});
