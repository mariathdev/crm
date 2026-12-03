// UI affordances only. Permission checks and tenant isolation live on the server.
let currentUser = null, permissions = new Set(), ready = false, scheduled = false, noticeTimer;
const marker = '[data-permission],[data-permission-any]';
const disabledState = new WeakMap(), draggableState = new WeakMap();
const split = value => String(value || '').split(/[\s,|]+/).filter(Boolean);
const can = capability => ready && permissions.has(capability);
const canAny = (...capabilities) => capabilities.flatMap(value => Array.isArray(value) ? value : split(value)).some(can);
const allowed = node => (!node.dataset.permission || split(node.dataset.permission).every(can)) && (!node.dataset.permissionAny || split(node.dataset.permissionAny).some(can));

function annotate(selector, capability, mode, any = false) {
  for (const node of document.querySelectorAll(selector)) {
    const attribute = any ? 'permissionAny' : 'permission';
    if (!node.dataset[attribute]) node.dataset[attribute] = capability;
    if (mode && !node.dataset.permissionMode) node.dataset.permissionMode = mode;
  }
}

function mapControls() {
  for (const [selector, capability] of [
    ['#nav-inbox,#focus-search', 'inbox.view'], ['#nav-board,#nav-native', 'leads.view'], ['#nav-dashboard', 'dashboard.view'],
    ['#open-automation,#explore-automation', 'automations.view'], ['#nav-ai', 'ai.view'], ['#open-campaigns', 'campaigns.view'],
    ['#nav-email','email.view'],['#nav-calendar','calendar.view'],['#nav-tasks','tasks.view'],['#nav-company','company.view'],
    ['#nav-team', 'team.view'], ['#nav-resources', 'quickReplies.manage'],
    ['#edit-pipeline,#pipeline-editor', 'pipeline.manage'], ['#demo-button,#try-demo,#help-demo,#demo-form', 'leads.create'],
    ['#connect,#fresh-connect', 'channels.manage'], ['#integration-ai,[data-setup="ai"]', 'ai.view'],
    ['[data-setup="automation"]', 'automations.view'], ['#label-form', 'tags.manage'],
    ['#reply-form,#reply-channel-row,#use-draft,#open-schedules,#schedule-dialog', 'inbox.reply'],
    ['#save-composer,#save-draft-dialog,#quick-form', 'quickReplies.manage'],
    ['#open-flows', 'automations.view'], ['#flow-form,#flow-list .saved-row > button:last-child', 'automations.manage'], ['#flow-list .saved-row > button:first-of-type', 'inbox.reply'],
    ['#campaign-form,#campaign-history button', 'campaigns.manage'], ['#auto-form', 'automations.manage'],
    ['#agents-workspace .agents-header-actions > .primary,#agents-workspace .agent-empty-studio > .primary,#agents-workspace .agent-editor-tools,#agent-config-form > .agent-editor-footer,#agent-dropzone,#agent-knowledge-list .agent-file-remove,#agents-workspace .agent-saved-source-row button,#agent-test-send', 'ai.manage'],
    ['#agents-workspace .agents-header-actions > .agents-secondary,#agents-workspace .agent-connect-link', 'ai.view'],
    ['#agent-provider-dialog .agent-token-row,#agent-provider-dialog .agent-connection-actions', 'ai.manage'],
    ['#workflows-workspace .wf-intro > .wf-primary,#workflows-workspace .wf-row-actions .wf-icon-button,#workflows-workspace .wf-editor-actions > .wf-primary,#workflows-workspace .wf-active-toggle,#workflows-workspace .wf-palette-item,#workflows-workspace .wf-node-grip,#workflows-workspace .wf-node-actions,#workflows-workspace .wf-canvas-empty > .wf-primary,#workflows-workspace .wf-canvas-tools .wf-icon-button:nth-child(-n+2)', 'automations.manage'],
    ['#workflows-workspace .wf-inspector button:not(.wf-inspector-top button):not(.wf-text-button),.wf-create-dialog', 'automations.manage'],
    ['#workflows-workspace .wf-inspector .wf-text-button', 'ai.view'],
    ['#dashboard-workspace .dash-header-actions > .dash-primary', 'dashboard.export'],
    ['#agents-workspace', 'ai.view'], ['#workflows-workspace', 'automations.view'], ['#dashboard-workspace', 'dashboard.view'], ['#team-workspace', 'team.view'],
    ['[data-account-tab="team"]', 'team.view'], ['[data-account-tab="tracking"]', 'tracking.view'],
    ['#account-center .ac-channel-actions,#account-center .ac-channel-create,.ac-pair-actions .primary,.ac-rename form', 'channels.manage'],
    ['#account-center .ac-member-actions select,#account-center .ac-member-actions button', 'team.manage'],
    ['#lead-profile .lead-traffic-editor', 'tracking.manage']
  ]) annotate(selector, capability);
  annotate('#channel-button,#channel-cta,#empty-connect,#integration-connect,[data-setup="channel"],[data-account-tab="channels"]',
    'channels.view channels.manage',undefined,true);
  annotate('#nav-integrations,#integration-connect-workspace','integrations.view integrations.manage',undefined,true);
  annotate('#nav-ads-conversions,#ads-conversions-workspace','ads.view ads.manage',undefined,true);
  annotate('#inbox,#board,#overview,.workspace > .intro,.workspace > .toolbar,#history-status', 'inbox.view leads.view', undefined, true);
  for (const [selector, capability] of [
    ['#lead-stage,#lead-outcome,#lead-lost-reason,#lead-value,#lead-profile .lead-outcome-actions > button,#handoff', 'leads.edit'],
    ['#lead-assignee', 'inbox.assign'],
    ['#lead-labels button,#native-label-options input', 'tags.manage'],
    ['#agent-config-form input:not(#agent-test-input),#agent-config-form select,#agent-config-form textarea:not(#agent-test-input)', 'ai.manage'],
    ['#agent-provider-token,#agent-validation-model', 'ai.manage'],
    ['#workflows-workspace .wf-title-input,#workflows-workspace .wf-inspector input,#workflows-workspace .wf-inspector select,#workflows-workspace .wf-inspector textarea,#workflows-workspace .wf-output', 'automations.manage']
  ]) annotate(selector, capability, 'disable');
  const accountTab = document.querySelector('#account-center [data-account-tab][aria-pressed="true"]')?.dataset.accountTab;
  const createForm = document.querySelector('#account-center .ac-body > .ac-create-form:not(.ac-channel-create)');
  if (createForm && accountTab === 'team') annotate('#account-center .ac-body > .ac-create-form', 'team.manage');
  if (createForm && accountTab === 'tracking') annotate('#account-center .ac-body > .ac-create-form,#account-center .ac-body > .ac-danger', 'tracking.manage');
}

