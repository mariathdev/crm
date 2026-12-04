import { icon } from './icons.js';
const get = id => document.getElementById(id);
const auto = get('automation-dialog');
const campaign = get('campaign-dialog');
let nodes = [];
let startId = '';
let activeId;
let templates = [];
let providers = [];
let pendingLink;
let contacts = [];
let selected = new Set();
let results = [];
let campaignTimer;
let campaignDataTimer;
let campaignEpoch = 0;
let campaignDetailEpoch = 0;
let campaignAttempt;
let campaignDraftMode = false;
let campaignStep = 0;
let campaignSaving = false;
let campaignHistorySignature;
const activationAttempts = new Map();
const campaignStatusLabels = {
  draft: 'Rascunho', active: 'Em andamento', finished: 'Concluída', cancelled: 'Cancelada',
  paused: 'Pausada após restauro', uncertain: 'Envio sem confirmação', expired: 'Janela encerrada', archived: 'Arquivada'
};
let configurationLoaded = false;
let sessionDraft;
const trainingFields = [
  ['ai-identity', 'Identidade e tom', 'Você é a assistente comercial da nossa empresa. Seja próxima, objetiva e acolhedora.'],
  ['ai-knowledge', 'Produtos e serviços', 'O que sua empresa oferece? Descreva produtos, serviços, preços e diferenciais.'],
  ['ai-rules', 'Regras do atendimento', 'Informe horários, condições de pagamento, prazos e o que a IA não deve prometer.'],
  ['ai-transfer', 'Transferência para pessoa', 'Ex.: quando o cliente pedir, houver uma reclamação ou a informação não estiver disponível.']
];
const trainingPrefix = 'Treinamento Follow Leadz (v1)\n';
buildAutomationUI();

function studioIcon(name, className = '') {
  const names = { arrow: 'arrowUp', message: 'messages', sparkle: 'sparkles', trigger: 'bolt', settings: 'workflow', file: 'bookmark' };
  const result = el('span', undefined, className);
  result.setAttribute('aria-hidden', 'true');
  result.append(icon(names[name] || 'sparkles'));
  return result;
}

function buildAutomationUI() {
  auto.classList.add('automation-studio');
  const heading = auto.querySelector('.dialog-title');
  const title = get('auto-title');
  const headingText = el('div');
  headingText.append(el('p', 'FOLLOW LEADZ · AUTOMATION STUDIO', 'studio-eyebrow'), title,
    el('p', 'Crie jornadas que aproximam. Automatize sem perder o toque humano.', 'studio-description'));
  heading.prepend(headingText);
  const tabs = auto.querySelector('.auto-tabs');
  for (const [id, icon, label] of [['graph-section', 'arrow', 'Construtor de fluxos'], ['welcome-section', 'message', 'Boas-vindas'], ['ai-section', 'sparkle', 'Agente de IA']]) {
    const tab = tabs.querySelector(`[data-auto-tab="${id}"]`);
    tab.replaceChildren(studioIcon(icon, 'studio-tab-icon'), el('span', label));
  }
  const footer = el('div', undefined, 'studio-footer');
  const state = el('span', 'Carregando configurações…', 'studio-save-state');
  state.id = 'auto-save-state';
  const submit = get('auto-form').querySelector('[type=submit]');
  submit.textContent = 'Salvar alterações';
  footer.append(state, submit);
  get('auto-form').append(footer);
  const accountNotice = el('div', undefined, 'studio-account-notice');
  accountNotice.id = 'auto-account-notice';
  accountNotice.hidden = true;
  tabs.after(accountNotice);
  get('auto-form').addEventListener('input', () => { state.textContent = 'Alterações ainda não salvas'; state.dataset.dirty = 'true'; });

  const graph = get('graph-section');
  graph.querySelector('legend').textContent = 'Sua jornada, do primeiro oi à próxima oportunidade';
  const enabled = get('graph-enabled').closest('label');
  enabled.classList.add('studio-toggle');
  const controls = get('graph-trigger').closest('.actions');
  controls.classList.add('graph-settings');
  controls.prepend(enabled);
  const triggerLabel = get('graph-trigger').closest('label');
  triggerLabel.prepend(el('small', '01 · QUANDO COMEÇA', 'field-step'));
  get('graph-start').closest('label').prepend(el('small', '02 · PRIMEIRA AÇÃO', 'field-step'));
  get('graph-add').textContent = '+ Novo bloco';
  get('graph-add').classList.add('primary');
  get('graph-test').textContent = '▷ Testar jornada';
  const help = el('div', undefined, 'graph-toolbox');
  const info = el('div');
  info.append(el('strong', 'Comece com uma boa conversa'), el('span', 'Adicione um modelo pronto e personalize cada etapa.'));
  help.append(info, button('＋ Boas-vindas', () => addFlowTemplate('welcome')),
    button('＋ Qualificar lead', () => addFlowTemplate('qualify')),
    button('Organizar blocos', arrangeNodes));
  controls.after(help);
  const welcome = get('welcome-section');
  const welcomeIntro = el('div', undefined, 'welcome-intro');
  welcomeIntro.append(studioIcon('message', 'studio-feature-icon'), el('h3', 'Um primeiro contato que faz diferença.'),
    el('p', 'Receba cada novo contato com uma mensagem clara e acolhedora. A resposta será enviada na primeira conversa.'));
  welcome.prepend(welcomeIntro);
  get('welcome-text').placeholder = 'Olá! Que bom ter você por aqui 💙 Como podemos ajudar hoje?';
  get('welcome-text').rows = 6;

  const ai = get('ai-section');
  const aiEnabled = get('ai-enabled').closest('label');
  aiEnabled.classList.add('studio-toggle');
  const provider = get('ai-provider').closest('label');
  const model = get('ai-model').closest('label');
  const status = get('ai-provider-status');
  const instructions = get('ai-instructions').closest('label');
  instructions.firstChild.textContent = 'Instruções adicionais';
  get('ai-instructions').placeholder = 'Inclua orientações específicas ou mantenha aqui o treinamento que você já utiliza.';
  const attachments = get('ai-attachments');
  const aiHeader = el('div', undefined, 'ai-intro');
  aiHeader.append(studioIcon('sparkle', 'studio-feature-icon'), el('div'));
  aiHeader.lastChild.append(el('p', 'SEU TIME, COM SUPERPODERES', 'studio-eyebrow'), el('h3', 'Um agente com o jeito da sua marca.'),
    el('p', 'Conecte um provedor, ensine sobre seu negócio e defina os limites do atendimento.'));
  const layout = el('div', undefined, 'ai-studio-layout');
  const content = el('div', undefined, 'ai-training');
  const sidebar = el('aside', undefined, 'ai-connection-card');
  sidebar.append(el('span', 'CONEXÃO DO AGENTE', 'studio-eyebrow'), el('h3', 'Inteligência conectada'), provider, model, status);
  const setup = el('details', undefined, 'ai-connect-help');
  setup.append(el('summary', 'Como conectar meu provedor?'), el('p', 'A credencial é configurada no servidor pelo responsável técnico. Depois de configurá-la, reinicie o Inbox e abra esta tela novamente.'), el('p', 'OpenAI: OPENAI_API_KEY\nAnthropic: ANTHROPIC_API_KEY\nGoogle: GEMINI_API_KEY'));
  sidebar.append(setup);
  const readiness = el('div', undefined, 'ai-readiness');
  readiness.id = 'ai-readiness';
  sidebar.append(readiness);
  const steps = el('div', undefined, 'ai-training-tabs');
  steps.setAttribute('aria-label', 'Etapas do treinamento');
  const panelNames = [['identity', '01', 'Identidade'], ['knowledge', '02', 'Conhecimento'], ['limits', '03', 'Limites'], ['files', '04', 'Anexos']];
  const panels = new Map();
  for (const [id, number, name] of panelNames) {
    const panel = el('section', undefined, 'ai-training-panel');
    panel.id = 'ai-panel-' + id;
    panel.hidden = id !== 'identity';
    panel.setAttribute('aria-label', name);
    panels.set(id, panel);
    const step = button('', () => {
      for (const item of steps.children) item.setAttribute('aria-pressed', String(item === step));
      for (const [key, item] of panels) item.hidden = key !== id;
    });
    step.setAttribute('aria-pressed', String(id === 'identity'));
    step.append(el('span', number), el('strong', name));
    steps.append(step);
  }
  const copy = {
    identity: ['Dê personalidade ao seu agente', 'Defina quem ele representa e como deve conversar com seus clientes.'],
    knowledge: ['Transforme informação em boas respostas', 'Conte o que o agente precisa saber. Quanto mais claro o contexto, melhor o atendimento.'],
    limits: ['Você define até onde a IA vai', 'Oriente o atendimento e deixe claro quando uma pessoa deve assumir.'],
    files: ['Os materiais certos, na hora certa', 'Autorize apenas os arquivos que o agente pode compartilhar nas conversas.']
  };
  for (const [key, panel] of panels) panel.append(el('h3', copy[key][0]), el('p', copy[key][1], 'ai-panel-description'));
  for (const [id, label, placeholder] of trainingFields) {
    const textarea = el('textarea');
    textarea.id = id;
    textarea.rows = id === 'ai-knowledge' ? 8 : 5;
    textarea.maxLength = 4000;
    textarea.placeholder = placeholder;
    textarea.addEventListener('input', updateTrainingSummary);
    panels.get(id === 'ai-identity' ? 'identity' : id === 'ai-knowledge' ? 'knowledge' : 'limits').append(field(label, textarea));
  }
  panels.get('knowledge').append(instructions);
  panels.get('files').append(attachments, el('p', 'Adicione fotos, vídeos e documentos em Mensagens salvas para disponibilizá-los aqui. Áudios não são enviados pelo agente.', 'ai-panel-description'));
  const promptDetails = el('details', undefined, 'ai-prompt-review');
  promptDetails.append(el('summary', 'Revisar instruções que serão salvas'));
  const promptPreview = el('pre');
  promptPreview.id = 'ai-prompt-preview';
  promptDetails.append(promptPreview);
  const budget = el('p', undefined, 'ai-training-budget');
  budget.id = 'ai-training-budget';
  content.append(steps, ...panels.values(), promptDetails, budget);
  layout.append(content, sidebar);
  const privacy = el('p', 'Com o agente ativo, mensagens, contexto recente e anexos compatíveis são enviados ao provedor selecionado. O atendimento humano e os fluxos mantêm prioridade.', 'ai-privacy-note');
  ai.replaceChildren(aiHeader, aiEnabled, layout, privacy);
  get('ai-instructions').addEventListener('input', updateTrainingSummary);
}

