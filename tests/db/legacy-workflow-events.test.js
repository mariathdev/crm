import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { openCrm } from '../../src/crm.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { inventoryLegacyWorkflowEvents } from '../../src/db/legacy/workflows.js';
import { decodeWorkflowReservation } from '../../src/db/workflow/event-evidence.js';
import { createWorkflowEngine } from '../../src/workflow/index.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { inboxFile, legacyWorkflowFixture, workflowsFile } from '../fixtures/legacy-workflow-fixture.js';

const marker = 'MIG62_RESERVA_PRIVADA';
const eventId = label => `${marker}:${label}`;

async function fixture(t) {
  const source = await legacyWorkflowFixture(t);
  const { directory, peerDirectory, leads } = source;
  const crm = openCrm(join(directory, inboxFile));
  let digitalEffects = 0;
  const interrupted = new Error(marker);
  const engine = createWorkflowEngine({ directory, now: () => Date.parse(at(5)), getLead: id => crm.get(id),
    async send() { digitalEffects += 1; },
    resolveIncoming(input) {
      if (input.address.endsWith('no-contact')) throw interrupted;
      const lead = crm.receive({ ...input, account: 'demo', externalId: 'webhook:' + input.eventId,
        createdAt: at(5), suppressAutomation: true });
      if (input.address.endsWith('orphan')) throw interrupted;
      return lead;
    } });
  let flow, webhook, token;
  try {
    flow = engine.create({ name: marker, enabled: true, trigger: { type: 'webhook' },
      graph: { start: 'message', nodes: [{ id: 'message', type: 'message', body: marker }] } });
    token = engine.webhookInfo(flow.id).token;
    const submit = suffix => engine.receiveWebhook(flow.id, token, { channel: 'demo', address: eventId(suffix),
      body: marker, eventId: eventId(suffix) });
    webhook = await submit('confirmed');
    assert.equal(webhook.run.status, 'completed');
    assert.equal((await submit('confirmed')).duplicate, true);
    for (const label of ['no-contact', 'orphan']) {
      await assert.rejects(submit(label), error => error === interrupted);
      assert.deepEqual(await submit(label), { accepted: true, duplicate: true });
    }
    assert.equal(engine.runs(flow.id).length, 1);
    assert.equal(engine.logs(flow.id).filter(row => row.runId === null && row.status === 'uncertain').length, 2);
    const contact = crm.get(leads.menu);
    crm.receive({ channel: 'demo', address: contact.address, externalId: eventId('inbound'), body: '1', createdAt: at(5) });
    assert.equal((await engine.inbound({ leadId: contact.id, body: '1', eventId: eventId('inbound') })).run.status, 'completed');
  } finally {
    engine.close();
    crm.close();
  }
  edit(directory, inboxFile, database => {
    const messages = database.prepare('SELECT body FROM messages WHERE raw_external_id=?').all(`webhook:${flow.id}:${eventId('orphan')}`);
    assert.equal(messages.length, 1);
    assert.equal(database.prepare('SELECT count(*) AS count FROM leads WHERE address=?').get(eventId('no-contact')).count, 0);
  });
  for (const file of [inboxFile, workflowsFile]) copyFileSync(join(directory, file), join(peerDirectory, file));
  edit(peerDirectory, workflowsFile, database =>
    database.prepare("DELETE FROM workflow_logs WHERE run_id=? AND status='started'").run(webhook.run.id));
  const webhookKey = suffix => `webhook:${flow.id}:${eventId(suffix)}`;
  const inboundKey = `inbound:${leads.menu}:demo:${eventId('inbound')}`;
  const runKey = `run:${flow.id}:${webhook.run.leadId}:demo:${eventId('confirmed')}`;
  return { ...source, flow, webhook, webhookKey, inboundKey, runKey, token, transportCount: () => digitalEffects };
}

function receiptOrdinal(path, key) {
  return edit(path, workflowsFile, database => database.prepare('SELECT event_key FROM workflow_events ORDER BY event_key COLLATE BINARY')
    .all().findIndex(row => row.event_key === key) + 1);
}

const receipt = (workspace, path, key) => workspace.reservations.find(row => row.ordinal === receiptOrdinal(path, key));

