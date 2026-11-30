import { icon } from './icons.js';
import { localWorkflowPlan } from './workflow-local-plan.js';

const $ = (q, root = document) => root.querySelector(q);
const make = (tag, text, className) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; };
const uid = () => crypto.randomUUID ? crypto.randomUUID() : 'node-' + [...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, '0')).join('');
const deep = value => structuredClone(value);
const types = {
 message: { name: 'Mensagem', icon: 'messages', color: 'blue', description: 'Converse com texto e variáveis.' },
 choice: { name: 'Pergunta e opções', icon: 'columns', color: 'teal', description: 'Crie caminhos a partir da resposta.' },
 delay: { name: 'Temporizador', icon: 'clock', color: 'amber', description: 'Espere antes da próxima ação.' },
 media: { name: 'Imagem ou vídeo', icon: 'image', color: 'purple', description: 'Compartilhe um arquivo e legenda.' },
 tag: { name: 'Adicionar ou remover tag', icon: 'tag', color: 'orange', description: 'Organize os contatos automaticamente.' },
 stage: { name: 'Mover no funil', icon: 'columns', color: 'blue', description: 'Atualize a etapa comercial.' },
 condition: { name: 'Condição', icon: 'split', color: 'amber', description: 'Siga por sim ou não conforme uma regra.' },
 http: { name: 'Webhook de saída', icon: 'plug', color: 'purple', description: 'Conecte sistemas com uma requisição HTTP.' },
 ai: { name: 'Agente de IA', icon: 'sparkles', color: 'purple', description: 'Use um dos agentes do seu workspace.' },
 handoff: { name: 'Atendimento humano', icon: 'users', color: 'teal', description: 'Transfira a conversa para a equipe.' },
 stop: { name: 'Encerrar fluxo', icon: 'check', color: 'gray', description: 'Conclua esta jornada.' }
};
const localPaths = { clock: 'M12 8v5l3 2 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0', image: 'M3 4h18v16H3z m0 12 5-5 5 5 3-3 5 5 M15 8h.01', split: 'M12 3v6 M12 9H6v9 M12 9h6v9 m-15-3 3 3 3-3 m6 0 3 3 3-3', grip: 'M8 5h.01 M16 5h.01 M8 12h.01 M16 12h.01 M8 19h.01 M16 19h.01', plus: 'M12 5v14 M5 12h14', zoomIn: 'M10 6v8 M6 10h8 M15 15l6 6 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0', zoomOut: 'M6 10h8 M15 15l6 6 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0', trash: 'M3 6h18 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7', copy: 'M8 8h13v13H8z M16 8V3H3v13h5', back: 'M19 12H5 m6-6-6 6 6 6', play: 'm8 5 12 7-12 7V5Z', sliders: 'M4 7h16 M4 17h16 M8 4v6 M16 14v6', external: 'M14 3h7v7 M21 3l-9 9 M10 3H3v18h18v-7', undo: 'M3 10h10a7 7 0 0 1 0 14 M3 10l5-5 M3 10l5 5', fit: 'M3 9V3h6 M15 3h6v6 M21 15v6h-6 M9 21H3v-6', layers: 'm12 3 10 5-10 5L2 8l10-5Z m-10 9 10 5 10-5 M2 16l10 5 10-5' };
function ico(name) { if (!localPaths[name]) return icon(name); const e = icon('messages'); e.querySelector('path').setAttribute('d', localPaths[name]); return e; }
function button(text, action, className = '') { const e = make('button', text, className); e.type = 'button'; e.onclick = action; return e; }
function iconButton(name, title, action) { const e = button('', action, 'wf-icon-button'); e.append(ico(name)); e.title = title; e.setAttribute('aria-label', title); return e; }
function field(label, input, help) { const wrap = make('label', undefined, 'wf-field'); input.setAttribute('aria-label',label); wrap.append(make('span', label), input); if (help) wrap.append(make('small', help)); return wrap; }
function textInput(value = '', placeholder = '') { const e = make('input'); e.value = value ?? ''; e.placeholder = placeholder; return e; }
function selectInput(entries, value) { const e = make('select'); for (const [id, label] of entries) { const o = make('option', label); o.value = id; e.append(o); } e.value = value ?? ''; return e; }
function textarea(value = '', placeholder = '', rows = 4) { const e = make('textarea'); e.value = value ?? ''; e.placeholder = placeholder; e.rows = rows; return e; }
async function api(path, method = 'GET', data, extraHeaders = {}) {
 const headers = data === undefined ? extraHeaders : { ...extraHeaders, 'Content-Type': 'application/json' };
 const response = await fetch('/api' + path, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
 let result; try { result = await response.json(); } catch { throw new Error('O servidor não respondeu como esperado.'); }
 if (!response.ok) throw new Error(result.error || result.message || 'Não foi possível concluir esta ação.');
 return result;
}
async function writeDraft(path, method, payload) {
 const slot=method+' '+path,request=JSON.stringify(payload),existing=pendingDraftWrites.get(slot);
 const key=existing?.request===request?existing.key:crypto.randomUUID();
 pendingDraftWrites.set(slot,{request,key});
 const result=await api(path,method,payload,{'Idempotency-Key':key});
 if(pendingDraftWrites.get(slot)?.key===key)pendingDraftWrites.delete(slot);
 return result;
}
const section = make('section', undefined, 'wf-workspace'); section.id = 'workflows-workspace'; section.hidden = true; section.setAttribute('aria-label', 'Automações'); $('.workspace').append(section);
let flows = [], flow, agents = [], savedReplies = [], stages = [], leads = [], pipelines = [];
let selectedId, linkFrom, dirty = false, busy = false, zoom = 1, currentTab = 'all', search = '';
let viewport, scene, lines, inspector, listContainer, statusLine, countLabel, saveButton, undoStack = [], redoStack = [], selectionPanel = 'block';
let opened = false, renderRequest = 0, dashboardError = '', loadRequest = 0;
let archiveOnly = null, archiveCursors = [0], nextArchivePage = null, archiveDialog, loadingDashboard = false;
let draftMode = false, createFlowDialog;
let savedRepliesCursor = null;
const pendingDraftWrites = new Map();
let pointerGesture, blockPicker, suppressPointerClick;
const canEditFlow = () => Boolean(window.crmAccess?.can('automations.manage') ?? window.crmSessionUser?.()?.permissions?.includes('automations.manage'));
const canAddType = type => Boolean(types[type]) && canEditFlow() && (type !== 'http' || Boolean(window.crmAccess?.can('integrations.manage') ?? window.crmSessionUser?.()?.permissions?.includes('integrations.manage')));
const dragThreshold = 5;
const interactiveSurface = 'input,textarea,select,option,a,[contenteditable=true],[role=textbox]';
const width = 230;
const nowName = () => flow?.name || 'Nova automação';
const getNode = id => flow?.graph?.nodes.find(node => node.id === id);
const allNodes = () => flow?.graph?.nodes || [];
const pipelineName=id=>pipelines.find(value=>value.id===id)?.name||'Funil indisponível';
function stageCatalog(pipelineId){
 const values=pipelineId?(pipelines.find(value=>value.id===pipelineId)?.stages||[]):pipelines.flatMap(value=>(value.stages||[]).map(([id,name])=>[id,value.name+' · '+name]));
 const source=values.length?values:pipelineId?[]:stages;
 return [...new Map(source.map(value=>[value[0],value])).values()];
}
function retainedChoice(entries,value,label){return value&&!entries.some(item=>item[0]===value)?[...entries,[value,label]]:entries;}

function notify(message, error = false) { if (!statusLine?.isConnected) return; statusLine.textContent = message; statusLine.dataset.error = String(error); statusLine.setAttribute('role', error ? 'alert' : 'status'); }
function snapshot() { if (!flow) return; const value=deep(flow);undoStack.push(value); if (undoStack.length > 40) undoStack.shift(); redoStack = []; return value; }
function markDirty(message) { dirty = true; if (saveButton) saveButton.disabled = busy; notify(message || 'Alterações ainda não salvas'); drawScene(); }
function outputs(node) {
 if (node.type === 'stop' || node.type === 'handoff') return [];
 if (node.type === 'condition') return [{ key: 'yes', label: 'Sim', target: node.yes }, { key: 'no', label: 'Não', target: node.no }];
 if (node.type === 'choice') return (node.options || []).map((option, index) => ({ key: 'option:' + index, label: option.label || option.value || 'Opção ' + (index + 1), target: option.next }));
 const result = [{ key: 'next', label: node.type === 'http' ? 'Sucesso' : 'Próximo', target: node.next }];
 if (node.type === 'http') result.push({ key: 'error', label: 'Falha', target: node.error });
 return result;
}
function setOutput(node, key, target) { if (key.startsWith('option:')) node.options[Number(key.split(':')[1])].next = target; else node[key] = target; }
function description(node) {
 if (node.type === 'message' || node.type === 'choice') return node.body || 'Escreva a mensagem que seu contato vai receber.';
 if (node.type === 'delay') return `Aguardar ${Number(node.seconds || 60) >= 3600 ? Number(node.seconds || 60) / 3600 + ' h' : Number(node.seconds || 60) >= 60 ? Number(node.seconds || 60) / 60 + ' min' : node.seconds + ' s'}`;
 if (node.type === 'media') return savedReplies.find(item => item.id === Number(node.quickId))?.title || (node.audioId ? 'Arquivo preservado da versão anterior' : 'Selecione ou envie o arquivo deste bloco.');
 if (node.type === 'tag') return `${node.action === 'remove' ? 'Remover' : 'Adicionar'}: ${node.label || 'escolha uma tag'}`;
 if (node.type === 'stage') return 'Mover para: ' + (node.pipelineId?pipelineName(node.pipelineId)+' · ':'')+(stageCatalog(node.pipelineId).find(item=>item[0]===node.stageId)?.[1]||stages.find(item => item[0] === node.stageId)?.[1] || 'escolha uma etapa');
 if (node.type === 'condition') return `${({ tag: 'Tag', stage: 'Etapa', pipeline_id:'Funil',message: 'Mensagem' })[node.field] || node.field || 'Campo'} ${({ equals: 'é', contains: 'contém', not_equals: 'não é', exists: 'existe' })[node.operator] || 'é'} ${node.field==='pipeline_id'?(node.value?pipelineName(node.value):''):node.value || ''}`;
 if (node.type === 'http') return node.url || 'Conecte um endpoint HTTPS externo.';
 if (node.type === 'ai') return agents.find(item => item.id === node.agentId)?.name || 'Selecione o agente que participa desta jornada.';
 if (node.type === 'handoff') return node.message || 'Avisar o contato e transferir para sua equipe.';
 return 'Esta jornada termina por aqui.';
}
function defaultNode(type, extras = {}) {
 const node = { id: uid(), type, title: types[type].name, x: 330, y: 100, next: '', ...extras };
 if (type === 'message') node.body = '';
 if (type === 'choice') Object.assign(node, { body: 'Como podemos ajudar?', options: [{ id: uid(), label: 'Conhecer os serviços', value: '1', next: '' }, { id: uid(), label: 'Falar com a equipe', value: '2', next: '' }] });
 if (type === 'delay') node.seconds = 60;
 if (type === 'media') Object.assign(node, { quickId: null, body: '' });
 if (type === 'tag') Object.assign(node, { action: 'add', label: '' });
 if (type === 'stage') node.stageId = stages[0]?.[0] || 'novo';
 if (type === 'condition') Object.assign(node, { field: 'tag', operator: 'contains', value: '', yes: '', no: '' });
 if (type === 'http') Object.assign(node, { url: '', method: 'POST', headers: {}, body: '{"name":"{{name}}","address":"{{address}}","message":"{{message}}"}', error: '' });
 if (type === 'handoff') node.message='';
 if (type === 'ai') node.agentId = agents.find(item => item.enabled)?.id || agents[0]?.id || '';
 return node;
}
function addNode(type, coords) {
 if (!canAddType(type)) return notify('Seu acesso não permite adicionar este bloco.', true);
 closeBlockPicker();
 if (allNodes().length >= 100) return notify('Este fluxo já possui 100 blocos. Divida a jornada em fluxos menores.', true);
 snapshot();
 const previous = getNode(selectedId);
 const existingBottom = allNodes().length ? Math.max(...allNodes().map(node => Number(node.y) || 0)) : 0;
 const node = defaultNode(type, coords || { x: previous ? Math.min(3300, previous.x + 300) : 330, y: previous?.y ?? Math.min(2000, existingBottom + (allNodes().length ? 190 : 70)) });
 if (!flow.graph) flow.graph = { start: node.id, nodes: [] };
 flow.graph.nodes.push(node); flow.graph.start ||= node.id;
 if (previous && !['choice', 'condition', 'stop', 'handoff'].includes(previous.type)) { node.next = previous.next || ''; previous.next = node.id; }
 selectedId = node.id; selectionPanel = 'block'; markDirty('Bloco adicionado. Configure os detalhes ao lado.'); renderInspector();
 if (!coords) requestAnimationFrame(() => revealNode(node));
}
function revealNode(node) { if (!viewport) return; const x = (Number(node.x) || 0) * zoom, y = (Number(node.y) || 0) * zoom; if (x < viewport.scrollLeft || x + width * zoom > viewport.scrollLeft + viewport.clientWidth) viewport.scrollLeft = Math.max(0, x - viewport.clientWidth / 3); if (y < viewport.scrollTop || y + 200 * zoom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = Math.max(0, y - 90); }
function checkUnsaved() { return !dirty || window.confirm('Há alterações ainda não salvas. Deseja sair deste fluxo?'); }
function announcement() { document.dispatchEvent(new CustomEvent('crm:workspace-open', { detail: { id: section.id, title: 'Automações' } })); section.hidden = false; opened = true; }
async function loadSupporting(isCurrent) {
 const values = await Promise.allSettled([api('/ai/agents'), api('/quick-replies'), api('/board'),api('/pipelines')]);
 if(!isCurrent())return;
 agents = values[0].status === 'fulfilled' ? (values[0].value.agents || values[0].value) : [];
 const library = values[1].status === 'fulfilled' ? values[1].value : [];
 savedReplies = Array.isArray(library) ? library : library.replies;
 savedRepliesCursor = library.nextAfter ?? null;
 const board=values[2].status==='fulfilled'?values[2].value:{};
 stages=board.stages||[];leads=board.leads||[];
 const catalog=values[3].status==='fulfilled'?(values[3].value.pipelines||values[3].value):board.pipelines;
 pipelines=Array.isArray(catalog)?catalog:[];
 if(!pipelines.length&&stages.length)pipelines=[{id:board.defaultPipelineId||'default',name:'Funil padrão',isDefault:true,stages}];
 if(!stages.length)stages=(pipelines.find(item=>item.isDefault)||pipelines[0])?.stages||[];
}
window.openWorkflowStudio = async () => {
 announcement();
 if(flow&&dirty){
  const editor=flow,request=++renderRequest;
  try{await loadSupporting(()=>request===renderRequest&&editor===flow);}catch{}
  if(request===renderRequest&&editor===flow)renderEditor();
  return;
 }
 flow = undefined; selectedId = undefined; dirty = false;
 await loadWorkflowPage([0],draftMode);
};
async function loadWorkflowPage(cursors, drafts = false) {
 const request = ++loadRequest;
 renderRequest++;
 loadingDashboard = true;
 renderDashboard(true);
 try {
  const after = cursors.at(-1);
  const query = new URLSearchParams();
  if(drafts)query.set('drafts','1');
  if(after)query.set('after',after);
  const snapshot = await api('/workflows' + (query.size ? '?' + query : ''));
  if (request !== loadRequest) return;
  const archived = snapshot.archiveOnly === true;
  const writingDrafts = snapshot.draftOnly === true;
  if (!archived && !writingDrafts && !Array.isArray(snapshot)) throw new Error('Catálogo de automações indisponível.');
  if (!archived) await loadSupporting(()=>request===loadRequest);
  if (request !== loadRequest) return;
  archiveOnly = archived;
  draftMode = writingDrafts;
  archiveCursors = cursors;
  nextArchivePage = snapshot.nextAfter ?? null;
  if (archiveOnly||draftMode) currentTab = 'all';
  flows = Array.isArray(snapshot) ? snapshot : snapshot.flows;
  dashboardError = '';
  renderDashboard();
 } catch (error) {
  if (request !== loadRequest) return;
  archiveOnly = null;
  flows = [];
  dashboardError = error.message;
  renderDashboard();
 } finally {
  if (request === loadRequest) loadingDashboard = false;
 }
}
function dashboardHeader(loading) {
 const intro = make('div', undefined, 'wf-intro');
 if (archiveOnly === null) {
  intro.append(make('h1', 'Automações'));
  return intro;
 }
 if (archiveOnly) {
  const summary = make('div');
  summary.append(make('h1', 'Automações arquivadas'),make('p','Gatilhos e efeitos pausados neste ambiente.','wf-muted'));
  intro.append(summary);
  if(!loading)intro.append(button('Rascunhos',()=>switchWorkflowCatalog(true),'wf-outline-button'));
  return intro;
 }
 if(draftMode){
  const summary=make('div');
  summary.append(make('h1','Rascunhos de automação'),make('p','Gatilhos automáticos pausados neste ambiente.','wf-muted'));
  intro.append(summary);
  if(!loading){
   const actions=make('div',undefined,'wf-row-actions');
   actions.append(button('Catálogo arquivado',()=>switchWorkflowCatalog(false),'wf-outline-button'));
   if(canEditFlow())actions.append(button('Criar automação',createDialog,'wf-primary'));
   intro.append(actions);
  }
  return intro;
 }
 const text = make('div'); text.append(make('p', 'AUTOMAÇÕES QUE MOVEM SEU NEGÓCIO', 'wf-eyebrow'), make('h1', 'Cada conversa, um próximo passo.'), make('p', 'Desenhe jornadas com mensagens, inteligência e ações conectadas.', 'wf-muted'));
 intro.append(text);
 if (!loading) {
  const create = button('Criar automação', () => createDialog(), 'wf-primary');
  create.prepend(ico('plus'));
  intro.append(create);
 }
 return intro;
}
function switchWorkflowCatalog(drafts){
 search='';
 void loadWorkflowPage([0],drafts);
}
function renderDashboard(loading = false) {
 cancelPointerGesture();closeBlockPicker();
 section.classList.remove('is-editor');
 section.replaceChildren(dashboardHeader(loading));
 if (loading || dashboardError || archiveOnly === null) {
  const status = make('p', dashboardError && !loading ? dashboardError : 'Carregando suas automações…', 'wf-status');
  status.setAttribute('role', dashboardError && !loading ? 'alert' : 'status');
  section.append(status);
  return;
 }
 const metrics = make('div', undefined, 'wf-summary');
 for (const [name, value, caption] of [['Fluxos criados', flows.length, 'Jornadas do seu workspace'], ['Automações ativas', flows.filter(item => item.enabled).length, 'Prontas para receber seus contatos'], ['Blocos disponíveis', Object.keys(types).length, 'Do primeiro olá às suas integrações']]) { const item = make('div'); item.append(make('span', name), make('strong', String(value)), make('small', caption)); metrics.append(item); }
 if(!archiveOnly&&!draftMode)section.append(metrics);
 const heading = make('div', undefined, 'wf-list-toolbar'), tabs = make('div', undefined, 'wf-filter-tabs');
 for (const [id, label] of [['all', 'Todos os fluxos'], ['active', 'Ativos'], ['draft', 'Rascunhos']]) { const e = button(label, () => { currentTab = id; renderDashboard(); }); e.setAttribute('aria-pressed', String(currentTab === id)); tabs.append(e); }
 const input = textInput(search, 'Buscar automação…'); input.type = 'search'; input.setAttribute('aria-label', 'Buscar automações'); input.oninput = () => { search = input.value; renderFlowList(); }; const searchBox = make('div', undefined, 'wf-dashboard-search'); searchBox.append(ico('search'), input); if(!archiveOnly&&!draftMode)heading.append(tabs); heading.append(searchBox); section.append(heading);
 statusLine = make('p', dashboardError, 'wf-status'); statusLine.setAttribute('role', dashboardError ? 'alert' : 'status'); statusLine.dataset.error = String(Boolean(dashboardError)); section.append(statusLine);
 listContainer = make('div', undefined, 'wf-flow-grid'); section.append(listContainer);
 renderFlowList();
 if(archiveOnly||draftMode){
  const pagination=make('div',undefined,'wf-list-toolbar');
  if(archiveCursors.length>1)pagination.append(button('Página anterior',()=>loadWorkflowPage(archiveCursors.slice(0,-1),draftMode),'wf-outline-button'));
  if(Number.isInteger(nextArchivePage)||typeof nextArchivePage==='string')pagination.append(button('Próxima página',()=>loadWorkflowPage([...archiveCursors,nextArchivePage],draftMode),'wf-outline-button'));
  if(pagination.childElementCount)section.append(pagination);
  return;
 }
 const guide = make('div', undefined, 'wf-guide'); const content = make('div'); content.append(make('strong', 'Um construtor. Muitas possibilidades.'), make('p', 'Conecte blocos de mensagem, tempo, condições, tags, funil, webhooks e agentes de IA. Comece por um modelo e ajuste cada detalhe.'));
 guide.append(ico('workflow'), content, button('Explorar modelos', () => createDialog(), 'wf-text-button')); section.append(guide);
}
function renderFlowList() {
 const visible = flows.filter(item => (currentTab === 'all' || (currentTab === 'active' ? item.enabled : !item.enabled)) && item.name.toLocaleLowerCase('pt-BR').includes(search.toLocaleLowerCase('pt-BR')));
 listContainer.replaceChildren();
 if (!visible.length) { const empty = make('div', undefined, 'wf-empty-dashboard'); empty.append(make('div', undefined, 'wf-feature-icon'), make('h2', search || archiveOnly || draftMode ? 'Nenhuma jornada encontrada' : 'Seu próximo fluxo começa aqui'), make('p', search ? 'Experimente outro nome ou filtro.' : archiveOnly ? 'Os fluxos importados aparecem neste catálogo.' : draftMode ? 'Os rascunhos desta empresa aparecem aqui.' : 'Crie uma experiência de atendimento com o jeito do seu negócio.')); if(!archiveOnly&&canEditFlow())empty.append(button('Criar minha primeira automação', () => createDialog(), 'wf-primary')); empty.firstChild.append(ico('workflow')); listContainer.append(empty); return; }
 for (const item of visible) {
  const card = make('article', undefined, 'wf-flow-card'), top = make('div', undefined, 'wf-flow-card-top'), symbol = make('span', undefined, 'wf-flow-symbol'); symbol.append(ico(item.trigger?.type === 'webhook' ? 'plug' : 'workflow'));
  top.append(symbol, make('span', item.archived ? 'Arquivada' : item.enabled ? 'Ativo' : 'Rascunho', 'wf-badge ' + (item.enabled ? 'is-active' : '')));
  const open = button(item.name, () => item.archived ? openArchivedFlow(item) : openFlow(item.id), 'wf-flow-name');
  const triggerNames = { first: 'Primeira mensagem', keyword: 'Palavra-chave', webhook: 'Webhook de entrada', manual: 'Início manual' };
  const details = make('p', triggerNames[item.trigger?.type] || 'Início manual', 'wf-flow-trigger'); details.prepend(ico('bolt'));
  const footer = make('div', undefined, 'wf-flow-card-footer'); footer.append(make('span', `${item.graph?.nodes?.length || item.nodeCount || 0} blocos`));
  const actions = make('div', undefined, 'wf-row-actions');
  if(item.archived)actions.append(button('Consultar fluxo',()=>openArchivedFlow(item),'wf-small-button'));
  else {
   if(canEditFlow())actions.append(iconButton('copy','Duplicar '+item.name,()=>duplicateFlow(item)),
    iconButton('trash','Excluir '+item.name,()=>deleteFlow(item)));
   actions.append(button('Abrir fluxo',()=>openFlow(item.id),'wf-small-button'));
  }
  footer.append(actions);
  card.append(top, open, details, footer); listContainer.append(card);
 }
}
async function openArchivedFlow(item) {
 archiveDialog?.close();
 const dialog=modal('Automação arquivada'),request=loadRequest;
 dialog.setAttribute('aria-label','Automação arquivada');
 archiveDialog=dialog;
 const body=make('div',undefined,'wf-log-list');
 body.append(make('p','Consultando a definição…','wf-muted'));
 dialog.append(body);
 dialog.addEventListener('close',()=>{if(archiveDialog===dialog)archiveDialog=undefined;},{once:true});
 dialog.showModal();
 try{
  const {flow:archived}=await api('/workflows/'+encodeURIComponent(item.id)+'?ordinal='+item.ordinal);
  if(!dialog.open||request!==loadRequest)return;
  body.replaceChildren(make('h3',archived.name),make('p',archived.historicalEnabled?'Ativa na origem · execução pausada':'Inativa na origem','wf-muted'));
  for(const node of archived.nodes){
   const row=make('div',undefined,'wf-log-row'),label=types[node.type]?.name||'Bloco de automação';
   row.append(make('strong',label));
   if(node.name)row.append(make('p',node.name));
   body.append(row);
  }
  if(archived.nodes.length<archived.nodeCount)body.append(make('p','A consulta mostra os primeiros '+archived.nodes.length+' blocos.','wf-muted'));
  const access=window.crmAccess;
  if(access?.can('audit.view')&&access.can('leads.view_all')&&(access.can('leads.view')||access.can('inbox.view'))){
   const history=make('div',undefined,'wf-log-list');
   const showHistory=button('Consultar execuções arquivadas',()=>{
    showHistory.remove();
    void renderArchivedHistory(history,dialog,request,archived,[0]);
   },'wf-outline-button');
   body.append(showHistory,history);
  }
 }catch(error){
  if(dialog.open&&request===loadRequest)body.replaceChildren(make('p',error.message,'wf-status'));
 }
}

const archivedRunStates={pending:'Pendente',processing:'Em processamento',waiting_input:'Aguardava resposta',
 waiting_delay:'Aguardava prazo',uncertain:'Incerta',completed:'Concluída',cancelled:'Cancelada',handed_off:'Transferida',failed:'Falhou'};
const archivedRunDispositions={wait_corroborated:'Espera comprovada',effect_uncertain:'Efeito não confirmado',
 closed:'Encerrada',requires_review:'Requer revisão'};
async function renderArchivedHistory(region,dialog,request,definition,cursors){
 region.replaceChildren(make('p','Consultando histórico…','wf-muted'));
 try{
  const {runs,nextAfter}=await api('/workflows/'+encodeURIComponent(definition.id)+'/logs?'+new URLSearchParams({
   ordinal:definition.ordinal,after:cursors.at(-1)
  }));
  if(!dialog.open||request!==loadRequest)return;
  region.replaceChildren(make('h4','Execuções arquivadas'));
  for(const run of runs){
   const row=make('div',undefined,'wf-log-row');
   const started=new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'short'}).format(new Date(run.createdAt));
   row.append(make('strong',archivedRunStates[run.state]),make('p',started+' · '+archivedRunDispositions[run.disposition]));
   region.append(row);
  }
  if(!runs.length)region.append(make('p','Nenhuma execução foi encontrada nesta página.','wf-muted'));
  const pagination=make('div',undefined,'wf-row-actions');
  if(cursors.length>1)pagination.append(button('Execuções anteriores',()=>
   renderArchivedHistory(region,dialog,request,definition,cursors.slice(0,-1)),'wf-outline-button'));
  if(Number.isInteger(nextAfter))pagination.append(button('Mais execuções',()=>
   renderArchivedHistory(region,dialog,request,definition,[...cursors,nextAfter]),'wf-outline-button'));
  if(pagination.childElementCount)region.append(pagination);
 }catch(error){
  if(dialog.open&&request===loadRequest)region.replaceChildren(make('p',error.message,'wf-status'));
 }
}
const workflowPath=(id,drafts=draftMode)=>'/workflows/'+encodeURIComponent(id)+(drafts?'?drafts=1':'');
async function deleteFlow(item) {
 const confirmed=window.confirm(item.nativeDraft?`Retirar o rascunho “${item.name}”?`:`Excluir a automação “${item.name}”? As execuções pendentes serão interrompidas.`);
 if(!confirmed)return;
 const generation=loadRequest;
 try{
  if(item.nativeDraft)await writeDraft(workflowPath(item.id,true),'DELETE',{version:item.version});
  else await api(workflowPath(item.id,false),'DELETE');
  if(generation!==loadRequest)return;
  flows=flows.filter(flow=>flow.id!==item.id);
  renderDashboard();
  notify('Automação excluída.');
 }catch(error){if(generation===loadRequest)notify(error.message,true);}
}
async function createFlow(payload,drafts=draftMode){
 const result=drafts?await writeDraft('/workflows','POST',payload):await api('/workflows','POST',payload);
 return result.flow||result;
}
async function duplicateFlow(item) {
 const generation=loadRequest;
 try{
  const opened=item.graph?item:await api(workflowPath(item.id,Boolean(item.nativeDraft)));
  const source=opened.flow||opened;
  if(generation!==loadRequest)return;
  const copy=await createFlow({name:source.name.slice(0,90)+' · cópia',trigger:deep(source.trigger),
   graph:deep(source.graph),enabled:false},Boolean(item.nativeDraft));
  if(generation!==loadRequest)return;
  flows.unshift(copy);
  await openFlow(copy.id);
  notify('Cópia criada como rascunho.');
 }catch(error){if(generation===loadRequest)notify(error.message,true);}
}
function modal(title, className = '') { const dialog = make('dialog', undefined, 'wf-dialog ' + className); const top = make('div', undefined, 'wf-dialog-heading'); top.append(make('h2', title), iconButton('x', 'Fechar', () => dialog.close())); dialog.append(top); document.body.append(dialog); dialog.addEventListener('close', () => dialog.remove()); dialog.addEventListener('click', event => { if (event.target !== dialog) return; const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); }); return dialog; }
function createDialog() {
 if(!canEditFlow()||archiveOnly!==false)return;
 const dialog = modal('O que sua próxima automação vai fazer?', 'wf-create-dialog'); dialog.append(make('p', 'Escolha um ponto de partida. Você pode personalizar todos os blocos.', 'wf-muted'));
 createFlowDialog=dialog;
 dialog.addEventListener('close',()=>{if(createFlowDialog===dialog)createFlowDialog=undefined;},{once:true});
 const name = textInput('Nova automação', 'Nome da automação'); name.maxLength = 100; dialog.append(field('Nome da jornada', name));
 const options = make('div', undefined, 'wf-template-grid'); let kind = 'blank';
 for (const [id, symbol, title, desc] of [['blank', 'plus', 'Começar do zero', 'Uma tela em branco para suas ideias.'], ['welcome', 'messages', 'Receber e qualificar', 'Boas-vindas e escolhas para conhecer o lead.'], ['followup', 'clock', 'Acompanhar interesse', 'Mensagem, espera e condição para dar continuidade.'], ['webhook', 'plug', 'Conectar um sistema', 'Uma entrada externa para iniciar a conversa.']]) {
  const option = button('', () => { kind = id; for (const item of options.children) item.setAttribute('aria-pressed', String(item === option)); }, 'wf-template'); option.setAttribute('aria-pressed', String(id === kind)); option.append(ico(symbol), make('strong', title), make('span', desc)); options.append(option);
 }
 const generation=loadRequest,targetDraftMode=draftMode;
 let attempt;
 const status=make('p','','wf-status');status.setAttribute('role','status');
 const create=button('Criar e abrir construtor',async()=>{
  if(generation!==loadRequest)return;
  create.disabled=true;
  try{
   const title=name.value.trim();
   if(!attempt||attempt.kind!==kind||attempt.title!==title)attempt={kind,title,payload:template(kind,title)};
   const saved=await createFlow(attempt.payload,targetDraftMode);
   if(generation!==loadRequest||!dialog.open)return;
   flows.unshift(saved);
   dialog.close();
   await openFlow(saved.id);
  }catch(error){status.textContent=error.message;status.dataset.error='true';}
  finally{create.disabled=false;}
 },'wf-primary');
 const foot=make('div',undefined,'wf-dialog-footer');foot.append(status,create);
 dialog.append(options,foot);dialog.showModal();name.select();
}
function template(kind, name) {
 if (!name) throw new Error('Dê um nome à sua automação.');
 const result = { name, enabled: false, trigger: { type: kind === 'webhook' ? 'webhook' : kind === 'followup' ? 'manual' : 'first', keyword: '' }, graph: null };
 if (kind === 'blank') return result;
 const first = defaultNode('message', { x: 310, y: 100 }); first.title = 'Dar boas-vindas'; first.body = 'Olá, {{name}}! Que bom ter você por aqui. Como podemos ajudar?';
 let nodes = [first];
 if (kind === 'welcome') {
  const question = defaultNode('choice', { x: 610, y: 100 }), services = defaultNode('tag', { x: 910, y: 70 }), human = defaultNode('handoff', { x: 910, y: 350 });
  question.title = 'Entender o interesse'; question.body = 'O que você procura hoje?'; services.label = 'Interessado'; services.title = 'Marcar interesse'; question.options[0].next = services.id; question.options[1].next = human.id; first.next = question.id; nodes.push(question, services, human);
 } else if (kind === 'followup') {
  first.body = 'Olá, {{name}}! Vamos continuar nossa conversa?'; const delay = defaultNode('delay', { x: 610, y: 100 }), condition = defaultNode('condition', { x: 910, y: 100 }), stop = defaultNode('stop', { x: 1210, y: 50 }), follow = defaultNode('message', { x: 1210, y: 320 }); delay.seconds = 3600; condition.title = 'Já se tornou cliente?'; condition.value = 'Cliente'; condition.yes = stop.id; condition.no = follow.id; follow.body = 'Se ainda tiver alguma dúvida, nossa equipe está por aqui para ajudar.'; first.next = delay.id; delay.next = condition.id; nodes.push(delay, condition, stop, follow);
 }
 result.graph = { start: first.id, nodes }; return result;
}
async function openFlow(id) {
 if (flow?.id !== id && !checkUnsaved()) return;
 const request = ++renderRequest; notify('Abrindo automação…');
 try { const result = await api(workflowPath(id)); if (request !== renderRequest) return; flow = result.flow || result; flow.trigger ||= { type: 'manual', keyword: '' }; if (flow.graph) for (const node of flow.graph.nodes) { node.x = Number(node.x) || 330; node.y = Number(node.y) || 100; } dirty = false; selectedId = undefined; selectionPanel = 'trigger'; linkFrom = undefined; zoom = .85; undoStack = []; redoStack = []; renderEditor(); }
 catch (error) { if(request===renderRequest)notify(error.message,true); }
}
function backToDashboard() { if (!checkUnsaved()) return; flow = undefined; dirty = false; window.openWorkflowStudio(); }
function serializeFlow() {
 const result = deep(flow);
 for (const node of result.graph?.nodes || []) { if (node._headersRaw !== undefined) { try { node.headers = JSON.parse(node._headersRaw); } catch { throw new Error('Os cabeçalhos do bloco “' + node.title + '” precisam ser um objeto JSON válido.'); } delete node._headersRaw; } }
 return result;
}
async function saveFlow() {
 if(!canEditFlow()){notify('Seu acesso permite visualizar este fluxo.',true);return false;}
 if (busy || !flow) return false;
 busy = true; saveButton.disabled = true; notify('Salvando automação…');
 const request=renderRequest,previousState=JSON.stringify(flow);
 try {
  const payload=serializeFlow();
  const result=flow.nativeDraft
   ? await writeDraft(workflowPath(flow.id,true),'PUT',{name:payload.name,graph:payload.graph,trigger:payload.trigger,version:payload.version})
   : await api(workflowPath(flow.id,false),'PUT',payload);
  if(request!==renderRequest||!flow)return false;
  const saved=result.flow||result;
  const changedWhileSaving=flow.nativeDraft&&previousState!==JSON.stringify(flow);
  if(changedWhileSaving){
   flow.version=saved.version;
   delete flow.validationInboxWait;
   delete flow.validationWebhookWait;
   dirty=true;
  }
  else{flow=saved;dirty=false;}
  const index=flows.findIndex(item=>item.id===saved.id);
  if(index>=0)flows[index]=deep(saved);
  else flows.unshift(deep(saved));
  if(changedWhileSaving){
   renderInspector();
   notify('A versão foi salva. Há novas alterações neste rascunho.');
   return true;
  }
  notify(flow.enabled?'Fluxo salvo e ativo.':'Rascunho salvo. Nenhum gatilho automático está ativo.');
  drawScene();renderInspector();return true;
 }
 catch (error) { notify(error.message, true); return false; }
 finally { busy = false; if (saveButton) saveButton.disabled = false; }
}
function renderEditor() {
 cancelPointerGesture();closeBlockPicker();
 section.replaceChildren(); section.classList.add('is-editor');
 const header = make('div', undefined, 'wf-editor-heading'), headLeft = make('div', undefined, 'wf-editor-heading-left');
 const back = iconButton('back', 'Voltar às automações', backToDashboard); const titleWrap = make('div'); titleWrap.append(make('p', 'CONSTRUTOR DE JORNADAS', 'wf-eyebrow')); const name = textInput(nowName()); name.className = 'wf-title-input'; name.maxLength = 100; name.setAttribute('aria-label', 'Nome da automação'); name.onfocus = snapshot; name.oninput = () => { flow.name = name.value; dirty = true; notify('Alterações ainda não salvas'); }; titleWrap.append(name); headLeft.append(back, titleWrap);
 const actions = make('div', undefined, 'wf-editor-actions'); const enabled = make('label', undefined, 'wf-active-toggle'), check = make('input'); check.type = 'checkbox'; check.checked = Boolean(flow.enabled); check.onchange = () => { snapshot(); flow.enabled = check.checked; markDirty(check.checked ? 'Salve para ativar esta jornada.' : 'Salve para pausar os novos gatilhos.'); }; enabled.append(check, make('span', 'Ativar fluxo'));
 const preview = button('Testar', previewDialog, 'wf-test-button'); preview.prepend(ico('play')); saveButton = button('Salvar fluxo', saveFlow, 'wf-primary'); saveButton.prepend(ico('check'));
 if(!flow.nativeDraft)actions.append(enabled,preview);
 if(canEditFlow())actions.append(saveButton);
 header.append(headLeft, actions); section.append(header);
 const sub = make('div', undefined, 'wf-editor-subbar'); statusLine = make('p', dirty ? 'Alterações ainda não salvas' : 'Todas as alterações salvas', 'wf-status'); statusLine.setAttribute('role', 'status');
 const subActions = make('div');
 if(!flow.nativeDraft||canEditFlow())subActions.append(button('Prévia dos caminhos',staticPreviewDialog));
 subActions.append(button('Tela cheia', async () => { try { if (document.fullscreenElement) await document.exitFullscreen(); else await section.requestFullscreen(); } catch { notify('O navegador não permitiu a tela cheia. Você pode usar o canvas normalmente.'); } }), button('Gatilho de entrada', () => { selectionPanel = 'trigger'; selectedId = undefined; renderInspector(); drawScene(); }));
 if(!flow.nativeDraft)subActions.append(button('Histórico',logsDialog));
 sub.append(statusLine, subActions); section.append(sub);
 const editor = make('div', undefined, 'wf-editor'); const palette = make('aside', undefined, 'wf-palette'); palette.setAttribute('aria-label', 'Biblioteca de blocos');
 const paletteHead = make('div', undefined, 'wf-palette-heading'); paletteHead.append(make('strong', 'Blocos da jornada'), make('p', 'Arraste para o canvas ou clique para adicionar.')); palette.append(paletteHead);
 const groups = [['CONVERSA', ['message', 'choice', 'media', 'ai']], ['LÓGICA & TEMPO', ['delay', 'condition', 'handoff', 'stop']], ['AÇÕES & INTEGRAÇÕES', ['tag', 'stage', 'http']]];
 for (const [label, items] of groups) { palette.append(make('p', label, 'wf-palette-group')); for (const type of items) { const item = button('', () => addNode(type), 'wf-palette-item'); item.draggable = true;if(type==='http')item.dataset.permission='automations.manage integrations.manage'; item.title = types[type].description; item.ondragstart = event => { event.dataTransfer.setData('application/x-follow-node', type); event.dataTransfer.effectAllowed = 'copy'; }; const symbol = make('span', undefined, 'wf-type-icon wf-' + types[type].color); symbol.append(ico(types[type].icon)); item.append(symbol, make('span', types[type].name), make('span', '+', 'wf-palette-plus')); palette.append(item); } }
 const paletteNote = make('div', undefined, 'wf-palette-note'); paletteNote.append(ico('help'), make('p', 'Arraste a bolinha de saída até um bloco ou solte no canvas para escolher o próximo passo.')); palette.append(paletteNote);
 const canvasWrap = make('div', undefined, 'wf-canvas-wrap'); const tools = make('div', undefined, 'wf-canvas-tools'); tools.append(iconButton('undo', 'Desfazer última alteração', undo), iconButton('layers', 'Organizar blocos', arrange), iconButton('fit', 'Enquadrar fluxo', fit)); countLabel = make('span', '', 'wf-block-count'); tools.append(countLabel); canvasWrap.append(tools);
 viewport = make('div', undefined, 'wf-viewport'); viewport.tabIndex = 0; viewport.setAttribute('aria-label', 'Canvas do fluxo. Use os blocos e o painel lateral para editar.'); const spacer = make('div', undefined, 'wf-canvas-spacer'); scene = make('div', undefined, 'wf-scene'); spacer.append(scene); viewport.append(spacer); canvasWrap.append(viewport);
 viewport.ondragover = event => { if (event.dataTransfer.types.includes('application/x-follow-node')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } };
 viewport.ondrop = event => { const type = event.dataTransfer.getData('application/x-follow-node'); if (!types[type]) return; event.preventDefault(); addNode(type, canvasPoint(event.clientX,event.clientY)); };
 viewport.onpointerdown = event => { if (pointerGesture || event.button!==0 || event.target.closest('button,.wf-node,input,textarea,select,.wf-trigger,.wf-block-picker')) return;closeBlockPicker(); const start = { x: event.clientX, y: event.clientY, left: viewport.scrollLeft, top: viewport.scrollTop }; viewport.setPointerCapture(event.pointerId); viewport.classList.add('is-panning'); const move = moveEvent => { viewport.scrollLeft = start.left - moveEvent.clientX + start.x; viewport.scrollTop = start.top - moveEvent.clientY + start.y; }; const end = () => { viewport.removeEventListener('pointermove', move); viewport.removeEventListener('pointerup', end); viewport.removeEventListener('pointercancel', end); viewport.classList.remove('is-panning'); }; viewport.addEventListener('pointermove', move); viewport.addEventListener('pointerup', end); viewport.addEventListener('pointercancel', end); };
 const zoomBar = make('div', undefined, 'wf-zoom'); const zoomText = button('85%', () => setZoom(1), 'wf-zoom-value'); zoomBar.append(iconButton('zoomOut', 'Diminuir zoom', () => setZoom(zoom - .1)), zoomText, iconButton('zoomIn', 'Aumentar zoom', () => setZoom(zoom + .1))); canvasWrap.append(zoomBar);
 const hint = make('div', '', 'wf-link-hint'); hint.id = 'wf-link-hint'; hint.hidden = true; canvasWrap.append(hint);
 inspector = make('aside', undefined, 'wf-inspector'); inspector.setAttribute('aria-label', 'Configuração do bloco selecionado'); editor.append(palette, canvasWrap, inspector); section.append(editor);
 drawScene(); renderInspector();
}
function setZoom(value) { zoom = Math.max(.35, Math.min(1.5, Math.round(value * 100) / 100)); const label = $('.wf-zoom-value', section); if (label) label.textContent = Math.round(zoom * 100) + '%'; if (scene) { scene.style.transform = `scale(${zoom})`; updateSceneSize(); drawLines(); } }
function updateSceneSize() { const maxX = Math.max(1600, ...allNodes().map(node => (Number(node.x) || 0) + 460)), maxY = Math.max(900, ...allNodes().map(node => (Number(node.y) || 0) + 500)); scene.style.width = maxX + 'px'; scene.style.height = maxY + 'px'; scene.parentElement.style.width = maxX * zoom + 'px'; scene.parentElement.style.height = maxY * zoom + 'px'; }
function drawScene() {
 if (!scene?.isConnected || !flow) return;
 const oldTop = viewport.scrollTop, oldLeft = viewport.scrollLeft;
 scene.replaceChildren(); scene.style.transform = `scale(${zoom})`; updateSceneSize();
 lines = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); lines.classList.add('wf-connections'); lines.setAttribute('aria-hidden', 'true'); scene.append(lines);
 const trigger = make('div', undefined, 'wf-trigger'); trigger.dataset.trigger = 'true';
 const triggerSymbol = make('span', undefined, 'wf-trigger-icon'); triggerSymbol.append(ico('bolt')); const triggerName = { first: 'Primeira mensagem', keyword: 'Palavra-chave', webhook: 'Webhook de entrada', manual: 'Início manual' }[flow.trigger.type] || 'Início manual';
 trigger.append(triggerSymbol, make('small', 'QUANDO ACONTECER'), button(triggerName, () => { selectedId = undefined; selectionPanel = 'trigger'; renderInspector(); drawScene(); }, 'wf-trigger-title'));
 if (flow.trigger.type === 'keyword' && flow.trigger.keyword) trigger.append(make('span', '“' + flow.trigger.keyword + '”', 'wf-trigger-keyword'));
 const start = outputPort('Iniciar jornada', {id:'$start',key:'start'}); start.dataset.port = 'start'; trigger.append(start); scene.append(trigger);
 for (const node of allNodes()) {
  const type = types[node.type] || types.message, card = make('article', undefined, 'wf-node wf-node-' + type.color); card.dataset.nodeId = node.id; card.dataset.selected = String(node.id === selectedId); card.style.left = (Number(node.x) || 0) + 'px'; card.style.top = (Number(node.y) || 0) + 'px';
  const header = make('div', undefined, 'wf-node-header'), symbol = make('span', undefined, 'wf-type-icon wf-' + type.color); symbol.append(ico(type.icon));
  const selectNode=()=>{if(linkFrom)return connectTo(node.id);selectedId=node.id;selectionPanel='block';renderInspector();drawScene();};
  const select = button(node.title || type.name,selectNode,'wf-node-title');
  const grip = iconButton('grip', 'Arrastar bloco ' + (node.title || type.name), () => {}); grip.classList.add('wf-node-grip'); grip.title='Arraste este bloco por qualquer área sem campos'; header.append(symbol, select, grip); card.append(header);
  const input = button('Entrada', () => { if (linkFrom) connectTo(node.id); else { selectedId = node.id; selectionPanel = 'block'; renderInspector(); drawScene(); } }, 'wf-input'); input.dataset.input = 'true'; input.setAttribute('aria-label', linkFrom ? 'Conectar à entrada de ' + (node.title || type.name) : 'Entrada de ' + (node.title || type.name)); card.append(input);
  card.addEventListener('pointerdown',event=>startDrag(event,node,card));card.addEventListener('click',event=>{if(linkFrom&&!event.target.closest('[data-port],.wf-node-grip'))connectTo(node.id);});
  const kind = make('small', type.name.toLocaleUpperCase('pt-BR'), 'wf-node-type'); const body = button(description(node),selectNode,'wf-node-preview'); card.append(kind, body);
  for (const output of outputs(node)) { const out = outputPort(output.label,{id:node.id,key:output.key});out.dataset.port=output.key;out.dataset.connected=String(Boolean(output.target)); card.append(out); }
  if (!outputs(node).length) card.append(make('span', node.type === 'handoff' ? 'Continua com a equipe' : 'Fim desta jornada', 'wf-end-label'));
  scene.append(card);
 }
 if (!allNodes().length) { const empty = make('div', undefined, 'wf-canvas-empty'); const symbol = make('div', undefined, 'wf-feature-icon'); symbol.append(ico('workflow')); empty.append(symbol, make('h2', 'Uma boa jornada começa com um bloco.'), make('p', 'Arraste uma ação da biblioteca ao lado ou comece enviando uma mensagem.'), button('Adicionar primeira mensagem', () => addNode('message'), 'wf-primary')); scene.append(empty); }
 if (countLabel) countLabel.textContent = `${allNodes().length} ${allNodes().length === 1 ? 'bloco' : 'blocos'}`;
 const hint = $('#wf-link-hint', section); if (hint) { hint.hidden = !linkFrom; hint.replaceChildren(make('span', 'Arraste a saída, clique em um bloco ou adicione o próximo passo.'),button('Adicionar bloco',()=>openPickerForLink(linkFrom),'wf-link-add'), button('Cancelar', () => { closeBlockPicker();linkFrom = undefined; drawScene(); })); }
 scene.classList.toggle('is-linking', Boolean(linkFrom));
 viewport.scrollTop = oldTop; viewport.scrollLeft = oldLeft;
 requestAnimationFrame(drawLines);
}
function drawLines() {
 if (!lines?.isConnected || !scene) return; lines.replaceChildren();
 const sceneBounds = scene.getBoundingClientRect();
 const connection = (fromId, key, toId) => {
  if (!toId) return; const fromCard = fromId === '$start' ? $('.wf-trigger', scene) : [...scene.querySelectorAll('.wf-node')].find(el => el.dataset.nodeId === fromId); const toCard = [...scene.querySelectorAll('.wf-node')].find(el => el.dataset.nodeId === toId);
  const from = fromCard && [...fromCard.querySelectorAll('[data-port]')].find(el => el.dataset.port === key), to = toCard?.querySelector('[data-input]'); if (!from || !to) return;
  const a = from.getBoundingClientRect(), b = to.getBoundingClientRect(); const x1 = (a.right - sceneBounds.left) / zoom + 13, y1 = (a.top + a.height / 2 - sceneBounds.top) / zoom, x2 = (b.left - sceneBounds.left) / zoom - 12, y2 = (b.top + b.height / 2 - sceneBounds.top) / zoom, bend = Math.max(60, Math.abs(x2 - x1) * .5);
  const path = document.createElementNS(lines.namespaceURI, 'path'); path.setAttribute('d', `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`); if (fromId === selectedId) path.classList.add('is-selected'); lines.append(path);
  const dot = document.createElementNS(lines.namespaceURI, 'circle'); dot.setAttribute('cx', x2); dot.setAttribute('cy', y2); dot.setAttribute('r', '3'); lines.append(dot);
 };
 connection('$start', 'start', flow.graph?.start); for (const node of allNodes()) for (const output of outputs(node)) connection(node.id, output.key, output.target);
 drawConnectionPreview();
}
function sourcePort(source) {
 const card=source?.id==='$start'?$('.wf-trigger',scene):[...scene.querySelectorAll('.wf-node')].find(node=>node.dataset.nodeId===source?.id);
 return card&&[...card.querySelectorAll('[data-port]')].find(port=>port.dataset.port===source?.key);
}
function canvasPoint(clientX,clientY) {
 const rect=scene.getBoundingClientRect();
 return {x:Math.max(20,Math.min(9000,Math.round((clientX-rect.left)/zoom))),y:Math.max(20,Math.min(9000,Math.round((clientY-rect.top)/zoom)))};
}
function sourceExists(source) {return source?.id==='$start'||Boolean(getNode(source?.id)&&outputs(getNode(source.id)).some(output=>output.key===source.key));}
function createsCycle(sourceId,targetId) {
 if(sourceId==='$start')return false;
 const seen=new Set(),pending=[targetId];
 while(pending.length){const id=pending.pop();if(id===sourceId)return true;if(seen.has(id))continue;seen.add(id);const node=getNode(id);if(node)pending.push(...outputs(node).map(output=>output.target).filter(Boolean));}
 return false;
}
function connectTo(target) {
 if(!canEditFlow())return notify('Seu acesso permite visualizar este fluxo.',true);
 if(!sourceExists(linkFrom)||!getNode(target)||target===linkFrom.id)return notify('Escolha outro bloco para continuar a jornada.',true);
 if(createsCycle(linkFrom.id,target))return notify('Essa conexão criaria um ciclo. Escolha um próximo passo fora deste caminho.',true);
 const from=getNode(linkFrom.id),current=linkFrom.id==='$start'?flow.graph?.start:outputs(from).find(output=>output.key===linkFrom.key)?.target;
 if(current!==target){snapshot();if(linkFrom.id==='$start')flow.graph.start=target;else setOutput(from,linkFrom.key,target);dirty=true;}
 closeBlockPicker();linkFrom=undefined;markDirty('Conexão criada. Salve quando terminar.');renderInspector();
}
function outputPort(label,source) {
 const port=button(label,()=>{if(!canEditFlow())return;closeBlockPicker();linkFrom={...source};drawScene();},'wf-output');
 port.setAttribute('aria-label',label+'. Arraste para conectar ou pressione Enter para escolher o próximo passo.');
 port.setAttribute('aria-pressed',String(linkFrom?.id===source.id&&linkFrom?.key===source.key));
 const knob=make('span',undefined,'wf-port-knob');knob.setAttribute('aria-hidden','true');port.append(ico('arrow'),knob);
 port.addEventListener('pointerdown',event=>startConnection(event,source,port));
 port.addEventListener('keydown',event=>{if(['Enter',' '].includes(event.key)&&canEditFlow()){event.preventDefault();event.stopPropagation();linkFrom={...source};drawScene();openPickerForLink(source);}});
 return port;
}
function clearConnectionTargets(){scene?.querySelectorAll('[data-connection-target]').forEach(node=>delete node.dataset.connectionTarget);}
function drawConnectionPreview() {
 const gesture=pointerGesture;if(gesture?.kind!=='connection'||!gesture.moved||!lines?.isConnected)return;
 const from=sourcePort(gesture.source);if(!from)return;
 const origin=scene.getBoundingClientRect(),a=from.getBoundingClientRect(),x1=(a.right-origin.left)/zoom+12,y1=(a.top+a.height/2-origin.top)/zoom,x2=(gesture.clientX-origin.left)/zoom,y2=(gesture.clientY-origin.top)/zoom,bend=Math.max(45,Math.abs(x2-x1)*.45);
 const path=document.createElementNS(lines.namespaceURI,'path');path.classList.add('wf-connection-preview');path.setAttribute('d',`M${x1},${y1} C${x1+bend},${y1} ${x2-bend},${y2} ${x2},${y2}`);lines.append(path);
 const dot=document.createElementNS(lines.namespaceURI,'circle');dot.classList.add('wf-connection-preview-dot');dot.setAttribute('cx',x2);dot.setAttribute('cy',y2);dot.setAttribute('r','5');lines.append(dot);
}
function suppressGestureClick(event){suppressPointerClick={pointerId:event.pointerId,at:performance.now()};}
// A fresh press is a new interaction, even when it follows a drop very quickly.
document.addEventListener('pointerdown',()=>{suppressPointerClick=undefined;},true);
document.addEventListener('click',event=>{
 if(suppressPointerClick&&event.detail>0&&performance.now()-suppressPointerClick.at<120&&(event.pointerId===suppressPointerClick.pointerId||event.pointerId===undefined)&&event.target.closest('#workflows-workspace')){suppressPointerClick=undefined;event.preventDefault();event.stopImmediatePropagation();}
},true);
function cancelPointerGesture(){pointerGesture?.cancel?.();}
function startConnection(event,source,port) {
 if(event.button!==0||!canEditFlow()||pointerGesture)return;
 event.preventDefault();event.stopPropagation();closeBlockPicker();
 const previous=linkFrom,gesture={kind:'connection',source:{...source},port,pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,clientX:event.clientX,clientY:event.clientY,moved:false};
 pointerGesture=gesture;port.setPointerCapture(event.pointerId);
 const cleanup=()=>{port.removeEventListener('pointermove',move);port.removeEventListener('pointerup',up);port.removeEventListener('pointercancel',cancel);port.removeEventListener('lostpointercapture',cancel);if(pointerGesture===gesture)pointerGesture=undefined;clearConnectionTargets();scene?.classList.remove('is-dragging-connection');if(port.hasPointerCapture(event.pointerId))port.releasePointerCapture(event.pointerId);};
 const move=e=>{if(e.pointerId!==gesture.pointerId)return;gesture.clientX=e.clientX;gesture.clientY=e.clientY;if(!gesture.moved&&Math.hypot(e.clientX-gesture.startX,e.clientY-gesture.startY)<dragThreshold)return;gesture.moved=true;linkFrom={...source};scene.classList.add('is-linking','is-dragging-connection');port.setAttribute('aria-pressed','true');clearConnectionTargets();const target=document.elementFromPoint(e.clientX,e.clientY)?.closest('.wf-node');if(target&&scene.contains(target)){const id=target.dataset.nodeId;target.dataset.connectionTarget=id!==source.id&&!createsCycle(source.id,id)?'valid':'invalid';}drawLines();};
 const up=e=>{if(e.pointerId!==gesture.pointerId)return;const moved=gesture.moved,target=document.elementFromPoint(e.clientX,e.clientY),node=target?.closest('.wf-node'),bounds=viewport.getBoundingClientRect(),inside=e.clientX>=bounds.left&&e.clientX<=bounds.right&&e.clientY>=bounds.top&&e.clientY<=bounds.bottom,point=canvasPoint(e.clientX,e.clientY);cleanup();if(!moved)return;suppressGestureClick(e);if(!canEditFlow()){linkFrom=undefined;drawScene();return;}linkFrom={...source};if(node&&scene.contains(node)){connectTo(node.dataset.nodeId);if(linkFrom){linkFrom=previous;drawScene();}return;}if(inside&&target&&viewport.contains(target)&&!target.closest('.wf-trigger,button,input,textarea,select,a,.wf-canvas-tools,.wf-zoom,.wf-link-hint')){drawScene();openBlockPicker(source,point,{x:e.clientX,y:e.clientY});return;}linkFrom=previous;drawScene();notify('Conexão cancelada. Solte em um bloco ou em uma área vazia do canvas.');};
 const cancel=()=>{cleanup();linkFrom=previous;drawScene();};gesture.cancel=cancel;
 port.addEventListener('pointermove',move);port.addEventListener('pointerup',up);port.addEventListener('pointercancel',cancel);port.addEventListener('lostpointercapture',cancel);
}
function openPickerForLink(source) {
 if(!sourceExists(source)||!canEditFlow())return;
 const port=sourcePort(source);if(!port)return;const rect=port.getBoundingClientRect(),bounds=viewport.getBoundingClientRect(),x=Math.min(bounds.right-30,rect.right+90),y=Math.min(bounds.bottom-40,rect.top+rect.height/2+35);
 openBlockPicker(source,canvasPoint(x,y),{x,y});
}
function closeBlockPicker(restoreFocus=false) {
 if(!blockPicker)return;
 const previous=blockPicker;blockPicker=undefined;previous.node.remove();document.removeEventListener('pointerdown',previous.outside,true);window.removeEventListener('resize',previous.reposition);viewport?.removeEventListener('scroll',previous.onScroll);
 if(restoreFocus)requestAnimationFrame(()=>sourcePort(previous.source)?.focus({preventScroll:true}));
}
function openBlockPicker(source,coords,client) {
 closeBlockPicker();if(!canEditFlow()||!sourceExists(source))return;
 const picker=make('div',undefined,'wf-block-picker');picker.id='wf-block-picker';picker.dataset.permission='automations.manage';picker.setAttribute('role','dialog');picker.setAttribute('aria-labelledby','wf-block-picker-title');
 const head=make('div',undefined,'wf-picker-heading'),copy=make('div');copy.append(make('p','PRÓXIMO PASSO','wf-eyebrow'),make('h3','Qual bloco vem agora?'));copy.lastElementChild.id='wf-block-picker-title';const close=iconButton('x','Cancelar escolha do próximo bloco',()=>{closeBlockPicker(true);linkFrom=undefined;drawScene();});head.append(copy,close);
 const search= textInput('','Buscar mensagem, condição, IA…');search.type='search';search.className='wf-picker-search';search.setAttribute('aria-label','Buscar tipo de bloco');const list=make('div',undefined,'wf-picker-list');list.setAttribute('role','group');list.setAttribute('aria-label','Tipos de bloco disponíveis');
 const foot=make('p','Escolha um bloco para criar e conectar. Esc cancela.','wf-picker-foot');picker.append(head,search,list,foot);viewport.parentElement.append(picker);
 const normalize=value=>value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLocaleLowerCase('pt-BR');
 const choose=type=>{if(!canAddType(type)||!sourceExists(source))return; if(allNodes().length>=100)return notify('Este fluxo já possui 100 blocos.',true);snapshot();const node=defaultNode(type,coords),from=getNode(source.id),prior=source.id==='$start'?flow.graph?.start:outputs(from).find(output=>output.key===source.key)?.target;if(!flow.graph)flow.graph={start:node.id,nodes:[]};flow.graph.nodes.push(node);if(prior&&outputs(node).length===1&&outputs(node)[0].key==='next')node.next=prior;if(source.id==='$start')flow.graph.start=node.id;else setOutput(from,source.key,node.id);closeBlockPicker();linkFrom=undefined;selectedId=node.id;selectionPanel='block';markDirty('Bloco criado e conectado. Configure os detalhes ao lado.');renderInspector();};
 const render=()=>{list.replaceChildren();const term=normalize(search.value.trim());for(const [type,definition]of Object.entries(types)){if(!canAddType(type)||!normalize(definition.name+' '+definition.description).includes(term))continue;const row=button('',()=>choose(type),'wf-picker-option');row.dataset.blockType=type;row.dataset.permission=type==='http'?'automations.manage integrations.manage':'automations.manage';const symbol=make('span',undefined,'wf-type-icon wf-'+definition.color);symbol.append(ico(definition.icon));const text=make('span',undefined,'wf-picker-option-copy');text.append(make('strong',definition.name),make('small',definition.description));row.append(symbol,text,ico('plus'));list.append(row);}if(!list.children.length)list.append(make('p','Nenhum bloco encontrado. Experimente outro termo.','wf-picker-empty'));};
 search.oninput=render;
 picker.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeBlockPicker(true);linkFrom=undefined;drawScene();return;}const options=[...list.querySelectorAll('button')],index=options.indexOf(document.activeElement);if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();const next=e.key==='ArrowDown'?(index+1)%options.length:(index<0?options.length-1:(index-1+options.length)%options.length);options[next]?.focus();}else if(e.key==='Enter'&&e.target===search&&options.length){e.preventDefault();options[0].click();}else if(e.key==='Tab'){const controls=[close,search,...options],current=controls.indexOf(document.activeElement);if(e.shiftKey&&current===0){e.preventDefault();controls.at(-1)?.focus();}else if(!e.shiftKey&&current===controls.length-1){e.preventDefault();close.focus();}}});
 const reposition=()=>{if(!picker.isConnected)return;const rect=viewport.parentElement.getBoundingClientRect(),maxWidth=Math.max(220,Math.min(330,rect.width-20));picker.style.width=maxWidth+'px';picker.style.maxHeight=Math.max(220,Math.min(480,rect.height-24))+'px';const height=picker.getBoundingClientRect().height;picker.style.left=Math.max(10,Math.min(rect.width-maxWidth-10,client.x-rect.left+12))+'px';picker.style.top=Math.max(12,Math.min(rect.height-height-12,client.y-rect.top+12))+'px';};
 const pickerScroll={left:viewport.scrollLeft,top:viewport.scrollTop};const outside=e=>{if(!picker.contains(e.target)){closeBlockPicker();linkFrom=undefined;scene.classList.remove('is-linking');scene.querySelectorAll('.wf-output[aria-pressed=true]').forEach(port=>port.setAttribute('aria-pressed','false'));const hint=$('#wf-link-hint',section);if(hint)hint.hidden=true;drawLines();}};const onScroll=()=>{if(viewport.scrollLeft===pickerScroll.left&&viewport.scrollTop===pickerScroll.top)return;closeBlockPicker();linkFrom=undefined;drawScene();};
 blockPicker={node:picker,source:{...source},outside,reposition,onScroll};render();reposition();document.addEventListener('pointerdown',outside,true);window.addEventListener('resize',reposition);viewport.addEventListener('scroll',onScroll);requestAnimationFrame(()=>{if(picker.isConnected)search.focus({preventScroll:true});});
}
function startDrag(event,node,card) {
 if(event.button!==0||pointerGesture||!canEditFlow()||event.target.closest(interactiveSurface))return;
 const control=event.target.closest('button');if(control&&!control.matches('.wf-node-title,.wf-node-preview,.wf-node-grip'))return;
 event.preventDefault();event.stopPropagation();closeBlockPicker();
 const start={x:event.clientX,y:event.clientY,left:Number(node.x)||0,top:Number(node.y)||0,scrollLeft:viewport.scrollLeft,scrollTop:viewport.scrollTop},oldDirty=dirty,oldRedo=redoStack,oldSelected=selectedId,oldPanel=selectionPanel,gesture={kind:'node',pointerId:event.pointerId,moved:false};let saved;
 pointerGesture=gesture;
 const cleanup=()=>{document.removeEventListener('pointermove',move,true);document.removeEventListener('pointerup',up,true);document.removeEventListener('pointercancel',cancel,true);card.removeEventListener('lostpointercapture',cancel);if(pointerGesture===gesture)pointerGesture=undefined;card.classList.remove('is-dragging');if(card.hasPointerCapture(event.pointerId))card.releasePointerCapture(event.pointerId);};
 const rollback=()=>{node.x=start.left;node.y=start.top;if(saved&&undoStack.at(-1)===saved)undoStack.pop();redoStack=oldRedo;dirty=oldDirty;selectedId=oldSelected;selectionPanel=oldPanel;};
 const move=e=>{if(e.pointerId!==gesture.pointerId)return;if(!gesture.moved&&Math.hypot(e.clientX-start.x,e.clientY-start.y)<dragThreshold)return;if(!gesture.moved){saved=snapshot();gesture.moved=true;card.setPointerCapture(event.pointerId);selectedId=node.id;scene.querySelectorAll('.wf-node').forEach(item=>item.dataset.selected=String(item===card));card.classList.add('is-dragging');}const bounds=viewport.getBoundingClientRect();if(e.clientX>bounds.right-28)viewport.scrollLeft+=12;else if(e.clientX<bounds.left+28)viewport.scrollLeft-=12;if(e.clientY>bounds.bottom-28)viewport.scrollTop+=12;else if(e.clientY<bounds.top+28)viewport.scrollTop-=12;node.x=Math.max(10,Math.min(9000,Math.round(start.left+(e.clientX-start.x+viewport.scrollLeft-start.scrollLeft)/zoom)));node.y=Math.max(10,Math.min(9000,Math.round(start.top+(e.clientY-start.y+viewport.scrollTop-start.scrollTop)/zoom)));card.style.left=node.x+'px';card.style.top=node.y+'px';drawLines();};
 const up=e=>{if(e.pointerId!==gesture.pointerId)return;cleanup();if(!gesture.moved)return;suppressGestureClick(e);if(!canEditFlow()||node.x===start.left&&node.y===start.top){rollback();drawScene();return;}dirty=true;selectionPanel='block';notify('Posição atualizada. Alterações ainda não salvas.');drawScene();renderInspector();};
 const cancel=e=>{if(e?.type==='lostpointercapture'&&e.target!==card)return;cleanup();if(gesture.moved){rollback();drawScene();}};gesture.cancel=cancel;
 document.addEventListener('pointermove',move,true);document.addEventListener('pointerup',up,true);document.addEventListener('pointercancel',cancel,true);card.addEventListener('lostpointercapture',cancel);
}
function undo() {
 if(!canEditFlow())return;
 closeBlockPicker();
 if(!undoStack.length)return notify('Nenhuma alteração para desfazer.');
 redoStack.push(deep(flow));
 const version=flow.version;
 flow=undoStack.pop();
 if(flow.nativeDraft)flow.version=version;
 const title=section.querySelector('.wf-title-input');
 if(title)title.value=flow.name;
 selectedId=getNode(selectedId)?selectedId:undefined;
 dirty=true;
 drawScene();
 renderInspector();
 notify('Última alteração desfeita.');
}
function arrange() { if(!canEditFlow())return;closeBlockPicker();if (!allNodes().length) return; snapshot(); const seen = new Set(), queue = [[flow.graph.start, 0, 0]], rows = new Map(); while (queue.length) { const [id, depth] = queue.shift(); if (!id || seen.has(id)) continue; const node = getNode(id); if (!node) continue; seen.add(id); const row = rows.get(depth) || 0; rows.set(depth, row + 1); node.x = 310 + depth * 310; node.y = 80 + row * 340; outputs(node).forEach(out => { if (out.target) queue.push([out.target, depth + 1]); }); } allNodes().filter(node => !seen.has(node.id)).forEach((node, index) => { node.x = 310 + (index % 3) * 310; node.y = 600 + Math.floor(index / 3) * 340; }); markDirty('Blocos organizados.'); fit(); }
function fit() {
 if(!viewport)return;
 const nodes=allNodes();
 const right=Math.max(220,...nodes.map(node=>(Number(node.x)||0)+width+35));
 const bottom=Math.max(240,...nodes.map(node=>{
  const card=[...scene.querySelectorAll('.wf-node')].find(item=>item.dataset.nodeId===node.id);
  return (Number(node.y)||0)+(card?.offsetHeight||230)+35;
 }));
 setZoom(Math.min(.95,(viewport.clientWidth-30)/right,(viewport.clientHeight-30)/bottom));
 viewport.scrollLeft=0;viewport.scrollTop=0;
}
function bindNodeInput(input, node, key, event = 'input', convert = value => value) { input.addEventListener('focus', snapshot, { once: true }); input.addEventListener(event, () => { node[key] = convert(input.value); markDirty(); }); return input; }
function nextField(node,key='next',label='Depois deste bloco'){const entries=[['','Encerrar este caminho'],...allNodes().filter(item=>item.id!==node.id&&!createsCycle(node.id,item.id)).map(item=>[item.id,item.title||types[item.type]?.name||'Bloco'])];const input=selectInput(entries,node[key]||'');input.onchange=()=>{if(!canEditFlow())return;if(input.value&&createsCycle(node.id,input.value)){input.value=node[key]||'';return notify('Essa conexão criaria um ciclo.',true);}snapshot();node[key]=input.value;markDirty();};return field(label,input);}
function renderInspector() {
 if (!inspector?.isConnected) return; inspector.replaceChildren();
 if (selectionPanel === 'trigger') return renderTrigger();
 const node = getNode(selectedId);
 if (!node) { const empty = make('div', undefined, 'wf-inspector-empty'); empty.append(ico('sliders'), make('h3', 'Cada detalhe conta.'), make('p', 'Selecione um bloco para escrever mensagens, escolher ações e conectar os próximos passos.')); inspector.append(empty); return; }
 const definition = types[node.type] || types.message, top = make('div', undefined, 'wf-inspector-top'); const intro = make('div'); intro.append(make('p', 'CONFIGURAR BLOCO', 'wf-eyebrow'), make('h3', definition.name)); top.append(intro, iconButton('x', 'Fechar configuração do bloco', () => { selectedId = undefined; renderInspector(); drawScene(); })); inspector.append(top);
 const name = bindNodeInput(textInput(node.title), node, 'title'); name.maxLength = 100; inspector.append(field('Nome do bloco', name));
 if (['message', 'choice', 'media'].includes(node.type)) { const body = bindNodeInput(textarea(node.body, node.type === 'media' ? 'Legenda opcional do arquivo…' : 'Escreva a mensagem…', 5), node, 'body'); body.maxLength = 4000; inspector.append(field(node.type === 'media' ? 'Legenda' : 'Mensagem', body, 'Use {{name}} para o nome e {{message}} para a mensagem recebida.')); }
 if (flow.nativeDraft && node.type === 'message') renderSavedReplyText(node);
 if (node.type === 'choice') {
  inspector.append(make('p', 'OPÇÕES DE RESPOSTA', 'wf-inspector-label'));
  (node.options || []).forEach((option, index) => { const row = make('div', undefined, 'wf-choice-edit'), head = make('div', undefined, 'wf-choice-head'); head.append(make('strong', 'Opção ' + (index + 1)), iconButton('trash', 'Remover opção ' + (index + 1), () => { snapshot(); node.options.splice(index, 1); markDirty(); renderInspector(); })); const name = textInput(option.label), value = textInput(option.value || String(index + 1)); name.onfocus = snapshot; name.oninput = () => { option.label = name.value; markDirty(); }; value.oninput = () => { option.value = value.value; markDirty(); }; const next = selectInput([['', 'Encerrar este caminho'], ...allNodes().filter(item => item.id !== node.id&&!createsCycle(node.id,item.id)).map(item => [item.id, item.title])], option.next); next.onchange = () => { if(!canEditFlow())return;if(next.value&&createsCycle(node.id,next.value)){next.value=option.next||'';return notify('Essa conexão criaria um ciclo.',true);}snapshot(); option.next = next.value; markDirty(); }; row.append(head, field('Texto da opção', name), field('Resposta aceita', value, 'O contato pode responder com este valor ou com o texto da opção.'), field('Seguir para', next)); inspector.append(row); });
  const add = button('+ Adicionar opção', () => { if (node.options.length >= 10) return notify('Use até 10 opções por pergunta.', true); snapshot(); node.options.push({ id: uid(), label: 'Nova opção', value: String(node.options.length + 1), next: '' }); markDirty(); renderInspector(); }, 'wf-outline-button'); inspector.append(add);
 }
 if (node.type === 'delay') {
  let unit = node.seconds % 86400 === 0 ? 86400 : node.seconds % 3600 === 0 ? 3600 : node.seconds % 60 === 0 ? 60 : 1; const duration = textInput(String(node.seconds / unit)); duration.type = 'number'; duration.min = 1; duration.max = 604800; const units = selectInput([['1', 'Segundos'], ['60', 'Minutos'], ['3600', 'Horas'], ['86400', 'Dias']], String(unit)); const update = () => { node.seconds = Number(duration.value) * Number(units.value); markDirty(); }; duration.onfocus = snapshot; duration.oninput = update; units.onchange = update; const row = make('div', undefined, 'wf-duration'); row.append(field('Aguardar', duration), field('Unidade', units)); inspector.append(row, make('p', 'A espera continua mesmo se o aplicativo for reiniciado. O envio aguarda a conexão do canal.', 'wf-inspector-help'));
 }
 if (node.type === 'media') renderMedia(node);
 if (node.type === 'tag') { const action = bindNodeInput(selectInput([['add', 'Adicionar etiqueta'], ['remove', 'Remover etiqueta']], node.action), node, 'action', 'change'); const label = bindNodeInput(textInput(node.label, 'Ex.: Interessado'), node, 'label'); label.maxLength = 32; inspector.append(field('Ação', action), field('Nome da etiqueta', label)); }
 if (node.type === 'stage') {
  const entries=retainedChoice([['','Funil atual do lead'],...pipelines.map(item=>[item.id,item.name])],node.pipelineId,'Funil indisponível · destino preservado');
  const destination=selectInput(entries,node.pipelineId||'');destination.id='wf-stage-pipeline';destination.onchange=()=>{if(!canEditFlow())return;snapshot();if(destination.value)node.pipelineId=destination.value;else delete node.pipelineId;const available=stageCatalog(node.pipelineId);if(!available.some(item=>item[0]===node.stageId))node.stageId=available[0]?.[0]||'';markDirty();renderInspector();};
  const stage=bindNodeInput(selectInput(retainedChoice(stageCatalog(node.pipelineId),node.stageId,'Etapa indisponível · valor preservado'),node.stageId),node,'stageId','change');stage.id='wf-stage-target';
  inspector.append(field('Funil de destino',destination,'Escolher um funil específico também transfere o lead. Sem destino específico, a etapa deve pertencer ao funil atual do contato.'),field('Mover contato para',stage));
 }
 if (node.type === 'condition') {
  const fieldSelect = selectInput([['tag', 'Etiqueta do CRM'], ['pipeline_id','Funil comercial'], ['stage', 'Etapa do funil'], ['message', 'Mensagem recebida'], ['field:ai_outcome','Resultado do agente de IA'], ['custom', 'Campo recebido por webhook']], node.field==='field:ai_outcome'?'field:ai_outcome':node.field?.startsWith('field:') ? 'custom' : node.field);
  fieldSelect.onchange = () => { snapshot(); node.field = fieldSelect.value === 'custom' ? 'field:origem' : fieldSelect.value;if(node.field==='field:ai_outcome')node.value='success';if(node.field==='pipeline_id'&&!pipelines.some(item=>item.id===node.value))node.value=pipelines[0]?.id||''; markDirty(); renderInspector(); }; inspector.append(field('Verificar', fieldSelect));
  if (node.field?.startsWith('field:')&&node.field!=='field:ai_outcome') { const key = textInput(node.field.slice(6), 'origem'); key.oninput = () => { node.field = 'field:' + key.value; markDirty(); }; inspector.append(field('Nome do campo', key)); }
  const operator = bindNodeInput(selectInput([['equals', 'É igual a'], ['contains', 'Contém'], ['not_equals', 'É diferente de'], ['exists', 'Existe / está preenchido']], node.operator), node, 'operator', 'change'); inspector.append(field('Regra', operator));
  const value = node.field==='field:ai_outcome'?selectInput([['success','Sucesso do atendimento'],['lost','Perda do atendimento'],['handoff','Transferência para atendimento humano']],node.value||'success'):node.field === 'pipeline_id'?selectInput(retainedChoice([['','Escolha um funil'],...pipelines.map(item=>[item.id,item.name])],node.value,'Funil indisponível · valor preservado'),node.value):node.field === 'stage' ? selectInput(retainedChoice([['', 'Escolha uma etapa'], ...stageCatalog()],node.value,'Etapa indisponível · valor preservado'), node.value) : textInput(node.value, node.field === 'tag' ? 'Ex.: Cliente' : 'Valor a comparar'); bindNodeInput(value, node, 'value', value.tagName === 'SELECT' ? 'change' : 'input'); inspector.append(field('Valor', value), nextField(node, 'yes', 'Se for verdadeiro → Sim'), nextField(node, 'no', 'Caso contrário → Não'));
 }
 if (node.type === 'http') {
  if(node.credentialsHidden){inspector.append(make('p','Os dados desta integração estão protegidos. Alterar o destino ou as credenciais exige a permissão Gerenciar integrações.','wf-inspector-help'),nextField(node,'next','Ao receber sucesso'),nextField(node,'error','Se a requisição falhar'),button('Excluir bloco',removeNode,'wf-danger-button'));return;}
  const method = bindNodeInput(selectInput([['POST', 'POST · enviar dados'], ['GET', 'GET · consultar dados']], node.method || 'POST'), node, 'method', 'change'); const url = bindNodeInput(textInput(node.url, 'https://sua-ferramenta.com/webhook'), node, 'url'); url.type = 'url';
  const headers = textarea(node._headersRaw ?? JSON.stringify(node.headers || {}, null, 2), '{"Authorization":"Bearer …"}', 3); headers.onfocus = snapshot; headers.oninput = () => { node._headersRaw = headers.value; markDirty(); };
  const body = bindNodeInput(textarea(node.body || '', '{"nome":"{{name}}"}', 5), node, 'body'); inspector.append(field('Método', method), field('URL do destino', url, 'Use HTTPS. Endereços locais e de redes privadas são bloqueados.'), field('Cabeçalhos (JSON)', headers), field('Conteúdo da requisição', body, 'Variáveis: {{name}}, {{address}}, {{message}} e {{fields.origem}}.'), nextField(node, 'next', 'Ao receber sucesso'), nextField(node, 'error', 'Se a requisição falhar'));
 }
 if (node.type === 'ai') {
  const choices = [['', 'Selecione um agente'], ...agents.map(item => [item.id, item.name + (item.enabled ? '' : ' · desativado')])]; const select = bindNodeInput(selectInput(choices, node.agentId), node, 'agentId', 'change'); inspector.append(field('Quem participa desta conversa?', select), make('p', 'O agente usa suas instruções, arquivos de conhecimento e o modelo configurado. A resposta real consome créditos do provedor. O agente permanece neste bloco durante toda a conversa, até cumprir uma condição de sucesso/perda configurada ou transferir para uma pessoa. Configure esses critérios em Comportamento do agente.', 'wf-inspector-help'));
  const openAgents = button('Gerenciar meus agentes', () => { if (!checkUnsaved()) return; if (window.openAgentStudio) window.openAgentStudio(); }, 'wf-text-button'); openAgents.prepend(ico('external')); inspector.append(openAgents);
 }
 if (node.type === 'handoff') {const message=bindNodeInput(textarea(node.message||'','Vou encaminhar seu atendimento para uma pessoa da nossa equipe, que dará continuidade à conversa por aqui.',4),node,'message');message.maxLength=1000;message.setAttribute('aria-label','Mensagem antes da transferência');inspector.append(field('Mensagem antes da transferência',message,'Opcional. Deixe em branco para usar o aviso padrão. O cliente é avisado antes de a conversa passar para a equipe.'),make('p','O fluxo termina depois do aviso e o contato passa para atendimento humano. As automações aguardam a equipe retomar o atendimento.','wf-inspector-help'));}
 if (node.type === 'stop') inspector.append(make('p', 'Nenhuma outra ação será executada neste caminho.', 'wf-inspector-help'));
 if(node.type==='ai')inspector.append(nextField(node,'next','Depois de concluir o atendimento'),make('p','Para separar sucesso e perda, conecte uma Condição que verifique Resultado do agente de IA.','wf-inspector-help'));
 if (!['choice', 'condition', 'http', 'stop', 'handoff','ai'].includes(node.type)) inspector.append(nextField(node));
 const footer = make('div', undefined, 'wf-node-actions'); footer.append(button('Duplicar bloco', duplicateNode, 'wf-outline-button'), button('Excluir bloco', removeNode, 'wf-danger-button')); inspector.append(footer);
}
function renderSavedReplyText(node) {
 const available=savedReplies.filter(item=>!item.attachment&&!item.audio_id&&item.body?.trim()&&Number.isSafeInteger(Number(item.id)));
 const choices=[['','Usar a mensagem escrita'],...available.map(item=>[String(item.id),item.title])];
 const value=node.quickId?String(node.quickId):'';
 const picker=selectInput(retainedChoice(choices,value,'Referência preservada'),value);
 picker.onchange=()=>{
  if(!canEditFlow())return;
  snapshot();
  node.quickId=picker.value?Number(picker.value):null;
  markDirty();
 };
 inspector.append(field('Texto da biblioteca',picker,'Deixe a mensagem vazia para usar o texto salvo.'));
 renderSavedRepliesPagination(node,'Mais textos salvos');
}
function renderSavedRepliesPagination(node,label) {
 if(typeof savedRepliesCursor!=='string')return;
 const more=button(label,async()=>{
  const request=renderRequest,cursor=savedRepliesCursor;
  more.disabled=true;
  try{
   const page=await api('/quick-replies?after='+encodeURIComponent(cursor));
   if(request!==renderRequest||cursor!==savedRepliesCursor)return;
   savedReplies.push(...page.replies);
   savedRepliesCursor=page.nextAfter;
   if(selectedId===node.id)renderInspector();
  }catch(error){if(request===renderRequest)notify(error.message,true);}
  finally{if(more.isConnected)more.disabled=false;}
 },'wf-outline-button');
 inspector.append(more);
}
function renderMedia(node) {
 const available=savedReplies.filter(item=>(item.attachment||item.audio_id)&&Number.isSafeInteger(Number(item.id)));
 const legacy=node.audioId&&!node.quickId?[['legacy','Arquivo preservado da versão anterior']]:[];
 const value=node.quickId?String(node.quickId):legacy.length?'legacy':'';
 const options=retainedChoice([['','Selecione um arquivo salvo'],...legacy,
  ...available.map(item=>[String(item.id),item.title+(item.attachment?.kind?' · '+item.attachment.kind:'')])],value,'Referência preservada');
 const picker=selectInput(options,value);
 picker.onchange=()=>{
  snapshot();
  if(picker.value==='legacy')node.quickId=null;
  else{node.quickId=picker.value?Number(picker.value):null;delete node.audioId;}
  markDirty();
 };
 inspector.append(field('Arquivo do bloco',picker));
 renderSavedRepliesPagination(node,'Mais arquivos salvos');
 if(flow.nativeDraft)return;
 const upload = make('div', undefined, 'wf-upload'), input = make('input'); input.type = 'file'; input.accept = 'image/jpeg,image/png,video/mp4'; input.hidden = true;
 const choose = button('Enviar imagem ou vídeo', () => input.click(), 'wf-outline-button'); choose.prepend(ico('image')); upload.append(choose, input, make('small', 'JPG, PNG ou MP4 · até 24 MB. Também é possível arrastar o arquivo aqui.'));
 async function read(file) { if (!file || !file.size) return; if (file.size > 24 * 1024 * 1024) return notify('O arquivo precisa ter até 24 MB.', true); if (!/\.(jpe?g|png|mp4)$/i.test(file.name)) return notify('Escolha JPG, PNG ou MP4.', true); choose.disabled = true; choose.textContent = 'Enviando arquivo…'; try { const data = await fileData(file); const result = await api('/workflow-assets', 'POST', { name: file.name, mime: file.type, data, mode: 'media' }); snapshot(); node.quickId = Number(result.quickId || result.id); if (!node.quickId) throw new Error('O arquivo foi recebido, mas não retornou um identificador.'); savedReplies = await api('/quick-replies'); markDirty('Arquivo enviado. Salve o fluxo para usá-lo.'); renderInspector(); } catch (error) { notify(error.message, true); } finally { choose.disabled = false; choose.textContent = 'Enviar imagem ou vídeo'; } }
 input.onchange = () => read(input.files[0]); upload.ondragover = event => { event.preventDefault(); upload.classList.add('is-dragover'); }; upload.ondragleave = () => upload.classList.remove('is-dragover'); upload.ondrop = event => { event.preventDefault(); upload.classList.remove('is-dragover'); read(event.dataTransfer.files[0]); }; inspector.append(upload);
}
function fileData(file) { return new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1]); reader.onerror = () => reject(new Error('Não foi possível ler o arquivo.')); reader.readAsDataURL(file); }); }
function renderTrigger() {
 const top = make('div', undefined, 'wf-inspector-top'); const intro = make('div'); intro.append(make('p', 'COMEÇO DA JORNADA', 'wf-eyebrow'), make('h3', 'Gatilho de entrada')); top.append(intro, ico('bolt')); inspector.append(top, make('p', 'Escolha o evento que inicia este fluxo. Cada contato segue o caminho desenhado no canvas.', 'wf-inspector-help'));
 const type = selectInput([['first', 'Primeira mensagem do contato'], ['keyword', 'Palavra-chave recebida'], ['webhook', 'Webhook de entrada'], ['manual', 'Iniciar manualmente']], flow.trigger.type); type.onchange = () => { snapshot(); flow.trigger.type = type.value; markDirty(); renderInspector(); }; inspector.append(field('Quando começar', type));
 if (flow.trigger.type === 'keyword') { const keyword = textInput(flow.trigger.keyword || '', 'Ex.: orçamento'); keyword.maxLength = 100; keyword.onfocus = snapshot; keyword.oninput = () => { flow.trigger.keyword = keyword.value; markDirty(); }; inspector.append(field('Palavra-chave exata', keyword, 'A comparação ignora maiúsculas, minúsculas e espaços nas pontas.')); }
 const start = selectInput([['', 'Selecione o primeiro bloco'], ...allNodes().map(node => [node.id, node.title || types[node.type].name])], flow.graph?.start || ''); start.onchange = () => { if (!flow.graph) return; snapshot(); flow.graph.start = start.value; markDirty(); }; inspector.append(field('Primeiro bloco', start));
 if(flow.nativeDraft){
  const plan=localWorkflowPlan(flow.graph);
  const canEffect=capability=>Boolean(window.crmAccess?.can(capability)??window.crmSessionUser?.()?.permissions?.includes(capability));
  const canRunPath=({tags, stage, message})=>(!tags||canEffect('tags.manage')) && (!stage||canEffect('leads.edit'))
    && (!message || (canEffect('inbox.view') && canEffect('inbox.reply')));
  const inboxWait = flow.validationInboxWait && ['first', 'keyword'].includes(flow.trigger.type);
  const webhookWait = flow.validationWebhookWait && flow.trigger.type==='webhook' && canEffect('integrations.manage');
  const sourceField = plan?.delay != null && (inboxWait ? 'inboxWait' : webhookWait ? 'webhookWait' : null);
  if (canEditFlow() && (flow.trigger.type==='manual' || sourceField) && plan?.connected && plan.fieldsComplete
    && plan.paths.some(canRunPath)) {
   renderLocalRun(plan,plan.paths.every(canRunPath),sourceField);
  } else if (canEditFlow() && canEffect('integrations.manage') && flow.validationHttp) {
   renderHttpValidationRun();
  } else {
   inspector.append(make('p', 'O gatilho fica salvo no rascunho. A execução automática está pausada.', 'wf-inspector-help'));
  }
  return;
 }
 if (flow.trigger.type === 'webhook') {
  const webhook = make('div', undefined, 'wf-webhook-card'); webhook.append(make('strong', 'Uma porta de entrada para seus sistemas'), make('p', 'Envie um POST para esta URL para iniciar o fluxo. Trate o endereço como uma credencial e compartilhe apenas com a ferramenta que vai enviar os dados.'));
  const endpoint = textarea('', 'Carregando endereço…', 3); endpoint.readOnly = true; endpoint.setAttribute('aria-label', 'URL do webhook de entrada'); webhook.append(endpoint);
  const copy = button('Copiar URL', async () => { try { await navigator.clipboard.writeText(endpoint.value); notify('URL do webhook copiada.'); } catch { endpoint.select(); notify('Selecione e copie o endereço do webhook.'); } }, 'wf-outline-button'); copy.disabled = true; webhook.append(copy); const example = make('pre', '', 'wf-webhook-example'); webhook.append(example); inspector.append(webhook);
  const localNotice = make('p', 'Esta instalação é local. Para receber de ferramentas externas, use uma URL HTTPS pública encaminhada para este CRM.', 'wf-webhook-local'); webhook.append(localNotice);
  const publicUrl = textInput('', 'https://crm.suaempresa.com.br'); publicUrl.type = 'url'; const publicStatus = make('p', '', 'wf-status'); publicStatus.setAttribute('role', 'status');
  const savePublic = button('Salvar endereço público', async () => { savePublic.disabled = true; try { await api('/workflow-settings', 'PUT', { webhookBaseUrl: publicUrl.value.trim() }); show(await api('/workflows/' + flow.id + '/webhook')); publicStatus.textContent = publicUrl.value.trim() ? 'Endereço atualizado. Configure seu túnel ou proxy para encaminhar esta URL ao CRM.' : 'Endereço público removido.'; } catch (error) { publicStatus.textContent = error.message; publicStatus.dataset.error = 'true'; } finally { savePublic.disabled = false; } }, 'wf-outline-button');
  webhook.append(field('URL pública desta instalação', publicUrl, 'Opcional. Requer um túnel ou proxy HTTPS já configurado.'), savePublic, publicStatus);
  api('/workflow-settings').then(settings => { if (publicUrl.isConnected) publicUrl.value = settings.webhookBaseUrl || ''; }).catch(() => {});
  const show = result => { if (!endpoint.isConnected) return; const info = result.webhook || result; endpoint.value = info.url || (info.urlPath ? location.origin + info.urlPath : ''); copy.disabled = !endpoint.value; localNotice.hidden = info.localOnly === false; example.textContent = JSON.stringify(info.payloadExample || { channel: 'whatsapp', address: '5511999999999', name: 'Novo contato', body: 'Olá', fields: { origem: 'site' } }, null, 2); };
  api('/workflows/' + flow.id + '/webhook').then(show).catch(error => { if (endpoint.isConnected) endpoint.value = error.message; });
  const rotate = button('Gerar novo endereço', async () => { if (!window.confirm('Gerar uma nova URL? A integração que usa o endereço anterior precisará ser atualizada.')) return; try { show(await api('/workflows/' + flow.id + '/webhook/rotate', 'POST', {})); notify('Novo endereço criado. Atualize a ferramenta de origem.'); } catch (error) { notify(error.message, true); } }, 'wf-text-button'); webhook.append(rotate);
 }
 if (flow.trigger.type === 'manual') { const lead = selectInput([['', 'Escolha uma conversa'], ...leads.map(item => [String(item.id), item.name + (item.channel === 'demo' ? ' · teste' : '')])], ''); const run = button('Iniciar nesta conversa', async () => { if (!lead.value) return notify('Selecione uma conversa.', true); if (dirty) return notify('Salve suas alterações antes de iniciar uma execução real.', true); if (!window.confirm('Iniciar este fluxo na conversa selecionada? Os blocos poderão enviar mensagens e executar integrações.')) return; run.disabled = true; try { await api('/workflows/' + flow.id + '/run', 'POST', { leadId: Number(lead.value) }); notify('Execução iniciada. Acompanhe em Histórico.'); } catch (error) { notify(error.message, true); } finally { run.disabled = false; } }, 'wf-outline-button'); inspector.append(field('Execução manual', lead), run); }
 inspector.append(make('p', 'Fluxos novos começam como rascunho. Ative e salve quando todos os caminhos estiverem revisados.', 'wf-inspector-help'));
}
function renderHttpValidationRun() {
 const runFlow=flow,revision=flow.version;
 const owner=window.crmSessionUser?.();
 const eligible=leads.filter(item=>item.channel==='demo' && item.created_source==='postgres:demo');
 if(!eligible.length){
  inspector.append(make('p','Crie uma conversa de demonstração para publicar um sinal.','wf-inspector-help'));
  return;
 }
 const lead=selectInput([['','Escolha uma conversa'],...eligible.map(item=>[String(item.id),item.name])],'');
 const status=make('p','','wf-status');
 status.setAttribute('role','status');
 const endpoint='/workflows/'+runFlow.id+'/run';
 const messages={
  queued:'Publicação na fila.',
  started:'Publicação em andamento.',
  confirmed:'O receptor confirmou a publicação.',
  uncertain:'O receptor pode ter recebido o sinal. A confirmação está pendente.',
  paused:'A publicação está pausada após a restauração.',
  cancelled:'O envio foi cancelado antes da transmissão.'
 };
 let request=0,checking=false,admitted=false;
 const run=button('Publicar sinal de validação',()=>{if(!checking&&lead.value&&flow.version===revision)void update(true);},'wf-outline-button');
 const setBusy=value=>{
  checking=value;
  run.setAttribute('aria-disabled',String(checking||!lead.value||flow?.version!==revision));
 };
 async function update(allowPublication=false){
  const selected=lead.value,ticket=++request;
  const belongs=()=>{
   const session=window.crmSessionUser?.();
   return run.isConnected && flow===runFlow && lead.value===selected && request===ticket &&
     session?.id===owner?.id && session?.workspaceId===owner?.workspaceId;
  };
  const current=()=>belongs()&&flow.version===revision;
  if(!selected){setBusy(false);return;}
  setBusy(true);
  const query=new URLSearchParams({leadId:selected,version:revision,publication:'1'});
  try{
   const {receipt}=await api(endpoint+'?'+query);
   if(!current())return;
   if(receipt){
    admitted=true;
    status.textContent=messages[receipt.publicationState]||'Estado da publicação indisponível.';
   }else if(allowPublication&&!admitted){
    if(dirty){status.textContent='Salve as alterações antes de publicar.';return;}
    if(!owner?.id||!owner.workspaceId){status.textContent='Atualize a sessão para publicar.';return;}
    const address=JSON.stringify(['workflow-validation',owner.workspaceId,owner.id,runFlow.id,revision,selected]);
    const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(address));
    const key=Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('')
      .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,'$1-$2-$3-$4-$5');
    if(!current())return;
    if(dirty){status.textContent='Salve as alterações antes de publicar.';return;}
    await api(endpoint,'POST',{leadId:Number(selected),version:revision},{'Idempotency-Key':key});
    if(!current())return;
    admitted=true;
    status.textContent=messages.queued;
   }
   run.textContent=admitted?'Atualizar publicação':'Publicar sinal de validação';
  }catch(error){
   if(current())status.textContent=error.message;
  }finally{
   if(belongs()){
    if(flow.version!==revision)status.textContent='A revisão mudou. Reabra o rascunho para conferir a publicação.';
    setBusy(false);
   }
  }
 }
 lead.onchange=()=>{
  admitted=false;
  status.textContent='';
  run.textContent='Publicar sinal de validação';
  void update();
 };
 setBusy(false);
 inspector.append(field('Conversa de demonstração',lead),run,status);
}
function renderLocalRun({paths, condition, delay},canSchedule,sourceField) {
 const runFlow = flow;
 const {version} = runFlow;
 const owner = window.crmSessionUser?.();
 const eligible = leads.filter(item => item.channel === 'demo' && item.created_source === 'postgres:demo');
 if (!eligible.length) {
  inspector.append(make('p', 'Crie uma conversa de demonstração para executar este fluxo.', 'wf-inspector-help'));
  return;
 }
 const lead = selectInput([['', 'Escolha uma conversa'], ...eligible.map(item => [String(item.id), item.name])], '');
 const hasWait=delay!==null;
 const receiptOnly=Boolean(sourceField) || (hasWait&&!canSchedule);
 const startLabel=receiptOnly?'Conferir execução':hasWait?'Agendar automação':condition||paths[0].stage||paths[0].message?'Executar fluxo':'Executar etiquetas';
 const endpoint='/workflows/'+runFlow.id+'/run';
 const readReceipt=async leadId=>(await api(endpoint+'?'+new URLSearchParams({
  leadId,version,...(sourceField && {[sourceField]:'1'})
 }))).receipt;
 let checking=false;
 let request=0;
 const belongs=selected=>{
  const session=window.crmSessionUser?.();
  return lead.isConnected && flow===runFlow && flow.version===version && lead.value===selected &&
   session?.id===owner?.id && session?.workspaceId===owner?.workspaceId;
 };
 function setBusy(busy){
  run.disabled=busy;
  lead.disabled=busy;
  resume.disabled=busy;
 }
 let pausedReceipt=null;
 const resume=button('Retomar espera',async()=>{
  if(!pausedReceipt||!lead.value||!belongs(lead.value))return;
  if(dirty)return notify('Salve as altera\u00e7\u00f5es antes de retomar a espera.',true);
  const selected=lead.value;
  const {commandId,restoreGeneration}=pausedReceipt;
  const ticket=++request;
  const current=()=>ticket===request && belongs(selected);
  setBusy(true);
  try {
   await api(endpoint,'PATCH',{leadId:Number(selected),version,commandId,restoreGeneration,...(sourceField && {[sourceField]:true})});
   if(!current())return;
   setBusy(false);
   setPausedReceipt(null);
   run.focus();
   notify('Retomada confirmada. Consulte a execução para acompanhar o resultado.');
  } catch(error) {
   if(current())notify(error.message,true);
  } finally {
   if(current())setBusy(false);
  }
 },'wf-outline-button');
 function setPausedReceipt(receipt){
  pausedReceipt=receipt?.paused&&receipt.restoreGeneration?receipt:null;
  resume.hidden=!pausedReceipt||dirty;
 }
 setPausedReceipt(null);
 const run = button(startLabel, async () => {
  const selected=lead.value;
  if(!belongs(selected))return;
  if(!selected)return notify('Selecione uma conversa.',true);
  if (dirty&&!checking&&!receiptOnly) return notify('Salve as alterações antes de executar o fluxo.', true);
  const ticket=++request;
  const current=()=>ticket===request && belongs(selected);
  setBusy(true);
  try {
   const result=checking||receiptOnly ? await readReceipt(selected)
     : await writeDraft(endpoint,'POST',{leadId:Number(selected),version});
   if(!current())return;
   setPausedReceipt(result);
   const {tagSteps,stageChanged,messageId,waiting,blocked,paused,dueAt}=result??{};
   if(waiting){
    checking=true;
    const date=new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'short'}).format(new Date(dueAt));
    run.textContent='Conferir execução';
    notify(paused?'A espera foi pausada no restauro. Confira a execução antes de retomar.':'A automação está agendada para '+date+'.',paused);
    return;
   }
   checking=false;
   run.textContent=startLabel;
   if(!result){
    notify('Nenhuma execução desta revisão foi encontrada.',true);
    return;
   }
   if(blocked){
    notify('A espera terminou sem aplicar os efeitos. Confira o rascunho e a carteira.',true);
    return;
   }
   const labels=tagSteps===1?'Um passo de etiqueta concluído.':`${tagSteps} passos de etiqueta concluídos.`;
   const movement=stageChanged===true?'A etapa foi atualizada.':'A conversa já estava na etapa escolhida.';
   const details=[typeof stageChanged==='boolean'&&movement,tagSteps>0&&labels,messageId&&'Mensagem registrada na conversa de demonstração.'];
   notify(details.filter(Boolean).join(' '));
  } catch (error) {
   if(current())notify(error.message,true);
  } finally {
   if(current())setBusy(false);
  }
 }, 'wf-outline-button');
 lead.onchange=async()=>{
  const selected=lead.value;
  if(!belongs(selected))return;
  const ticket=++request;
  const current=()=>ticket===request && belongs(selected);
  checking=false;
  setPausedReceipt(null);
  run.textContent=startLabel;
  if(!hasWait||!selected){run.disabled=false;return;}
  run.disabled=true;
  try {
   const receipt=await readReceipt(selected);
   if(!current())return;
   setPausedReceipt(receipt);
   checking=Boolean(receipt);
   if(checking)run.textContent='Conferir execução';
  } catch(error) {
   if(current())notify(error.message,true);
  } finally {
   if(current())run.disabled=false;
  }
 };
 inspector.append(field('Conversa de demonstração', lead), run, resume);
}
function removeNode() {
 if(!canEditFlow())return;closeBlockPicker();
 const node = getNode(selectedId); if (!node) return; snapshot(); flow.graph.nodes = allNodes().filter(item => item.id !== node.id); for (const other of allNodes()) for (const out of outputs(other)) if (out.target === node.id) setOutput(other, out.key, ''); if (flow.graph.start === node.id) flow.graph.start = allNodes()[0]?.id || ''; if (!allNodes().length) flow.graph = null; selectedId = undefined; markDirty('Bloco excluído. Revise as conexões deste caminho.'); renderInspector();
}
function duplicateNode() {
 if(!canEditFlow())return;closeBlockPicker();
 const node = getNode(selectedId); if (!node) return; snapshot(); const copy = deep(node); copy.id = uid(); copy.title = (node.title || types[node.type].name) + ' · cópia'; copy.x = Math.min(9000, (node.x || 0) + 290); copy.y = (node.y || 0) + 50;
 if (!['choice', 'condition', 'stop', 'handoff'].includes(node.type)) node.next = copy.id;
 else { copy.next = ''; copy.y += 280; for (const out of outputs(copy)) setOutput(copy, out.key, ''); }
 flow.graph.nodes.push(copy); selectedId = copy.id; markDirty('Bloco duplicado. Revise os próximos passos.'); renderInspector(); revealNode(copy);
}
let activeInteractiveTestDialog;
function previewDialog() {
 if (!canEditFlow()) return staticPreviewDialog();
 activeInteractiveTestDialog?.close();
 const testedGraph=deep(serializeFlow().graph), testedNodes=testedGraph?.nodes||[], nodes=new Map(testedNodes.map(node=>[node.id,node]));
 const dialog=modal('Converse com sua automação','wf-interactive-dialog'); activeInteractiveTestDialog=dialog;
 const notice=make('p','O teste executa este fluxo com um contato isolado. Etiquetas, etapas, mensagens e temporizadores aparecem abaixo. WhatsApp, webhooks e alterações em outros aplicativos são simulados.','wf-simulation-note');
 const setup=make('details',undefined,'wfi-setup');setup.open=true;setup.append(make('summary','Preparar o contato e o modo de teste'));
 const mode=selectInput([['real','IA configurada · usa tokens do provedor'],['scripted','IA roteirizada · sem chamadas ao provedor']],'real');mode.id='wfi-mode';
 const hasAI=testedNodes.some(node=>node.type==='ai'),canUseAI=Boolean(window.crmAccess?.can('ai.manage')??window.crmSessionUser?.()?.permissions?.includes('ai.manage'));
 if(hasAI&&!canUseAI)mode.value='scripted';
 const aiNote=make('p','','wfi-ai-note');
 const name=textInput('Contato de teste','Nome fictício'),tags=textInput('','Ex.: Interessado, Cliente'),initialMessage=textInput(flow.trigger.keyword||'Olá! Quero saber mais.','Mensagem que inicia o teste');
 name.maxLength=100;initialMessage.maxLength=4000;name.id='wfi-contact-name';initialMessage.id='wfi-initial-message';
 const initialPipeline=(pipelines.find(item=>item.isDefault)||pipelines[0])?.id||'default',pipeline=selectInput(pipelines.length?pipelines.map(item=>[item.id,item.name]):[['default','Funil padrão']],initialPipeline),stage=selectInput(stageCatalog(initialPipeline).length?stageCatalog(initialPipeline):[['novo','Novo lead']],stageCatalog(initialPipeline)[0]?.[0]||'novo');
 pipeline.onchange=()=>{stage.replaceChildren();for(const [id,label]of stageCatalog(pipeline.value)){const option=make('option',label);option.value=id;stage.append(option);}};
 const config=make('div',undefined,'wfi-config-grid');config.append(field('Modo de IA no teste',mode),field('Nome do contato de teste',name),field('Mensagem inicial',initialMessage),field('Etiquetas iniciais',tags),field('Funil do contato',pipeline),field('Etapa inicial',stage));setup.append(config,aiNote);
 const advanced=make('details',undefined,'wfi-advanced'),advancedGrid=make('div',undefined,'wfi-config-grid');advanced.append(make('summary','Dados e integrações simuladas'));
 const fieldsInput=textarea('{}','{"origem":"campanha_b2b"}',3);fieldsInput.id='wfi-fields';advancedGrid.append(field('Campos recebidos pelo fluxo (JSON)',fieldsInput,'Permite testar condicionais de dados sem cadastrar um lead real.'));
 const httpControls=new Map();for(const node of testedNodes.filter(item=>item.type==='http')){const control=selectInput([['200','Sucesso · HTTP 200'],['500','Falha · HTTP 500']],'200');httpControls.set(node.id,control);advancedGrid.append(field('Resposta de '+(node.title||'Webhook'),control,'O endpoint não será chamado. Esse resultado exercita a saída de sucesso ou de falha.'));}advanced.append(advancedGrid);setup.append(advanced);
 const scripted=make('details',undefined,'wfi-scripted');scripted.open=true;scripted.append(make('summary','Resposta roteirizada da IA para o próximo turno'));
 const scriptedReply=textarea('Vamos continuar. O que você procura?','Texto que a IA deve devolver neste teste',3),scriptedStatus=selectInput([['continue','Continuar conversando'],['success','Concluir com sucesso'],['lost','Concluir por perda'],['handoff','Transferir para a equipe']],'continue'),scriptedReason=textInput('','Por que o critério foi atendido?');scriptedReply.id='wfi-scripted-reply';scriptedStatus.id='wfi-scripted-status';scriptedReason.id='wfi-scripted-reason';
 const scriptGrid=make('div',undefined,'wfi-config-grid');scriptGrid.append(field('Resposta simulada',scriptedReply),field('Resultado da resposta',scriptedStatus),field('Justificativa de conclusão',scriptedReason,'Sucesso e perda só concluem quando o agente tem o critério correspondente configurado.'));scripted.append(scriptGrid);
 const toolbar=make('div',undefined,'wfi-toolbar'),start=button('Iniciar teste interativo',startSession,'wf-primary'),restart=button('Reiniciar conversa',startSession,'wf-outline-button'),legacy=button('Prévia dos caminhos',()=>{dialog.close();staticPreviewDialog();},'wf-text-button');restart.hidden=true;toolbar.append(start,restart,legacy);
 const status=make('p','','wfi-status');status.setAttribute('role','status');
 const stageBar=make('div',undefined,'wfi-state-bar');stageBar.hidden=true;
 const layout=make('div',undefined,'wfi-layout'),chatPane=make('section',undefined,'wfi-chat'),transcript=make('div',undefined,'wfi-transcript'),responseChoices=make('div',undefined,'wfi-choices');transcript.setAttribute('role','log');transcript.setAttribute('aria-label','Conversa do teste');transcript.setAttribute('aria-live','polite');
 const composer=make('form',undefined,'wfi-composer'),answer=textarea('','Escreva como se fosse seu cliente…',2),send=button('Enviar mensagem',undefined,'wf-primary');answer.id='wfi-message';answer.setAttribute('aria-label','Mensagem do contato no teste');answer.maxLength=4000;send.type='submit';composer.append(answer,send);composer.onsubmit=event=>{event.preventDefault();void sendMessage();};answer.onkeydown=event=>{if(event.key==='Enter'&&!event.shiftKey&&!event.isComposing){event.preventDefault();void sendMessage();}};
 const waitControls=make('div',undefined,'wfi-wait-controls'),waitCopy=make('span'),advance=button('Avançar até a próxima etapa',()=>mutate('advance',{next:true,...((session?.mode||mode.value)==='scripted'&&session?.scriptedRepliesRemaining===0&&hasAI?{scriptedReply:scriptedValue()}: {})}),'wf-outline-button');waitControls.append(waitCopy,advance);waitControls.hidden=true;
 const diagnostics=make('aside',undefined,'wfi-diagnostics'),pathHeading=make('h3','Percurso do fluxo'),pathList=make('div',undefined,'wfi-path-list'),leadState=make('div',undefined,'wfi-lead-state'),logsDetails=make('details',undefined,'wfi-log-details'),logList=make('div',undefined,'wfi-log-list');logsDetails.open=true;logsDetails.append(make('summary','Execução e decisões dos blocos'),logList);diagnostics.append(pathHeading,pathList,leadState,logsDetails);
 chatPane.append(transcript,responseChoices,waitControls,composer);layout.append(chatPane,diagnostics);layout.hidden=true;dialog.append(notice,setup,scripted,toolbar,status,stageBar,layout);
 let session,disposed=false,pending=false,supplementPending=false,generation=0,pollTimer,polling=false,lastMutation,lastSupplement,renderMarker='',lastStatus='',failedMutation=false;
 const runLabels={pending:'Preparando próxima etapa',processing:'Executando o bloco',waiting_input:'Aguardando a próxima mensagem',waiting_delay:'Aguardando temporizador',complete:'Fluxo concluído',completed:'Fluxo concluído',finished:'Fluxo concluído',handed_off:'Atendimento humano',uncertain:'Resultado a revisar',cancelled:'Execução encerrada',failed:'Falha no teste',error:'Falha no teste'};
 const terminal=()=>['complete','completed','finished','handed_off','uncertain','cancelled','failed','error'].includes(session?.run?.status);
 function say(text,error=false){if(disposed)return;if(text!==lastStatus||String(error)!==status.dataset.error){status.textContent=text;status.dataset.error=String(error);lastStatus=text;}}
 function syncMode(){const effectiveMode=session?.mode||mode.value;scripted.hidden=effectiveMode!=='scripted'||!hasAI;aiNote.textContent=effectiveMode==='real'?(hasAI?'O agente selecionado responderá de verdade, usando sua chave e seus créditos. Ferramentas externas continuam em simulação.':'Este fluxo não tem bloco de IA. O motor executa os blocos sem chamadas a um modelo.'):'As falas abaixo são respostas de teste definidas por você. Nenhum modelo será chamado.';if(session&&mode.value!==effectiveMode)aiNote.textContent+=' O novo modo selecionado será usado ao reiniciar a conversa.';if(hasAI&&!canUseAI)aiNote.textContent+=' Seu acesso atual permite apenas a IA roteirizada.';}
 mode.onchange=syncMode;syncMode();
 function setBusy(value){pending=value;for(const control of [start,restart,mode,name,tags,pipeline,stage,initialMessage,fieldsInput,...httpControls.values()])control.disabled=value;syncComposer();}
 function canSupplement(){return Boolean(session&&nodes.get(session.run?.nodeId)?.type==='ai'&&!terminal());}
 function syncComposer(){const locked=!session||terminal()||supplementPending||((pending||session.busy)&&!canSupplement());answer.disabled=locked;send.disabled=locked;send.textContent=(pending||session?.busy)&&canSupplement()?'Complementar mensagem':'Enviar mensagem';for(const control of responseChoices.querySelectorAll('button'))control.disabled=locked;advance.disabled=!session||pending||session.busy||terminal();}
 function scriptedValue(){if((session?.mode||mode.value)!=='scripted'||!hasAI)return undefined;const value={reply:scriptedReply.value,conversationStatus:scriptedStatus.value==='handoff'?'continue':scriptedStatus.value,completionReason:scriptedReason.value.trim()};if(scriptedStatus.value==='handoff')value.handoff=true;return value;}
 async function destroy(id){if(!id)return;try{await api('/workflow-test-sessions/'+encodeURIComponent(id),'DELETE');}catch{}}
 async function startSession(){
  if(pending||disposed)return;if(hasAI&&mode.value==='real'&&!canUseAI)return say('Seu acesso não permite executar a IA real. Escolha IA roteirizada.',true);
  let fields;try{fields=JSON.parse(fieldsInput.value||'{}');if(!fields||Array.isArray(fields)||typeof fields!=='object')throw new Error();}catch{return say('Informe os campos como um objeto JSON válido.',true);}
  if(!initialMessage.value.trim())return say('Escreva a mensagem que inicia a conversa.',true);
  const epoch=++generation,oldId=session?.id;session=undefined;syncMode();clearInterval(pollTimer);layout.hidden=true;stageBar.hidden=true;setBusy(true);say('Iniciando o motor com um contato isolado…');
  try{await destroy(oldId);const response=await api('/workflow-test-sessions','POST',{flowId:flow.id,graph:testedGraph,mode:mode.value,message:initialMessage.value.trim(),lead:{name:name.value.trim()||'Contato de teste',pipeline_id:pipeline.value,stage:stage.value,labels:tags.value.split(',').map(item=>item.trim()).filter(Boolean)},fields,scriptedReplies:scriptedValue()?[scriptedValue()]:[],httpResponses:Object.fromEntries([...httpControls].map(([id,control])=>[id,{status:Number(control.value)}]))});const value=response.session||response;if(disposed||epoch!==generation){await destroy(value?.id);return;}session=value;syncMode();lastMutation=undefined;failedMutation=false;renderMarker='';setup.open=false;scripted.open=false;dialog.classList.add('wfi-running');start.hidden=true;restart.hidden=false;layout.hidden=false;stageBar.hidden=false;renderSession();transcript.scrollTop=transcript.scrollHeight;say('Teste iniciado. Converse como cliente e acompanhe as decisões do fluxo.');pollTimer=setInterval(pollSession,1000);}
  catch(error){setup.open=true;start.hidden=false;restart.hidden=true;syncMode();say(error.message,true);}finally{if(!disposed&&epoch===generation)setBusy(false);}
 }
 async function mutate(action,body){
  if(!session||disposed||pending||session.busy)return;const id=session.id,epoch=generation;setBusy(true);say(action==='advance'?'Avançando o relógio do teste…':session.mode==='real'&&hasAI?'Executando o fluxo. A IA configurada pode levar alguns segundos…':'Executando a próxima entrada…');
  try{const response=await api('/workflow-test-sessions/'+encodeURIComponent(id)+'/'+action,'POST',body);if(disposed||generation!==epoch){if(disposed)await destroy(id);return;}session=response.session||response;scripted.open=false;failedMutation=false;if(action==='messages'){if(answer.value.trim()===body.message)answer.value='';lastMutation=undefined;}renderSession();transcript.scrollTop=transcript.scrollHeight;say(terminal()?(session.lead?.handoff?'O cliente foi avisado e o teste está com a equipe humana.':'Esta execução terminou. Reinicie para testar outro caminho.'):'Entrada processada. A conversa continua no ponto indicado.');}
  catch(error){failedMutation=true;say(error.message+' O texto foi preservado; uma nova tentativa da mesma mensagem mantém seu identificador.',true);}finally{if(!disposed&&generation===epoch)setBusy(false);}
 }
 async function sendMessage(value){const text=typeof value==='string'?value:answer.value.trim();if(!text||!session||terminal()||supplementPending)return;const scriptedReply=session.scriptedRepliesRemaining===0?scriptedValue():undefined,fingerprint=JSON.stringify([text,scriptedReply]);if(pending||session.busy){if(!canSupplement())return;if(!lastSupplement||lastSupplement.fingerprint!==fingerprint)lastSupplement={fingerprint,body:{message:text,eventId:uid(),...(scriptedReply&&{scriptedReply})}};supplementPending=true;syncComposer();const id=session.id,epoch=generation;try{const response=await api('/workflow-test-sessions/'+encodeURIComponent(id)+'/messages','POST',lastSupplement.body);if(disposed||epoch!==generation)return;session=response.session||response;if(answer.value.trim()===text)answer.value='';lastSupplement=undefined;renderSession();transcript.scrollTop=transcript.scrollHeight;say('Mensagem complementar recebida. O agente considera a sequência antes de concluir.');}catch(error){say(error.message+' A mensagem complementar foi preservada.',true);}finally{if(!disposed&&epoch===generation){supplementPending=false;syncComposer();}}return;}if(!lastMutation||lastMutation.fingerprint!==fingerprint)lastMutation={fingerprint,body:{message:text,eventId:uid(),...(scriptedReply&&{scriptedReply})}};await mutate('messages',lastMutation.body);}
 async function pollSession(){if(disposed||!session||polling||document.hidden)return;polling=true;const id=session.id,epoch=generation;try{const response=await api('/workflow-test-sessions/'+encodeURIComponent(id));if(disposed||epoch!==generation)return;session=response.session||response;renderSession();}catch(error){if(!disposed&&epoch===generation&&!failedMutation)say(error.message,true);}finally{polling=false;}}
 function renderSession(){
  if(!session)return;syncComposer();const queuedNode=nodes.get(session.run?.nodeId),waitingTimer=session.run?.status==='waiting_delay'&&queuedNode?.type!=='ai'?[...(session.logs||[])].reverse().find(log=>log.type==='delay'&&log.status==='waiting'):null,current=waitingTimer?.nodeId||session.run?.nodeId,currentNode=nodes.get(current),state=runLabels[session.run?.status]||session.run?.status||'Aguardando início';stageBar.replaceChildren(make('strong',session.lead?.handoff?'Atendimento humano · '+state:state),make('span',currentNode?'Bloco: '+(currentNode.title||types[currentNode.type]?.name||currentNode.id):'Sem próximo bloco'),make('small',session.mode==='real'&&hasAI?'IA real · ferramentas simuladas':'Execução de teste · sem efeitos externos'));
  for(const card of section.querySelectorAll('.wf-node')){card.dataset.testCurrent=String(card.dataset.nodeId===current);card.dataset.testVisited=String((session.logs||[]).some(log=>log.nodeId===card.dataset.nodeId));}
  waitControls.hidden=session.run?.status!=='waiting_delay'&&!(session.run?.dueAt&&['pending','waiting_input'].includes(session.run?.status));
  const due=Date.parse(session.run?.dueAt),clock=Date.parse(session.clock);const remaining=Number.isFinite(due)&&Number.isFinite(clock)?Math.max(0,Math.ceil((due-clock)/1000)):0;waitCopy.textContent=remaining?'Faltam '+remaining+' segundos. O tempo também avança normalmente.':'O próximo avanço executa a espera pendente.';
  const marker=JSON.stringify([session.messages,session.logs,session.actions,session.choices,session.lead]);if(marker===renderMarker)return;renderMarker=marker;const atBottom=transcript.scrollTop+transcript.clientHeight>=transcript.scrollHeight-50;
  transcript.replaceChildren();for(const item of session.messages||[]){const bubble=make('article',undefined,'wfi-message');bubble.dataset.direction=item.direction||'system';const title=item.direction==='in'?'Cliente de teste':item.direction==='out'?(item.senderKind==='ai'?'Agente de IA':'Automação'):'Execução';bubble.append(make('strong',title),make('p',item.body||''));if(item.attachment){const asset=item.attachment;const available=typeof asset.url==='string'&&/^\/api\/(?:media|audio)\/\d+$/.test(asset.url);if(available&&asset.kind==='image'){const image=make('img');image.src=asset.url;image.alt=asset.name||'Imagem do bloco';bubble.append(image);}else if(available&&asset.kind==='video'){const video=make('video');video.src=asset.url;video.controls=true;video.preload='metadata';bubble.append(video);}else{const media=make('span',undefined,'wfi-media');media.append(ico(asset.kind==='video'?'play':'image'),make('span',asset.name||'Arquivo autorizado'));bubble.append(media);}}if(item.createdAt)bubble.append(make('small',new Date(item.createdAt).toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit',second:'2-digit'})));transcript.append(bubble);}
  if(!session.messages?.length)transcript.append(make('p','A conversa será exibida aqui.','wf-muted'));if(atBottom)transcript.scrollTop=transcript.scrollHeight;
  responseChoices.replaceChildren();for(const choice of session.choices||[])responseChoices.append(button(choice.label||choice.value,()=>sendMessage(String(choice.value||choice.label)),'wf-outline-button'));
  pathList.replaceChildren();const visited=new Set((session.logs||[]).map(log=>log.nodeId));for(const node of testedNodes){const row=make('div',undefined,'wfi-path-node');row.dataset.current=String(node.id===current);row.dataset.visited=String(visited.has(node.id));row.append(ico(types[node.type]?.icon||'workflow'),make('span',node.title||types[node.type]?.name||'Bloco'),make('small',node.id===current?'Agora':visited.has(node.id)?'Executado':'A seguir'));pathList.append(row);}
  leadState.replaceChildren(make('h3','Contato isolado'),make('p',session.lead?.name||'Contato de teste'),make('small','Funil: '+pipelineName(session.lead?.pipeline_id)),make('small','Etapa: '+(stageCatalog(session.lead?.pipeline_id).find(item=>item[0]===session.lead?.stage)?.[1]||session.lead?.stage||'—')),make('small','Etiquetas: '+((session.lead?.labels||[]).join(', ')||'Nenhuma')));
  logList.replaceChildren();for(const log of [...(session.logs||[])].reverse()){const row=make('article',undefined,'wfi-log-row');row.dataset.status=log.status;row.append(make('strong',(nodes.get(log.nodeId)?.title||types[log.type]?.name||'Execução')+' · '+(log.status||'')),make('p',log.message||''));logList.append(row);}for(const action of session.actions||[]){const row=make('article',undefined,'wfi-log-row');row.append(make('strong',(types[action.type]?.name||'Ação')+(action.simulated?' · simulada':' · aplicada no teste')),make('p',action.message||action.summary||(action.type==='ai'?({continue:'A IA continua neste bloco.',success:'Condição de sucesso atendida.',lost:'Condição de perda atendida.',handoff:'Transferência para a equipe.'}[action.conversationStatus]||'Resposta do agente registrada.')+(action.completionReason?' '+action.completionReason:''):(action.type==='http'?'Resposta HTTP '+String(action.status||'')+' · '+(action.method||'POST'):action.type==='tag'?(action.action==='remove'?'Remover: ':'Adicionar: ')+(action.label||''):action.type==='stage'?'Etapa no teste: '+(action.stageId||''):'Ação registrada no contato de teste.'))));logList.append(row);}syncComposer();
 }
 dialog.addEventListener('close',()=>{disposed=true;generation++;clearInterval(pollTimer);for(const card of section.querySelectorAll('.wf-node')){delete card.dataset.testCurrent;delete card.dataset.testVisited;}if(activeInteractiveTestDialog===dialog)activeInteractiveTestDialog=undefined;void destroy(session?.id);});dialog.showModal();initialMessage.focus();
}
document.addEventListener('crm:workspace-open',event=>{
 if(event.detail?.id===section.id)return;
 activeInteractiveTestDialog?.close();
 activeStaticPreviewDialog?.close();
 archiveDialog?.close();
 createFlowDialog?.close();
});
document.addEventListener('crm:permissions-changed',()=>{
 activeInteractiveTestDialog?.close();
 activeStaticPreviewDialog?.close();
 archiveDialog?.close();
 createFlowDialog?.close();
 pendingDraftWrites.clear();
 const access=window.crmAccess;
 const canView=!access||access.can('automations.view')||access.can('automations.manage');
 if(archiveOnly||draftMode||loadingDashboard||!canView){
  loadRequest++;
  renderRequest++;
  flows=[];
  savedReplies=[];
  savedRepliesCursor=null;
  flow=undefined;
  dirty=false;
  if(canView&&!section.hidden)void loadWorkflowPage([0],draftMode);
  else section.replaceChildren();
 }
});

let activeStaticPreviewDialog;
function staticPreviewDialog() {
 activeStaticPreviewDialog?.close();
 const dialog=modal('Prévia dos caminhos','wf-preview-dialog');
 dialog.setAttribute('aria-label','Prévia dos caminhos');
 activeStaticPreviewDialog=dialog;
 const id=flow.id,revision=renderRequest;
 const current=()=>dialog.open&&activeStaticPreviewDialog===dialog&&renderRequest===revision&&flow?.id===id;
 dialog.addEventListener('close',()=>{if(activeStaticPreviewDialog===dialog)activeStaticPreviewDialog=undefined;},{once:true});
 dialog.append(make('p','Simulação local com um contato de teste. Mensagens, IA e webhooks externos ficam pausados.','wf-simulation-note'));
 const message=textInput(flow.trigger.keyword||'Olá! Quero saber mais.','Mensagem recebida');
 const tags=textInput('','Ex.: Interessado, Cliente');
 const initial=(pipelines.find(item=>item.isDefault)||pipelines[0])?.id||'default';
 const pipeline=selectInput(pipelines.length?pipelines.map(item=>[item.id,item.name]):[['default','Funil padrão']],initial);
 const choices=stageCatalog(initial);
 const stage=selectInput(choices.length?choices.map(item=>[item[0],item[1]]):[['novo','Novo lead']],choices[0]?.[0]||'novo');
 pipeline.onchange=()=>{
  stage.replaceChildren();
  for(const [id,name] of stageCatalog(pipeline.value)){
   const option=make('option',name);
   option.value=id;
   stage.append(option);
  }
 };
 const row=make('div',undefined,'wf-preview-settings');
 row.append(field('Mensagem do contato',message),field('Etiquetas do teste',tags),field('Funil atual',pipeline),field('Etapa atual',stage));
 const transcript=make('div',undefined,'wf-test-transcript');
 transcript.setAttribute('role','log');
 const status=make('p','','wf-status');
 status.setAttribute('role','status');
 let answers=[];
 const run=async()=>{
  if(!current()||start.disabled)return;
  start.disabled=true;
  transcript.replaceChildren();
  status.textContent='Simulando os caminhos…';
  status.dataset.error='false';
  try{
   const result=await api('/workflows/'+encodeURIComponent(id)+'/test','POST',{
    message:message.value,answers,lead:{name:'Contato de teste',address:'teste',pipeline_id:pipeline.value,stage:stage.value,
     labels:tags.value.split(',').map(value=>value.trim()).filter(Boolean)},graph:serializeFlow().graph
   });
   if(!current())return;
   status.textContent='';
   const steps=result.steps||result.trace||[];
   for(const step of steps){
    const item=make('div',undefined,'wf-test-step');
    item.dataset.type=step.type||'';
    const heading=make('div');
    heading.append(ico(types[step.type]?.icon||'workflow'),make('strong',step.title||types[step.type]?.name||'Etapa'),
     make('small',step.status==='waiting'?'Aguardando resposta':step.status==='skipped'?'Não executado':'Simulado'));
    item.append(heading);
    if(step.message||step.body)item.append(make('p',step.message||step.body));
    transcript.append(item);
   }
   if(result.waiting){
    answers=answers.slice(0,Math.max(0,steps.filter(step=>step.type==='choice').length-1));
    const responses=make('div',undefined,'wf-test-responses');
    const respond=value=>{
     if(!current()||start.disabled||!value)return;
     answers.push(value);
     void run();
    };
    for(const option of steps.at(-1)?.options||[])responses.append(button(option.label,
     ()=>respond(option.value||option.label),'wf-outline-button'));
    const answer=textInput('','Resposta do contato');
    responses.append(answer,button('Responder',()=>respond(answer.value.trim()),'wf-primary'));
    transcript.append(responses);
   }else transcript.append(make('p',result.finished===false?'Simulação concluída até o próximo evento.':'Fim desta jornada.','wf-test-finished'));
  }catch(error){
   if(current()){status.textContent=error.message;status.dataset.error='true';}
  }finally{
   if(current())start.disabled=false;
  }
 };
 const start=button('Executar simulação',()=>{answers=[];void run();},'wf-primary');
 start.prepend(ico('play'));
 dialog.append(row,start,status,transcript);
 dialog.showModal();
}

async function logsDialog() {
 const dialog = modal('Histórico de execuções', 'wf-logs-dialog'); dialog.append(make('p', 'Acompanhe o que aconteceu em cada etapa deste fluxo.', 'wf-muted')); const list = make('div', 'Carregando histórico…', 'wf-log-list'); dialog.append(list); dialog.showModal();
 try { const result = await api('/workflows/' + flow.id + '/logs'); if (!list.isConnected) return; const rows = result.logs || result; list.replaceChildren(); if (!rows.length) { list.append(make('p', 'Ainda não há execuções. Simulações locais não criam envios nem histórico de execução real.', 'wf-inspector-help')); return; } for (const row of rows) { const item = make('div', undefined, 'wf-log-row'), heading = make('div'); heading.append(ico(types[row.type]?.icon || 'workflow'), make('strong', row.title || types[row.type]?.name || 'Execução'), make('span', row.status || '')); item.append(heading, make('p', row.message || ''), make('small', row.createdAt ? new Date(row.createdAt).toLocaleString('pt-BR') : '')); list.append(item); } }
 catch (error) { list.textContent = error.message; }
}
document.addEventListener('keydown', event => {
 if (!opened || section.hidden || !flow || document.querySelector('dialog[open]')) return;
 const editing = event.target.closest('input,textarea,select,[contenteditable=true]');
 if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); saveFlow(); return; }
 if (event.key === 'Escape') { cancelPointerGesture();closeBlockPicker();linkFrom = undefined; drawScene(); return; }
 if (!canEditFlow()) return;
 if (editing) return;
 if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); removeNode(); }
 if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'd') { event.preventDefault(); duplicateNode(); }
 if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') { event.preventDefault(); undo(); }
});
window.addEventListener('blur',()=>{if(!pointerGesture&&!blockPicker)return;cancelPointerGesture();closeBlockPicker();linkFrom=undefined;drawScene();});
window.addEventListener('beforeunload', event => { if (dirty && !section.hidden) { event.preventDefault(); event.returnValue = ''; } });
