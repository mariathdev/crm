import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createWorkflowEngine } from '../../src/workflow/index.js';
import { at, edit } from './legacy-calendar-fixture.js';
import { temporaryDirectory } from './private-storage-fixture.js';

const marker = 'MIG59_AUTOMACAO_PRIVADA';
const mailbox = '5511987654301@s.whatsapp.net';
const workflowsFile = 'workflows.sqlite';
const channelsFile = 'channels.sqlite';
const inboxFile = 'inbox.sqlite';

async function fixture(t, { preservePeerLead = false } = {}) {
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
  if (!preservePeerLead) edit(peerDirectory, inboxFile, database => database.prepare('DELETE FROM leads WHERE id=?').run(leads.timer));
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

export { fixture as legacyWorkflowFixture, ordinal as workflowRunOrdinal, marker, mailbox, workflowsFile, channelsFile, inboxFile };
