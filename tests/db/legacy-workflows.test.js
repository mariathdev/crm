import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { inventoryLegacyWorkflows } from '../../src/db/legacy/workflows.js';
import { at, edit } from '../fixtures/legacy-calendar-fixture.js';
import { legacyWorkflowFixture as fixture, workflowRunOrdinal as ordinal, marker, mailbox, workflowsFile, channelsFile, inboxFile } from '../fixtures/legacy-workflow-fixture.js';

test('reads real timers and menu checkpoints offline and retains divergent scope and uncertain effects', async t => {
  const { directory, peerDirectory, peer, absent, unprovisioned, ids, calls, privateToken } = await fixture(t);
  const seedCalls = calls.length;
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('O inventário chamou um provedor.'));
  const manifest = await inventoryLegacyCopy(directory);
  const report = await inventoryLegacyWorkflows(directory, manifest);
  const workspaces = new Map(report.workspaces.map(space => [space.workspaceId, space]));
  const root = workspaces.get('default'), other = workspaces.get(peer);
  const pick = (space, path, label) => space.runs.find(row => row.ordinal === ordinal(path, ids[label]));
  for (const label of ['timer', 'menu', 'terminalTimer', 'channel', 'scopedRecipient']) {
    assert.equal(pick(root, directory, label).disposition, 'wait_corroborated', JSON.stringify(pick(root, directory, label)));
  }
  assert.equal(pick(root, directory, 'closed').disposition, 'closed');
  assert.equal(pick(root, directory, 'cancelledWhileWaiting').disposition, 'closed');
  assert.equal(pick(root, directory, 'cancelledDuringSend').state, 'cancelled');
  assert.equal(pick(root, directory, 'cancelledDuringSend').disposition, 'effect_uncertain');
  assert.ok(pick(root, directory, 'cancelledDuringSend').codes.includes('run_cancelled_effect_unconfirmed'));
  assert.equal(pick(root, directory, 'uncertain').disposition, 'effect_uncertain');
  assert.equal(pick(root, directory, 'interrupted').disposition, 'effect_uncertain');
  assert.ok(pick(root, directory, 'changed').codes.includes('run_definition_changed'));
  assert.ok(pick(root, directory, 'ai').codes.includes('run_ai_wait_requires_review'));
  assert.ok(pick(root, directory, 'optout').codes.includes('run_lead_opted_out'));
  assert.ok(pick(root, directory, 'foreignRecipient').codes.includes('run_recipient_route_missing'));
  assert.ok(pick(other, peerDirectory, 'timer').codes.includes('run_lead_missing'));
  assert.ok(pick(other, peerDirectory, 'channel').codes.includes('run_channel_updated_after_start'));
  const otherMenu = pick(other, peerDirectory, 'menu');
  assert.ok(otherMenu.codes.includes('run_workflow_unbound_effect_requires_review'));
  assert.ok(other.workflows.find(row => row.ordinal === otherMenu.workflowOrdinal).codes.includes('workflow_unbound_effect_requires_review'));
  assert.equal(workspaces.get(absent).status, 'absent');
  assert.equal(workspaces.get(unprovisioned).status, 'unprovisioned');
  assert.deepEqual(root.totals, { workflows: 14, runs: 14, closed: 2, effect_uncertain: 3, requires_review: 4, wait_corroborated: 5 });
  assert.ok(report.workersPaused && report.effectsPaused);
  for (const value of [marker, mailbox, privateToken, ...Object.values(ids)]) assert.ok(!JSON.stringify(report).includes(value));
  assert.deepEqual(await inventoryLegacyWorkflows(directory, manifest), report);
  assert.deepEqual(await inventoryLegacyCopy(directory), manifest);
  assert.equal(calls.length, seedCalls);
  assert.equal(network.mock.callCount(), 0);
});

test('rejects changed bytes, competing channels and incompatible wait evidence', async t => {
  const { directory, peerDirectory, ids, leads } = await fixture(t);
  const prior = await inventoryLegacyCopy(directory);
  edit(directory, channelsFile, database => database.prepare('INSERT INTO whatsapp_channels VALUES(?,?,0,0,?,?)')
    .run(randomUUID(), mailbox, at(0), at(2)));
  await assert.rejects(inventoryLegacyWorkflows(directory, prior), { code: 'LEGACY_INVENTORY_MISMATCH' });
  edit(directory, inboxFile, database => {
    database.prepare("INSERT INTO lead_events(lead_id,type,created_at,details) VALUES(?,'created',?,'{}')").run(leads.timer, at(1));
  });
  edit(directory, workflowsFile, database => {
    database.prepare("UPDATE workflow_logs SET node_id='other' WHERE run_id=? AND status='sent'").run(ids.menu);
    database.prepare("DELETE FROM workflow_logs WHERE run_id=? AND status='started'").run(ids.scopedRecipient);
    database.prepare('UPDATE workflow_runs SET due_at=? WHERE id=?').run('2026-11-29T03:00:01.000Z', ids.terminalTimer);
    database.prepare('UPDATE workflow_runs SET steps=2 WHERE id=?').run(ids.foreignRecipient);
  });
  const fresh = await inventoryLegacyCopy(directory);
  const [root] = (await inventoryLegacyWorkflows(directory, fresh)).workspaces;
  const find = label => root.runs.find(row => row.ordinal === ordinal(directory, ids[label]));
  for (const [label, code] of [['channel', 'run_channel_ambiguous'], ['timer', 'run_lead_creation_ambiguous'],
    ['menu', 'run_wait_evidence_incompatible'], ['terminalTimer', 'run_wait_evidence_incompatible'],
    ['scopedRecipient', 'run_start_evidence_unverified'], ['foreignRecipient', 'run_wait_history_incomplete']]) {
    assert.equal(find(label).disposition, 'requires_review');
    assert.ok(find(label).codes.includes(code));
  }
  copyFileSync(join(peerDirectory, workflowsFile), join(directory, workflowsFile));
  await assert.rejects(inventoryLegacyWorkflows(directory, fresh), { code: 'LEGACY_INVENTORY_MISMATCH' });
});

test('holds older definitions without run or log tables for review', async t => {
  const { directory, peerDirectory, peer, ids } = await fixture(t);
  edit(directory, workflowsFile, database => database.exec('DROP TABLE workflow_runs; DROP TABLE workflow_logs'));
  edit(peerDirectory, workflowsFile, database => database.exec('DROP TABLE workflow_logs'));
  const report = await inventoryLegacyWorkflows(directory, await inventoryLegacyCopy(directory));
  const [root] = report.workspaces;
  assert.equal(root.runSource, 'unrecorded');
  assert.equal(root.workflows.length, 14);
  assert.deepEqual(root.runs, []);
  const other = report.workspaces.find(space => space.workspaceId === peer);
  const menu = other.runs.find(row => row.ordinal === ordinal(peerDirectory, ids.menu));
  assert.equal(menu.disposition, 'requires_review');
  assert.ok(menu.codes.includes('run_wait_evidence_missing'));
});
