import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAuth } from '../auth.js';
import { openCrm } from '../crm.js';
import { inventoryLegacyCopy } from '../storage/legacy-inventory.js';
import { inventoryLegacyWorkflows } from '../storage/legacy-workflows.js';
import { createWorkflowEngine } from '../workflow.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { temporaryDirectory } from './private-storage-fixture.js';

const marker = 'MIG59_AUTOMACAO_PRIVADA';
const mailbox = '5511987654301@s.whatsapp.net';
const workflowsFile = 'workflows.sqlite';
const channelsFile = 'channels.sqlite';
const inboxFile = 'inbox.sqlite';

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-mig59-');
  const ownerEmail = 'owner-mig59@example.test';
  const auth = createAuth({ directory, ownerEmail });
  let peer, peerDirectory, unprovisioned, absent, absentDirectory;
  try {
    const client = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const session = auth.setup({ email: ownerEmail, token, password: 'Senha sintética usada apenas na massa MIG59' }, client);
    const request = { ...client, headers: { cookie: session.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
    peer = auth.createWorkspace({ name: marker + '-peer' }, request).workspace.id;
    peerDirectory = auth.workspaceDirectory(peer);
    absent = auth.createWorkspace({ name: marker + '-absent' }, request).workspace.id;
    absentDirectory = auth.workspaceDirectory(absent);
    unprovisioned = auth.createWorkspace({ name: marker + '-unprovisioned' }, request).workspace.id;
  } finally { auth.close(); }
  mkdirSync(peerDirectory, { recursive: true });
  mkdirSync(absentDirectory, { recursive: true });
  openCrm(join(absentDirectory, inboxFile)).close();
  const crm = openCrm(join(directory, inboxFile));
  const calls = [];
  const ids = {}, leads = {};
  const labels = ['closed', 'timer', 'menu', 'uncertain', 'changed', 'channel', 'ai', 'terminalTimer', 'optout', 'interrupted',
    'scopedRecipient', 'foreignRecipient', 'cancelledWhileWaiting'];
  let openSend, finishSend;
  const sendStarted = new Promise(resolve => { openSend = resolve; });
  const sendAllowed = new Promise(resolve => { finishSend = resolve; });
  const frozen = join(directory, 'workflow-test-frozen.sqlite');
  const engine = createWorkflowEngine({ directory, now: () => Date.parse(at(3)), getLead: id => crm.get(id), account: () => mailbox,
    async send(lead, message) {
      calls.push(message.body);
      if (lead.id === leads.uncertain) throw new Error(marker);
      if (lead.id === leads.cancelledDuringSend) { openSend(); await sendAllowed; }
    },
    async aiReply() { return { reply: marker }; } });
  let privateToken;
  try {
    for (const [index, label] of labels.entries()) {
      const phone = { channel: '5511987654399@s.whatsapp.net', scopedRecipient: '2512345@lid', foreignRecipient: '2567890@lid' }[label];
      const channel = phone ? 'whatsapp' : 'demo';
      const captureChannel = { scopedRecipient: 'primary', foreignRecipient: randomUUID() }[label];
      leads[label] = crm.captureLead({ channel, address: phone ?? `${marker}-${label}`, channelId: captureChannel,
        name: marker, createdAt: at(1) }).id;
      const delay = [{ id: marker + '-wait', type: 'delay', seconds: 30, next: 'end' }, { id: 'end', type: 'stop' }];
      const timerEnd = [{ id: marker + '-wait', type: 'delay', seconds: 20 }];
      const menu = [{ id: marker + '-menu', type: 'choice', body: marker, options: [{ label: marker, next: 'end' }] },
        { id: 'end', type: 'stop' }];
      const nodes = { closed: [{ id: 'end', type: 'stop' }], menu, terminalTimer: timerEnd,
        cancelledWhileWaiting: [delay[0], { id: 'end', type: 'message', body: marker }],
        uncertain: [{ id: 'message', type: 'message', body: marker }], ai: [{ id: 'chat', type: 'ai', agentId: marker }] }[label] ?? delay;
      const flow = engine.create({ name: marker + '-' + index, enabled: true,
        trigger: { type: 'manual' }, graph: { start: nodes[0].id, nodes } });
      const run = await engine.run(flow.id, leads[label], { incoming: marker, eventId: marker + '-' + index,
        channelId: channel === 'whatsapp' ? 'primary' : 'demo' });
      ids[label] = run.id;
      if (label === 'cancelledWhileWaiting') engine.cancelLead(leads[label]);
      if (label === 'timer') privateToken = engine.webhookInfo(flow.id).token;
      if (label === 'changed') engine.update(flow.id, { graph: { start: delay[0].id,
        nodes: [{ ...delay[0], seconds: 60 }, delay[1]] } });
    }
    leads.cancelledDuringSend = crm.captureLead({ channel: 'demo', address: marker + '-during-send', name: marker, createdAt: at(1) }).id;
    const during = engine.create({ name: marker, enabled: true, trigger: { type: 'manual' },
      graph: { start: 'send', nodes: [{ id: 'send', type: 'message', body: marker }] } });
    const sending = engine.run(during.id, leads.cancelledDuringSend);
    try {
      await Promise.race([sendStarted, sending.then(() => assert.fail('O envio sintético terminou antes do congelamento.'))]);
      ids.cancelledDuringSend = engine.activeRun(leads.cancelledDuringSend, 'demo').id;
      engine.cancelLead(leads.cancelledDuringSend);
      edit(directory, workflowsFile, database => database.prepare('VACUUM INTO ?').run(frozen));
    } finally {
      finishSend();
      await sending;
    }
  } finally { engine.close(); crm.close(); }
  copyFileSync(frozen, join(directory, workflowsFile));
  unlinkSync(frozen);
  edit(directory, channelsFile, database => {
    database.exec('CREATE TABLE whatsapp_channels(id TEXT PRIMARY KEY, account TEXT, archived INTEGER, paused INTEGER, created_at TEXT, updated_at TEXT)');
    database.prepare('INSERT INTO whatsapp_channels VALUES(?,?,0,0,?,?)').run('primary', mailbox, at(0), at(2));
  });
  edit(directory, inboxFile, database => database.prepare('INSERT INTO opt_out VALUES (?)').run(leads.optout));
  edit(directory, workflowsFile, database => {
    database.prepare("UPDATE workflow_runs SET status='processing' WHERE id=?").run(ids.interrupted);
  });
  // The copied local IDs deliberately coincide. The peer has different related evidence.
  for (const file of [inboxFile, workflowsFile, channelsFile]) copyFileSync(join(directory, file), join(peerDirectory, file));
  edit(peerDirectory, inboxFile, database => database.prepare('DELETE FROM leads WHERE id=?').run(leads.timer));
  edit(peerDirectory, channelsFile, database => {
    database.prepare('UPDATE whatsapp_channels SET updated_at=?').run(at(4));
  });
  edit(peerDirectory, workflowsFile, database => {
    database.exec(`ALTER TABLE workflow_logs RENAME TO prior_logs;
      CREATE TABLE workflow_logs(id INTEGER PRIMARY KEY,flow_id TEXT NOT NULL,run_id TEXT,node_id TEXT,type TEXT,
        status TEXT NOT NULL,message TEXT NOT NULL,created_at TEXT NOT NULL);
      INSERT INTO workflow_logs SELECT * FROM prior_logs;
      DROP TABLE prior_logs;`);
    database.prepare(`INSERT INTO workflow_logs(flow_id,status,message,created_at)
      SELECT flow_id,'uncertain',?,? FROM workflow_runs WHERE id=?`).run(marker, at(4), ids.menu);
  });
  return { directory, peerDirectory, peer, absent, unprovisioned, ids, leads, calls, privateToken };
}

function ordinal(directory, id) {
  return edit(directory, workflowsFile, database =>
    database.prepare('SELECT id FROM workflow_runs ORDER BY id COLLATE BINARY').all().findIndex(row => row.id === id) + 1);
}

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