function compiledInstructions() {
  const extra = get('ai-instructions').value;
  if (!trainingFields.some(([id]) => get(id).value.trim())) return extra;
  return trainingPrefix + JSON.stringify(Object.fromEntries([
    ...trainingFields.map(([id, label]) => [label, get(id).value.trim()]),
    ['Instruções adicionais', extra]
  ]), null, 2);
}

function hydrateTraining(value = '') {
  let restored;
  if (value.startsWith(trainingPrefix)) {
    try { restored = JSON.parse(value.slice(trainingPrefix.length)); } catch { /* Preserve the original instructions. */ }
  }
  for (const [id, label] of trainingFields) get(id).value = typeof restored?.[label] === 'string' ? restored[label] : '';
  get('ai-instructions').value = restored && typeof restored['Instruções adicionais'] === 'string' ? restored['Instruções adicionais'] : value;
  updateTrainingSummary();
}

function updateTrainingSummary() {
  const instructions = compiledInstructions();
  get('ai-prompt-preview').textContent = instructions || 'Seu treinamento aparecerá aqui conforme você preencher as etapas.';
  const budget = get('ai-training-budget');
  budget.textContent = `${instructions.length.toLocaleString('pt-BR')} de 4.000 caracteres disponíveis para o treinamento`;
  budget.dataset.error = String(instructions.length > 4000);
  const checks = [
    ['Provedor configurado', Boolean(providers.find(item => item.id === get('ai-provider').value)?.configured)],
    ['Identidade definida', Boolean(get('ai-identity').value.trim() || get('ai-instructions').value.trim())],
    ['Conhecimento adicionado', Boolean(get('ai-knowledge').value.trim() || get('ai-instructions').value.trim())],
    ['Limites definidos', Boolean(get('ai-rules').value.trim() && get('ai-transfer').value.trim())]
  ];
  const readiness = get('ai-readiness');
  readiness.replaceChildren(el('strong', 'Preparação do agente'), el('span', `${checks.filter(([,done]) => done).length} de 4 itens preenchidos`, 'ai-readiness-count'));
  for (const [label, done] of checks) {
    const row = el('div', undefined, 'ai-check');
    row.dataset.done = String(done);
    row.append(el('span', done ? '✓' : '○'), el('span', label));
    readiness.append(row);
  }
  readiness.append(el('small', 'O acesso ao provedor é validado quando o agente responde.'));
}

