// Carregamento sob demanda das telas grandes. Cada módulo continua publicando suas funções em `window`
// (openDashboard, openEmailCenter…); aqui ficam apenas as portas de entrada, que baixam o módulo na primeira
// chamada e repassam a chamada à função real. O retorno OAuth também carrega a tela de conexões.
const modules = {
  '/dashboard.js': ['openDashboard'],
  '/email.js': ['openEmailCenter', 'crmComposeEmail'],
  '/agents.js': ['openAgentStudio', 'openAiConnections'],
  '/workflows.js': ['openWorkflowStudio'],
  '/ads-conversions.js': ['openAdsConversionsCenter'],
  '/integration-connect.js': ['openIntegrationConnectCenter'],
};
// Folha de estilos de cada tela, baixada junto com o módulo. Entra antes de brand-system.css, que continua sendo a
// última da cascata, como no pacote original.
const sheets = {
  '/dashboard.js': '/dashboard.css', '/email.js': '/email.css', '/agents.js': '/agents.css',
  '/workflows.js': '/workflows.css', '/ads-conversions.js': '/ads-conversions.css',
  '/integration-connect.js': '/integration-connect.css',
};
// Itens do menu que antecipam o download ao receber o ponteiro ou o foco.
const warmUp = {
  'nav-dashboard': '/dashboard.js', 'nav-email': '/email.js', 'nav-ai': '/agents.js',
  'nav-ads-conversions': '/ads-conversions.js', 'nav-integrations': '/integration-connect.js',
  'open-automation': '/workflows.js', 'explore-automation': '/workflows.js',
};
const requests = new Map();
const loaded = new Set();
let navigationVersion = 0;
document.addEventListener('click', event => {
  if (event.target.closest?.('#sidebar button:not(#nav-close)')) navigationVersion++;
}, true);
document.addEventListener('crm:exit-studios', () => { navigationVersion++; });

function loadSheet(href) {
  return new Promise(resolve => {
    if (document.querySelector(`link[rel=stylesheet][href="${href}"]`)) return resolve();
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    // Sem folha a tela ainda funciona, só sem acabamento: nunca bloqueia a abertura.
    link.onload = link.onerror = () => resolve();
    const brand = document.getElementById('brand-css');
    if (brand) brand.before(link);
    else document.head.append(link);
  });
}

function load(url) {
  if (!requests.has(url)) {
    const parts = [import(url)];
    if (sheets[url]) parts.push(loadSheet(sheets[url]));
    requests.set(url, Promise.all(parts).then(([module]) => { loaded.add(url); return module; }, error => { requests.delete(url); throw error; }));
  }
  return requests.get(url);
}

for (const [url, names] of Object.entries(modules)) {
  for (const name of names) {
    // A primeira entrada de cada módulo abre a tela; as demais executam ações do próprio módulo.
    const opensWorkspace = name === names[0];
    const door = (...args) => {
      const version = navigationVersion;
      return load(url).then(() => {
        if (opensWorkspace && version !== navigationVersion) return;
        if (window[name] !== door) return window[name](...args);
      });
    };
    window[name] = door;
  }
}
// Abrir um lead diretamente também é uma entrada para seu histórico de conversões.
let leadOpenVersion = 0;
document.addEventListener('crm:lead-open', async event => {
  const version = ++leadOpenVersion;
  const { lead, container } = event.detail || {};
  if (!lead?.id) return;
  await window.crmAccessReady;
  if (version !== leadOpenVersion || !window.crmAccess?.canAny('ads.view','ads.manage')) return;
  try {
    const conversions = await load('/ads-conversions.js');
    if (version === leadOpenVersion) conversions.showLeadConversions(lead, container);
  } catch { /* A próxima atualização da conversa pode tentar carregar o painel novamente. */ }
});
for (const event of ['crm:lead-closed','crm:permissions-invalidated','crm:audience-changing']) {
  document.addEventListener(event, () => { leadOpenVersion++; });
}
if (new URLSearchParams(location.search).get('integration_oauth')) {
  void load('/integration-connect.js').catch(() => {});
}
// O módulo de agentes também atende a este evento; antes de carregar, a porta abre o estúdio depois do download.
window.addEventListener('crm:open-agents', () => {
  if (!loaded.has('/agents.js')) void load('/agents.js').then(() => window.openAgentStudio?.());
});
for (const [id, url] of Object.entries(warmUp)) {
  const item = document.getElementById(id);
  for (const type of ['pointerenter', 'focus']) item?.addEventListener(type, () => { void load(url).catch(() => {}); }, { once: true });
}
