import { icon } from './icons.js';
import { csvCell } from './csv.js';
import { setPipelineCatalog,getPipelineCatalog,getDefaultPipelineId } from './pipelines.js';
import { stageDistribution,sourceDistribution } from './dashboard-distributions.js';

const $ = id => document.getElementById(id);
const el = (tag, text, cls) => { const node = document.createElement(tag); if (text !== undefined) node.textContent = text; if (cls) node.className = cls; return node; };
const button = (label, action, cls = '') => { const node = el('button', label, cls); node.type = 'button'; node.onclick = action; return node; };
const integer = new Intl.NumberFormat('pt-BR');
const decimal = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
const zone = 'America/Sao_Paulo';
const paths = {
 calendar: 'M4 5h16v16H4z M8 3v4 M16 3v4 M4 10h16 M8 14h.01 M12 14h.01 M16 14h.01',
 refresh: 'M20 7v5h-5 M4 17v-5h5 M6 7a7 7 0 0 1 12-2l2 3 M18 17a7 7 0 0 1-12 2l-2-3',
 download: 'M12 3v12 m-5-5 5 5 5-5 M4 16v5h16v-5',
 clock: 'M12 7v6l4 2 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
 funnel: 'M3 4h18l-7 8v7l-4 2V12L3 4Z',
 info: 'M12 10v7 M12 7h.01 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
 chart: 'M4 3v18h17 M8 16v-5 M13 16V6 M18 16v-8',
 close: 'm6 6 12 12 M6 18 18 6',
 arrow: 'M5 12h14 m-5-5 5 5-5 5'
};
const pictogram = (name, cls = '') => { const wrap = el('span', undefined, cls); const svg = icon(paths[name] ? 'messages' : name); if (paths[name]) svg.querySelector('path').setAttribute('d', paths[name]); wrap.append(svg); return wrap; };
const numeric = value => typeof value === 'number' && Number.isFinite(value);
const count = value => numeric(value) ? integer.format(value) : '—';
const rate = value => numeric(value) ? `${decimal.format(value)}%` : 'Sem dados';
function duration(value) { if (!numeric(value)) return 'Sem dados'; if (value < 60) return `${Math.round(value)} s`; if (value < 3600) return `${decimal.format(value / 60)} min`; if (value < 86400) return `${decimal.format(value / 3600)} h`; return `${decimal.format(value / 86400)} dias`; }
function localDate(date = new Date()) { return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date); }
function shiftDate(date, days) { const value = new Date(date + 'T12:00:00Z'); value.setUTCDate(value.getUTCDate() + days); return value.toISOString().slice(0, 10); }
function dateLabel(value, year = false) { const date = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? new Date(value + 'T12:00:00Z') : new Date(value); return Number.isNaN(date.valueOf()) ? 'Data indisponível' : date.toLocaleDateString('pt-BR', { timeZone: zone, day: '2-digit', month: '2-digit', ...(year && { year: 'numeric' }) }); }
async function api(path, signal) {
 const response = await fetch('/api' + path, { credentials: 'same-origin', signal });
 const result = await response.json().catch(() => null);
 if (!response.ok) throw new Error(result?.error || 'Não foi possível carregar os indicadores.');
 return result;
}
let root, filterForm, content, feedback, qualityBox, updated, refreshButton, exportButton, pdfButton;
let data, channels = [], team = [], requestNumber = 0, controller, refreshTimer;
let appliedFilters, pdfController, csvController, pdfBusy = false, csvBusy = false, dataReady = false;
let filters = { from: shiftDate(localDate(), -29), to: localDate(), channelId: '', userId: '', attribution: 'first', pipelineId:'' };
let preset = '30', leadSearch = '', leadPage = 0, leadSort = 'created', sourceSort = 'leads';
const pageSize = 10;
function init() {
 if (root) return;
 root = $('dashboard-workspace') || el('section'); root.id = 'dashboard-workspace'; root.classList.add('dash-workspace'); root.hidden = true; root.setAttribute('aria-labelledby', 'dash-title');
 if (!root.parentElement) document.querySelector('.workspace').append(root);
 const heading = el('header', undefined, 'dash-page-header'), copy = el('div');
 const title = el('h1', 'Dashboard comercial'); title.id = 'dash-title';
 copy.append(title);
 const actions = el('div', undefined, 'dash-header-actions');
 const definitions = button('Como calculamos', definitionsDialog, 'dash-quiet'); definitions.prepend(pictogram('info'));
 refreshButton = button('Atualizar', () => load(true), 'dash-secondary'); refreshButton.prepend(pictogram('refresh'));
 exportButton = button('Exportar CSV', exportCsv, 'dash-secondary'); exportButton.prepend(pictogram('download')); exportButton.disabled = true; exportButton.dataset.permission = 'dashboard.export';
 pdfButton = button('Exportar PDF', exportPdf, 'dash-primary'); pdfButton.prepend(pictogram('download')); pdfButton.disabled = true; pdfButton.dataset.permission = 'dashboard.export';
 const exports = el('details', undefined, 'dash-disclosure'); exports.id = 'dash-export'; exports.dataset.permission = 'dashboard.export';
 const formats = el('div', undefined, 'dash-formats'); formats.append(exportButton, pdfButton);
 exports.append(el('summary','Exportar'), formats);
 exports.addEventListener('keydown', event => {
  if (event.key === 'Escape' && exports.open) { exports.open = false; exports.querySelector('summary').focus(); }
 });
 exports.addEventListener('focusout', event => { if (!exports.contains(event.relatedTarget)) exports.open = false; });
 actions.append(refreshButton, exports); heading.append(copy, actions); root.append(heading);
 buildFilters();
 const meta = el('div', undefined, 'dash-update-row'); updated = el('span', 'Aguardando os dados do workspace.', 'dash-updated'); qualityBox = el('span', '', 'dash-quality'); qualityBox.hidden = true; meta.append(updated, qualityBox); root.append(meta);
 feedback = el('p', undefined, 'dash-feedback'); feedback.hidden = true; feedback.setAttribute('role', 'status'); root.append(feedback);
 content = el('div', undefined, 'dash-content'); root.append(content, definitions);
 root.addEventListener('click', event => { const target = event.target.closest('[data-metric-help]'); if (target) definitionsDialog(target.dataset.metricHelp); });
 document.addEventListener('crm:data-updated', () => { if (!root.hidden) load(); });
}
function selectField(label, id, options) {
 const wrap = el('label', undefined, 'dash-field'); wrap.append(el('span', label)); const select = el('select'); select.id = id;
 for (const [value, title] of options) { const option = el('option', title); option.value = value; select.append(option); } wrap.append(select); return wrap;
}
function buildFilters() {
 filterForm = el('form', undefined, 'dash-filters'); filterForm.setAttribute('aria-label', 'Filtrar indicadores');
 const period = el('div', undefined, 'dash-period'); period.append(pictogram('calendar', 'dash-filter-icon'));
 const tabs = el('div', undefined, 'dash-period-tabs'); tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', 'Período dos indicadores');
 for (const [value, label] of [['7', '7 dias'], ['30', '30 dias'], ['90', '90 dias'], ['custom', 'Personalizado']]) { const tab = button(label, () => setPreset(value)); tab.dataset.period = value; tab.setAttribute('aria-pressed', String(value === preset)); tabs.append(tab); }
 period.append(tabs); filterForm.append(period);
 const dates = el('div', undefined, 'dash-date-fields');
 for (const [id, label, key] of [['dash-from', 'De', 'from'], ['dash-to', 'Até', 'to']]) { const wrap = el('label', undefined, 'dash-field dash-date'); wrap.append(el('span', label)); const input = el('input'); input.type = 'date'; input.id = id; input.required = true; input.value = filters[key]; input.onchange = () => { preset = 'custom'; syncPreset(); }; wrap.append(input); dates.append(wrap); }
 dates.hidden = preset !== 'custom';
 const advanced = el('details', undefined, 'dash-disclosure'); advanced.id = 'dash-advanced';
 const fields = el('div', undefined, 'dash-filter-fields');
 fields.append(dates, selectField('Funil comercial','dash-pipeline',[]), selectField('Número de WhatsApp', 'dash-channel', [['', 'Todos os números']]), selectField('Atendente', 'dash-user', [['', 'Toda a equipe']]));
 const apply = button('Aplicar', undefined, 'dash-filter-apply'); apply.type = 'submit'; fields.append(apply);
 advanced.append(el('summary','Filtros'), fields); filterForm.append(advanced);
 filterForm.onsubmit = event => {
  event.preventDefault();
  const from = $('dash-from').value, to = $('dash-to').value;
  if (!from || !to || from > to) {
   showError('Escolha um período válido: a data inicial precisa vir antes da final.');
   $('dash-from').focus();
   return;
  }
  filters = {...filters, from, to, channelId:$('dash-channel').value, userId:$('dash-user').value, pipelineId:$('dash-pipeline').value};
  leadPage = 0; void load(true);
 };
 root.append(filterForm);
}
function syncPreset() {
 root.querySelectorAll('[data-period]').forEach(tab => tab.setAttribute('aria-pressed', String(tab.dataset.period === preset)));
 root.querySelector('.dash-date-fields').hidden = preset !== 'custom';
 if (preset === 'custom') $('dash-advanced').open = true;
}
function setPreset(value) { preset = value; syncPreset(); if (value === 'custom') { $('dash-from').focus(); return; } const to = localDate(); $('dash-to').value = to; $('dash-from').value = shiftDate(to, -Number(value) + 1); filters = { ...filters, from: $('dash-from').value, to, channelId: $('dash-channel').value, userId: $('dash-user').value,pipelineId:$('dash-pipeline').value }; leadPage = 0; load(true); }
function syncOptions() {
 const channel = $('dash-channel'), user = $('dash-user'),pipeline=$('dash-pipeline');
 const pending = data ? {channelId:channel.value, userId:user.value, pipelineId:pipeline.value} : undefined;
 const catalog=getPipelineCatalog();
 const pipelines=[...(catalog.length?catalog:[{id:'default',name:'Funil principal'}]),{id:'all',name:'Todos os funis'}];
 pipeline.replaceChildren();
 for(const item of pipelines){const option=el('option',item.name);option.value=item.id;pipeline.append(option);}
 pipeline.value=pipelines.some(item=>item.id===filters.pipelineId)?filters.pipelineId:getDefaultPipelineId();
 if(!pipeline.value)pipeline.selectedIndex=0;
 filters.pipelineId=pipeline.value;
 user.closest('label')?.setAttribute('data-permission','dashboard.view_team');
 channel.replaceChildren(); user.replaceChildren();
 for (const [value, label] of [['', 'Todos os números'], ...channels.map(item => [item.id, [item.name, item.number || item.phone].filter(Boolean).join(' · ')])]) { const option = el('option', label); option.value = value; channel.append(option); }
 for (const [value, label] of [['', 'Toda a equipe'], ...team.map(item => [item.id, item.name || item.email || 'Atendente'])]) { const option = el('option', label); option.value = value; user.append(option); }
 channel.value = filters.channelId; user.value = filters.userId;
 if (!channel.value && filters.channelId) filters.channelId = '';
 if (!user.value && filters.userId) filters.userId = '';
 if (pending) {
  for (const [select,value] of [[channel,pending.channelId],[user,pending.userId],[pipeline,pending.pipelineId]]) {
   if ([...select.options].some(option => option.value === value)) select.value = value;
  }
 }
}
function showError(message) { feedback.hidden = !message; feedback.textContent = message || ''; feedback.classList.toggle('is-error', Boolean(message)); }
function normalize(raw, selected) { return { ...raw, summary: raw?.summary || {}, series: raw?.series || [], funnel: raw?.funnel || [], attendants: raw?.attendants || [], sources: raw?.sources || [], leads: raw?.leads || [], quality: raw?.quality || {}, range: raw?.range || selected }; }
async function load(forceOptions = false) {
 init(); const epoch = ++requestNumber; controller?.abort(); controller = new AbortController(); const signal = controller.signal;
 root.setAttribute('aria-busy', 'true'); dataReady=false; refreshButton.disabled = true; exportButton.disabled = true; pdfButton.disabled = true; showError();
 if (!data) renderLoading();
 try {
  if (forceOptions || !channels.length) {
   const results = await Promise.allSettled([api('/channels?includeArchived=1', signal), (window.crmAccess?.can('team.view')?api('/team', signal):Promise.resolve({members:[]})),api('/pipelines',signal)]);
   if (epoch !== requestNumber) return;
   if (results[0].status === 'fulfilled') channels = Array.isArray(results[0].value) ? results[0].value : results[0].value.channels || [];
   if (results[1].status === 'fulfilled') team = Array.isArray(results[1].value) ? results[1].value : results[1].value.members || results[1].value.users || results[1].value.team || [];
   if(results[2]?.status==='fulfilled')setPipelineCatalog(results[2].value);
   syncOptions();
  }
  const selected = {...filters};
  const query = new URLSearchParams({ ...selected, timezone: zone });
  const raw = await api('/dashboard?' + query, signal); if (epoch !== requestNumber) return;
  data = normalize(raw, selected); appliedFilters = selected; dataReady=true; render(); exportButton.disabled = csvBusy; pdfButton.disabled = pdfBusy;
  const appliedLabel = (id, value) => [...$(id).options].find(option => option.value === String(value))?.textContent;
  const scope = [dateLabel(selected.from) + ' a ' + dateLabel(selected.to), appliedLabel('dash-pipeline', selected.pipelineId),
    selected.channelId && appliedLabel('dash-channel', selected.channelId),
    window.crmAccess?.can('dashboard.view_team') ? selected.userId && appliedLabel('dash-user', selected.userId) : 'Meu atendimento'];
  const filterCount = [selected.channelId, selected.userId, selected.pipelineId !== getDefaultPipelineId()].filter(Boolean).length;
  $('dash-advanced').querySelector('summary').textContent = filterCount ? `Filtros (${filterCount})` : 'Filtros';
  updated.textContent = scope.filter(Boolean).join(' · ');
  updated.title = 'Atualizado às ' + new Date().toLocaleTimeString('pt-BR', { timeZone: zone, hour: '2-digit', minute: '2-digit' }) + ' · Horário de Brasília';
  const estimate = Number(data.quality.legacyEstimated || 0); qualityBox.hidden = !estimate; qualityBox.textContent = `${integer.format(estimate)} ${estimate === 1 ? 'lead com data estimada' : 'leads com data estimada'}`; qualityBox.title = 'Para registros antigos, a data foi reconstruída a partir da primeira mensagem disponível.';
 } catch (error) {
  if (error.name === 'AbortError' || epoch !== requestNumber) return;
  showError(data ? 'Exibindo o último resultado carregado. ' + error.message : error.message);
  if (!data) renderFailure();
 }
 finally { if (epoch === requestNumber) { root.removeAttribute('aria-busy'); refreshButton.disabled = false; } }
}
function renderLoading() { content.replaceChildren(); const skeleton = el('div', undefined, 'dash-skeleton'); for (let i = 0; i < 6; i++) skeleton.append(el('div')); content.append(skeleton); }
function renderFailure() { content.replaceChildren(); const box = el('div', undefined, 'dash-empty'); box.append(pictogram('chart'), el('h2', 'Os dados ainda não chegaram'), el('p', 'Atualize o painel para tentar novamente.'), button('Tentar novamente', () => load(true), 'dash-secondary')); content.append(box); }
const definitions = [
 ['leads', 'Leads recebidos', 'Contatos criados no período selecionado. O mesmo contato permanece reunido no funil, mesmo quando conversa com mais de um número de WhatsApp. Registros antigos podem ter data estimada pela primeira mensagem disponível.'],
 ['response', 'Primeira resposta e resposta humana média', 'Tempo corrido entre uma mensagem recebida e a primeira resposta humana seguinte. Respostas de IA, automações ou mensagens sem autoria humana identificada não entram nessa média. O número de amostras acompanha cada indicador.'],
 ['funnel', 'Conversão, avanço e perda', 'O estoque atual de cada etapa é diferente dos movimentos registrados no período. Avanço acompanha a saída observada para uma etapa seguinte. Perda conta apenas perdas explicitamente registradas; leads que ainda aguardam continuam pendentes.'],
 ['team', 'Desempenho da equipe', 'Mensagens e tempos de resposta são atribuídos ao usuário que enviou a resposta humana. Conversões usam o autor ou responsável registrado no evento. A comparação mostra as amostras disponíveis, sem pontuação artificial.'],
 ['handling', 'Tempo em atendimento', 'Soma das sessões de atendimento registradas dentro do período, incluindo pausas e sessões que ainda estão abertas. Esse tempo não representa duração de chamadas nem tempo efetivamente falando.'],
 ['traffic', 'Origem e UTMs', 'Primeiro contato mostra a aquisição inicial; último contato mostra a origem mais recente registrada. Sem atribuição significa que nenhuma origem foi informada. Gastos, impressões, cliques e ROAS não podem ser calculados apenas com UTMs.'],
 ['period', 'Período e qualidade dos dados', 'As datas inicial e final são inclusivas no horário de Brasília. As métricas dependem dos eventos registrados: resultados antigos sem histórico de etapa ou autoria não são reconstruídos como conversões ou atividade de atendentes.']
];
function metric(label, value, caption, symbol, tone, help) {
 const card = el('article', undefined, 'dash-kpi'); card.dataset.tone = tone; card.dataset.empty = String(value === 'Sem dados' || value === '—');
 const top = el('div', undefined, 'dash-kpi-top'); const name = el('span', label); const info = button('', undefined, 'dash-info-button'); info.setAttribute('aria-label', 'Como calculamos: ' + label); info.dataset.metricHelp = help; info.append(pictogram('info')); top.append(name, info);
 card.append(top, el('strong', value, numeric(value) ? '' : 'dash-kpi-value'), el('small', caption), pictogram(symbol, 'dash-kpi-icon')); return card;
}
function render() {
 const previousService = content.querySelector('.dash-service');
 const service = el('details', undefined, 'dash-disclosure dash-service');
 service.open = Boolean(previousService?.open);
 const restoreServiceFocus = previousService?.querySelector('summary') === document.activeElement;
 service.append(el('summary', 'Indicadores de atendimento'));
 content.replaceChildren(); const summary = data.summary;
 const row = el('div', undefined, 'dash-kpis');
 row.append(metric('Leads recebidos', count(summary.leadsReceived), 'Novos contatos no período', 'users', 'blue', 'leads'));
 row.append(metric('Conversões', count(summary.won), 'Ganhos registrados no período', 'trend', 'green', 'funnel'));
 row.append(metric('Conversão da entrada', rate(summary.conversionRate), numeric(summary.cohortWon) ? `${count(summary.cohortWon)} ganhos entre os novos leads` : 'Coorte de leads recebidos no período', 'funnel', 'violet', 'funnel'));
 const serviceMetrics = el('div', undefined, 'dash-kpis');
 serviceMetrics.append(metric('Primeira resposta média', duration(summary.firstResponseSeconds), `${count(summary.firstResponseSamples ?? summary.receivedResponseLeads ?? summary.responseSamples)} leads com resposta humana`, 'clock', 'blue', 'response'));
 serviceMetrics.append(metric('Resposta humana média', duration(summary.averageResponseSeconds), `${count(summary.responseSamples)} respostas humanas observadas`, 'messages', 'amber', 'response'));
 const handlingCaption=numeric(summary.handlingSamples)?`${count(summary.handlingSamples)} sessões registradas`:'Duração registrada, inclui pausas';
 serviceMetrics.append(metric('Tempo em atendimento', duration(summary.handleSeconds), handlingCaption, 'users', 'teal', 'handling'));
 service.append(serviceMetrics); content.append(row, service);
 if (restoreServiceFocus) service.querySelector('summary').focus({preventScroll:true});
 if(numeric(summary.firstResponseMedianSeconds)||numeric(summary.firstResponseP90Seconds)){
  const insight=el('div',undefined,'dash-response-insight');insight.append(pictogram('clock'));
  if(numeric(summary.firstResponseMedianSeconds))insight.append(el('span','Mediana da primeira resposta: '),el('strong',duration(summary.firstResponseMedianSeconds)));
  if(numeric(summary.firstResponseP90Seconds))insight.append(el('span','90% das primeiras respostas em até '),el('strong',duration(summary.firstResponseP90Seconds)));
  insight.append(el('small','Apenas respostas humanas identificadas.'));service.append(insight);
 }
 const charts = el('div', undefined, 'dash-top-charts'); charts.append(seriesCard());
 const distributions=el('div',undefined,'dash-distribution-grid'),acquisition = sourceCard(); acquisition.dataset.permission = 'tracking.view'; distributions.append(stageDistributionCard(),acquisition);
 content.append(charts,distributions,funnelCard(),attendantsCard(),sourcesTable(),leadsCard(),qualityNotes());
}
function cardHeader(title, description, symbol) { const header = el('div', undefined, 'dash-card-header'); const copy = el('div'); copy.append(el('h2', title), el('p', description)); header.append(copy); if (symbol) header.append(pictogram(symbol, 'dash-card-symbol')); return header; }
function empty(description, symbol = 'chart') { const box = el('div', undefined, 'dash-chart-empty'); box.append(pictogram(symbol), el('strong', 'Sem dados para este recorte'), el('p', description)); return box; }
function svg(tag, attributes = {}) { const node = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value)); return node; }
function seriesCard() {
 const card = el('article', undefined, 'dash-card dash-series-card'); card.append(cardHeader('O ritmo das novas conexões', 'Leads recebidos e ganhos registrados, dia a dia.', 'chart'));
 const legend = el('div', undefined, 'dash-chart-legend'); for (const [label, cls] of [['Leads recebidos', 'blue'], ['Ganhos no dia', 'green']]) { const key = el('span', label); key.prepend(el('i', undefined, cls)); legend.append(key); } card.append(legend);
 const rows = data.series; if (!rows.length || !rows.some(item => Number(item.leads) || Number(item.won))) { card.append(empty('Novas entradas aparecerão aqui quando houver contatos no período.')); return card; }
 const wrap = el('div', undefined, 'dash-series-wrap'); const chart = svg('svg', { viewBox: '0 0 900 265', role: 'img', 'aria-label': 'Evolução diária dos leads recebidos e ganhos no período.' });
 const left = 42, top = 16, width = 838, height = 203, bottom = top + height;
 const maximum = Math.max(1, ...rows.map(item => Math.max(Number(item.leads) || 0, Number(item.won) || 0))); const max = Math.max(1, Math.ceil(maximum / 4) * 4);
 for (let tick = 0; tick <= 4; tick++) { const value = max / 4 * tick, y = bottom - height * tick / 4; chart.append(svg('line', { x1: left, x2: left + width, y1: y, y2: y, class: 'dash-gridline' })); const text = svg('text', { x: left - 10, y: y + 4, 'text-anchor': 'end', class: 'dash-axis-label' }); text.textContent = integer.format(value); chart.append(text); }
 const step = width / rows.length, barWidth = Math.max(2, Math.min(27, step * .58)); const labelEvery = Math.max(1, Math.ceil(rows.length / 7)); const points = [];
 const tooltip = el('div', undefined, 'dash-chart-tooltip'); tooltip.hidden = true;
 rows.forEach((item, index) => {
  const center = left + step * (index + .5), leads = Number(item.leads) || 0, won = Number(item.won) || 0;
  const rect = svg('rect', { x: center - barWidth / 2, y: bottom - leads / max * height, width: barWidth, height: Math.max(1, leads / max * height), rx: Math.min(4, barWidth / 3), class: 'dash-series-bar', tabindex: '0', 'aria-label': `${dateLabel(item.date, true)}: ${leads} leads recebidos; ${won} ganhos.` });
  const title = svg('title'); title.textContent = `${dateLabel(item.date, true)} · ${count(leads)} leads · ${count(won)} ganhos`; rect.append(title);
  const show = () => { tooltip.hidden = false; tooltip.replaceChildren(el('strong', dateLabel(item.date, true)), el('span', `${count(leads)} leads recebidos`), el('span', `${count(won)} ganhos no dia`)); tooltip.style.left = `${Math.min(77, Math.max(23, center / 900 * 100))}%`; };
  rect.addEventListener('mouseenter', show); rect.addEventListener('focus', show); rect.addEventListener('mouseleave', () => tooltip.hidden = true); rect.addEventListener('blur', () => tooltip.hidden = true); chart.append(rect);
  points.push([center, bottom - won / max * height]);
  if (index % labelEvery === 0 || index === rows.length - 1) { const text = svg('text', { x: center, y: bottom + 26, 'text-anchor': 'middle', class: 'dash-axis-label' }); text.textContent = dateLabel(item.date); chart.append(text); }
 });
 chart.append(svg('path', { d: points.map(([x,y], index) => `${index ? 'L' : 'M'}${x} ${y}`).join(' '), class: 'dash-win-line' }));
 points.forEach(([cx,cy]) => chart.append(svg('circle', { cx, cy, r: rows.length > 40 ? 2 : 3, class: 'dash-win-dot' })));
 wrap.append(chart, tooltip); card.append(wrap,el('p','Deslize o gráfico para explorar o período.','dash-chart-swipe')); return card;
}
function donut(model, label, description) {
 const layout = el('div',undefined,'dash-donut-layout');
 if (!model.total) { layout.append(empty(description)); return layout; }
 const figure = el('figure',undefined,'dash-donut-figure'), chart = svg('svg',{viewBox:'0 0 220 220',role:'img','aria-label':label});
 const title = svg('title'); title.textContent = label; const details = svg('desc'); details.textContent = model.items.map(item=>`${item.label}: ${count(item.value)} leads, ${rate(item.percentage)}`).join('. '); chart.append(title,details);
 chart.append(svg('circle',{cx:110,cy:110,r:82,fill:'none',stroke:'#e8eef8','stroke-width':23}));
 let offset = 0;
 for (const item of model.items) {
  const segment = svg('circle',{cx:110,cy:110,r:82,fill:'none',stroke:item.color,'stroke-width':23,pathLength:100,'stroke-dasharray':`${item.percentage} ${100-item.percentage}`,'stroke-dashoffset':-offset,transform:'rotate(-90 110 110)'});
  const hint = svg('title'); hint.textContent = `${item.label} · ${count(item.value)} leads · ${rate(item.percentage)}`; segment.append(hint); chart.append(segment); offset += item.percentage;
 }
 const total = svg('text',{x:110,y:108,'text-anchor':'middle',class:'dash-donut-total'}); total.textContent = count(model.total); const subtitle = svg('text',{x:110,y:131,'text-anchor':'middle',class:'dash-donut-caption'}); subtitle.textContent='leads'; chart.append(total,subtitle); figure.append(chart); layout.append(figure);
 const legend = el('ul',undefined,'dash-donut-legend'); legend.setAttribute('aria-label','Valores e percentuais do gráfico');
 for (const item of model.items) { const row=el('li'),swatch=el('span',undefined,'dash-donut-swatch');swatch.style.backgroundColor=item.color;swatch.setAttribute('aria-hidden','true'); const name=el('span',item.label,'dash-donut-label'),value=el('span',undefined,'dash-donut-value');name.title=item.label; value.append(el('strong',rate(item.percentage)),el('small',`${count(item.value)} leads`));row.append(swatch,name,value);legend.append(row); }
 layout.append(legend); return layout;
}
function stageDistributionCard() {
 const model=stageDistribution(data),card=el('article',undefined,'dash-card dash-stage-distribution-card');
 card.append(cardHeader('Como o funil está distribuído','Participação de cada etapa no estoque atual de leads.', 'funnel'),donut(model,'Distribuição percentual do estoque atual por etapa.','As etapas terão participação quando houver leads neste funil.'));
 const note=el('p','Base: todos os leads atualmente no funil com os filtros e acessos selecionados. Inclui contatos anteriores ao período; não é taxa de conversão.','dash-panel-note'); card.append(note);return card;
}
function sourceCard() {
 const model=sourceDistribution(data),card=el('article',undefined,'dash-card dash-acquisition-card dash-source-distribution-card');
 const attribution=appliedFilters.attribution==='last'?'último contato':'primeiro contato';
 card.append(cardHeader('De onde vêm as oportunidades',`Participação das origens dos leads recebidos no período · ${attribution}.`,'trend'),donut(model,'Distribuição percentual dos novos leads por origem de tráfego.','As UTMs registradas no contato ou webhook alimentarão esta visão.'));
 const unattributed=(data.sources||[]).filter(row=>!row.source||row.source==='Sem atribuição').reduce((sum,row)=>sum+(Number(row.leads)||0),0);
 const note=el('p',undefined,'dash-acquisition-note');note.append(pictogram('plug'),el('span',`Base: ${count(model.total)} leads recebidos no período. ${count(model.total-unattributed)} com origem registrada. UTMs identificam origem; não representam investimento de mídia.`));card.append(note);return card;
}
function funnelCard() {
 const card = el('article', undefined, 'dash-card dash-funnel-card'); card.append(cardHeader('Cada etapa, com o contexto certo', 'Estoque atual do funil e movimentos observados no período.', 'funnel'));
 if (!data.funnel.length) { card.append(empty('As etapas do pipeline serão exibidas aqui.')); return card; }
 const totals = el('div', undefined, 'dash-funnel-totals'); const items = [['Em aberto', data.summary.open ?? data.funnel.reduce((sum,row) => sum + (Number(row.pending) || 0), 0), 'open'], ['Ganhos no período', data.summary.won, 'won'], ['Perdas registradas', data.summary.lost, 'lost']];
 for (const [label, value, cls] of items) { const item = el('span', undefined, cls); item.append(el('i'), el('span', label), el('strong', count(value))); totals.append(item); } card.append(totals);
 const columns = el('div', undefined, 'dash-funnel-columns'); const maxCurrent = Math.max(1, ...data.funnel.map(row => Number(row.current) || 0));
 for (const [index, row] of data.funnel.entries()) { const item = el('section', undefined, 'dash-funnel-step'); const name = el('div', undefined, 'dash-funnel-name'); name.append(el('span', String(index + 1).padStart(2,'0')), el('h3', row.name || row.id)); item.append(name);
  const stock = el('div', undefined, 'dash-funnel-stock'); stock.append(el('strong', count(row.current)), el('span', 'leads nesta etapa')); const track = el('div', undefined, 'dash-funnel-track'), bar = el('span'); bar.style.width = `${Math.max(2, (Number(row.current) || 0) / maxCurrent * 100)}%`; track.append(bar); item.append(stock, track);
  const metrics = el('dl'); for (const [label, value] of [['Entraram no período', count(row.entered)], ['Avançaram', count(row.progressed)], ['Avanço observado', rate(row.conversionRate)], ['Perdidos nesta etapa', count(row.lost)], ['Perda registrada', rate(row.dropoffRate)], ['Ainda pendentes', count(row.pending)]]) { metrics.append(el('dt', label), el('dd', value)); } item.append(metrics); columns.append(item); }
 card.append(columns); const note = el('p', undefined, 'dash-panel-note'); note.append(pictogram('info'), el('span', 'Pendente não significa perdido. As taxas usam somente movimentos e perdas registrados; o estoque atual pode incluir leads anteriores ao período.')); card.append(note); return card;
}
function tableCard(title, description, cls) { const card = el('article', undefined, 'dash-card ' + cls); card.append(cardHeader(title, description)); return card; }
function table(headers, rows, emptyText) { const wrap = el('div', undefined, 'dash-table-wrap'); const node = el('table', undefined, 'dash-table'); const head = el('thead'), line = el('tr'); headers.forEach(label => { const cell = el('th', label); cell.scope = 'col'; line.append(cell); }); head.append(line); node.append(head); const body = el('tbody'); if (!rows.length) { const row = el('tr'), cell = el('td', emptyText, 'dash-empty-cell'); cell.colSpan = headers.length; row.append(cell); body.append(row); } else rows.forEach(cells => { const row = el('tr'); cells.forEach(content => { const cell = el('td'); if (content instanceof Node) cell.append(content); else cell.textContent = content; row.append(cell); }); body.append(row); }); node.append(body); wrap.append(node); return wrap; }
function person(name, subtitle, cls = '') { const box = el('div', undefined, 'dash-person ' + cls); const initials = el('span', String(name || '?').trim().split(/\s+/).slice(0,2).map(part => part[0]).join('').toUpperCase(), 'dash-person-avatar'); const text = el('span'); text.append(el('strong', name || 'Sem identificação')); if (subtitle) text.append(el('small', subtitle)); box.append(initials, text); return box; }
function attendantsCard() {
 const card = tableCard(data.accessScope==='personal'?'Seu atendimento em números':'Uma equipe, muitas formas de fazer a diferença', data.accessScope==='personal'?'Indicadores dos atendimentos atribuídos à sua identidade.':'Compare resultados e tempos com as amostras humanas registradas.', 'dash-attendants-card');
 const rows = [...data.attendants].sort((a,b) => (Number(b.won)||0) - (Number(a.won)||0) || (Number(b.humanMessages)||0) - (Number(a.humanMessages)||0));
 const cells = rows.map(row => [person(row.name || row.email || 'Atendente', row.roleLabel || 'Atendimento humano'), count(row.conversations), count(row.humanMessages), duration(row.firstResponseSeconds), duration(row.averageResponseSeconds), duration(row.handleSeconds), count(row.won), rate(row.conversionRate), count(row.samples ?? row.responseSamples)]);
 card.append(table(['Atendente', 'Conversas', 'Mensagens', '1ª resposta', 'Resposta média', 'Em atendimento', 'Ganhos', 'Conversão', 'Amostras'], cells, 'As respostas humanas identificadas aparecerão aqui. Mensagens anteriores sem autoria não são atribuídas automaticamente.'));
 const note = el('p', undefined, 'dash-panel-note'); note.append(pictogram('shield'), el('span', 'Os tempos são corridos e podem incluir pausas. Volume, rapidez e conversão têm contextos diferentes; não calculamos uma pontuação artificial de desempenho.')); card.append(note); return card;
}
function sourcesTable() {
 const card = tableCard('Origem, campanha e resultado', 'Atribuição registrada nos campos do lead, com UTMs preservadas.', 'dash-traffic-card');card.dataset.permission='tracking.view';
 const controls = el('div', undefined, 'dash-attribution-control'); const tabs = el('div', undefined, 'dash-small-tabs'); tabs.setAttribute('role','group'); tabs.setAttribute('aria-label','Modelo de atribuição');
 for (const [value,label] of [['first','Primeiro contato'],['last','Último contato']]) {
  const tab = button(label, () => {
   if (filters.attribution === value && dataReady) return;
   filters.attribution = value;
   load();
  });
  tab.setAttribute('aria-pressed',String(appliedFilters.attribution === value));
  tabs.append(tab);
 }
 controls.append(tabs, el('span', 'Gastos e ROAS: não disponíveis sem dados de investimento', 'dash-muted')); card.append(controls);
 const rows = [...data.sources].sort((a,b) => sourceSort === 'won' ? (Number(b.won)||0)-(Number(a.won)||0) : (Number(b.leads)||0)-(Number(a.leads)||0));
 const sort = selectField('Ordenar por', 'dash-source-sort', [['leads','Mais leads'],['won','Mais ganhos']]); sort.querySelector('select').value = sourceSort; sort.querySelector('select').onchange = event => { sourceSort = event.target.value; replaceCard(card, sourcesTable()); }; controls.append(sort);
 card.append(table(['Origem', 'Mídia', 'Campanha', 'Leads', 'Ganhos', 'Conversão'], rows.map(row => [el('strong',row.source || 'Sem atribuição'), row.medium || '—', row.campaign || '—', count(row.leads), count(row.won), rate(row.conversionRate)]), 'Ainda não há leads com origem no período. Leads sem UTMs aparecerão como “Sem atribuição”.'));
 return card;
}
function replaceCard(oldCard, newCard) { oldCard.replaceWith(newCard); }
function leadsCard() {
 const card = tableCard('O tempo de cada relacionamento', 'Acompanhe a resposta humana por lead e encontre conversas que precisam de atenção.', 'dash-leads-card');
 const tools = el('div', undefined, 'dash-leads-tools'); const searchWrap = el('label', undefined, 'dash-lead-search'); searchWrap.append(pictogram('search')); const search = el('input'); search.type = 'search'; search.placeholder = 'Buscar lead…'; search.value = leadSearch; search.setAttribute('aria-label', 'Buscar lead nos indicadores'); search.oninput = event => { const position = event.target.selectionStart; leadSearch = event.target.value; leadPage = 0; const newCard = leadsCard(); replaceCard(card,newCard); const input = newCard.querySelector('input[type=search]'); input.focus(); try { input.setSelectionRange(position,position); } catch {} }; searchWrap.append(search);
 const sort = selectField('Ordenar por', 'dash-lead-sort', [['created','Mais recentes'],['response','Maior tempo de resposta'],['name','Nome do lead']]); sort.querySelector('select').value = leadSort; sort.querySelector('select').onchange = event => { leadSort = event.target.value; leadPage = 0; replaceCard(card,leadsCard()); }; tools.append(searchWrap,sort); card.append(tools);
 const query = leadSearch.trim().toLocaleLowerCase('pt-BR'); const matching = data.leads.filter(row => !query || [row.name,row.address,row.assignedUserName,row.stageName].some(value => String(value || '').toLocaleLowerCase('pt-BR').includes(query))).sort((a,b) => leadSort === 'name' ? String(a.name).localeCompare(String(b.name),'pt-BR') : leadSort === 'response' ? (Number(b.firstResponseSeconds)||-1)-(Number(a.firstResponseSeconds)||-1) : String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
 const pages = Math.max(1,Math.ceil(matching.length/pageSize)); leadPage = Math.min(leadPage,pages-1);
 const rows = matching.slice(leadPage*pageSize,(leadPage+1)*pageSize).map(row => { const details = button('Detalhes',()=>leadDialog(row),'dash-row-link'); details.append(pictogram('arrow')); const state = el('span', row.won ? 'Ganho' : row.lost ? 'Perdido' : row.stageName || row.stage || 'Em aberto', 'dash-stage-chip'); state.dataset.status = row.won ? 'won' : row.lost ? 'lost' : 'open'; return [person(row.name || row.address, row.createdAt ? dateLabel(row.createdAt,true) : 'Data não registrada','dash-lead-person'), row.assignedUserName || 'Sem responsável', state, duration(row.firstResponseSeconds), duration(row.averageResponseSeconds), count(row.samples ?? row.responseSamples), details]; });
 card.append(table(['Lead', 'Responsável', 'Etapa / resultado', '1ª resposta', 'Resposta média', 'Amostras', ''],rows,'Nenhum lead encontrado para este período ou busca.'));
 const pager = el('div',undefined,'dash-pagination'); pager.append(el('span',`${count(matching.length)} leads nesta lista${data.leads.length >= 200 ? ' · até 200 registros por consulta' : ''}`)); const actions=el('div'); const previous=button('Anterior',()=>{leadPage--;replaceCard(card,leadsCard());});previous.disabled=leadPage===0;const next=button('Próxima',()=>{leadPage++;replaceCard(card,leadsCard());});next.disabled=leadPage>=pages-1;actions.append(previous,el('span',`${leadPage+1} de ${pages}`),next);pager.append(actions);card.append(pager);return card;
}
function qualityNotes() {
 const box = el('div',undefined,'dash-methodology');const copy=el('div');copy.append(el('strong','Dados que contam a história certa'),el('p','Resultados são calculados a partir dos eventos registrados. Não preencheremos lacunas históricas com conversões, atendentes ou tempos presumidos.'));
 const notes=Array.isArray(data.quality.notes)?data.quality.notes:[];
 for(const note of notes)copy.append(el('p',note,'dash-quality-note'));
 if(data.quality.trackingStartedAt)copy.append(el('small','Histórico detalhado disponível a partir de '+dateLabel(data.quality.trackingStartedAt,true)+'.'));
 box.append(pictogram('shield'),copy,button('Ver definições',definitionsDialog,'dash-text-button'));return box;
}
function modal(title, cls = '') {
 const dialog=el('dialog',undefined,'dash-dialog '+cls);const heading=el('div',undefined,'dash-dialog-heading');const name=el('h2',title);name.id='dash-modal-'+Math.random().toString(36).slice(2);dialog.setAttribute('aria-labelledby',name.id);const close=button('',()=>dialog.close(),'dash-close');close.append(pictogram('close'));close.setAttribute('aria-label','Fechar');heading.append(name,close);dialog.append(heading);document.body.append(dialog);dialog.addEventListener('close',()=>dialog.remove(),{once:true});dialog.addEventListener('click',event=>{if(event.target!==dialog)return;const rect=dialog.getBoundingClientRect();if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)dialog.close();});return dialog;
}
function definitionsDialog(focusKey) {
 const dialog=modal('Como transformamos conversas em indicadores','dash-definitions-dialog');dialog.append(el('p','Use os números com o contexto e as amostras que os acompanham.','dash-dialog-intro'));
 const ordered=typeof focusKey==='string'?[...definitions.filter(([id])=>id===focusKey),...definitions.filter(([id])=>id!==focusKey)]:definitions;
 for(const [id,title,description] of ordered){const section=el('section');section.dataset.definition=id;section.append(el('h3',title),el('p',description));dialog.append(section);}dialog.showModal();
}
async function leadDialog(row) {
 const selected = appliedFilters;
 const dialog=modal(row.name || row.address || 'Indicadores do lead','dash-lead-dialog');const body=el('div',undefined,'dash-lead-detail');body.append(el('p','Carregando os dados do relacionamento…','dash-muted'));dialog.append(body);dialog.showModal();
 try{const raw=await api('/leads/'+encodeURIComponent(row.id)+'/metrics?'+new URLSearchParams({...selected,timezone:zone}));if(!dialog.open)return;const value={...row,...raw,...raw.metrics};const lead=raw.lead||value;body.replaceChildren();const info=el('div',undefined,'dash-lead-detail-header');info.append(person(lead.name||row.name,lead.address||row.address),el('span',lead.assignedUserName||value.assignedUserName||'Sem responsável','dash-detail-owner'));body.append(info,el('p',dateLabel(selected.from,true)+' a '+dateLabel(selected.to,true)+' · Horário de Brasília','dash-muted'));
  const stats=el('div',undefined,'dash-detail-stats');for(const [name,v] of [['Primeira resposta humana',duration(value.firstResponseSeconds)],['Resposta humana média',duration(value.averageResponseSeconds)],['Respostas observadas',count(value.samples??value.responseSamples)],['Tempo em atendimento',duration(value.handleSeconds ?? value.handlingSeconds)]]){const stat=el('div');stat.append(el('span',name),el('strong',v));stats.append(stat);}body.append(stats);
  const attribution=value.attribution||lead.attribution;const source=selected.attribution==='first'?(attribution?.first||attribution?.firstTouch):(attribution?.last||attribution?.lastTouch);if(source){const area=el('div',undefined,'dash-lead-attribution');area.append(el('h3',selected.attribution==='first'?'Origem inicial registrada':'Origem mais recente'));const list=el('dl');for(const [key,label] of [['utm_source','Origem'],['utm_medium','Mídia'],['utm_campaign','Campanha'],['utm_content','Conteúdo'],['utm_term','Termo']])list.append(el('dt',label),el('dd',source[key]||source[key.replace('utm_','')]||'—'));area.append(list);body.append(area);}
  body.append(el('p','Os tempos consideram apenas respostas humanas identificadas. Para entender o cálculo completo, consulte “Como calculamos”.','dash-panel-note'));
 }catch(error){if(dialog.open)body.replaceChildren(el('p',error.message,'dash-detail-error'));}
}
async function exportCsv() {
 if(!data||!appliedFilters||exportButton.disabled)return;
 const selected={...appliedFilters};
 if(data.quality.coverage==='native_postgres_demo'){
  csvBusy=true;exportButton.disabled=true;csvController?.abort();csvController=new AbortController();
  try{
   const response=await fetch('/api/dashboard/export?'+new URLSearchParams({...selected,timezone:zone}),
    {credentials:'same-origin',cache:'no-store',signal:csvController.signal});
   if(!response.ok){const error=await response.json().catch(()=>null);throw new Error(error?.error||'Não foi possível exportar o CSV.');}
   if(!response.headers.get('content-type')?.toLowerCase().includes('text/csv'))throw new Error('O servidor não retornou um CSV válido.');
   const url=URL.createObjectURL(await response.blob()),link=el('a');
   link.href=url;link.download=`Follow-Leadz-Dashboard-${selected.from}-${selected.to}.csv`;
   document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(error){if(error.name!=='AbortError')showError(error.message);}
  finally{csvBusy=false;exportButton.disabled=!dataReady;}
  return;
 }
 const lines=[['Follow Leadz CRM · Dashboard'],['Período',selected.from,selected.to,'Fuso',zone],['Funil',getPipelineCatalog().find(item=>item.id===selected.pipelineId)?.name||selected.pipelineId],['WhatsApp',selected.channelId||'Todos','Atendente',selected.userId||'Todos'],[],['Indicador','Valor'],['Leads recebidos',data.summary.leadsReceived],['Ganhos no período',data.summary.won],['Perdidos no período',data.summary.lost],['Conversão da coorte (%)',data.summary.conversionRate],['Primeira resposta humana (segundos)',data.summary.firstResponseSeconds],['Resposta humana média (segundos)',data.summary.averageResponseSeconds],['Tempo em atendimento (segundos)',data.summary.handleSeconds],[],['Atendente','Conversas','Mensagens humanas','Primeira resposta (s)','Resposta média (s)','Tempo em atendimento (s)','Ganhos','Conversão (%)','Amostras'],...data.attendants.map(row=>[row.name,row.conversations,row.humanMessages,row.firstResponseSeconds,row.averageResponseSeconds,row.handleSeconds,row.won,row.conversionRate,row.samples??row.responseSamples]),[],['Origem','Mídia','Campanha','Leads','Ganhos','Conversão (%)'],...data.sources.map(row=>[row.source||'Sem atribuição',row.medium,row.campaign,row.leads,row.won,row.conversionRate]),[],['Lead','Nome','Responsável','Etapa','Criado em','Primeira resposta (s)','Resposta média (s)','Amostras'],...data.leads.map(row=>[row.id,row.name,row.assignedUserName,row.stageName||row.stage,row.createdAt,row.firstResponseSeconds,row.averageResponseSeconds,row.samples??row.responseSamples])];
 const csv='\uFEFF'+lines.map(row=>row.map(csvCell).join(';')).join('\r\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));const link=el('a');link.href=url;link.download=`Follow-Leadz-Dashboard-${selected.from}-${selected.to}.csv`;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function exportPdf() {
 if (!data || !appliedFilters || pdfBusy || pdfButton.disabled) return;
 const selected = {...appliedFilters}; pdfBusy=true;pdfButton.disabled=true;pdfButton.setAttribute('aria-busy','true');pdfController?.abort();pdfController=new AbortController();showError();
 try {
  const response = await fetch('/api/dashboard/export.pdf?'+new URLSearchParams({...selected,timezone:zone}),{credentials:'same-origin',cache:'no-store',signal:pdfController.signal});
  if (!response.ok) { const error=await response.json().catch(()=>null);throw new Error(error?.error||'Não foi possível gerar o PDF.'); }
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/pdf')) throw new Error('O servidor não retornou um arquivo PDF válido.');
  const blob=await response.blob(),url=URL.createObjectURL(blob),link=el('a');link.href=url;link.download=`Follow-Leadz-Dashboard-${selected.from}-${selected.to}.pdf`;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  feedback.hidden=false;feedback.classList.remove('is-error');feedback.textContent='PDF gerado com os filtros e acessos deste dashboard.';
 } catch(error) { if(error.name!=='AbortError')showError(error.message); }
 finally { pdfBusy=false;pdfButton.removeAttribute('aria-busy');pdfButton.disabled=!dataReady; }
}
export async function openDashboard() {
 init();root.hidden=false;document.body.classList.remove('agent-studio-open');document.dispatchEvent(new CustomEvent('crm:workspace-open',{detail:{id:'dashboard-workspace',title:'Dashboard'}}));await load(true);clearInterval(refreshTimer);refreshTimer=setInterval(()=>{if(!root.hidden)load();},60000);
}
export function closeDashboard() { if(root)root.hidden=true;clearInterval(refreshTimer);controller?.abort();pdfController?.abort();csvController?.abort(); }
function resetDashboardAudience() {
 if (!root) return;
 requestNumber++;
 controller?.abort(); pdfController?.abort(); csvController?.abort();
 appliedFilters = undefined; data = undefined; dataReady = false;
 channels = []; team = [];
 filters = {...filters, channelId:'', userId:'', pipelineId:''};
 for (const id of ['dash-user','dash-channel','dash-pipeline']) $(id).replaceChildren();
 exportButton.disabled = true; pdfButton.disabled = true;
 content.replaceChildren(); updated.textContent = ''; qualityBox.hidden = true; showError();
 $('dash-export').open = false;
 for (const dialog of document.querySelectorAll('dialog.dash-dialog[open]')) dialog.close();
}
document.addEventListener('crm:audience-changing', resetDashboardAudience);
document.addEventListener('crm:permissions-changed', () => {
 resetDashboardAudience();
 if (!root || root.hidden) return;
 if (window.crmAccess?.can('dashboard.view')) void load(true);
 else closeDashboard();
});
window.openDashboard=openDashboard;window.closeDashboard=closeDashboard;
window.addEventListener('crm:pipelines-changed',()=>{if(root&&!root.hidden)void load(true);});