function applyNode(node) {
  const permitted = allowed(node), disable = node.dataset.permissionMode === 'disable';
  // Antes de conhecer as permissões o controle fica invisível, mas ocupa o mesmo espaço: ocultá-lo de vez
  // (display:none) e depois mostrá-lo faria o menu e o conteúdo abaixo saltarem de posição.
  node.classList.toggle('crm-permission-pending', !ready && !disable);
  node.classList.toggle('crm-permission-denied', ready && !permitted && !disable);
  if (!permitted && disable) {
    if (node.dataset.accessReadonly !== 'true') node.dataset.accessReadonly = 'true';
    if (node.getAttribute('aria-disabled') !== 'true') node.setAttribute('aria-disabled', 'true');
    if ('disabled' in node) {
      if (!disabledState.has(node)) disabledState.set(node, node.disabled);
      if (!node.disabled) node.disabled = true;
    }
  } else if (node.dataset.accessReadonly === 'true') {
    delete node.dataset.accessReadonly; node.removeAttribute('aria-disabled');
    if (disabledState.has(node)) { node.disabled = disabledState.get(node); disabledState.delete(node); }
  }
}
function apply() {
  scheduled = false; mapControls();
  for (const node of document.querySelectorAll(marker)) applyNode(node);
  for (const card of document.querySelectorAll('#board .card')) {
    if (!can('leads.edit') && card.draggable) { draggableState.set(card, true); card.draggable = false; }
    else if (can('leads.edit') && draggableState.has(card)) { card.draggable = true; draggableState.delete(card); }
  }
  document.body.classList.toggle('crm-workflows-readonly', !can('automations.manage'));
}
function queueApply() { if (!scheduled) { scheduled = true; queueMicrotask(apply); } }

function notify(message = 'Suas permissões não permitem esta ação.') {
  let box = document.getElementById('crm-access-notice');
  if (!box) {
    box = document.createElement('div'); box.id = 'crm-access-notice'; box.className = 'crm-access-notice'; box.setAttribute('role', 'status');
    const text = document.createElement('span'), close = document.createElement('button'); close.type = 'button'; close.textContent = '×'; close.setAttribute('aria-label', 'Fechar aviso de acesso'); close.onclick = () => { box.hidden = true; };
    box.append(text, close); document.body.append(box);
  }
  box.firstElementChild.textContent = message; box.hidden = false;
  clearTimeout(noticeTimer); noticeTimer = setTimeout(() => { box.hidden = true; }, 7000);
}