function addFlowTemplate(kind) {
  const count = kind === 'qualify' ? 3 : 2;
  if (nodes.length + count > 25) return report('auto-status', 'Este modelo ultrapassa o limite de 25 blocos.');
  const ids = Array.from({ length: count }, () => crypto.randomUUID());
  const previousEnd = nodes.findLast(node => !node.options.length && !node.next);
  const previousBranch = nodes.flatMap(node => node.options).findLast(branch => !branch.next);
  const baseY = nodes.length ? Math.max(...nodes.map(node => node.y)) + 240 : 35;
  const fresh = kind === 'qualify' ? [
    { title: 'Entender a necessidade', body: 'Olá! Que bom ter você por aqui. Como podemos ajudar?', format: 'numbered', options: [{ word: 'Conhecer os serviços', next: ids[1] }, { word: 'Enviar minha dúvida', next: ids[2] }] },
    { title: 'Apresentar soluções', body: 'Conte um pouco sobre o que você procura. Nossa equipe vai ajudar a encontrar a melhor solução.', options: [] },
    { title: 'Coletar solicitação', body: 'Conte como podemos ajudar. Nossa equipe vai acompanhar sua mensagem por aqui.', options: [] }
  ] : [
    { title: 'Dar boas-vindas', body: 'Olá! Seja bem-vindo(a). Que bom ter você por aqui 💙', options: [], next: ids[1] },
    { title: 'Iniciar conversa', body: 'Me conte: como podemos ajudar você hoje?', options: [] }
  ];
  fresh.forEach((node, index) => nodes.push({ id: ids[index], next: '', format: 'keywords', ...node, x: 190 + index * 285, y: baseY + (kind === 'qualify' && index === 2 ? 205 : 0) }));
  if (previousEnd) previousEnd.next = ids[0];
  else if (previousBranch) previousBranch.next = ids[0];
  startId ||= ids[0];
  activeId = ids[0];
  if (nodes.some(node => node.y > 1250)) arrangeNodes();
  drawGraph(); drawInspector();
  get('auto-save-state').textContent = 'Modelo adicionado · personalize e salve';
  get('auto-save-state').dataset.dirty = 'true';
}

function arrangeNodes() {
  const columns = nodes.length > 15 ? 5 : 3;
  nodes.forEach((node, index) => { node.x = (columns === 5 ? 175 : 190) + (index % columns) * (columns === 5 ? 240 : 285); node.y = 35 + Math.floor(index / columns) * 240; });
  drawGraph();
  get('auto-save-state').textContent = 'Alterações ainda não salvas';
  get('auto-save-state').dataset.dirty = 'true';
}

function markAutomationDirty() {
  get('auto-save-state').textContent = 'Alterações ainda não salvas';
  get('auto-save-state').dataset.dirty = 'true';
}

async function api(path, method = 'GET', data, headers = {}) {
  const response = await fetch('/api' + path, {
    method, headers: { ...headers, ...(data && { 'Content-Type': 'application/json' }) }, ...(data && { body: JSON.stringify(data) })
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error);
    error.status = response.status;
    throw error;
  }
  return result;
}

