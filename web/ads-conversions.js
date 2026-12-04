import { icon } from './icons.js';

const providers = { meta: 'Meta Ads', google: 'Google Ads', webhook: 'Outra plataforma' };
const statusLabels = { pending: 'Na fila', sending: 'Enviando', sent: 'Aceita pela API', blocked: 'Dados pendentes', failed: 'Falha no envio', uncertain: 'Confirmar recebimento', cancelled: 'Cancelada' };
const tones = { pending: 'blue', sending: 'blue', sent: 'green', blocked: 'amber', failed: 'red', uncertain: 'amber', cancelled: 'neutral' };
const routeFields = [['pipeline_id','Funil comercial'],['channel','Canal do lead'],['source','Fonte da entrada'],['channelId','Número de WhatsApp'],['emailAccountId','Caixa de e-mail'],['utm_source','UTM · origem'],['utm_medium','UTM · mídia'],['utm_campaign','UTM · campanha'],['wa_ad_id','WhatsApp · ID do anúncio'],['utm_content','UTM · conteúdo'],['utm_term','UTM · termo'],['utm_id','UTM · ID'],['gclid','Google · gclid'],['gbraid','Google · gbraid'],['wbraid','Google · wbraid'],['fbclid','Meta · fbclid']];
const operators = [['equals','é igual a'],['contains','contém'],['starts_with','começa com'],['exists','está preenchido']];
const state = { connections: [], rules: [], savedRules: [], settings: {}, deliveries: [], summary: {}, leads: [], pipelines: [], tab: 'activity', status: '', search: '', epoch: 0, rulesDirty: false, archive: null };
let user, panel, feedback, content, actions, tabbar, title, subtitle, refreshTimer, dataTimer, contextLoaded = false, contextAt = 0, fieldId = 0;
let lead, leadPanel, leadController, leadSignature, leadEpoch = 0, leadTimer;
const dialogs = new Set();

const el = (tag, text, cls) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (cls) node.className = cls; return node; };
const button = (text, callback, cls = 'ads-button') => { const node = el('button',text,cls); node.type = 'button'; node.onclick = callback; return node; };
const action = (text, name, callback, cls) => { const node = button('',callback,cls); node.append(icon(name),document.createTextNode(text)); return node; };
const input = (type = 'text', value = '', placeholder = '') => { const node = el('input'); node.type = type; node.value = value ?? ''; node.placeholder = placeholder; return node; };
const select = (entries, value = '') => { const node = el('select'); for (const [id,label] of entries) { const option = el('option',label); option.value = id; node.append(option); } node.value = value ?? ''; return node; };
const field = (label, control, help) => { const node = el('div',undefined,'ads-field'),caption = el('label',label); control.id ||= 'ads-field-' + (++fieldId); caption.htmlFor = control.id; node.append(caption,control); if (help) { const note = el('small',help); note.id = control.id + '-help'; control.setAttribute('aria-describedby',note.id); node.append(note); } return node; };
const check = (label, checked = false, help) => { const wrap = el('label',undefined,'ads-check'), control = input('checkbox'); control.checked = checked; const copy = el('span'); copy.append(el('strong',label)); if (help) copy.append(el('small',help)); wrap.append(control,copy); return { wrap,control }; };
const list = (value, key) => Array.isArray(value) ? value : Array.isArray(value?.[key]) ? value[key] : [];
const unwrap = (value, key) => value?.[key] ?? value;
const can = permission => Boolean(window.crmAccess?.can?.(permission) ?? user?.permissions?.includes(permission));
const manage = () => can('ads.manage') && can('integrations.manage');
const view = () => can('ads.view') || can('ads.manage');
const dateTime = value => { const date = new Date(value); return Number.isNaN(date.valueOf()) ? '—' : date.toLocaleString('pt-BR',{dateStyle:'short',timeStyle:'short'}); };
const money = (value,currency = 'BRL') => { if (value === null || value === undefined || value === '') return 'Valor a informar'; try { return Number(value).toLocaleString('pt-BR',{style:'currency',currency}); } catch { return Number(value).toLocaleString('pt-BR') + ' ' + currency; } };
const badge = (label,tone = 'neutral') => { const node = el('span',label,'ads-badge'); node.dataset.tone = tone; return node; };
const statusBadge = status => badge(statusLabels[status] || status || 'Aguardando',tones[status] || 'neutral');
const providerName = value => providers[value] || value || 'Plataforma';
const connectionName = id => state.connections.find(row => row.id === id)?.name || 'Conexão indisponível';
const pipelineName = id => state.pipelines.find(row => row.id === id)?.name || 'Funil do lead';
const message = (node,text = '',error = false) => { if (!node) return; node.textContent = text; node.hidden = !text; node.dataset.error = String(error); };
const report = (text = '',error = false) => message(feedback,text,error);
const busy = (node,value) => { node.disabled = value; node.setAttribute('aria-busy',String(value)); };

async function session() { user = window.crmAccess?.user?.() || window.crmSessionUser?.() || await window.crmSessionReady; if (!user) throw new Error('Entre novamente para continuar.'); return user; }
async function api(path,method = 'GET',body,signal) {
  const response = await fetch('/api' + path,{ method, cache:'no-store', credentials:'same-origin', signal, ...(body !== undefined ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {}) });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) { const error = new Error(value.error || 'Não foi possível concluir esta ação. Tente novamente.'); error.status = response.status; throw error; }
  return value;
}
async function loadContext(force = false) {
  if (!force && contextLoaded && Date.now() - contextAt < 30000) return;
  try { const value = await api('/workspace-context'); state.leads = list(value,'leads'); state.pipelines = list(value,'pipelines'); contextLoaded = true; contextAt = Date.now(); } catch { state.leads = []; state.pipelines = []; }
}
function note(text,name = 'help',cls = '') { const node = el('div',undefined,'ads-note ' + cls); node.append(icon(name),el('p',text)); return node; }
function empty(title,text,control) { const node = el('div',undefined,'ads-empty'); const symbol = el('span',undefined,'ads-empty-icon'); symbol.append(icon('trend')); node.append(symbol,el('h3',title),el('p',text)); if (control) node.append(control); return node; }
function providerSymbol(provider) { const node = el('span',undefined,'ads-provider-symbol'); node.dataset.provider = provider; node.textContent = provider === 'meta' ? 'M' : provider === 'google' ? 'G' : ''; if (provider === 'webhook') node.append(icon('plug')); node.setAttribute('aria-hidden','true'); return node; }

