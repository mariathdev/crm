import assert from 'node:assert/strict';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAdsConversions } from '../../src/ads/conversions.js';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { legacyAdConversionPlanSha256, planLegacyAdConversions } from '../../src/db/legacy/ad-conversions.js';
import { planLegacyCommercialEvents } from '../../src/db/legacy/commercial-events.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { planLegacyPipelines } from '../../src/db/legacy/pipelines.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const maximumId = '9223372036854775807';
const marker = 'MIG20_PRIVADO';
const advertisingId = '123456789';
const routerId = `${marker}-regra`;
const invalid = { code: 'LEGACY_AD_CONVERSIONS_INVALID' };
const at = minute => `2026-11-28T16:${String(minute).padStart(2, '0')}:00.000Z`;

function withDatabase(directory, filename, operation) {
  const database = new DatabaseSync(join(directory, filename));
  try { return operation(database); }
  finally { database.close(); }
}

async function seed(directory, workspaceId, main) {
  const crm = openCrm(join(directory, 'inbox.sqlite'));
  const received = [];
  const createLead = minute => crm.captureLead({ channel: 'email', address: `lead-${minute}@example.test`, name: marker,
    createdAt: at(minute), traffic: { utm_source: 'meta', utm_campaign: marker, fbclid: `${marker}-click`, occurredAt: at(minute) } });
  const win = (lead, minute) => {
    crm.setOutcome(lead.id, { outcome: 'won', value: 250 }, { createdAt: at(minute), userId: 'owner' });
    return crm.conversionEventsAfter().filter(event => event.lead_id === lead.id).at(-1).id;
  };
  let ads;
  let facts;
  try {
    const priorWin = win(createLead(0), 1);
    createLead(2);
    const activation = crm.latestLeadEventId();
    ads = createAdsConversions({ directory, workspaceId, crm, now: () => Date.parse(at(20)), async transport() {
      received.push('request');
      if (received.length > 1) throw new Error(`${marker}-sem-confirmacao`);
      return { ok: true, status: 200, data: { events_received: 1, fbtrace_id: `${marker}-receipt` } };
    } });
    const connection = ads.createConnection({ provider: 'meta', name: marker, enabled: true, datasetId: advertisingId, accessToken: `${marker}-token` });
    ads.saveRules([{ id: routerId, name: marker, connectionId: connection.id,
      conditions: [{ field: 'utm_campaign', operator: 'equals', value: marker }] }]);
    ads.updateSettings({ enabled: true });
    assert.equal(ads.summary().total, 0);
    const lead = createLead(3);
    const sentOrQueued = win(lead, 4);
    let uncertain;
    let sending;
    let pending;
    if (main) {
      await ads.processDue();
      assert.equal(ads.listDeliveries({ leadId: lead.id })[0].status, 'sent');
      const later = crm.createPipeline({ name: `${marker}-novo-funil` });
      crm.moveLeadPipeline(lead.id, later.id, undefined, { createdAt: at(5) });
      uncertain = win(createLead(6), 7);
      await ads.processDue();
      sending = win(createLead(8), 9);
      pending = win(createLead(10), 11);
      ads.scan();
    } else {
      ads.scan();
      ads.updateConnection(connection.id, { enabled: false });
      ads.createConnection({ provider: 'meta', name: `${marker}-outra`, enabled: false, datasetId: '987654321', accessToken: `${marker}-outra-chave` });
    }
    facts = { sentOrQueued, leadId: lead.id, priorWin, activation, uncertain, sending, pending, maximumEventId: crm.latestLeadEventId() };
  } finally {
    ads?.close();
    crm.close();
  }

  if (main) {
    withDatabase(directory, 'ads-conversions.sqlite', database => {
      assert.equal(database.prepare(`UPDATE ads_deliveries SET status='sending', attempts=1, last_attempt_at=?
        WHERE sale_id IN (SELECT id FROM ads_sales WHERE source_event_id=?)`).run(at(20), facts.sending).changes, 1);
    });
  } else {
    withDatabase(directory, 'inbox.sqlite', database => {
      database.prepare('UPDATE lead_events SET id=? WHERE id=?').run(BigInt(maximumId), facts.sentOrQueued);
    });
    withDatabase(directory, 'ads-conversions.sqlite', database => {
      database.prepare('UPDATE ads_sales SET source_event_id=? WHERE source_event_id=?').run(BigInt(maximumId), facts.sentOrQueued);
      database.prepare("UPDATE ads_meta SET value=? WHERE key='cursor'").run(maximumId);
      database.prepare('UPDATE ads_connections SET active_after_event_id=? WHERE active_after_event_id=?').run(BigInt(maximumId), facts.maximumEventId);
    });
  }
  renameSync(join(directory, 'ads-vault.key'), join(directory, 'synthetic-vault-not-in-use.key'));
  return { facts, received, directory };
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig20-');
  const email = 'mig20-proprietario@example.test';
  const auth = createAuth({ directory, ownerEmail: email });
  let peer, absent, unprovisioned, peerDirectory;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email, token, password: 'Senha sintética de conversões' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    const makeWorkspace = name => auth.createWorkspace({ name }, request).workspace.id;
    peer = makeWorkspace('Empresa secundária');
    absent = makeWorkspace('Empresa com caixa e sem anúncios');
    unprovisioned = makeWorkspace('Empresa sem caixa');
    peerDirectory = auth.workspaceDirectory(peer);
    mkdirSync(peerDirectory, { recursive: true });
    const emptyDirectory = auth.workspaceDirectory(absent);
    mkdirSync(emptyDirectory, { recursive: true });
    openCrm(join(emptyDirectory, 'inbox.sqlite')).close();
  } finally { auth.close(); }
  const root = await seed(directory, 'default', true);
  const second = await seed(peerDirectory, peer, false);
  return { directory, peer, absent, unprovisioned, root, second };
}