function el(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function options(select, first, items, value = '') {
  const entries = [['', first], ...items];
  select.replaceChildren(...entries.map(([id, name]) => {
    const item = el('option', name);
    item.value = id;
    return item;
  }));
  select.value = entries.some(([id]) => String(id) === String(value)) ? value : '';
}

function button(text, click) {
  const result = el('button', text);
  result.type = 'button';
  result.onclick = click;
  return result;
}

function field(name, input) {
  const label = el('label', name);
  label.append(input);
  return label;
}

function report(id, message = '') { get(id).textContent = message; }
for (const dialog of [auto, campaign]) dialog.querySelector('.close').onclick = () => dialog.close();

for (const tab of auto.querySelectorAll('[data-auto-tab]')) {
  tab.onclick = () => {
    for (const item of auto.querySelectorAll('[data-auto-tab]')) {
      item.setAttribute('aria-pressed', String(tab === item));
      get(item.dataset.autoTab).hidden = tab !== item;
    }
    if (tab.dataset.autoTab === 'graph-section') drawGraph();
  };
}

const graphHint = 'Arraste os blocos pela alça. Para conectar, escolha uma saída e depois a entrada de outro bloco.';
function providerStatus() {
  const provider = providers.find(item => item.id === get('ai-provider').value);
  get('ai-model').placeholder = provider?.model ?? '';
  report('ai-provider-status', provider?.configured
    ? 'Chave detectada no servidor. O acesso é verificado quando a IA responde.'
    : 'Chave pendente. Configure-a no arquivo .env do servidor e reinicie o Inbox.');
  get('ai-provider-status').dataset.connected = String(Boolean(provider?.configured));
  updateTrainingSummary();
}
get('ai-provider').onchange = () => { get('ai-model').value = ''; providerStatus(); };

function showAi(config) {
  get('ai-enabled').checked = Boolean(config?.enabled);
  get('ai-provider').value = config?.provider ?? 'openai';
  get('ai-model').value = config?.model ?? '';
  get('ai-instructions').value = config?.instructions ?? '';
  get('ai-attachments').replaceChildren(...templates.filter(item => item.attachment && item.attachment.kind !== 'audio')
    .map(item => {
      const input = el('input');
      input.type = 'checkbox';
      input.value = item.id;
      input.checked = config?.attachmentIds?.includes(item.id) ?? false;
      const row = el('label', undefined, 'inline-check');
      row.append(input, el('span', item.title));
      return row;
    }));
  if (!get('ai-attachments').childElementCount) {
    const empty = el('div', undefined, 'ai-files-empty');
    empty.append(studioIcon('file'), el('strong', 'Nenhum material disponível ainda'), el('p', 'Crie uma mensagem salva com anexo para autorizá-la neste agente.'));
    get('ai-attachments').append(empty);
  }
  hydrateTraining(config?.instructions ?? '');
  providerStatus();
}

function drawGraph() {
  const canvas = get('graph-canvas');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  const cards = new Map();
  const wires = [];
  function output(label, from, target, set) {
    const key = from + ':' + wires.length;
    const port = button(label + ' →', () => {
      pendingLink = pendingLink?.key === key ? undefined : { from, set, key };
      report('graph-hint', pendingLink ? 'Escolha a entrada de destino para ' + label + '.' : graphHint);
      drawGraph();
    });
    port.className = 'graph-port';
    port.setAttribute('aria-pressed', String(pendingLink?.key === key));
    wires.push({ port, target });
    return port;
  }
  const entry = el('div', undefined, 'graph-entry');
  entry.append(studioIcon('trigger', 'graph-entry-symbol'), el('small', 'QUANDO ACONTECER'), el('strong', get('graph-trigger').value === 'keyword' ? 'Palavra-chave' : 'Primeiro contato'), output('Iniciar jornada', '', startId, value => { startId = value; }));
  for (const node of nodes) {
    const card = el('article', undefined, 'graph-card');
    card.dataset.active = String(node.id === activeId);
    card.dataset.kind = node.options.length ? 'choice' : 'message';
    const grip = button('⠿', () => { activeId = node.id; drawGraph(); drawInspector(); });
    grip.className = 'graph-grip';
    grip.setAttribute('aria-label', 'Mover bloco ' + node.title);
    const name = button(node.title, () => { activeId = node.id; drawGraph(); drawInspector(); });
    name.className = 'graph-name';
    const input = button('← Entrada', () => {
      if (!pendingLink) return;
      pendingLink.set(node.id);
      pendingLink = undefined;
      markAutomationDirty();
      report('graph-hint', graphHint);
      drawGraph();
      drawInspector();
    });
    input.className = 'graph-input';
    input.setAttribute('aria-label', 'Conectar à entrada de ' + node.title);
    input.disabled = !pendingLink || pendingLink.from === node.id;
    card.append(grip, name, input, el('small', node.format === 'list' ? 'Lista clicável · experimental' : node.format === 'numbered' ? 'Menu numerado' : node.options.length ? 'Aguarda uma resposta' : 'Enviar mensagem', 'graph-node-kind'));
    const savedMessage = templates.find(item => item.id === node.quickId);
    const previewText = savedMessage?.body || node.body || (savedMessage?.attachment ? 'Anexo · ' + savedMessage.attachment.name : '');
    card.append(el('p', previewText || 'Clique para escrever sua mensagem…', 'graph-message-preview'));
    if (node.options.length) {
      node.options.forEach((branch, index) => card.append(output(branch.word || 'Opção ' + (index + 1),
        node.id, branch.next, value => { branch.next = value; })));
    } else card.append(output('Próximo', node.id, node.next, value => { node.next = value; }));
    cards.set(node.id, { card, input });
    grip.onpointerdown = event => {
      if (event.button !== 0) return;
      const x = event.clientX - node.x;
      const y = event.clientY - node.y;
      grip.setPointerCapture(event.pointerId);
      grip.onpointermove = move => {
        node.x = Math.max(0, Math.min(1150, move.clientX - x));
        node.y = Math.max(0, Math.min(1250, move.clientY - y));
        layout();
        markAutomationDirty();
      };
      grip.onlostpointercapture = () => { grip.onpointermove = null; };
    };
  }
  canvas.replaceChildren(svg, entry, ...Array.from(cards.values(), item => item.card));
  if (!nodes.length) {
    const empty = el('div', undefined, 'graph-canvas-empty');
    empty.append(studioIcon('arrow', 'studio-feature-icon'), el('strong', 'Toda jornada começa com um primeiro bloco.'),
      el('p', 'Escolha um modelo acima ou crie sua primeira mensagem.'), button('+ Criar primeiro bloco', () => get('graph-add').click()));
    canvas.append(empty);
  }
  function layout() {
    for (const node of nodes) {
      const { card } = cards.get(node.id);
      card.style.left = node.x + 'px';
      card.style.top = node.y + 'px';
    }
    canvas.style.width = Math.max(700, ...nodes.map(node => node.x + 260)) + 'px';
    canvas.style.height = Math.max(440, ...nodes.map(node => node.y + cards.get(node.id).card.offsetHeight + 50)) + 'px';
    svg.replaceChildren();
    const origin = canvas.getBoundingClientRect();
    for (const { port, target } of wires) {
      const input = cards.get(target)?.input;
      if (!input) continue;
      const out = port.getBoundingClientRect();
      const into = input.getBoundingClientRect();
      const x = out.right - origin.left;
      const y = (out.top + out.bottom) / 2 - origin.top;
      const tx = into.left - origin.left;
      const ty = (into.top + into.bottom) / 2 - origin.top;
      const line = document.createElementNS(svg.namespaceURI, 'path');
      line.setAttribute('d', `M ${x} ${y} C ${x + 46} ${y}, ${tx - 46} ${ty}, ${tx} ${ty}`);
      svg.append(line);
    }
  }
  layout();
  options(get('graph-start'), 'Escolha o primeiro bloco', nodes.map(node => [node.id, node.title]), startId);
}

function drawInspector() {
  const panel = get('graph-inspector');
  panel.replaceChildren();
  const node = nodes.find(item => item.id === activeId);
  if (!node) {
    const empty = el('div', undefined, 'graph-inspector-empty');
    empty.append(studioIcon('settings', 'studio-feature-icon'), el('h3', 'Cada detalhe conta'), el('p', 'Selecione um bloco para editar a mensagem, escolher respostas e conectar os próximos passos.'));
    panel.append(empty);
    return;
  }
  const heading = el('div', undefined, 'graph-inspector-heading');
  heading.append(el('span', 'CONFIGURAR BLOCO', 'studio-eyebrow'), el('h3', node.title));
  panel.append(heading);
  const choices = nodes.filter(item => item.id !== node.id).map(item => [item.id, item.title]);
  const title = el('input');
  title.maxLength = 64;
  title.value = node.title;
  title.oninput = () => { node.title = title.value; drawGraph(); };
  const source = el('select');
  options(source, 'Escrever mensagem', templates.map(item => [item.id, item.title]), node.quickId ?? '');
  const body = el('textarea');
  body.maxLength = 4000;
  body.value = node.body;
  body.oninput = () => { node.body = body.value; drawGraph(); };
  const bodyLabel = field('Texto da mensagem', body);
  bodyLabel.hidden = node.quickId !== undefined;
  source.onchange = () => {
    node.quickId = source.value ? Number(source.value) : undefined;
    bodyLabel.hidden = Boolean(source.value);
  };
  const format = el('select');
  for (const [value, label] of [['keywords', 'Mensagem e palavras-chave'], ['numbered', 'Menu numerado'], ['list', 'Lista clicável (experimental)']]) {
    const item = el('option', label);
    item.value = value;
    format.append(item);
  }
  format.value = node.format ?? 'keywords';
  const menu = format.value !== 'keywords';
  format.onchange = () => {
    node.format = format.value;
    if (node.format !== 'keywords') {
      node.body ||= templates.find(item => item.id === node.quickId)?.body ?? '';
      delete node.quickId;
      if (!node.options.length) node.options.push({ word: '', next: node.next });
    }
    drawGraph(); drawInspector();
  };
  body.maxLength = menu ? 1024 : 4000;
  panel.append(field('Nome do bloco', title), field('Formato de resposta', format));
  if (!menu) panel.append(field('Mensagem ou mídia salva', source));
  panel.append(bodyLabel);
  if (node.format === 'list') panel.append(el('p', 'Teste em um contato antes de ativar para clientes. Se o botão não aparecer, selecione Menu numerado.'));

  if (!node.options.length) {
    const next = el('select');
    options(next, 'Encerrar', choices, node.next);
    next.onchange = () => { node.next = next.value; drawGraph(); };
    panel.append(field('Próximo bloco', next));
  } else if (!menu) {
    panel.append(el('p', 'Escreva as opções na mensagem. Use uma palavra, um número ou * para qualquer outra resposta.'));
  }
  for (const [index, branch] of node.options.entries()) {
    const word = el('input');
    word.value = branch.word;
    word.maxLength = menu ? 24 : 100;
    word.oninput = () => { branch.word = word.value; drawGraph(); };
    const next = el('select');
    options(next, 'Encerrar', choices, branch.next);
    next.onchange = () => { branch.next = next.value; drawGraph(); };
    const row = el('div', undefined, 'actions graph-branch-row');
    row.append(field(menu ? 'Opção ' + (index + 1) : 'Resposta exata', word), field('Ir para', next), button('Remover opção', () => {
      node.options = node.options.filter(item => item !== branch);
      drawGraph(); drawInspector();
    }));
    panel.append(row);
  }
  panel.append(button('Adicionar opção de resposta', () => {
    if (node.options.length >= 10) return report('auto-status', 'Use até 10 opções por bloco.');
    node.options.push({ word: '', next: '' });
    markAutomationDirty();
    drawGraph(); drawInspector();
  }), button('Remover bloco', () => {
    nodes = nodes.filter(item => item !== node);
    if (startId === node.id) startId = nodes[0]?.id ?? '';
    for (const item of nodes) {
      if (item.next === node.id) item.next = '';
      for (const branch of item.options) if (branch.next === node.id) branch.next = '';
    }
    activeId = undefined;
    markAutomationDirty();
    drawGraph(); drawInspector();
  }));
  panel.lastChild.classList.add('graph-delete');
}

let previewNode;
let previewSeen = new Set();
const normalizeWord = value => value.trim().normalize('NFKC').toLocaleLowerCase('pt-BR');
function previewLine(text) { get('graph-transcript').append(el('p', text)); }
function previewNext(id) {
  previewNode = undefined;
  get('graph-preview-reply').hidden = true;
  while (id) {
    const node = nodes.find(item => item.id === id);
    if (!node || previewSeen.has(id)) return previewLine('Revise as conexões do fluxo.');
    previewSeen.add(id);
    const saved = templates.find(item => item.id === node.quickId);
    const media = saved?.attachment?.name;
    previewLine(node.title + ' · ' + (saved?.body || node.body || '') + (media ? ' [' + media + ']' : ''));
    if (node.options.length) {
      if (node.format === 'numbered') node.options.forEach((option, index) => previewLine((index + 1) + '. ' + option.word));
      if (node.format === 'list') {
        const menu = el('details');
        menu.append(el('summary', 'Ver opções'));
        for (const option of node.options) menu.append(button(option.word, () => {
          if (previewNode !== node || !menu.isConnected) return;
          previewLine('Cliente · ' + option.word);
          previewNext(option.next);
        }));
        get('graph-transcript').append(menu);
      }
      previewNode = node;
      get('graph-preview-reply').hidden = false;
      get('graph-preview-text').focus();
      return;
    }
    id = node.next;
  }
  previewLine('Fim do fluxo.');
}
get('graph-test').onclick = () => {
  get('graph-preview').hidden = false;
  get('graph-transcript').replaceChildren();
  get('graph-preview-text').value = '';
  previewSeen = new Set();
  previewNext(startId);
};
get('graph-preview-send').onclick = () => {
  const value = get('graph-preview-text').value.trim();
  if (!previewNode || !value) return;
  get('graph-preview-text').value = '';
  previewLine('Cliente · ' + value);
  const isMenu = ['numbered', 'list'].includes(previewNode.format);
  const branch = previewNode.options.find((item, index) => normalizeWord(item.word) === normalizeWord(value)
    || (isMenu && value === String(index + 1)))
    ?? previewNode.options.find(item => normalizeWord(item.word) === '*');
  if (branch) previewNext(branch.next);
  else previewLine('Nenhuma opção corresponde. O fluxo continua aguardando.');
};
get('graph-preview-text').onkeydown = event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  get('graph-preview-send').click();
};