function ensurePanel() {
  if (panel) return;
  panel = el('section',undefined,'ads-workspace'); panel.id = 'ads-conversions-workspace'; panel.hidden = true; panel.setAttribute('aria-labelledby','ads-conversions-title');
  const header = el('header',undefined,'ads-page-header'),copy = el('div');
  title = el('h1','Tráfego e conversões'); title.id = 'ads-conversions-title';
  subtitle = el('p','Conecte o resultado comercial à conta de anúncios que trouxe cada oportunidade.','ads-subtitle');
  copy.append(title,subtitle);
  actions = el('div',undefined,'ads-header-actions'); header.append(copy,actions);
  feedback = el('p',undefined,'ads-feedback'); feedback.hidden = true; feedback.setAttribute('role','status');
  tabbar = el('div',undefined,'ads-tabs'); tabbar.setAttribute('role','group'); tabbar.setAttribute('aria-label','Áreas de tráfego e conversões'); content = el('div',undefined,'ads-content'); panel.append(header,feedback,tabbar,content); (document.querySelector('.workspace') || document.body).append(panel);
}
export async function openAdsConversionsCenter() {
  await session(); if (!view()) return;
  ensurePanel(); panel.hidden = false; document.dispatchEvent(new CustomEvent('crm:workspace-open',{detail:{id:panel.id,title:'Tráfego e conversões'}}));
  await refresh(); clearInterval(refreshTimer); refreshTimer = setInterval(() => { if (!panel.hidden && !document.hidden && !state.rulesDirty && !dialogs.size) void refresh(true); },30000);
}
function clearArchive() {
  if (!state.archive) return;
  state.archive = null;
  content.replaceChildren();
  actions.replaceChildren();
}
export function closeAdsConversionsCenter() {
  if (panel) panel.hidden = true;
  state.epoch++;
  clearArchive();
  clearInterval(refreshTimer);
}
async function refresh(silent = false) {
  if (!panel || !view()) return;
  const epoch = ++state.epoch; if (!silent) { content.setAttribute('aria-busy','true'); report(); }
  try {
    const value = await api('/ads-conversions');
    if (epoch !== state.epoch || !panel.isConnected) return;
    state.archive = value.archiveOnly === true ? value : null;
    if (state.archive) { render(); return; }
    await loadContext();
    if (epoch !== state.epoch || !panel.isConnected) return;
    state.connections = list(value,'connections'); state.settings = value.settings || {}; state.deliveries = list(value,'deliveries'); state.summary = value.summary || {};
    if (!state.rulesDirty) { state.rules = list(value,'rules'); state.savedRules = structuredClone(state.rules); }
    render();
  } catch (error) { if (epoch === state.epoch) {
    clearArchive();
    report(error.message,true);
    if (!content.childElementCount) content.append(empty('Não foi possível carregar as conversões','Consulte novamente.',button('Tentar novamente',() => refresh())));
  } }
  finally { if (epoch === state.epoch) content.removeAttribute('aria-busy'); }
}
function render() {
  if (state.archive) { renderArchive(state.archive); return; }
  title.textContent = 'Tráfego e conversões';
  subtitle.hidden = true;
  if (state.rulesDirty) { const rows = content.querySelector('.ads-rule-list'); if (rows) state.rules = readRuleCards(rows); }
  actions.replaceChildren(action('Atualizar','arrow',() => refresh(),'ads-button ads-secondary'));
  if (manage() && state.tab === 'connections') actions.append(button('Configuração avançada',() => connectionEditor(undefined,'meta',{advanced:true}),'ads-text-button'),action('Nova conexão','plug',() => connectionEditor(),'ads-button ads-primary'));
  if (!manage() && state.tab === 'routing') state.tab = 'activity';
  tabbar.replaceChildren();
  for (const [id,label] of [['activity','Resultados de envio'],['connections','Contas conectadas'],...(manage() ? [['routing','Regras de conversão']] : [])]) {
    const tab = button(label,() => { if (state.rulesDirty && !confirm('Descartar as alterações ainda não salvas nas regras?')) return; state.rulesDirty = false; state.rules = structuredClone(state.savedRules); state.tab = id; render(); tabbar.querySelector('[data-tab="' + id + '"]')?.focus({preventScroll:true}); },'ads-tab'); tab.dataset.tab = id; tab.setAttribute('aria-pressed',String(state.tab === id)); tabbar.append(tab);
  }
  content.replaceChildren();
  if (state.tab === 'activity') content.append(badge(state.settings.enabled ? 'Envio automático ativo' : 'Envio automático pausado', state.settings.enabled ? 'green' : 'amber'));
  if (state.tab === 'connections') renderConnections(); else if (state.tab === 'routing') renderRouting(); else renderActivity();
  content.append(automationBanner());
  if (state.rulesDirty) report('Alterações nas regras ainda não salvas.');
}
function renderArchive(archive) {
  title.textContent = 'Configuração histórica de conversões';
  subtitle.hidden = true;
  const retainFocus = actions.contains(document.activeElement);
  const refreshButton = action('Atualizar','arrow',() => refresh(),'ads-button ads-secondary');
  actions.replaceChildren(refreshButton);
  if (retainFocus) refreshButton.focus({ preventScroll:true });
  tabbar.replaceChildren();
  content.replaceChildren(note('Envios pausados. Os dados importados estão disponíveis para consulta.','shield'));
  if (!archive.archivePresent) {
    content.append(empty('Sem configuração importada','As conexões e regras recuperadas aparecem aqui.'));
    return;
  }
  const accounts = el('section',undefined,'ads-panel');
  accounts.append(el('h2','Conexões importadas'));
  if (archive.historicalEnabled !== null) accounts.append(el('p',archive.historicalEnabled
    ? 'O envio automático estava ativo na origem.' : 'O envio automático estava pausado na origem.','ads-muted'));
  const grid = el('div',undefined,'ads-connection-grid');
  const names = new Map();
  for (const connection of archive.connections) {
    names.set(connection.ordinal,connection.name);
    const card = el('article',undefined,'ads-panel ads-connection-card'), top = el('div',undefined,'ads-connection-top');
    top.append(providerSymbol(connection.provider),badge(connection.archived ? 'Arquivada' : connection.enabled ? 'Ativa na origem' : 'Pausada na origem'));
    card.append(top,el('h3',connection.name),el('p',providerName(connection.provider),'ads-muted'));
    grid.append(card);
  }
  accounts.append(names.size ? grid : el('p','Nenhuma conexão no arquivo.','ads-muted'));
  content.append(accounts);
  if (!archive.showRules) return;
  const section = el('section',undefined,'ads-panel'), rules = el('ol',undefined,'ads-steps');
  section.append(el('h2','Regras importadas'),el('p','Na ordem original de avaliação.','ads-muted'));
  for (const rule of archive.rules) {
    const row = el('li');
    row.append(el('strong',rule.name),el('p',names.get(rule.connectionOrdinal)),badge(rule.enabled ? 'Ativa na origem' : 'Pausada na origem'));
    rules.append(row);
  }
  section.append(archive.rules.length ? rules : el('p','Nenhuma regra no arquivo.','ads-muted'));
  content.append(section);
}
function automationBanner() {
  const card = el('section',undefined,'ads-automation-band'); card.dataset.enabled = String(Boolean(state.settings.enabled)); const symbol = el('span',undefined,'ads-automation-symbol'); symbol.append(icon('bolt')); const copy = el('div',undefined,'ads-automation-copy');
  copy.append(el('h2',state.settings.enabled ? 'Vendas ganhas com devolução automática ativa' : 'Devolução automática pausada'),el('p','Uma venda ganha cria um envio com valor, moeda e identificação do cliente. A origem e as regras definem a conta de destino.'));
  const controls = el('div',undefined,'ads-automation-controls');
  if (manage()) {
    const toggle = check('Envio automático',Boolean(state.settings.enabled)); toggle.wrap.classList.add('ads-switch'); toggle.control.id = 'ads-automatic-enabled'; toggle.control.setAttribute('aria-label','Ativar devolução automática de vendas');
    toggle.control.onchange = async () => { const enabled = toggle.control.checked; busy(toggle.control,true); try { const value = await api('/ads-conversions/settings','PUT',{enabled}); state.settings = unwrap(value,'settings'); render(); document.getElementById('ads-automatic-enabled')?.focus({preventScroll:true}); report(enabled ? 'Envio automático ativado para as próximas vendas elegíveis. O histórico antigo não será enviado automaticamente.' : 'Envio automático pausado. O histórico de conversões foi preservado.'); } catch (error) { toggle.control.checked = !enabled; report(error.message,true); } finally { busy(toggle.control,false); } };
    controls.append(toggle.wrap,button('Opções de envio',settingsEditor,'ads-text-button'));
  } else controls.append(badge(state.settings.enabled ? 'Ativo' : 'Pausado',state.settings.enabled ? 'green' : 'neutral'));
  card.append(symbol,copy,controls); return card;
}
function metric(title,value,copy,tone) { const card = el('article',undefined,'ads-stat'); card.dataset.tone = tone || 'blue'; card.append(el('span',title),el('strong',String(value)),el('small',copy)); return card; }
function renderActivity() {
  const summary = state.summary, count = status => Number(summary[status] ?? state.deliveries.filter(row => row.status === status).length);
  const stats = el('div',undefined,'ads-stats'); stats.append(metric('Aceitas pela API',count('sent'),'Recebimento confirmado pela plataforma','green'),metric('Em processamento',count('pending') + count('sending'),'Conversões na fila de envio','blue'),metric('Precisam de atenção',count('blocked') + count('failed') + count('uncertain'),'Dados pendentes ou envio a revisar','amber'),metric('Conexões ativas',state.connections.filter(row => row.enabled).length,'Contas disponíveis nesta empresa','blue'));
  const layout = el('div',undefined,'ads-activity-layout'),main = el('section',undefined,'ads-panel'),toolbar = el('div',undefined,'ads-toolbar'),heading = el('div'); heading.append(el('h2','Histórico de conversões'),el('p','Últimos 100 envios disponíveis para seu acesso. Os indicadores consideram todo o histórico dos leads liberados.'));
  const controls = el('div',undefined,'ads-filter-controls'),search = input('search',state.search,'Buscar lead, conta ou plataforma'); search.setAttribute('aria-label','Buscar conversões'); const filter = select([['','Todos os status'],...Object.entries(statusLabels)],state.status); filter.setAttribute('aria-label','Status da conversão');
  const rows = el('div',undefined,'ads-delivery-list'); search.oninput = () => { state.search = search.value; renderDeliveryRows(rows); }; filter.onchange = () => { state.status = filter.value; renderDeliveryRows(rows); }; controls.append(search,filter); toolbar.append(heading,controls); main.append(toolbar,rows); renderDeliveryRows(rows);
  const aside = el('aside',undefined,'ads-aside'),flow = el('section',undefined,'ads-panel ads-process-card'); flow.append(el('h3','Como as conversões são enviadas'));
  const steps = el('ol',undefined,'ads-steps'); for (const [title,copy] of [['Venda ganha','A equipe conclui a venda e registra o valor no lead.'],['Conta de destino','As UTMs e os identificadores de clique apontam a conexão correta.'],['Recebimento confirmado','O CRM registra a resposta da API e os itens que exigem revisão.']]) { const row = el('li'); row.append(el('strong',title),el('p',copy)); steps.append(row); } flow.append(steps); aside.append(flow,note('Uma conversão aceita pela API ainda passa pelas regras de atribuição da plataforma. O painel de anúncios pode levar algum tempo para atualizar.','trend'));
  if (manage()) aside.append(button('Simular uma conversão',previewDialog,'ads-button ads-secondary'));
  layout.append(main,aside); content.append(layout,stats);
}
function renderDeliveryRows(target,values = state.deliveries,{compact = false} = {}) {
  target.replaceChildren(); const query = state.search.trim().toLocaleLowerCase('pt-BR'); const rows = compact ? values : values.filter(row => (!state.status || row.status === state.status) && (!query || `${row.leadName || ''} ${row.connectionName || ''} ${providerName(row.provider)}`.toLocaleLowerCase('pt-BR').includes(query)));
  if (!rows.length) { target.append(empty(compact ? 'Nenhuma conversão registrada' : state.deliveries.length ? 'Nenhum envio com estes filtros' : 'As próximas vendas ganhas aparecem aqui.',compact ? 'Quando este lead gerar uma conversão, o resultado ficará no histórico.' : state.deliveries.length ? 'Altere a busca ou o status para consultar outros envios.' : 'Conecte a conta de anúncios, revise o roteamento e ative o envio automático.',!compact && manage() && !state.connections.length ? button('Conectar plataforma',() => connectionEditor(),'ads-button ads-primary') : undefined)); return; }
  for (const delivery of rows) {
    const row = el('article',undefined,'ads-delivery-row'); row.dataset.deliveryId = delivery.id; row.dataset.status = delivery.status;
    if (!compact) row.append(providerSymbol(delivery.provider)); const text = el('div',undefined,'ads-delivery-copy');
    if (!compact) { const title = button(delivery.leadName || 'Lead vinculado',() => window.crmOpenLead?.(Number(delivery.leadId)),'ads-lead-link'); text.append(title); }
    text.append(el('p',(delivery.connectionName || connectionName(delivery.connectionId)) + ' · ' + providerName(delivery.provider),'ads-delivery-account'),el('small',dateTime(delivery.occurredAt || delivery.createdAt) + (delivery.pipelineId ? ' · ' + pipelineName(delivery.pipelineId) : '')));
    if (delivery.message) text.append(el('p',delivery.message,'ads-delivery-message'));
    if (delivery.nextAttemptAt && delivery.status === 'pending') text.append(el('small','Próxima tentativa: ' + dateTime(delivery.nextAttemptAt)));
    const value = el('div',undefined,'ads-delivery-value'); value.append(el('strong',money(delivery.value,delivery.currency)),statusBadge(delivery.status));
    const controls = el('div',undefined,'ads-delivery-actions'); controls.append(button('Detalhes',() => deliveryDialog(delivery),'ads-text-button'));
    if (manage() && ['blocked','failed','uncertain'].includes(delivery.status)) controls.append(button(delivery.status === 'uncertain' ? 'Revisar' : 'Tentar novamente',() => retryDialog(delivery),'ads-text-button'));
    row.append(text,value,controls); target.append(row);
  }
}
function renderConnections() {
  const heading = el('div',undefined,'ads-section-heading'),copy = el('div'); copy.append(el('h2','Cada conta de anúncios, uma conexão.'),el('p','As credenciais ficam protegidas nesta empresa. As regras escolhem qual conta recebe cada venda.')); heading.append(copy); if (manage()) heading.append(button('Simular roteamento',previewDialog,'ads-button ads-secondary')); content.append(heading);
  if (!state.connections.length) { content.append(empty('Feche o ciclo entre campanha e venda.','Comece pela plataforma que trouxe seus leads e configure o evento de venda.',manage() ? button('Adicionar conexão',() => connectionEditor(),'ads-button ads-primary') : undefined)); return; }
  const grid = el('div',undefined,'ads-connection-grid');
  for (const connection of state.connections) {
    const card = el('article',undefined,'ads-panel ads-connection-card'),top = el('div',undefined,'ads-connection-top'); top.append(providerSymbol(connection.provider),badge(connection.enabled ? 'Ativa' : 'Pausada',connection.enabled ? 'green' : 'neutral')); card.append(top,el('h3',connection.name),el('p',providerName(connection.provider),'ads-muted'));
    const details = el('dl',undefined,'ads-connection-details'); for (const [name,value] of [['Conta de destino',connection.customerId || connection.adAccountId || connection.datasetId || (connection.provider === 'webhook' ? 'Conector HTTPS' : 'Configurada')],['Evento',connection.provider === 'meta' ? 'Purchase' : connection.provider === 'google' ? 'Conversão de venda' : 'Venda ganha'],...(connection.attribution ? [['Origem utilizada',connection.attribution === 'first' ? 'Primeiro toque' : 'Último toque']] : []),['Moeda',connection.currency || state.settings.currency || 'BRL']]) { details.append(el('dt',name),el('dd',String(value))); } card.append(details);
    const actions = el('div',undefined,'ads-card-actions'); if (manage()) { actions.append(button('Configurar',() => connectionEditor(connection),'ads-button ads-secondary'),button('Validar conexão',async event => { const control = event.currentTarget; busy(control,true); try { const result = await api('/ads-conversions/connections/' + encodeURIComponent(connection.id) + '/test','POST',{}); report(result.message || result.result?.message || 'Verificação concluída. Consulte os detalhes da conexão.',result.valid === false || result.ok === false || result.verified === false); } catch (error) { report(error.message,true); } finally { busy(control,false); } },'ads-text-button')); }
    else actions.append(el('small','Acesso de consulta. A gestão configura esta conexão.','ads-muted')); card.append(actions); grid.append(card);
  }
  content.append(grid,note('A validação consulta as credenciais e a configuração, sem registrar uma venda real. Os envios de conversão só começam quando a conexão e o envio automático estiverem ativos.','shield'));
}