test('keeps opaque event suffixes exact and parses only the recorded coordinate formats', () => {
  const flowId = '11111111-1111-1111-1111-111111111111';
  assert.deepEqual(decodeWorkflowReservation(`run:${flowId}:22:5511987654301:4@s.whatsapp.net:private:part`),
    { kind: 'run', flowId, leadId: '22', address: '5511987654301:4@s.whatsapp.net', eventId: 'private:part' });
  assert.deepEqual(decodeWorkflowReservation('inbound:9007199254740992:demo:item'), { kind: 'inbound' });
  assert.deepEqual(decodeWorkflowReservation(`webhook:${flowId}: `), { kind: 'webhook' });
  assert.deepEqual(decodeWorkflowReservation('unsupported'), { kind: 'unknown' });
});

test('conciliates webhook, run and inbox evidence without confirming external effects', async t => {
  const { directory, peerDirectory, peer, absent, flow, webhookKey, inboundKey, runKey, token, transportCount } = await fixture(t);
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O inventário acionou um provedor.'));
  const calls = transportCount();
  const manifest = await inventoryLegacyCopy(directory);
  const report = await inventoryLegacyWorkflowEvents(directory, manifest);
  const root = report.workspaces[0], other = report.workspaces.find(item => item.workspaceId === peer);
  const confirmed = receipt(root, directory, webhookKey('confirmed'));
  const linkedRun = receipt(root, directory, runKey);
  assert.equal(confirmed.status, 'corroborated');
  assert.equal(confirmed.inboxObserved, true);
  assert.equal(linkedRun.status, 'corroborated');
  assert.equal(confirmed.runOrdinal, linkedRun.runOrdinal);
  assert.equal(confirmed.workflowOrdinal, linkedRun.workflowOrdinal);
  assert.equal(receipt(root, directory, webhookKey('orphan')).code, 'event_webhook_run_unverified');
  assert.equal(receipt(root, directory, webhookKey('no-contact')).code, 'event_webhook_run_unverified');
  assert.deepEqual(receipt(root, directory, inboundKey), {
    ordinal: receiptOrdinal(directory, inboundKey), status: 'reserved', kind: 'inbound',
    code: 'inbound_processing_unverified', inboxObserved: true
  });
  assert.equal(receipt(other, peerDirectory, webhookKey('confirmed')).code, 'event_run_start_unverified');
  assert.equal(receipt(other, peerDirectory, runKey).status, 'requires_review');
  const channelEvent = edit(directory, workflowsFile, database =>
    database.prepare("SELECT event_key FROM workflow_events WHERE event_key GLOB '*@s.whatsapp.net:*' LIMIT 1").get().event_key);
  assert.equal(receipt(root, directory, channelEvent).status, 'corroborated');
  assert.equal(receipt(other, peerDirectory, channelEvent).code, 'event_run_origin_unverified');
  assert.ok(root.logs.some(log => log.runOrdinal === confirmed.runOrdinal && log.status === 'effect_reported'
    && log.code === 'log_provider_confirmation_unverified'));
  assert.equal(root.logs.filter(log => log.workflowOrdinal === confirmed.workflowOrdinal && log.code === 'log_effect_without_run').length, 2);
  assert.ok(report.workersPaused && report.inputsPaused && report.effectsPaused);
  assert.equal(report.workspaces.find(item => item.workspaceId === absent).reservationSource, 'absent');
  for (const value of [marker, token, flow.id, runKey, inboundKey, 'Webhook', 'Fluxo iniciado.']) {
    assert.ok(!JSON.stringify(report).includes(value));
  }
  assert.deepEqual(await inventoryLegacyWorkflowEvents(directory, manifest), report);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  assert.equal(transportCount(), calls);
  assert.equal(network.mock.callCount(), 0);
});