get('graph-start').onchange = event => { startId = event.target.value; drawGraph(); };
get('graph-trigger').onchange = event => { get('graph-key-row').hidden = event.target.value !== 'keyword'; drawGraph(); };
get('graph-add').onclick = () => {
  if (nodes.length >= 25) return report('auto-status', 'Use até 25 blocos.');
  activeId = crypto.randomUUID();
  nodes.push({ id: activeId, title: 'Mensagem ' + (nodes.length + 1), body: '', options: [], next: '',
    x: 190 + (nodes.length % 4) * 285, y: 35 + Math.floor(nodes.length / 4) * 190 });
  startId ||= activeId;
  markAutomationDirty();
  drawGraph(); drawInspector();
};

function readConfiguration() {
  return {
    welcome: get('welcome-text').value, welcomeEnabled: get('welcome-enabled').checked,
    graphEnabled: get('graph-enabled').checked,
    ai: {
      provider: get('ai-provider').value, model: get('ai-model').value.trim(),
      enabled: get('ai-enabled').checked, instructions: compiledInstructions(),
      attachmentIds: [...get('ai-attachments').querySelectorAll('input:checked')].map(input => Number(input.value))
    },
    graph: nodes.length ? { trigger: get('graph-trigger').value, keyword: get('graph-key').value, start: startId, nodes: structuredClone(nodes) } : null
  };
}

function loadConfiguration(config) {
  showAi(config.ai);
  get('welcome-enabled').checked = Boolean(config.welcomeEnabled);
  get('welcome-text').value = config.welcome ?? '';
  get('graph-enabled').checked = Boolean(config.graphEnabled);
  get('graph-trigger').value = config.graph?.trigger ?? 'first';
  get('graph-key').value = config.graph?.keyword ?? '';
  get('graph-key-row').hidden = get('graph-trigger').value !== 'keyword';
  nodes = structuredClone(config.graph?.nodes ?? []);
  for (const node of nodes) for (const branch of node.options) branch.word = branch.label ?? branch.word;
  startId = config.graph?.start ?? '';
  activeId = undefined;
  drawGraph(); drawInspector();
}