async function accepted(directory) {
  const manifest = await inventoryLegacyCopy(directory);
  const catalog = await planLegacyPipelines(directory, manifest);
  const historyBatchSize = 3;
  const history = await planLegacyCommercialEvents(directory, manifest, { catalogPlanSha256: catalog.planSha256, batchSize: historyBatchSize });
  return { manifest, selection: { catalogPlanSha256: catalog.planSha256, commercialPlanSha256: history.planSha256, historyBatchSize } };
}

function deliveryFor(workspace, eventId) {
  const sale = workspace.sales.find(sale => sale.sourceEventId === String(eventId));
  return [sale, workspace.deliveries.find(delivery => delivery.saleOrdinal === sale.ordinal)];
}

test('concilia ativação, ganhos históricos, cursores de 64 bits e entregas sem abrir a custódia legada', async t => {
  const { directory, peer, absent, unprovisioned, root, second } = await fixture(t);
  const { manifest, selection } = await accepted(directory);
  const plan = await planLegacyAdConversions(directory, manifest, selection);
  const workspaces = new Map(plan.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  const primary = workspaces.get('default');
  const other = workspaces.get(peer);
  assert.equal(plan.planSha256, legacyAdConversionPlanSha256(selection.commercialPlanSha256));
  assert.deepEqual(primary.diagnostics, []);
  assert.deepEqual(other.diagnostics, []);
  assert.deepEqual(primary.totals, { connections: 1, sales: 4, rules: 1, deliveries: 4 });
  assert.equal(primary.cursor, String(root.facts.maximumEventId));
  assert.equal(primary.connections[0].activeAfterEventId, String(root.facts.activation));
  assert.ok(root.facts.priorWin < root.facts.activation);
  assert.ok(primary.sales.every(sale => sale.sourceEventId !== String(root.facts.priorWin)));
  const [historical, sent] = deliveryFor(primary, root.facts.sentOrQueued);
  assert.ok(historical.matchesHistory);
  assert.equal(historical.currentLeadMatches, false);
  assert.equal(historical.pipelineOrdinal, 1);
  assert.equal(sent.dispatch, 'terminal');
  const [, uncertain] = deliveryFor(primary, root.facts.uncertain);
  assert.deepEqual([uncertain.status, uncertain.resumeStatus, uncertain.attempts, uncertain.dispatch], ['uncertain', 'uncertain', '1', 'requires_reconciliation']);
  const [, sending] = deliveryFor(primary, root.facts.sending);
  assert.deepEqual([sending.status, sending.resumeStatus, sending.attempts, sending.dispatch], ['sending', 'uncertain', '1', 'requires_reconciliation']);
  const [, pending] = deliveryFor(primary, root.facts.pending);
  assert.equal(pending.dispatch, 'pending_requires_release');
  assert.equal(other.cursor, maximumId);
  assert.equal(other.maximumEventId, maximumId);
  assert.ok(other.connections.some(connection => connection.activeAfterEventId === maximumId));
  const [coincident, paused] = deliveryFor(other, maximumId);
  assert.equal(historical.leadId, coincident.leadId);
  assert.ok(coincident.matchesHistory);
  assert.equal(paused.status, 'pending');
  assert.equal(paused.dispatch, 'requires_operator');
  assert.deepEqual(workspaces.get(absent), { workspaceId: absent, status: 'absent' });
  assert.deepEqual(workspaces.get(unprovisioned), { workspaceId: unprovisioned, status: 'unprovisioned' });
  assert.deepEqual(root.received, ['request', 'request']);
  assert.deepEqual(second.received, []);
  assert.doesNotMatch(JSON.stringify(plan), /MIG20_PRIVADO|example\.test|123456789|987654321|flcrm_/);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
});

test('mantém a autoria histórica da venda e sinaliza lacunas sem avançar ou recuar o cursor', async t => {
  const { directory, root } = await fixture(t);
  withDatabase(directory, 'ads-conversions.sqlite', database => {
    database.prepare("UPDATE ads_meta SET value=? WHERE key='cursor'").run(maximumId);
    database.prepare('UPDATE ads_sales SET lead_id=999 WHERE source_event_id=?').run(root.facts.sentOrQueued);
    database.prepare('UPDATE ads_sales SET source_event_id=998 WHERE source_event_id=?').run(root.facts.uncertain);
    database.prepare('UPDATE ads_deliveries SET connection_id=? WHERE sale_id IN (SELECT id FROM ads_sales WHERE source_event_id=?)')
      .run(`${marker}-foreign-connection`, root.facts.pending);
  });
  const { manifest, selection } = await accepted(directory);
  const plan = await planLegacyAdConversions(directory, manifest, selection);
  const primary = plan.workspaces.find(workspace => workspace.workspaceId === 'default');
  assert.equal(primary.cursor, maximumId);
  assert.equal(primary.maximumEventId, String(root.facts.maximumEventId));
  const [moved, sent] = deliveryFor(primary, root.facts.sentOrQueued);
  assert.equal(moved.leadId, '999');
  assert.equal(moved.historicalEventLeadId, String(root.facts.leadId));
  assert.equal(moved.matchesHistory, false);
  assert.equal(sent.dispatch, 'terminal');
  assert.equal(deliveryFor(primary, root.facts.pending)[1].dispatch, 'requires_operator');
  const diagnostics = primary.diagnostics.map(({ code }) => code);
  for (const code of ['cursor_above_history', 'sale_lead_missing', 'sale_event_lead_changed', 'sale_event_missing', 'delivery_connection_missing']) {
    assert.ok(diagnostics.includes(code), code);
  }
  assert.doesNotMatch(JSON.stringify(plan), /MIG20_PRIVADO|flcrm_/);
});

test('recusa cópia divergente, chave de idempotência vazia e cursor duplicado', async t => {
  const { directory } = await fixture(t);
  const { manifest, selection } = await accepted(directory);
  await assert.rejects(planLegacyAdConversions(directory, manifest, { ...selection, commercialPlanSha256: '0'.repeat(64) }), invalid);
  withDatabase(directory, 'ads-conversions.sqlite', database => {
    database.exec("UPDATE ads_deliveries SET event_key='' WHERE id=(SELECT min(id) FROM ads_deliveries)");
  });
  await assert.rejects(planLegacyAdConversions(directory, manifest, selection), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const changed = await accepted(directory);
  await assert.rejects(planLegacyAdConversions(directory, changed.manifest, changed.selection), invalid);
  withDatabase(directory, 'ads-conversions.sqlite', database => {
    database.exec(`UPDATE ads_deliveries SET event_key='chave-de-teste' WHERE event_key='';
      ALTER TABLE ads_meta RENAME TO ads_meta_original;
      CREATE TABLE ads_meta AS SELECT key, value FROM ads_meta_original;`);
    database.prepare("INSERT INTO ads_meta VALUES ('cursor', ?)").run(maximumId);
  });
  const duplicate = await accepted(directory);
  await assert.rejects(planLegacyAdConversions(directory, duplicate.manifest, duplicate.selection), invalid);
});
