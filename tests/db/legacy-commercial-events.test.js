import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { planLegacyCommercialEvents } from '../../src/db/legacy/commercial-events.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const marker = 'MIG15_PRIVADO';
const firstStage = `${marker}_ETAPA`;
const touchExternalId = `${marker}_TOQUE`;
const largest = '9223372036854775807';
const invalid = { code: 'LEGACY_COMMERCIAL_INVALID' };
const instant = minute => `2026-11-28T10:${String(minute).padStart(2, '0')}:00.000Z`;
const actor = minute => ({ userId: 'owner', userName: `${marker}_AUTOR`, createdAt: instant(minute) });

function primaryHistory(file) {
  const crm = openCrm(file);
  try {
    const sales = crm.createPipeline({ name: `${marker}_FUNIL`, stages: [
      { id: firstStage, name: `${marker}_NOME` }, { id: 'encerrado', name: 'Encerrado', outcome: 'won' }
    ] });
    const lead = crm.captureLead({ channel: 'email', address: 'venda-mig15@example.test', pipelineId: sales.id, createdAt: instant(0) });
    crm.assignLead(lead.id, { id: 'owner', name: `${marker}_USUARIO` }, actor(1));
    crm.handoff(lead.id, true, actor(2));
    crm.recordTouch(lead.id, { utm_campaign: `${marker}_CAMPANHA`, eventId: touchExternalId, occurredAt: instant(3) });
    crm.setOutcome(lead.id, { outcome: 'won', value: 900 }, actor(4));
    crm.moveLeadPipeline(lead.id, 'default', 'novo', actor(5));
    crm.archivePipeline(sales.id);
    crm.handoff(lead.id, true, actor(8));
    crm.handoff(lead.id, false, actor(7));
    crm.handoff(lead.id, true, actor(9));
    assert.equal(crm.get(lead.id).pipeline_id, 'default');
    assert.equal(crm.get(lead.id).outcome, 'open');
    assert.equal(crm.conversionEventsAfter()[0].pipeline_id, sales.id);
    return { historicalPipelineId: sales.id, leadId: String(lead.id) };
  } finally { crm.close(); }
}