get('open-automation').onclick = async () => {
  configurationLoaded = false;
  report('auto-status');
  pendingLink = undefined;
  get('graph-preview').hidden = true;
  report('graph-hint', graphHint);
  auto.showModal();
  const submit = get('auto-form').querySelector('[type=submit]');
  submit.disabled = true;
  let ready = false;
  try {
    const [config, saved, available] = await Promise.allSettled([api('/automation'), api('/quick-replies'), api('/ai-providers')]);
    const library = saved.status === 'fulfilled' ? saved.value : [];
    templates = Array.isArray(library) ? library : library.replies;
    providers = available.status === 'fulfilled' ? available.value : [];
    configurationLoaded = config.status === 'fulfilled';
    if (!configurationLoaded && config.reason.status !== 409) throw config.reason;
    loadConfiguration(configurationLoaded ? config.value : sessionDraft ?? {});
    const notice = get('auto-account-notice');
    notice.replaceChildren();
    notice.hidden = configurationLoaded && !sessionDraft;
    if (!configurationLoaded) {
      const copy = el('div');
      copy.append(el('strong', 'Explore e prepare sua automação'), el('span', 'Conecte o WhatsApp para salvar na sua conta e ativar. Aqui, o rascunho fica apenas nesta sessão.'));
      notice.append(copy, button('Conectar WhatsApp', () => { sessionDraft = readConfiguration(); auto.close(); get('channel-cta').click(); }));
    } else if (sessionDraft) {
      notice.append(el('span', 'Você tem um rascunho criado nesta sessão. Deseja usá-lo nesta conta?'), button('Usar rascunho', () => {
        loadConfiguration(sessionDraft); sessionDraft = undefined; notice.hidden = true; markAutomationDirty();
      }));
    }
    submit.textContent = configurationLoaded ? 'Salvar alterações' : 'Guardar rascunho nesta sessão';
    get('auto-save-state').textContent = configurationLoaded ? 'Configurações da conta carregadas' : 'Modo de preparação · sem ativação';
    get('auto-save-state').dataset.dirty = 'false';
    ready = true;
  } catch (error) { report('auto-status', error.message); }
  finally { submit.disabled = !ready; }
};
get('auto-form').onsubmit = async event => {
  event.preventDefault();
  const submit = event.currentTarget.querySelector('[type=submit]');
  submit.disabled = true;
  try {
    const config = readConfiguration();
    if (config.ai.instructions.length > 4000) {
      auto.querySelector('[data-auto-tab="ai-section"]').click();
      throw new Error('O treinamento ultrapassa 4.000 caracteres. Reduza o conteúdo antes de salvar.');
    }
    if (!configurationLoaded) {
      sessionDraft = config;
      report('auto-status', 'Rascunho guardado nesta sessão. Conecte o WhatsApp para salvar na conta. Ele será perdido ao recarregar a página.');
      get('auto-save-state').textContent = 'Rascunho da sessão atualizado';
    } else {
      await api('/automation', 'PUT', config);
      sessionDraft = undefined;
      report('auto-status', 'Configurações salvas com sucesso.');
      get('auto-save-state').textContent = 'Todas as alterações salvas';
    }
    get('auto-save-state').dataset.dirty = 'false';
  } catch (error) { report('auto-status', error.message); }
  finally { submit.disabled = false; }
};

const campaignSteps = ['Público', 'Mensagem e janela', 'Revisar'];
function campaignReview() {
  const source = get('campaign-source');
  const names = contacts.filter(lead => selected.has(lead.id)).map(lead => lead.name);
  const fields = [['Campanha', get('campaign-name').value], ['Canal', campaignDraftMode ? 'Demonstração' : 'WhatsApp'],
    [`Destinatários (${names.length})`, names.join(', ') || 'Nenhum contato elegível'],
    ['Mensagem', source.value ? source.selectedOptions[0]?.textContent : get('campaign-text').value],
    ['Janela', `Intervalo de ${get('campaign-interval').value} s durante ${get('campaign-duration').value} min`]];
  const summary = get('campaign-review'); summary.replaceChildren();
  for (const [label, value] of fields) {
    const description = el('dd', value);
    if (names.length > 5 && label.startsWith('Destinatários')) {
      const list = el('details');
      list.append(el('summary', 'Ver os ' + names.length + ' contatos'), el('p', value));
      description.replaceChildren(list);
    }
    summary.append(el('dt', label), description);
  }
}
function showCampaignStep(step, focus = true) {
  campaignStep = step;
  campaign.querySelectorAll('[data-campaign-step]').forEach(section => { section.hidden = Number(section.dataset.campaignStep) !== step; });
  const heading = get('campaign-step-title'); heading.textContent = `${step + 1} de 3 · ${campaignSteps[step]}`;
  get('campaign-back').hidden = step === 0;
  get('campaign-next').hidden = step === 2;
  get('campaign-next').textContent = step === 1 ? 'Revisar campanha' : 'Continuar';
  get('campaign-submit').hidden = step !== 2;
  if (step === 2) campaignReview();
  if (focus) heading.focus();
}
function validateCampaignStep(step) {
  if (step === 0 && !get('campaign-name').reportValidity()) return false;
  if (step === 0 && !selected.size) {
    report('campaign-status', 'Selecione pelo menos um contato autorizado.');
    get('campaign-search').focus();
    return false;
  }
  if (step === 1) {
    const body = get('campaign-text');
    if (!get('campaign-source').value && !body.value.trim()) {
      report('campaign-status', 'Escreva a mensagem que será usada na campanha.');
      body.focus();
      return false;
    }
    return get('campaign-interval').reportValidity() && get('campaign-duration').reportValidity();
  }
  return true;
}
function nextCampaignStep() {
  if (!campaignSaving && campaignStep < 2 && validateCampaignStep(campaignStep)) {
    report('campaign-status'); showCampaignStep(campaignStep + 1);
  }
}
get('campaign-next').onclick = nextCampaignStep;
get('campaign-back').onclick = () => { if (campaignStep && !campaignSaving) { report('campaign-status'); showCampaignStep(campaignStep - 1); } };
function audienceChanged() {
  get('campaign-consent').checked = false;
  get('campaign-risk').checked = false;
}
function renderContacts() {
  const tag = get('campaign-tag').value;
  const stage = get('campaign-stage').value;
  const label = get('campaign-label').value;
  const search = get('campaign-search').value.trim().toLowerCase();
  const scopedStage = lead => campaignDraftMode ? JSON.stringify([lead.pipeline_id, lead.stage]) : lead.stage;
  results = contacts.filter(lead => (!tag || lead.labels.includes(tag)) && (!stage || scopedStage(lead) === stage)
    && (!label || lead.nativeLabels.some(item => item.id === label))
    && (lead.name.toLowerCase().includes(search) || lead.address.includes(search)));
  get('campaign-count').textContent = selected.size + ' selecionados · ' + results.length + ' no filtro';
  get('campaign-contacts').replaceChildren(...results.map(lead => {
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selected.has(lead.id);
    checkbox.disabled = lead.optedOut;
    checkbox.onchange = () => {
      if (checkbox.checked && selected.size >= 100) {
        checkbox.checked = false;
        return report('campaign-status', 'Selecione até 100 contatos.');
      }
      if (checkbox.checked) selected.add(lead.id);
      else selected.delete(lead.id);
      audienceChanged();
      get('campaign-count').textContent = selected.size + ' selecionados · ' + results.length + ' no filtro';
    };
    const row = el('label', undefined, 'inline-check');
    row.append(checkbox, el('span', lead.name + (lead.optedOut ? ' · pediu saída' : '')));
    return row;
  }));
  if (!results.length) get('campaign-contacts').append(el('p', contacts.length ? 'Nenhum contato neste filtro.' : 'Nenhum contato disponível neste canal.'));
}

function clearCampaignDetail() {
  campaignDetailEpoch++;
  get('campaign-details').replaceChildren();
  get('campaign-details').hidden = true;
}

