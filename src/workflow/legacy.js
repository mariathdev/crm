import { randomUUID } from 'node:crypto';

// Migração dos fluxos do formato antigo (boas-vindas e grafo único) para o motor atual.
export function createLegacyMigration({ store }) {
  const { db, get, create } = store;
  function migrateLegacy(config, key = 'default') {
    if (!config?.graph?.nodes?.length && !(config?.welcomeEnabled && config?.welcome)) return null;
    const migrationKey = 'legacy:' + key;
    const existing = db.prepare('SELECT value FROM workflow_meta WHERE key=?').get(migrationKey);
    if (existing) { const ids = JSON.parse(existing.value); return ids.map(id => get(id)).filter(Boolean); }
    const graph = config.graph;
    const nodes = (graph?.nodes || []).map(raw => ({ id: raw.id, type: raw.options?.length ? 'choice' : raw.quickId || raw.audio_id ? 'media' : 'message', title: raw.title, body: raw.body, quickId: raw.quickId, audioId: raw.audio_id, x: raw.x, y: raw.y, next: raw.next, options: (raw.options || []).map((branch, index) => ({ id: `${raw.id}-${index}`, label: branch.label || branch.word, value: branch.word || branch.label, next: branch.next })) }));
    const created = [];
    const boundAccount = key === 'default' ? '' : key;
    const welcome = config.welcomeEnabled && config.welcome;
    if (nodes.length) {
      let start = graph.start;
      if (welcome && config.graphEnabled && graph.trigger === 'first') {
        const welcomeId = randomUUID();
        nodes.unshift({ id: welcomeId, type: 'message', title: 'Boas-vindas da versão anterior', body: config.welcome, next: start, x: 20, y: 20 }); start = welcomeId;
      }
      const data = { name: 'Fluxo da versão anterior', account: boundAccount, enabled: config.graphEnabled === true, trigger: { type: graph.trigger === 'keyword' ? 'keyword' : 'first', keyword: graph.keyword || '' }, graph: { start, nodes } };
      try { created.push(create(data)); }
      catch { created.push(create({ ...data, enabled: false })); }
    }
    if (welcome && (!nodes.length || !config.graphEnabled || graph.trigger !== 'first')) {
      const id = randomUUID();
      created.push(create({ name: 'Boas-vindas da versão anterior', account: boundAccount, enabled: true, trigger: { type: 'first' }, graph: { start: id, nodes: [{ id, type: 'message', title: 'Dar boas-vindas', body: config.welcome, x: 220, y: 80 }] } }));
    }
    db.prepare('INSERT INTO workflow_meta VALUES(?,?)').run(migrationKey, JSON.stringify(created.map(flow => flow.id))); return created;
  }
  return { migrateLegacy };
}
