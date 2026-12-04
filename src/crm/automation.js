import { randomUUID } from 'node:crypto';

// Automação de conversas: boas-vindas, fluxo em grafo, IA, opt-out e fila de fluxos agendados.
export function createAutomation({ readConfig, readSession, updateSchedule, stopSession, db, enqueue, optedOut, setHandoff }) {
  const autoConfig = account => JSON.parse(readConfig.get(account)?.config ?? '{}');
  const keyword = value => value.normalize('NFKC').trim().toLocaleLowerCase('pt-BR');
  function cancelAutomation(id, includeWelcome = true) {
    const session = readSession.get(id);
    if (session?.job_id) updateSchedule.run('cancelled', session.job_id, 'pending');
    stopSession.run(id);
    if (includeWelcome) db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND automation_kind IN ('welcome','ai') AND status='pending'").run(id);
  }

  function enterNode(id, account, graph, target) {
    const node = graph.nodes.find(item => item.id === target);
    if (!node) { stopSession.run(id); return; }
    const now = new Date().toISOString();
    const body = ['numbered', 'list'].includes(node.format)
      ? [node.body, '', ...node.options.map((option, index) => (index + 1) + '. ' + option.label),
        '', 'Responda com o número da opção.'].join('\n')
      : node.body;
    const { lastInsertRowid } = enqueue.run(id, now, body, node.audio_id ?? null, account, 'graph');
    db.prepare(`
      INSERT INTO auto_sessions VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(lead_id) DO UPDATE SET account=excluded.account, graph=excluded.graph,
        node=excluded.node, job_id=excluded.job_id
    `).run(id, account, JSON.stringify({ ...graph, menuJobId: lastInsertRowid }), target, lastInsertRowid);
  }

  function handleAutomation(lead, account, body, first, mediaId, mediaUnavailable, listRowId) {
    if (!account) return;
    const word = keyword(body);
    if (!listRowId && ['sair', 'pare', 'cancelar inscrição', 'descadastrar', 'stop'].includes(word)) {
      db.prepare('INSERT OR IGNORE INTO opt_out VALUES (?)').run(lead.id);
      cancelAutomation(lead.id);
      db.prepare("UPDATE scheduled_messages SET status='cancelled' WHERE lead_id=? AND campaign_id IS NOT NULL AND status IN ('pending','waiting')").run(lead.id);
      return;
    }
    if (lead.handoff || optedOut.get(lead.id)) return;
    const config = autoConfig(account);
    const session = readSession.get(lead.id);
    if (session) {
      if (session.account !== account || session.job_id) return;
      const graph = JSON.parse(session.graph);
      const node = graph.nodes.find(item => item.id === session.node);
      const menu = node && ['numbered', 'list'].includes(node.format);
      const branch = listRowId && menu
        ? node.options.find((_, index) => listRowId === 'inbox:' + graph.menuJobId + ':' + (index + 1))
        : node?.options.find((item, index) => item.word === word || (menu && word === String(index + 1)))
          ?? node?.options.find(item => item.word === '*');
      if (branch) enterNode(lead.id, account, graph, branch.next);
      return;
    }
    if (first && config.welcomeEnabled && config.welcome) enqueue.run(lead.id, new Date().toISOString(), config.welcome, null, account, 'welcome');
    const graph = config.graph;
    if (config.graphEnabled && graph && ((graph.trigger === 'first' && first)
        || (graph.trigger === 'keyword' && graph.keyword === word))) {
      enterNode(lead.id, account, graph, graph.start);
      return;
    }
    if (config.ai?.enabled && !(first && config.welcomeEnabled && config.welcome)) {
      if (mediaUnavailable) { setHandoff.run(1, lead.id); cancelAutomation(lead.id); return; }
      enqueue.run(lead.id, new Date().toISOString(), body, mediaId ?? null, account, 'ai');
    }
  }

  function enqueueFlow(leadId, account, steps, now, { campaignId = null, channelId = null, userId = null } = {}) {
    const runId = randomUUID();
    const add = db.prepare(`
      INSERT INTO scheduled_messages (lead_id, due_at, body, audio_id, account, status, run_id, step_no, delay_seconds, campaign_id, channel_id, sender_user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    steps.forEach((step, index) => add.run(leadId, now, step.body, step.audio_id ?? null, account,
      index ? 'waiting' : 'pending', runId, index + 1, step.delay ?? 0, campaignId, channelId, userId));
    return runId;
  }

  return { autoConfig, cancelAutomation, enterNode, handleAutomation, enqueueFlow };
}