async function openCampaignDetail(item, epoch) {
  clearCampaignDetail();
  const detailEpoch = campaignDetailEpoch;
  const current = () => campaign.open && epoch === campaignEpoch && detailEpoch === campaignDetailEpoch;
  try {
    const { campaign: draft } = await api('/campaigns/' + encodeURIComponent(item.id));
    if (!current()) return;
    const detail = get('campaign-details');
    const heading = el('h4', draft.title);
    heading.tabIndex = -1;
    const recipients = el('ul');
    for (const contact of draft.contacts) recipients.append(el('li', contact.name + (contact.optedOut ? ' · pediu saída' : '')));
    detail.replaceChildren(heading, el('p', `Intervalo de ${draft.interval} segundos · janela de ${draft.duration} segundos`),
      el('pre', draft.body), recipients, button('Fechar detalhes', clearCampaignDetail));
    detail.hidden = false;
    heading.focus();
  } catch (error) {
    if (current()) report('campaign-status', error.message);
  }
}

async function renderCampaigns(listing, epoch = campaignEpoch) {
  const result = listing ?? await api('/campaigns');
  if (!campaign.open || epoch !== campaignEpoch) return;
  const rows = Array.isArray(result) ? result : result.campaigns;
  const history = get('campaign-history');
  const signature = JSON.stringify([rows, result.native, result.draftOnly, result.canManage, result.canActivate, epoch]);
  if (signature === campaignHistorySignature && history.childElementCount) return;
  const focused = history.contains(document.activeElement) ? document.activeElement : undefined;
  const focusedRow = focused?.closest('[data-campaign-id]')?.dataset.campaignId;
  campaignHistorySignature = signature;
  history.replaceChildren(...rows.map(item => {
    const row = el('div', undefined, 'saved-row');
    row.dataset.campaignId = item.id;
    if (result.native || result.draftOnly) {
      const size = item.status === 'draft' ? `${item.total} destinatários` : `${item.sent}/${item.total} enviados`;
      row.append(el('span', `${item.title} · ${size} · ${campaignStatusLabels[item.status] || item.status}`
        + (item.status === 'archived' ? ` · ${item.channel === 'demo' ? 'Demonstração' : 'WhatsApp'}` : '')
        + (item.remaining ? ` · ${item.remaining} ${item.status === 'archived' ? 'em espera na origem' : 'na fila'}` : '')
        + (item.blocked ? ` · ${item.blocked} bloqueados` : '')
        + (item.uncertain && item.status !== 'uncertain' ? ` · ${item.uncertain} sem confirmação` : '')));
      if (item.status !== 'archived') row.append(button('Abrir detalhes', () => openCampaignDetail(item, epoch)));
      if (result.canManage && result.canActivate && item.status === 'draft') row.append(button('Ativar demonstração', async event => {
        if (!confirm('Ativar o envio sintético apenas para os destinatários autorizados deste rascunho?')) return;
        const control = event.currentTarget;
        control.disabled = true;
        try {
          if (!activationAttempts.has(item.id)) activationAttempts.set(item.id, crypto.randomUUID());
          await api('/campaigns/' + encodeURIComponent(item.id) + '/activate', 'POST', { confirmed: true },
            { 'Idempotency-Key': activationAttempts.get(item.id) });
          activationAttempts.delete(item.id);
          if (campaign.open && epoch === campaignEpoch) {
            report('campaign-status', 'Campanha ativada no canal de demonstração.');
            await renderCampaigns(undefined, epoch);
          }
        } catch (error) {
          if (campaign.open && epoch === campaignEpoch) report('campaign-status', error.message);
        } finally { control.disabled = false; }
      }));
      if (result.canManage && ['draft', 'active', 'uncertain', 'paused', 'expired'].includes(item.status)) {
        row.append(button(item.status === 'draft' ? 'Cancelar rascunho' : 'Cancelar pendentes', async () => {
          try {
            clearCampaignDetail();
            await api('/campaigns/' + encodeURIComponent(item.id), 'DELETE');
            if (!campaign.open || epoch !== campaignEpoch) return;
            clearCampaignDetail();
            await renderCampaigns(undefined, epoch);
          } catch (error) {
            if (campaign.open && epoch === campaignEpoch) report('campaign-status', error.message);
          }
        }));
      }
      return row;
    }
    row.append(el('span', `${item.title} · ${item.sent}/${item.total} enviados · ${item.remaining} na fila`
      + (item.uncertain ? ' · envio sem confirmação' : '')));
    if (item.remaining) row.append(button('Cancelar pendentes', async () => {
      try { await api('/campaigns/' + item.id, 'DELETE'); await renderCampaigns(); }
      catch (error) { report('campaign-status', error.message); }
    }));
    return row;
  }));
  if (!rows.length) history.append(el('p','Nenhuma campanha recente.'));
  if (focused) {
    const replacement = [...history.querySelectorAll('button')].find(control =>
      control.closest('[data-campaign-id]').dataset.campaignId === focusedRow && control.textContent === focused.textContent);
    (replacement ?? get('campaign-history-title')).focus({preventScroll:true});
  }
}

function renderCampaignAudience(board, filters = {}) {
  contacts = board.leads.filter(lead => lead.channel === (campaignDraftMode ? 'demo' : 'whatsapp'));
  const tags = [...new Set(contacts.flatMap(lead => lead.labels))].map(tag => [tag, tag]);
  const stages = campaignDraftMode ? board.pipelines.flatMap(pipeline =>
    pipeline.stages.map(([id, label]) => [JSON.stringify([pipeline.id, id]), `${pipeline.name} · ${label}`])) : board.stages;
  options(get('campaign-tag'), 'Todas', tags, filters.tag);
  options(get('campaign-stage'), 'Todas', stages, filters.stage);
  options(get('campaign-label'), 'Todas', board.nativeLabels.map(label => [label.id, label.name]), filters.label);
  const eligible = new Set(contacts.filter(lead => !lead.optedOut).map(lead => lead.id));
  const restricted = [...selected].filter(id => eligible.has(id));
  if (restricted.length !== selected.size) {
    audienceChanged();
    report('campaign-status','O público mudou. Confira os destinatários antes de confirmar.');
  }
  selected = new Set(restricted);
  renderContacts();
  if (campaignStep === 2) campaignReview();
}