function noAccess(message) {
  let panel = document.getElementById('crm-access-empty');
  if (!panel) {
    panel = document.createElement('section'); panel.id = 'crm-access-empty'; panel.className = 'crm-access-empty';
    const mark = document.createElement('div'); mark.className = 'crm-access-empty-mark'; mark.textContent = '◇'; mark.setAttribute('aria-hidden', 'true');
    const title = document.createElement('h1'); title.textContent = 'Seu acesso está configurado';
    const copy = document.createElement('p'); copy.textContent = message || 'Sua conta ainda não tem uma seção liberada. Peça ao responsável pela empresa para revisar suas permissões em Equipe e acessos.';
    const refresh = document.createElement('button'); refresh.type = 'button'; refresh.textContent = 'Verificar meu acesso'; refresh.onclick = () => refreshPermissions().catch(error => notify(error.message));
    panel.append(mark, title, copy, refresh); document.querySelector('.workspace')?.append(panel);
  }
  document.body.classList.remove('crm-studio-open', 'workflow-studio-open', 'agent-studio-open');
  panel.hidden = false; document.body.classList.add('crm-access-empty-open');
  document.querySelectorAll('.nav-item[aria-current="page"]').forEach(node => node.setAttribute('aria-current', 'false'));
  const section = document.getElementById('section-name'); if (section) section.textContent = 'Meu acesso';
}

function chooseLanding() {
  if (!ready) return;
  const active = document.querySelector('.nav-item[aria-current="page"]');
  if (active && allowed(active) && !document.body.classList.contains('crm-access-empty-open')) return;
  document.body.classList.remove('crm-access-empty-open');
  const panel = document.getElementById('crm-access-empty'); if (panel) panel.hidden = true;
  const first = ['nav-inbox', 'nav-board', 'nav-dashboard', 'open-automation', 'nav-ai', 'nav-team','nav-tasks','nav-calendar','nav-email','nav-company','nav-ads-conversions','nav-integrations'].map(id => document.getElementById(id)).find(node => node && allowed(node));
  if (first && typeof first.onclick === 'function') first.click(); else if (!first) noAccess();
}

async function refreshPermissions() {
  const user = await window.crmRefreshSession?.({ reason: 'permissions' });
  if (user && !ready) acceptUser(user);
  return user;
}
function acceptUser(user) {
  currentUser = user; permissions = new Set(Array.isArray(user?.permissions) ? user.permissions : []); ready = Boolean(user);
  apply(); if (ready) document.documentElement.dataset.accessReady = 'true'; chooseLanding();
}
window.crmAccess = Object.freeze({ can, canAny, user: () => currentUser, refresh: refreshPermissions, require: capability => { if (can(capability)) return true; notify(); return false; } });

// Capture also covers controls created before their next observer turn.
function guard(event) {
  const target = event.target instanceof Element ? event.target : event.target?.parentElement;
  if (!target) return;
  let node = target.closest(marker), denied = false;
  while (node) { if (!allowed(node)) { denied = true; break; } node = node.parentElement?.closest(marker); }
  if (['drop', 'dragstart'].includes(event.type) && target.closest('#workflows-workspace') && !can('automations.manage')) denied = true;
  if (['drop', 'dragstart'].includes(event.type) && target.closest('#board') && !can('leads.edit')) denied = true;
  if (denied) { event.preventDefault(); event.stopImmediatePropagation(); if (event.type === 'click' || event.type === 'submit') notify(); }
}
for (const name of ['click', 'submit', 'change', 'input', 'pointerdown', 'dragstart', 'drop', 'paste']) document.addEventListener(name, guard, true);
new MutationObserver(records => {
  if (records.some(record => record.type === 'childList' && [...record.addedNodes].some(node => node.nodeType === 1) || record.type === 'attributes')) queueApply();
}).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-permission', 'data-permission-any', 'data-permission-mode', 'disabled', 'aria-pressed'] });

document.addEventListener('crm:permissions-changed', event => {
  const previous = permissions, user = event.detail?.user; if (!user) return;
  acceptUser(user); notify('Suas permissões foram atualizadas.');
  // Revocations must discard histories, secrets and charts already in memory.
  if ([...previous].some(capability => !permissions.has(capability))) {
    document.documentElement.removeAttribute('data-access-ready'); location.reload();
  }
});
document.addEventListener('crm:access-denied', event => notify(event.detail?.message));
document.addEventListener('crm:permissions-invalidated', () => { void refreshPermissions().catch(() => {}); });
window.addEventListener('crm:team-changed', () => { void refreshPermissions().catch(() => {}); });
window.addEventListener('focus', () => { void refreshPermissions().catch(() => {}); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshPermissions().catch(() => {}); });
document.addEventListener('crm:navigation-ready', chooseLanding);

window.crmAccessReady = (async () => {
  const user = await window.crmSessionReady; acceptUser(user);
  if (!user) { noAccess('Não foi possível verificar sua sessão. Atualize a página para tentar novamente.'); document.documentElement.dataset.accessReady = 'true'; }
  document.dispatchEvent(new CustomEvent('crm:access-ready', { detail: { user } }));
  // The session request may finish before all navigation modules evaluate.
  setTimeout(chooseLanding, 0); return user;
})();
setInterval(() => { if (!document.hidden) void refreshPermissions().catch(() => {}); }, 15000);
