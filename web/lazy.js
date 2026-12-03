// Carregamento sob demanda das telas grandes. Cada módulo continua publicando suas funções em `window`
// (openDashboard, openEmailCenter…); aqui ficam apenas as portas de entrada, que baixam o módulo na primeira
// chamada e repassam a chamada à função real. Nada roda na carga além de registrar as portas.
const modules = {
  '/dashboard.js': ['openDashboard'],
  '/email.js': ['openEmailCenter', 'crmComposeEmail'],
  '/agents.js': ['openAgentStudio', 'openAiConnections'],
  '/workflows.js': ['openWorkflowStudio'],
  '/ads-conversions.js': ['openAdsConversionsCenter'],
  '/integration-connect.js': ['openIntegrationConnectCenter'],
};
// Itens do menu que antecipam o download ao receber o ponteiro ou o foco.
const warmUp = {
  'nav-dashboard': '/dashboard.js', 'nav-email': '/email.js', 'nav-ai': '/agents.js',
  'nav-ads-conversions': '/ads-conversions.js', 'nav-integrations': '/integration-connect.js',
  'open-automation': '/workflows.js', 'explore-automation': '/workflows.js',
};
const requests = new Map();
const loaded = new Set();

function load(url) {
  if (!requests.has(url)) {
    requests.set(url, import(url).then(() => { loaded.add(url); }, error => { requests.delete(url); throw error; }));
  }
  return requests.get(url);
}

for (const [url, names] of Object.entries(modules)) {
  for (const name of names) {
    const door = (...args) => load(url).then(() => (window[name] === door ? undefined : window[name](...args)));
    window[name] = door;
  }
}
// O módulo de agentes também atende a este evento; antes de carregar, a porta abre o estúdio depois do download.
window.addEventListener('crm:open-agents', () => {
  if (!loaded.has('/agents.js')) void load('/agents.js').then(() => window.openAgentStudio?.());
});
for (const [id, url] of Object.entries(warmUp)) {
  const item = document.getElementById(id);
  for (const type of ['pointerenter', 'focus']) item?.addEventListener(type, () => { void load(url).catch(() => {}); }, { once: true });
}