function modal(title,copy,cls = '') {
  const dialog = el('dialog',undefined,'ads-dialog ' + cls); const heading = el('header',undefined,'ads-dialog-header'),text = el('div'),h2 = el('h2',title); h2.id = 'ads-dialog-title-' + (++fieldId); text.append(h2); if (copy) text.append(el('p',copy)); const close = action('','x',() => dialog.close(),'ads-icon-button'); close.setAttribute('aria-label','Fechar'); heading.append(text,close); dialog.append(heading); dialog.setAttribute('aria-labelledby',h2.id);
  document.body.append(dialog); dialogs.add(dialog); dialog.addEventListener('close',() => { dialogs.delete(dialog); for (const control of dialog.querySelectorAll('input[type=password],textarea[data-secret]')) control.value = ''; dialog.remove(); }); return dialog;
}
function formFooter(dialog,form,label) { const footer = el('footer',undefined,'ads-dialog-footer'),status = el('p',undefined,'ads-feedback'); status.hidden = true; status.setAttribute('role','status'); const actions = el('div',undefined,'ads-form-actions'),save = button(label,undefined,'ads-button ads-primary'); save.type = 'submit'; if (form.id) save.setAttribute('form',form.id); actions.append(button('Cancelar',() => dialog.close(),'ads-button ads-secondary'),save); footer.append(status,actions); dialog.append(footer); return {save,status}; }
function configValue(connection,key) { return connection?.[key] ?? connection?.config?.[key] ?? ''; }
function secretField(key,label,connection,help) { const control = input('password','',configValue(connection,key) ? 'Configurado · deixe vazio para manter' : 'Informe a credencial'); control.autocomplete = 'new-password'; control.spellcheck = false; control.dataset.secretKey = key; return {control,node:field(label,control,help)}; }
function settingsEditor() {
  if (!manage()) return; const dialog = modal('Como suas vendas voltam ao tráfego.','Essas opções valem para novas conversões. Os envios já confirmados mantêm seu histórico.'); const form = el('form',undefined,'ads-form'); form.id = 'ads-settings-form';
  const automatic = check('Reconhecer a plataforma pela origem',state.settings.automaticRouting !== false,'Quando nenhuma regra corresponder, usa os identificadores de clique e a origem do lead para escolher uma conexão elegível.');
  const currency = input('text',state.settings.currency || 'BRL','BRL'); currency.required = true; currency.minLength = 3; currency.maxLength = 3; currency.pattern = '[A-Za-z]{3}'; currency.style.textTransform = 'uppercase';
  form.append(automatic.wrap,field('Moeda padrão',currency,'Código de três letras, como BRL, USD ou EUR.'),note('Os leads precisam chegar com UTMs e identificadores de clique quando exigidos pela plataforma. Um WhatsApp sem esses dados não identifica sozinho a campanha.'));
  dialog.append(form); const {save,status} = formFooter(dialog,form,'Salvar opções'); form.onsubmit = async event => { event.preventDefault(); if (!form.reportValidity()) return; busy(save,true); message(status); try { state.settings = unwrap(await api('/ads-conversions/settings','PUT',{automaticRouting:automatic.control.checked,currency:currency.value.trim().toUpperCase()}),'settings'); dialog.close(); render(); report('Opções de envio atualizadas.'); } catch (error) { message(status,error.message,true); } finally { busy(save,false); } }; dialog.showModal();
}
function connectionEditor(previous,initialProvider = 'meta',{advanced=false}={}) {
  if(!previous&&!advanced&&window.openIntegrationConnectCenter){for(const dialog of dialogs)dialog.close();void window.openIntegrationConnectCenter({service:'ads'});return;}
  if (!manage()) return;
  const dialog = modal(previous ? 'Configure a conexão de tráfego.' : 'Conecte a origem dos seus resultados.','Escolha a plataforma e a conta que deve receber as vendas concluídas.','ads-connection-dialog'),form = el('form',undefined,'ads-form'); form.id = 'ads-connection-form';
  const provider = select(Object.entries(providers),previous?.provider || initialProvider); provider.disabled = Boolean(previous); provider.id = 'ads-connection-provider';
  const name = input('text',previous?.name || '','Ex.: Meta · Bluevechub B2B'); name.required = true; name.maxLength = 100; name.id = 'ads-connection-name';
  const top = el('div',undefined,'ads-form-grid'); top.append(field('Plataforma',provider),field('Nome desta conexão *',name)); const providerArea = el('div',undefined,'ads-provider-fields');
  const attribution = select([['last','Último toque'],['first','Primeiro toque']],previous?.attribution || state.settings.attribution || 'last'),currency = input('text',previous?.currency || state.settings.currency || 'BRL','BRL'); currency.required = true; currency.minLength = 3; currency.maxLength = 3; currency.pattern = '[A-Za-z]{3}'; currency.style.textTransform = 'uppercase'; const enabled = check('Ativar esta conexão',previous?.enabled ?? false,'O envio também depende da ativação geral e das regras de origem.');
  let controls = {},secrets = {},headers;
  const providerFields = () => {
    for (const control of Object.values(secrets)) control.value = ''; controls = {}; secrets = {}; headers = undefined; providerArea.replaceChildren(); const kind = provider.value;
    const text = (key,label,help,required = true,type = 'text') => { const control = input(type,configValue(previous,key)); control.required = required; control.name = key; control.id = 'ads-' + key; control.spellcheck = false; if (type === 'url') control.placeholder = 'https://'; controls[key] = control; providerArea.append(field(label,control,help)); return control; };
    const secret = (key,label,help) => { const entry = secretField(key,label,previous,help); entry.control.required = !previous; entry.control.id = 'ads-' + key; entry.node.querySelector('label').htmlFor = entry.control.id; secrets[key] = entry.control; providerArea.append(entry.node); return entry; };
    if (kind === 'meta') {
      providerArea.append(note('Usa a API de Conversões da Meta com o evento Purchase. Informe o conjunto de dados/pixel associado à conta de anúncios.','trend'));
      text('pageId','ID da página da Meta','Página vinculada aos anúncios de WhatsApp.',false); text('datasetId','ID do conjunto de dados / pixel *','Disponível no Gerenciador de Eventos da Meta.'); text('adAccountId','ID da conta de anúncios','Opcional. Ajuda a identificar a conta e o destino no painel.',false); secret('accessToken','Token de acesso *','Use um token autorizado a enviar eventos ao conjunto de dados.'); const source = select([['other','Outra origem'],['chat','Chat / WhatsApp'],['email','E-mail'],['phone_call','Telefone'],['physical_store','Loja física'],['system_generated','Pagamento / renovação automática']],configValue(previous,'actionSource') || 'other'); controls.actionSource = source; providerArea.append(field('Onde a venda acontece',source,'Escolha a origem real da venda. Para atendimento por WhatsApp, use Chat ou Outra origem. Integrações específicas de anúncios Click to WhatsApp podem usar um conector.'));
      const advanced = el('details',undefined,'ads-advanced'); advanced.append(el('summary','Versão da API')); const version = input('text',configValue(previous,'apiVersion') || 'v25.0'); controls.apiVersion = version; advanced.append(field('Versão da Graph API',version)); providerArea.append(advanced);
    } else if (kind === 'google') {
      providerArea.append(note('A conexão Data Manager envia conversões de venda ao Google Ads. Prepare a ação de conversão para receber os eventos e autorize o acesso da sua aplicação.','trend')); const mode = select([['datamanager','Data Manager · novas conexões'],['legacy','Google Ads API · integração antiga']],configValue(previous,'mode') || 'datamanager'); mode.id = 'ads-google-mode'; controls.mode = mode; providerArea.append(field('Método de conexão',mode,'Use Data Manager para uma nova integração. O modo antigo atende projetos que já têm esse acesso.'));
      text('customerId','ID do cliente Google Ads *','Número da conta que recebe a conversão, sem os hífens.'); text('conversionActionId','ID da ação de conversão de venda *','Informe a ação criada na conta de destino.'); text('loginCustomerId','ID da conta de administrador','Preencha quando o acesso for feito por uma conta de administrador (MCC).',false);
      const developer = secret('developerToken','Developer token *','Exigido apenas para a integração Google Ads API antiga.'); text('clientId','Client ID OAuth *','Identificador da aplicação autorizada no Google.'); secret('clientSecret','Client secret OAuth *'); const refresh = secret('refreshToken','Refresh token OAuth *','Autorize o escopo exigido pelo método selecionado.'); const scope = el('p',undefined,'ads-muted'); const syncMode = () => { developer.node.hidden = mode.value !== 'legacy'; developer.control.required = mode.value === 'legacy' && !configValue(previous,'developerToken'); refresh.node.querySelector('small').textContent = mode.value === 'legacy' ? 'Token autorizado para o escopo https://www.googleapis.com/auth/adwords.' : 'Token autorizado para o escopo https://www.googleapis.com/auth/datamanager.'; scope.textContent = mode.value === 'legacy' ? 'Integração antiga: requer um projeto Google Ads autorizado a usar o envio de conversões.' : 'Data Manager: a API pode aceitar a ingestão para processamento antes de concluir a atribuição.'; }; mode.onchange = syncMode; syncMode(); providerArea.append(scope); const source = select([['OTHER','Outra origem'],['MESSAGE','Mensagens / WhatsApp'],['WEB','Site'],['APP','Aplicativo'],['IN_STORE','Loja física'],['PHONE','Telefone']],configValue(previous,'eventSource') || 'OTHER'); controls.eventSource = source; providerArea.append(field('Onde a venda acontece',source));
      const consent = el('div',undefined,'ads-form-grid'); for (const [key,label] of [['consentAdUserData','Uso de dados de clientes'],['consentAdPersonalization','Personalização de anúncios']]) { const control = select([['UNSPECIFIED','Não informado'],['GRANTED','Autorizado'],['DENIED','Não autorizado']],configValue(previous,key) || 'UNSPECIFIED'); controls[key] = control; consent.append(field(label,control,'Informe o estado aplicável aos clientes desta conexão.')); } providerArea.append(consent);
      const advanced = el('details',undefined,'ads-advanced'); advanced.append(el('summary','Versão da API')); const version = input('text',configValue(previous,'apiVersion') || 'v26'); controls.apiVersion = version; advanced.append(field('Versão da Google Ads API',version)); providerArea.append(advanced);
    } else {
      providerArea.append(note('Conecte outra plataforma por um endpoint HTTPS próprio, Make, n8n ou Zapier. O destino precisa confirmar a conversão e respeitar o identificador único recebido.','plug'));
      text('webhookUrl','URL do conector *','Use o endpoint HTTPS que registra a venda na plataforma de tráfego.',true,'url'); headers = el('textarea'); headers.rows = 4; headers.dataset.secret = 'true'; headers.spellcheck = false; headers.placeholder = '{"Authorization":"Bearer seu-token"}'; headers.setAttribute('autocomplete','off'); providerArea.append(field('Cabeçalhos de autenticação (JSON)',headers,previous ? 'Deixe vazio para preservar. Ao alterar o domínio, informe novamente os cabeçalhos protegidos.' : 'Objeto JSON com os cabeçalhos exigidos pelo seu conector. Os valores ficam protegidos.'));
    }
  };
  provider.onchange = providerFields; providerFields();
  const common = el('div',undefined,'ads-form-grid'); common.append(field('Origem para atribuição',attribution),field('Moeda',currency)); form.append(top,providerArea,common,enabled.wrap); if (previous) form.append(note('Campos de credencial vazios preservam os valores salvos. Uma alteração de destino pode exigir reinserir as credenciais.','shield')); dialog.append(form); const {save,status} = formFooter(dialog,form,previous ? 'Salvar conexão' : 'Criar conexão');
  if (previous) { const remove = button('Remover conexão',() => removeConnectionDialog(previous,dialog),'ads-danger-button'); dialog.querySelector('.ads-form-actions').prepend(remove); }
  form.onsubmit = async event => { event.preventDefault(); if (!form.reportValidity()) return; busy(save,true); message(status); try {
      const data = {name:name.value.trim(),provider:provider.value,enabled:enabled.control.checked,attribution:attribution.value,currency:currency.value.trim().toUpperCase()};
      for (const [key,control] of Object.entries(controls)) data[key] = control.value.trim();
      for (const [key,control] of Object.entries(secrets)) if (control.value.trim()) data[key] = control.value.trim();
      if (headers?.value.trim()) { let parsed; try { parsed = JSON.parse(headers.value); } catch { throw new Error('Informe os cabeçalhos como um objeto JSON válido.'); } if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object' || Object.values(parsed).some(value => typeof value !== 'string')) throw new Error('Os cabeçalhos precisam ter nomes e valores de texto.'); data.headers = parsed; }
      await api('/ads-conversions/connections' + (previous ? '/' + encodeURIComponent(previous.id) : ''),previous ? 'PATCH' : 'POST',data); dialog.close(); await refresh(true); state.tab = 'connections'; render(); report('Conexão salva. Valide o acesso e confira o roteamento antes de ativar os envios.');
    } catch (error) { message(status,error.message,true); } finally { busy(save,false); }
  }; dialog.showModal(); name.focus();
}
function removeConnectionDialog(connection,parentDialog) {
  const dialog = modal('Remover esta conexão?','O histórico de envios será preservado. As regras que usarem esta conexão precisam ser revisadas.'); const form = el('form',undefined,'ads-form'); form.id = 'ads-remove-connection'; form.append(el('p',connection.name,'ads-confirm-name')); dialog.append(form); const {save,status} = formFooter(dialog,form,'Remover conexão'); save.className = 'ads-button ads-danger-button'; form.onsubmit = async event => { event.preventDefault(); busy(save,true); try { await api('/ads-conversions/connections/' + encodeURIComponent(connection.id),'DELETE'); dialog.close(); parentDialog?.close(); await refresh(true); report('Conexão removida. O histórico continua disponível.'); } catch (error) { message(status,error.message,true); } finally { busy(save,false); } }; dialog.showModal();
}

function readRuleCards(rows) {
  return [...rows.querySelectorAll('.ads-rule-card')].map((card,index) => ({
    id:card.dataset.ruleId,name:card.querySelector('[data-rule-name]').value.trim(),enabled:card.querySelector('[data-rule-enabled]').checked,priority:index + 1,connectionId:card.querySelector('[data-rule-connection]').value,
    conditions:[...card.querySelectorAll('.ads-condition-row')].map(row => ({field:row.querySelector('[data-condition-field]').value,operator:row.querySelector('[data-condition-operator]').value,...(row.querySelector('[data-condition-operator]').value !== 'exists' ? {value:row.querySelector('[data-condition-value]').value.trim()} : {})}))
  }));
}
function renderRouting() {
  const heading = el('div',undefined,'ads-section-heading'),copy = el('div'); copy.append(el('h2','O destino acompanha a origem da venda.'),el('p','A primeira regra ativa que atender a todas as condições escolhe a conexão de tráfego.')); heading.append(copy,button('Nova regra',() => { const row = ruleEditor({id:crypto.randomUUID(),name:'Nova regra',enabled:true,connectionId:state.connections[0]?.id,conditions:[{field:'utm_source',operator:'equals',value:''}]}); rows.append(row); rows.querySelector('.ads-empty')?.remove(); dirty(); row.querySelector('[data-rule-name]').focus(); },'ads-button ads-primary')); content.append(heading);
  const form = el('form',undefined,'ads-routing-form'); form.id = 'ads-routing-form'; const rows = el('div',undefined,'ads-rule-list'); rows.id = 'ads-rule-list'; for (const rule of [...state.rules].sort((a,b) => (a.priority || 0) - (b.priority || 0))) rows.append(ruleEditor(rule)); if (!state.rules.length) rows.append(empty('Regras claras para contas diferentes.','Exemplo: utm_source igual a google e campanha contendo B2B encaminham a venda para Google · Empresas.'));
  const footer = el('div',undefined,'ads-rule-footer'),save = button('Salvar regras de conversão',undefined,'ads-button ads-primary'); save.type = 'submit'; footer.append(el('p',state.settings.automaticRouting !== false ? 'Sem correspondência, a origem pode selecionar uma conexão elegível automaticamente.' : 'Sem correspondência, a venda fica sem destino automático.','ads-muted'),save); form.append(rows,footer); content.append(form);
  if (!state.connections.length) { heading.lastChild.disabled = true; content.append(note('Crie uma conexão antes de configurar as regras.','plug')); }
  content.append(button('Simular regras salvas',previewDialog,'ads-button ads-secondary'));
  form.addEventListener('input',dirty); form.addEventListener('change',dirty);
  form.onsubmit = async event => { event.preventDefault(); if (!form.reportValidity()) return; busy(save,true); try { const rules = readRuleCards(rows); state.rules = list(await api('/ads-conversions/rules','PUT',{rules}),'rules'); if (!state.rules.length && rules.length) state.rules = rules; state.savedRules = structuredClone(state.rules); state.rulesDirty = false; report('Regras salvas. As próximas vendas usarão esta ordem de prioridade.'); } catch (error) { report(error.message,true); } finally { busy(save,false); } };
  function dirty() { state.rulesDirty = true; report('Alterações nas regras ainda não salvas.'); }
  function ruleEditor(rule) {
    const card = el('section',undefined,'ads-rule-card'); card.dataset.ruleId = rule.id || crypto.randomUUID(); const top = el('div',undefined,'ads-rule-top'),enabled = input('checkbox'); enabled.checked = rule.enabled !== false; enabled.dataset.ruleEnabled = 'true'; enabled.setAttribute('aria-label','Regra ativa'); const name = input('text',rule.name || '','Nome da regra'); name.maxLength = 100; name.required = true; name.dataset.ruleName = 'true'; name.setAttribute('aria-label','Nome da regra'); top.append(enabled,name);
    for (const [step,label] of [[-1,'Aumentar prioridade'],[1,'Diminuir prioridade']]) { const control = button(step < 0 ? '↑' : '↓',() => { const next = step < 0 ? card.previousElementSibling : card.nextElementSibling; if (next && next.classList.contains('ads-rule-card')) { if (step < 0) next.before(card); else next.after(card); dirty(); control.focus(); } },'ads-icon-button'); control.setAttribute('aria-label',label); top.append(control); }
    const remove = action('','x',() => { card.remove(); dirty(); },'ads-icon-button ads-danger-button'); remove.setAttribute('aria-label','Remover regra'); top.append(remove); card.append(top,el('p','QUANDO TODAS AS CONDIÇÕES FOREM ATENDIDAS','ads-eyebrow'));
    const conditions = el('div',undefined,'ads-rule-conditions'); for (const condition of rule.conditions || []) conditions.append(conditionEditor(condition)); card.append(conditions,button('+ E também',() => { conditions.append(conditionEditor({field:'utm_campaign',operator:'contains',value:''})); dirty(); },'ads-text-button'));
    const entries = state.connections.map(row => [row.id,row.name + (row.enabled ? '' : ' · pausada')]); if (rule.connectionId && !state.connections.some(row => row.id === rule.connectionId)) entries.push([rule.connectionId,'Conexão removida · escolha outro destino']); const destination = select(entries,rule.connectionId || entries[0]?.[0]); destination.dataset.ruleConnection = 'true'; destination.required = true; const target = el('div',undefined,'ads-rule-destination'); target.append(icon('arrow'),field('Enviar a venda para',destination)); card.append(target); return card;
  }
  function conditionEditor(condition) {
    const row = el('div',undefined,'ads-condition-row'),key = select(routeFields,condition.field || 'utm_source'),operator = select(operators,condition.operator || 'equals'); key.dataset.conditionField = 'true'; operator.dataset.conditionOperator = 'true'; key.setAttribute('aria-label','Campo da condição'); operator.setAttribute('aria-label','Comparação da condição'); let value = input('text',condition.value || '','Ex.: google'); value.maxLength = 500; value.dataset.conditionValue = 'true'; value.setAttribute('aria-label','Valor da condição'); const hints = el('small',undefined,'ads-condition-hint');
    let initialCondition = true; const sync = () => { const choosePipeline = key.value === 'pipeline_id' && state.pipelines.length; if (Boolean(choosePipeline) !== (value.tagName === 'SELECT')) { const old = value; const entries = [['','Selecione o funil'],...state.pipelines.map(item => [item.id,item.name])]; const preserved = initialCondition ? old.value : ''; if (choosePipeline && preserved && !state.pipelines.some(item => item.id === preserved)) entries.push([preserved,'Funil anterior · selecione outro se necessário']); value = choosePipeline ? select(entries,preserved) : input('text',preserved); value.dataset.conditionValue = 'true'; value.setAttribute('aria-label','Valor da condição'); old.replaceWith(value); } value.hidden = operator.value === 'exists'; value.required = operator.value !== 'exists'; value.placeholder = key.value === 'channel' ? 'whatsapp, email ou demo' : key.value.startsWith('utm_') ? 'Ex.: campanha_b2b' : 'Valor da condição'; hints.textContent = ''; hints.hidden = true; initialCondition = false; }; key.onchange = sync; operator.onchange = sync;
    const remove = action('','x',() => { row.remove(); dirty(); },'ads-icon-button'); remove.setAttribute('aria-label','Remover condição'); const controls = el('div',undefined,'ads-condition-controls'); controls.append(key,operator,value,remove); row.append(controls,hints); sync(); return row;
  }
}

async function previewDialog() {
  if (!manage()) return; await loadContext(true); const dialog = modal('Confira o destino antes de enviar.','A simulação usa dados de um lead e as regras salvas. Nenhuma conversão será enviada.','ads-preview-dialog'),form = el('form',undefined,'ads-form'); form.id = 'ads-preview-form';
  const entries = state.leads.map(row => [String(row.id),row.name + (row.email ? ' · ' + row.email : '')]); const selected = select([['','Escolha um lead'],...entries],lead ? String(lead.id) : ''); selected.required = true; selected.id = 'ads-preview-lead'; const manual = select([['','Escolher pela origem e pelas regras'],...state.connections.map(row => [row.id,row.name])]); manual.id = 'ads-preview-connection'; const result = el('div',undefined,'ads-preview-result'); result.hidden = true; result.setAttribute('role','status'); form.append(field('Lead para simular *',selected),field('Conta de destino',manual,'Um destino explícito testa somente esta conexão; a seleção automática usa o roteamento salvo.'),result); dialog.append(form); const {save,status} = formFooter(dialog,form,'Simular conversão');
  if (!entries.length) form.prepend(note('Nenhum lead está disponível para seu acesso. Cadastre ou receba um contato antes de simular.'));
  form.onsubmit = async event => { event.preventDefault(); if (!form.reportValidity()) return; busy(save,true); message(status); result.hidden = true; try { const raw = await api('/ads-conversions/preview','POST',{leadId:Number(selected.value),...(manual.value ? {connectionId:manual.value} : {})}); const value = unwrap(raw,'preview'); result.replaceChildren(); const reasons = list(value,'blockedReasons'); result.append(badge('Simulação · nenhum envio realizado','blue')); result.append(el('h3',value.connection?.name ? 'Destino: ' + value.connection.name : 'Nenhuma conexão elegível')); if (value.sale) result.append(el('p',money(value.sale.value,value.sale.currency) + (value.sale.occurredAt ? ' · ' + dateTime(value.sale.occurredAt) : ''))); if (value.rule?.name) result.append(el('p','Regra: ' + value.rule.name)); if (reasons.length) { const ul = el('ul',undefined,'ads-preview-reasons'); for (const reason of reasons) ul.append(el('li',typeof reason === 'string' ? reason : reason.message || reason.code || 'Dado obrigatório pendente.')); result.append(el('h4','O que precisa de atenção'),ul); } else if (value.matched || value.connection) result.append(el('p','O lead tem os dados necessários para esta configuração. A atribuição final será avaliada pela plataforma.')); if (value.payload) { const details = el('details',undefined,'ads-advanced'); details.append(el('summary','Dados preparados para a plataforma'),el('pre',JSON.stringify(value.payload,null,2),'ads-code')); result.append(details); } result.hidden = false; } catch (error) { message(status,error.message,true); } finally { busy(save,false); } }; dialog.showModal();
}
function deliveryDialog(delivery) {
  const dialog = modal('O caminho desta conversão.','O registro preserva o identificador e o resultado de cada tentativa.'),body = el('div',undefined,'ads-dialog-body'); body.append(statusBadge(delivery.status)); const details = el('dl',undefined,'ads-details');
  for (const [label,value] of [['Lead',delivery.leadName || 'Lead vinculado'],['Plataforma',providerName(delivery.provider)],['Conexão',delivery.connectionName || connectionName(delivery.connectionId)],['Valor de venda',money(delivery.value,delivery.currency)],['Venda registrada em',dateTime(delivery.occurredAt)],['Última atualização',dateTime(delivery.updatedAt || delivery.createdAt)],['Tentativas',delivery.attempts ?? 0],['Identificador da conversão',delivery.eventKey || delivery.id],['Resposta da plataforma',delivery.providerId || 'Sem identificador de confirmação']]) details.append(el('dt',label),el('dd',String(value))); body.append(details); if (delivery.message) body.append(note(delivery.message)); if (delivery.errorCode) body.append(el('p','Código: ' + delivery.errorCode,'ads-muted')); body.append(note('Aceitação pela API confirma o recebimento. Ela não garante crédito de atribuição ou atualização imediata no relatório de anúncios.','trend')); dialog.append(body); const footer = el('footer',undefined,'ads-dialog-footer'),controls = el('div',undefined,'ads-form-actions'); controls.append(button('Fechar',() => dialog.close(),'ads-button ads-secondary')); if (manage() && ['blocked','failed','uncertain'].includes(delivery.status)) controls.append(button('Revisar envio',() => { dialog.close(); retryDialog(delivery); },'ads-button ads-primary')); footer.append(controls); dialog.append(footer); dialog.showModal();
}
function retryDialog(delivery) {
  if (!manage()) return; const uncertain = delivery.status === 'uncertain'; const dialog = modal(uncertain ? 'Confirme o recebimento antes de repetir.' : 'Revisar esta conversão.',uncertain ? 'A conexão terminou sem confirmar o resultado. A plataforma pode já ter recebido a venda.' : 'Corrija os dados pendentes no lead ou na conexão antes de tentar novamente.'); const form = el('form',undefined,'ads-form'); form.id = 'ads-retry-form'; form.append(el('p',(delivery.leadName || 'Lead vinculado') + ' · ' + money(delivery.value,delivery.currency),'ads-confirm-name')); if (delivery.message) form.append(note(delivery.message)); let confirmation;
  if (uncertain) { confirmation = check('Conferi a plataforma e quero repetir o envio.',false,'O identificador da conversão é preservado para que o destino possa reconhecer a mesma venda.'); confirmation.control.required = true; form.append(confirmation.wrap); } else form.append(el('p','O CRM preserva a identidade desta venda e registra a nova tentativa no histórico.','ads-muted'));
  dialog.append(form); const {save,status} = formFooter(dialog,form,uncertain ? 'Confirmar nova tentativa' : 'Tentar novamente'); form.onsubmit = async event => { event.preventDefault(); if (!form.reportValidity()) return; busy(save,true); try { await api('/ads-conversions/deliveries/' + encodeURIComponent(delivery.id) + '/retry','POST',uncertain ? {confirmUncertain:true} : {}); dialog.close(); if (panel && !panel.hidden) await refresh(true); if (lead) await loadLeadPanel(lead); report('Nova tentativa registrada. Acompanhe o resultado no histórico.'); } catch (error) { message(status,error.message,true); } finally { busy(save,false); } }; dialog.showModal();
}

function clearLeadPanel() { leadEpoch++; leadController?.abort(); clearTimeout(leadTimer); lead = undefined; leadSignature = undefined; leadPanel?.remove(); leadPanel = undefined; }
function renderLeadConversionArchive(sales, deliveries, intents, open, restoreFocus) {
  const details = el('details',undefined,'ads-lead-details');
  details.open = open;
  const summary = el('summary'), heading = el('span',undefined,'ads-lead-heading');
  heading.append(icon('trend'),el('strong','Conversões de tráfego'));
  summary.append(heading,badge('Envios pausados'));
  const body = el('div',undefined,'ads-lead-body');
  body.append(el('h4','Primeiros ganhos por funil'));
  if (!sales.length) {
    body.append(el('p','Nenhum primeiro ganho registrado após a migração.','ads-muted'));
  } else {
    const entries = el('ol',undefined,'ads-steps');
    for (const sale of sales) {
      const item = el('li');
      const amount = sale.value === null ? 'Valor a informar' : sale.value.toLocaleString('pt-BR',{ minimumFractionDigits:2 });
      item.append(el('strong',sale.pipelineName),el('p',sale.stageName+' · '+dateTime(sale.occurredAt)),
        el('p',amount));
      if (typeof sale.hasAttribution === 'boolean') item.append(el('small',sale.hasAttribution?'Origem registrada antes do ganho':'Sem origem registrada'));
      entries.append(item);
    }
    body.append(entries);
  }
  if (deliveries.length) {
    const history = el('ol',undefined,'ads-steps');
    for (const delivery of deliveries) {
      const item = el('li');
      item.append(delivery.status === 'sending' ? badge('Envio interrompido','amber') : statusBadge(delivery.status),
        el('p','Ganho em '+dateTime(delivery.occurredAt)),
        el('p',delivery.attempts+(delivery.attempts==='1'?' tentativa':' tentativas')));
      if (delivery.lastAttemptAt) item.append(el('p','Última tentativa em '+dateTime(delivery.lastAttemptAt)));
      if (delivery.requiresReview) item.append(badge('Requer revisão','amber'));
      history.append(item);
    }
    body.append(el('h4','Entregas importadas'),history);
  }
    if (intents.length) {
      const queued = el('ol',undefined,'ads-steps');
      const descriptions = { 'missing-click':'Identificador de clique ausente', 'ambiguous-click':'Identificadores de clique conflitantes',
        'invalid-click':'Identificador de clique inválido', 'missing-value':'Valor da venda ausente',
        'authorization-changed':'A carteira, a venda ou a autorização mudou após o ganho' };
      const states = { recorded:['Intenção registrada','blue'], queued:['Intenção registrada','blue'],
        started:['Aguardando confirmação','blue'], accepted:['Aceita pelo receptor de validação','green'],
        blocked:['Requer revisão','amber'], uncertain:['Sem confirmação do receptor','amber'],
        paused:['Pausada após restauração','amber'], invalid:['Conteúdo indisponível','amber'] };
      for (const intent of intents) {
        const item = el('li');
        const provider = intent.provider === 'meta' ? 'Meta Ads' : intent.provider === 'google' ? 'Google Ads'
          : intent.provider === null ? 'Destino a conferir' : 'Conversão de validação';
        item.append(el('strong',provider),badge(...(states[intent.state] ?? states.invalid)),
        el('p',money(intent.value,intent.currency)+' · '+dateTime(intent.occurredAt)));
        if (intent.reason) item.append(el('p',descriptions[intent.reason]));
        queued.append(item);
      }
      body.append(el('h4','Intenções de conversão'),queued);
    }
  details.append(summary,body);
  leadPanel.append(details);
  if (restoreFocus) summary.focus({ preventScroll:true });
}
async function loadLeadPanel(currentLead,container) {
  const epoch = ++leadEpoch; await session(); if (epoch !== leadEpoch) return; if (!view()) { clearLeadPanel(); return; } if (!currentLead?.id) return;
  const same = Number(lead?.id) === Number(currentLead.id); leadController?.abort(); leadController = new AbortController(); const signal = leadController.signal; lead = currentLead;
  if (!same) { leadPanel?.remove(); leadPanel = undefined; leadSignature = undefined; }
  if (!leadPanel?.isConnected) { leadPanel = el('section',undefined,'ads-lead-panel'); leadPanel.id = 'lead-ads-conversions-panel'; leadPanel.setAttribute('aria-label','Conversões de tráfego deste lead'); const host = container?.nodeType === 1 ? container : document.getElementById('conversation'); if (!host) return; host.append(leadPanel); }
  if (!leadPanel.childElementCount) leadPanel.append(el('p','Consultando conversões de tráfego…','ads-muted'));
  try {
    const value = await api('/ads-conversions/deliveries?leadId=' + encodeURIComponent(currentLead.id),'GET',undefined,signal); if (signal.aborted || epoch !== leadEpoch || !leadPanel?.isConnected) return;
    const archiveOnly = value.archiveOnly === true;
    const rows = list(value,'deliveries'), sales = list(value,'sales'), intents = list(value,'intents');
    const signature = JSON.stringify([archiveOnly,rows,sales,intents,currentLead.outcome,currentLead.value]);
    if (leadSignature === signature) return;
    const wasOpen = leadPanel.querySelector('details')?.open ?? false;
    const focused = same && leadPanel.contains(document.activeElement);
    if (focused && !archiveOnly) return;
    leadSignature = signature;
    leadPanel.dataset.archiveOnly = String(archiveOnly);
    leadPanel.replaceChildren();
    if (archiveOnly) { renderLeadConversionArchive(sales,rows,intents,wasOpen,focused); return; }
    const details = el('details',undefined,'ads-lead-details'); details.open = wasOpen || rows.some(row => ['blocked','failed','uncertain'].includes(row.status)); const summary = el('summary'),heading = el('span',undefined,'ads-lead-heading'); heading.append(icon('trend'),el('strong','Conversões de tráfego')); summary.append(heading); if (rows.length) summary.append(statusBadge(rows[0].status)); else summary.append(badge(currentLead.outcome === 'won' ? 'Venda ganha' : 'Aguardando venda','neutral')); details.append(summary);
    const body = el('div',undefined,'ads-lead-body'); if (currentLead.outcome === 'won' && (currentLead.value === null || currentLead.value === undefined || currentLead.value === '')) body.append(note('Informe o valor da venda no lead para preparar a conversão.'));
    const deliveries = el('div',undefined,'ads-lead-deliveries'); renderDeliveryRows(deliveries,rows,{compact:true}); body.append(deliveries); if (manage()) body.append(button('Abrir tráfego e conversões',() => openAdsConversionsCenter(),'ads-text-button')); details.append(body); leadPanel.append(details);
  } catch (error) {
    if (error.name !== 'AbortError' && epoch === leadEpoch && leadPanel?.isConnected) {
      leadSignature = undefined;
      leadPanel.replaceChildren(note(error.message));
    }
  }
}
export function showLeadConversions(current, container) {
  clearTimeout(leadTimer);
  leadTimer = setTimeout(() => void loadLeadPanel(current,container).catch(() => {}),200);
}
document.addEventListener('crm:lead-closed',clearLeadPanel);
document.addEventListener('crm:workspace-open',event => { if (panel && event.detail?.id !== panel.id) closeAdsConversionsCenter(); });
document.addEventListener('crm:data-updated',() => { clearTimeout(dataTimer); dataTimer = setTimeout(() => { if (document.hidden) return; if (panel && !panel.hidden && !state.rulesDirty && !dialogs.size) void refresh(true); if (lead) void loadLeadPanel(lead).catch(() => {}); },600); });
document.addEventListener('crm:permissions-changed',event => {
  user = event.detail?.user || user; contextLoaded = false; state.epoch++;
  for (const dialog of dialogs) dialog.close();
  clearArchive();
  if (!view()) { closeAdsConversionsCenter(); clearLeadPanel(); }
  else {
    if (panel && !panel.hidden) void refresh(true);
    const current = lead, container = leadPanel?.parentElement;
    if (leadPanel?.dataset.archiveOnly === 'true') clearLeadPanel();
    if (current) void loadLeadPanel(current,container).catch(() => {});
  }
});
window.openAdsConversionsCenter = openAdsConversionsCenter;
window.closeAdsConversionsCenter = closeAdsConversionsCenter;