get('open-campaigns').onclick = async () => {
  const epoch = ++campaignEpoch;
  selected = new Set();
  contacts = [];
  results = [];
  campaignAttempt = undefined;
  campaignSaving = false;
  get('campaign-form').hidden = true;
  get('campaign-past').open = false;
  showCampaignStep(0, false);
  get('campaign-form').reset();
  get('campaign-history').replaceChildren(el('p','Carregando histórico…'));
  clearCampaignDetail();
  get('campaign-submit').disabled = true;
  report('campaign-status');
  campaign.showModal();
  try {
    const listing = await api('/campaigns');
    if (!campaign.open || epoch !== campaignEpoch) return;
    campaignDraftMode = listing.native === true || listing.draftOnly === true;
    get('campaign-title').textContent = campaignDraftMode ? 'Campanhas' : 'Disparos';
    get('campaign-history-title').textContent = campaignDraftMode ? 'Rascunhos recentes' : 'Disparos recentes';
    get('campaign-draft-hint').hidden = !campaignDraftMode || !listing.canManage;
    get('campaign-warning').hidden = campaignDraftMode;
    get('campaign-label-row').hidden = campaignDraftMode;
    get('campaign-source-row').hidden = campaignDraftMode;
    get('campaign-risk-label').textContent = campaignDraftMode ? 'Conferi o canal e a seleção dos destinatários.' : 'Li o aviso e aceito o risco para este número.';
    get('campaign-submit').textContent = campaignDraftMode ? 'Salvar rascunho' : 'Iniciar disparo';
    const canCreate = campaignDraftMode ? listing.canManage : window.crmAccess?.can('campaigns.manage');
    get('campaign-past').open = !canCreate;
    await renderCampaigns(listing, epoch);
    if (!canCreate) return;
    const [board, saved, flows] = await Promise.all([api('/board'), ...(campaignDraftMode ? [[], []] : [api('/quick-replies'), api('/flows')])]);
    if (!campaign.open || epoch !== campaignEpoch) return;
    const messages = Array.isArray(saved) ? saved : saved.replies;
    options(get('campaign-source'), 'Escrever mensagem', [
      ...messages.map(item => ['quickId:' + item.id, 'Modelo · ' + item.title]),
      ...flows.map(item => ['flowId:' + item.id, 'Roteiro · ' + item.title])
    ]);
    get('campaign-text-row').hidden = false;
    renderCampaignAudience(board);
    get('campaign-submit').disabled = false;
    get('campaign-form').hidden = false;
    if (!campaignDraftMode) campaignTimer = setInterval(() => renderCampaigns().catch(() => {}), 3000);
  } catch (error) {
    if (campaign.open && epoch === campaignEpoch) report('campaign-status', error.message);
  }
};
campaign.addEventListener('close', () => {
  campaignEpoch++;
  clearInterval(campaignTimer);
  clearTimeout(campaignDataTimer);
  clearCampaignDetail();
  campaignAttempt = undefined;
  activationAttempts.clear();
  get('campaign-form').reset();
  contacts = [];
  results = [];
  selected.clear();
  get('campaign-contacts').replaceChildren();
  get('campaign-history').replaceChildren();
  options(get('campaign-tag'), 'Todas', []);
  options(get('campaign-stage'), 'Todas', []);
  options(get('campaign-label'), 'Todas', []);
  options(get('campaign-source'), 'Escrever mensagem', []);
  report('campaign-status');
});
document.addEventListener('crm:permissions-changed', () => { if (campaign.open) campaign.close(); });
document.addEventListener('crm:data-updated', () => {
  if (!campaign.open || campaignSaving || get('campaign-form').hidden) return;
  const epoch = ++campaignEpoch;
  const tag = get('campaign-tag').value, stage = get('campaign-stage').value, label = get('campaign-label').value;
  clearTimeout(campaignDataTimer);
  clearCampaignDetail();
  contacts = [];
  results = [];
  get('campaign-submit').disabled = true;
  get('campaign-contacts').replaceChildren();
  get('campaign-history').replaceChildren();
  options(get('campaign-tag'), 'Todas', []);
  options(get('campaign-stage'), 'Todas', []);
  campaignDataTimer = setTimeout(async () => {
    try {
      const listing = await api('/campaigns');
      if (!campaign.open || epoch !== campaignEpoch) return;
      await renderCampaigns(listing, epoch);
      if (campaignDraftMode && !listing.canManage) {
        get('campaign-form').hidden = true;
        get('campaign-past').open = true;
        return;
      }
      const board = await api('/board');
      if (!campaign.open || epoch !== campaignEpoch) return;
      renderCampaignAudience(board, { tag, stage, label });
      get('campaign-submit').disabled = false;
    } catch (error) {
      if (campaign.open && epoch === campaignEpoch) report('campaign-status', error.message);
    }
  }, 300);
});
for (const id of ['campaign-tag', 'campaign-stage', 'campaign-label', 'campaign-search']) get(id).oninput = renderContacts;
get('campaign-source').onchange = event => { get('campaign-text-row').hidden = Boolean(event.target.value); };
get('campaign-select').onclick = () => {
  const eligible = results.filter(lead => !lead.optedOut);
  const combined = new Set([...selected, ...eligible.map(lead => lead.id)]);
  if (combined.size > 100) return report('campaign-status', 'O filtro ultrapassa 100 contatos. Refine a seleção.');
  if (combined.size !== selected.size) audienceChanged();
  selected = combined;
  renderContacts();
};
get('campaign-clear').onclick = () => { if(selected.size) audienceChanged(); selected.clear(); renderContacts(); };
get('campaign-form').onsubmit = async event => {
  event.preventDefault();
  const epoch = campaignEpoch;
  const [key, id] = get('campaign-source').value.split(':');
  const submit = event.currentTarget.querySelector('[type=submit]');
  if (submit.disabled || campaignSaving) return;
  if (campaignStep < 2) { nextCampaignStep(); return; }
  if (!selected.size) { showCampaignStep(0); validateCampaignStep(0); return; }
  if (!get('campaign-consent').reportValidity() || !get('campaign-risk').reportValidity()) return;
  campaignSaving = true;
  submit.disabled = true;
  try {
    const payload = {
      title: get('campaign-name').value, leads: [...selected],
      interval: Number(get('campaign-interval').value), duration: Number(get('campaign-duration').value) * 60,
      consent: get('campaign-consent').checked, acceptRisk: get('campaign-risk').checked,
      ...(key ? { [key]: Number(id) } : { body: get('campaign-text').value })
    };
    const headers = {};
    if (campaignDraftMode) {
      payload.leads.sort((left, right) => left - right);
      const signature = JSON.stringify(payload);
      if (campaignAttempt?.signature !== signature) campaignAttempt = { signature, key: crypto.randomUUID() };
      headers['Idempotency-Key'] = campaignAttempt.key;
    }
    await api('/campaigns', 'POST', payload, headers);
    if (!campaign.open || epoch !== campaignEpoch) return;
    campaignAttempt = undefined;
    selected.clear();
    get('campaign-consent').checked = false;
    get('campaign-risk').checked = false;
    renderContacts();
    get('campaign-past').open = true;
    get('campaign-form').reset();
    get('campaign-text-row').hidden = false;
    showCampaignStep(0, false);
    get('campaign-history-title').focus();
    report('campaign-status', campaignDraftMode ? 'Rascunho salvo.' : 'Disparo enfileirado.');
    await renderCampaigns(undefined, epoch);
  } catch (error) {
    if (campaign.open && epoch === campaignEpoch) report('campaign-status', error.message);
  } finally {
    if (epoch === campaignEpoch) { submit.disabled = false; campaignSaving = false; }
  }
};