test('holds competing and malformed evidence and detects changes to the accepted files', async t => {
  const { directory, peerDirectory, peer, webhook, flow, webhookKey, runKey } = await fixture(t);
  const original = await inventoryLegacyCopy(directory);
  const companion = `run:${flow.id}:999:demo:${eventId('confirmed')}`;
  edit(directory, workflowsFile, database => {
    database.prepare('INSERT INTO workflow_runs SELECT ?,flow_id,lead_id,account,snapshot,node_id,status,due_at,context,steps,created_at,updated_at FROM workflow_runs WHERE id=?')
      .run('legacy-run-invalida', webhook.run.id);
    database.prepare('INSERT INTO workflow_events VALUES (?,?)').run(companion, marker);
    database.prepare('INSERT INTO workflow_logs(flow_id,run_id,type,status,message,created_at) VALUES (?,?,?,?,?,?)')
      .run(flow.id, randomUUID(), 'message', 'sent', marker, at(5));
    database.prepare('INSERT INTO workflow_logs(flow_id,run_id,type,status,message,created_at) VALUES (?,?,?,?,?,?)')
      .run(flow.id, randomUUID(), 'message', 'uncertain', marker, at(5));
  });
  edit(peerDirectory, workflowsFile, database => database.exec('DROP TABLE workflow_events; DROP TABLE workflow_logs'));
  await assert.rejects(inventoryLegacyWorkflowEvents(directory, original), { code: 'LEGACY_INVENTORY_MISMATCH' });
  const report = await inventoryLegacyWorkflowEvents(directory, await inventoryLegacyCopy(directory));
  const root = report.workspaces[0], other = report.workspaces.find(item => item.workspaceId === peer);
  assert.equal(receipt(root, directory, runKey).code, 'event_run_association_ambiguous');
  assert.equal(receipt(root, directory, companion).code, 'event_time_invalid');
  assert.equal(receipt(root, directory, webhookKey('confirmed')).code, 'event_webhook_run_ambiguous');
  assert.ok(root.logs.some(row => row.code === 'log_run_unverified' && row.status === 'requires_review'));
  assert.ok(root.logs.some(row => row.code === 'log_run_unverified' && row.status === 'effect_uncertain'));
  assert.equal(other.reservationSource, 'unrecorded');
  assert.equal(other.logSource, 'unrecorded');
  assert.deepEqual(other.reservations, []);
  assert.deepEqual(other.logs, []);
});

test('requires valid opening chronology and counts colliding times with noncanonical encoding', async t => {
  const { directory, peerDirectory, peer, flow, webhook, runKey } = await fixture(t);
  const competing = `run:${flow.id}:${webhook.run.leadId}:demo:${eventId('competing')}`;
  const opening = edit(directory, workflowsFile, database => {
    database.prepare('INSERT INTO workflow_events VALUES (?,?)').run(competing, '2026-11-29T02:00:00.000-03:00');
    database.prepare('UPDATE workflow_runs SET updated_at=? WHERE id=?').run('2026-11-29T05:00:02.000Z', webhook.run.id);
    database.prepare("UPDATE workflow_logs SET created_at=? WHERE run_id=? AND status='sent'")
      .run('2026-11-29T05:00:00.500Z', webhook.run.id);
    database.prepare("UPDATE workflow_logs SET created_at=? WHERE run_id=? AND status='started'")
      .run('2026-11-29T05:00:01.000Z', webhook.run.id);
    return database.prepare("SELECT * FROM workflow_logs WHERE run_id=? AND status='started'").get(webhook.run.id);
  });
  edit(peerDirectory, workflowsFile, database =>
    database.prepare('INSERT INTO workflow_logs VALUES (?,?,?,?,?,?,?,?)')
      .run(opening.id, opening.flow_id, opening.run_id, opening.node_id, opening.type, opening.status, opening.message, at(6)));
  const report = await inventoryLegacyWorkflowEvents(directory, await inventoryLegacyCopy(directory));
  const root = report.workspaces[0], other = report.workspaces.find(item => item.workspaceId === peer);
  assert.equal(receipt(root, directory, runKey).code, 'event_run_association_ambiguous');
  assert.equal(receipt(root, directory, competing).code, 'event_time_invalid');
  assert.ok(root.logs.some(row => row.code === 'log_time_precedes_start'));
  assert.equal(receipt(other, peerDirectory, runKey).code, 'event_run_start_unverified');
});

test('retains an unknown reservation period and distinguishes a send after completion from a send after cancellation', async t => {
  const { directory, flow, webhook, ids, runKey } = await fixture(t);
  const unreadable = `run:${flow.id}:${webhook.run.leadId}:demo:${eventId('period-unknown')}`;
  edit(directory, workflowsFile, database => {
    database.prepare('INSERT INTO workflow_events VALUES (?,?)').run(unreadable, marker);
    database.prepare("UPDATE workflow_logs SET created_at=? WHERE run_id=? AND status='sent'").run(at(6), webhook.run.id);
    database.prepare(`INSERT INTO workflow_logs(flow_id,run_id,node_id,type,status,message,created_at)
      SELECT flow_id,id,node_id,'message','sent',?,? FROM workflow_runs WHERE id=?`).run(marker, at(6), ids.cancelledDuringSend);
  });
  const report = (await inventoryLegacyWorkflowEvents(directory, await inventoryLegacyCopy(directory))).workspaces[0];
  assert.equal(receipt(report, directory, runKey).code, 'event_run_association_ambiguous');
  assert.equal(receipt(report, directory, unreadable).code, 'event_time_invalid');
  assert.ok(report.logs.some(log => log.code === 'log_send_time_follows_completion'));
  assert.equal(report.logs.at(-1).status, 'effect_reported');
});