function historical(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, stage TEXT NOT NULL);
      INSERT INTO leads VALUES (1, 'novo');
      CREATE TABLE messages (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL);
      CREATE TABLE lead_events (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, type TEXT NOT NULL,
        to_stage TEXT, created_at TEXT NOT NULL, user_id TEXT);
      CREATE TABLE handling_sessions (id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, user_id TEXT, started_at TEXT NOT NULL);`);
    const insert = db.prepare("INSERT INTO lead_events VALUES (?, 1, 'created', 'novo', ?, NULL)");
    insert.run(1n, '2026-11-28T11:10:00+01:00');
    insert.run(BigInt(largest), '2026-11-28T10:10:00Z');
    insert.run(2n, '2026-11-28T12:09:00+02:00');
    db.exec("INSERT INTO handling_sessions VALUES (1, 1, NULL, '2026-11-28T10:15:00Z')");
  } finally { db.close(); }
}

function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-commercial-events-');
  const email = 'mig15-owner@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const { cookies } = auth.setup({ email, token, password: 'Senha sintética do histórico' }, peer);
    const request = { ...peer, headers: { cookie: cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    const { id: primaryMemberId } = auth.createTeamMember({ name: `${marker}_MEMBRO`, email: 'mig15-member@example.test',
      password: 'Senha sintética do membro', jobRole: 'sdr', permissions: [] }, request).member;
    const { id: secondary } = auth.createWorkspace({ name: 'Empresa histórica' }, request).workspace;
    const { id: pending } = auth.createWorkspace({ name: 'Empresa ainda sem caixa' }, request).workspace;
    mkdirSync(auth.workspaceDirectory(secondary), { recursive: true });
    const mainFile = join(directory, 'inbox.sqlite');
    const secondaryFile = join(auth.workspaceDirectory(secondary), 'inbox.sqlite');
    const primary = primaryHistory(mainFile);
    historical(secondaryFile);
    return { directory, secondary, pending, mainFile, secondaryFile, primaryMemberId, ...primary };
  } finally { auth.close(); }
}

async function selection(directory) {
  const inventory = await inventoryLegacyCopy(directory);
  const catalog = await planLegacyPipelines(directory, inventory);
  return { inventory, catalog, options: { catalogPlanSha256: catalog.planSha256, batchSize: 2 } };
}

function update(file, sql, ...parameters) {
  const db = new DatabaseSync(file);
  try { db.prepare(sql).run(...parameters); } finally { db.close(); }
}

test('mantém a conversão no funil arquivado e resolve origens e destinos por lote, sem conteúdo privado', async t => {
  const { directory, secondary, pending, mainFile, historicalPipelineId, leadId } = fixture(t);
  const before = readFileSync(mainFile);
  const { inventory, catalog, options } = await selection(directory);
  const plan = await planLegacyCommercialEvents(directory, inventory, options);
  assert.deepEqual(plan, await planLegacyCommercialEvents(directory, inventory, options));
  assert.equal(plan.manifestSha256, catalog.manifestSha256);
  assert.equal(plan.catalogPlanSha256, catalog.planSha256);
  assert.notEqual((await planLegacyCommercialEvents(directory, inventory, { ...options, batchSize: 3 })).planSha256, plan.planSha256);
  const rootCatalog = catalog.workspaces.find(workspace => workspace.workspaceId === 'default');
  const oldOrdinal = rootCatalog.pipelines.findIndex(item => item.id === historicalPipelineId) + 1;
  const defaultOrdinal = rootCatalog.pipelines.findIndex(item => item.id === 'default') + 1;
  const wonStage = rootCatalog.stages.findIndex(stage => stage.id === 'encerrado') + 1;
  const newStage = rootCatalog.stages.findIndex(stage => stage.id === 'novo') + 1;
  const root = plan.workspaces.find(workspace => workspace.workspaceId === 'default');
  const events = root.events.flatMap(page => page.records);
  assert.ok(root.events.every(page => page.records.length <= 2));
  const won = events.find(event => event.outcome === 'won');
  assert.equal(won.leadId, leadId);
  assert.equal(won.pipelineOrdinal, oldOrdinal);
  const transfer = events.find(event => event.type === 'pipeline');
  assert.deepEqual([transfer.previousPipelineOrdinal, transfer.pipelineOrdinal], [oldOrdinal, defaultOrdinal]);
  assert.deepEqual([transfer.fromStageOrdinal, transfer.toStageOrdinal], [wonStage, newStage]);
  const opened = events.find(event => event.type === 'outcome' && event.at === instant(5));
  assert.deepEqual([opened.previousPipelineOrdinal, opened.pipelineOrdinal, opened.fromStageOrdinal], [oldOrdinal, defaultOrdinal, newStage]);
  const attribution = events.find(event => event.type === 'attribution');
  assert.equal(attribution.touchId, root.touches[0].records[0].id);
  assert.equal(attribution.canonicalTouchId, null);
  assert.deepEqual(root.totals, { events: String(events.length), touches: '1', sessions: '3' });
  assert.equal(root.reversedSessions, '1');
  assert.equal(root.sessions.at(-1).records.at(-1).endedAt, null);

  const old = plan.workspaces.find(workspace => workspace.workspaceId === secondary);
  assert.deepEqual(old.events.map(page => page.records.map(row => row.id)), [['2', '1'], [largest]]);
  assert.deepEqual(old.events.flatMap(page => page.records.map(row => row.at)), [instant(9), instant(10), instant(10)]);
  assert.deepEqual(old.totals, { events: '3', touches: '0', sessions: '1' });
  assert.equal(old.sessions[0].records[0].pipelineOrdinal, 1);
  assert.deepEqual(plan.workspaces.find(workspace => workspace.workspaceId === pending), { workspaceId: pending, status: 'unprovisioned' });
  assert.equal(JSON.stringify(plan).includes(marker), false);
  assert.deepEqual(readFileSync(mainFile), before);
});

test('recusa datas sem fuso e datas existentes apenas após normalização do calendário', async t => {
  const { directory, secondaryFile } = fixture(t);
  for (const time of ['2026-11-28T10:00:00', '2026-02-30T10:00:00Z']) {
    update(secondaryFile, 'UPDATE lead_events SET created_at = ? WHERE id = 1', time);
    const { inventory, options } = await selection(directory);
    await assert.rejects(planLegacyCommercialEvents(directory, inventory, options), invalid);
  }
});

test('recusa etapa e autoria de outra empresa e eventos com lead ausente', async t => {
  const { directory, secondaryFile, primaryMemberId } = fixture(t);
  update(secondaryFile, 'UPDATE lead_events SET to_stage = ? WHERE id = 1', firstStage);
  let accepted = await selection(directory);
  await assert.rejects(planLegacyCommercialEvents(directory, accepted.inventory, accepted.options), invalid);
  update(secondaryFile, "UPDATE lead_events SET to_stage = 'novo', lead_id = 15 WHERE id = 1");
  accepted = await selection(directory);
  await assert.rejects(planLegacyCommercialEvents(directory, accepted.inventory, accepted.options), invalid);
  update(secondaryFile, 'UPDATE lead_events SET lead_id = 1, user_id = ? WHERE id = 1', primaryMemberId);
  const inventory = await inventoryLegacyCopy(directory);
  await assert.rejects(planLegacyCommercialEvents(directory, inventory, accepted.options), { code: 'LEGACY_IDENTITY_INVALID' });
});

test('recusa atribuição sem o toque correspondente e plano divergente', async t => {
  const { directory, mainFile } = fixture(t);
  const original = await selection(directory);
  await assert.rejects(planLegacyCommercialEvents(directory, original.inventory, { ...original.options, catalogPlanSha256: 'f'.repeat(64) }), invalid);
  update(mainFile, 'UPDATE lead_touches SET event_id = ?', `${marker}_OUTRO`);
  const changed = await selection(directory);
  await assert.rejects(planLegacyCommercialEvents(directory, changed.inventory, changed.options), error =>
    error.code === invalid.code && !error.message.includes(marker));
});

test('distingue o toque sobrevivente de vínculos exatos após mesclagens de leads', async t => {
  const { directory, mainFile } = fixture(t);
  const mergedIds = [];
  const crm = openCrm(mainFile);
  try {
    for (const [index, secondTime] of [instant(12), instant(11)].entries()) {
      const address = `551170000000${index}@s.whatsapp.net`;
      const alternate = `71000${index}@lid`;
      const receive = (at, suffix, extra = {}) => crm.receive({ channel: 'whatsapp', address: at,
        body: 'Mensagem sintética', externalId: `${marker}_${index}_${suffix}`, createdAt: instant(10), ...extra });
      const first = receive(address, 'first');
      const second = receive(alternate, 'second');
      assert.notEqual(first.id, second.id);
      const eventId = `${marker}_COMPARTILHADO_${index}`;
      crm.recordTouch(first.id, { utm_campaign: 'Original', eventId, occurredAt: instant(11) });
      crm.recordTouch(second.id, { utm_campaign: 'Duplicado', eventId, occurredAt: secondTime });
      const merged = receive(address, 'merge', { alternate });
      assert.equal(merged.id, first.id);
      assert.equal(crm.get(merged.id).attribution.touches.length, 1);
      mergedIds.push(String(merged.id));
    }
  } finally { crm.close(); }
  const { inventory, options } = await selection(directory);
  const plan = await planLegacyCommercialEvents(directory, inventory, { ...options, batchSize: 1 });
  const root = plan.workspaces.find(item => item.workspaceId === 'default');
  const events = root.events.flatMap(page => page.records).filter(event => event.type === 'attribution');
  const [original, copy] = events.filter(event => event.leadId === mergedIds[0]);
  assert.ok(original.touchId);
  assert.equal(original.canonicalTouchId, null);
  assert.equal(copy.touchId, null);
  assert.equal(copy.canonicalTouchId, original.touchId);
  const tied = events.filter(event => event.leadId === mergedIds[1]);
  assert.equal(tied.length, 2);
  assert.ok(tied[0].canonicalTouchId);
  assert.deepEqual(tied.map(event => [event.touchId, event.canonicalTouchId]), [
    [null, tied[0].canonicalTouchId], [null, tied[0].canonicalTouchId]
  ]);
  assert.equal(JSON.stringify(plan).includes(marker), false);
});
