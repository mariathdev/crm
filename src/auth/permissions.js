/** Stable capability identifiers shared by server enforcement and team controls. */
export const permissionGroups = Object.freeze([
  { id: 'attendance', label: 'Atendimento e leads' },
  { id: 'automation', label: 'Automações e inteligência artificial' },
  { id: 'connections', label: 'Conexões e integrações' },
  { id: 'analytics', label: 'Dashboards e atribuição' },
  { id: 'productivity', label: 'E-mail, agenda e produtividade' },
  { id: 'administration', label: 'Equipe e administração' }
]);
const capabilities = [
  ['inbox.view', 'Visualizar conversas', 'Consultar conversas e seu histórico.', 'attendance'],
  ['inbox.reply', 'Responder conversas', 'Enviar mensagens e anexos aos leads.', 'attendance'],
  ['inbox.assign', 'Distribuir atendimentos', 'Atribuir conversas a outros atendentes.', 'attendance'],
  ['leads.view', 'Visualizar leads atribuídos', 'Consultar os próprios leads, dados e etapas do funil.', 'attendance'],
  ['leads.view_all', 'Visualizar todos os leads da empresa', 'Consultar também leads atribuídos a outros usuários.', 'attendance'],
  ['leads.view_unassigned', 'Visualizar leads sem responsável', 'Consultar também leads ainda não atribuídos a um atendente.', 'attendance'],
  ['leads.create', 'Criar leads', 'Cadastrar novos leads nesta empresa.', 'attendance'],
  ['leads.edit', 'Editar leads e etapas', 'Alterar dados e movimentar leads no funil.', 'attendance'],
  ['pipeline.manage', 'Configurar o funil', 'Criar, renomear e organizar etapas do funil.', 'attendance'],
  ['tags.manage', 'Gerenciar etiquetas', 'Criar e alterar etiquetas dos leads.', 'attendance'],
  ['quickReplies.manage', 'Gerenciar respostas salvas', 'Criar e editar mensagens compartilhadas.', 'attendance'],
  ['automations.view', 'Visualizar automações', 'Consultar fluxos e suas configurações.', 'automation'],
  ['automations.manage', 'Gerenciar automações', 'Criar, alterar, publicar e executar fluxos.', 'automation'],
  ['campaigns.view', 'Visualizar campanhas', 'Consultar campanhas e seus resultados.', 'automation'],
  ['campaigns.manage', 'Gerenciar campanhas', 'Criar, enviar e interromper campanhas.', 'automation'],
  ['ai.view', 'Visualizar agentes de IA', 'Consultar agentes, modelos e conhecimentos.', 'automation'],
  ['ai.manage', 'Gerenciar agentes de IA', 'Editar agentes, conhecimentos e credenciais de IA.', 'automation'],
  ['integrations.view', 'Visualizar integrações', 'Consultar integrações e webhooks.', 'connections'],
  ['integrations.manage', 'Gerenciar integrações', 'Configurar ferramentas, credenciais e webhooks.', 'connections'],
  ['channels.view', 'Visualizar números de WhatsApp', 'Consultar os canais conectados da empresa.', 'connections'],
  ['channels.manage', 'Gerenciar números de WhatsApp', 'Conectar, desconectar e configurar números.', 'connections'],
  ['dashboard.view', 'Visualizar dashboards pessoais', 'Acompanhar os indicadores dos seus atendimentos.', 'analytics'],
  ['dashboard.view_team', 'Visualizar indicadores da equipe', 'Acompanhar métricas de outros atendentes e da empresa.', 'analytics'],
  ['dashboard.export', 'Exportar indicadores', 'Baixar relatórios e dados dos dashboards.', 'analytics'],
  ['tracking.view', 'Visualizar atribuição de tráfego', 'Consultar origens, UTMs e configuração de captura.', 'analytics'],
  ['tracking.manage', 'Gerenciar captura de leads', 'Configurar e renovar integrações de atribuição.', 'analytics'],
  ['ads.view','Visualizar conversões de tráfego','Consultar os envios de vendas dos leads acessíveis às plataformas de anúncios.','analytics'],
  ['ads.manage','Gerenciar conversões de tráfego','Configurar contas de anúncios, regras e reenvios com a permissão adicional de gerenciar integrações.','analytics'],
  ['email.view','Visualizar e-mails','Consultar e-mails das contas liberadas e dos leads acessíveis.','productivity'],
  ['email.send','Enviar e-mails','Enviar mensagens aos leads pelas contas de e-mail liberadas.','productivity'],
  ['email.manage','Gerenciar contas de e-mail','Configurar contas de e-mail com a permissão adicional de gerenciar integrações.','productivity'],
  ['calendar.view','Visualizar agendas','Consultar as próprias agendas e agendas compartilhadas.','productivity'],
  ['calendar.manage','Gerenciar agendas e reuniões','Criar reuniões e editar agendas liberadas. Conectores exigem gerenciar integrações.','productivity'],
  ['calendar.view_team','Visualizar agendas da equipe','Consultar agendas da equipe, respeitando o acesso aos leads vinculados.','productivity'],
  ['meetings.transcribe','Transcrever reuniões','Capturar ou enviar áudio para transcrever usando o provedor configurado.','productivity'],
  ['tasks.view','Visualizar tarefas','Consultar tarefas próprias e vinculadas aos leads acessíveis.','productivity'],
  ['tasks.create','Criar e concluir tarefas próprias','Criar tarefas para si e atualizar o andamento das próprias tarefas.','productivity'],
  ['tasks.manage','Gerenciar tarefas da equipe','Distribuir, editar e acompanhar tarefas liberadas da equipe.','productivity'],
  ['tasks.view_team','Visualizar tarefas da equipe','Consultar tarefas de toda a equipe, respeitando a visibilidade dos leads.','productivity'],
  ['company.view','Visualizar inteligência da empresa','Consultar informações, materiais e orientações aprovadas da empresa.','productivity'],
  ['company.manage','Editar inteligência da empresa','Atualizar perfil, logo, serviços, objetivos e materiais da empresa.','productivity'],
  ['team.view', 'Visualizar equipe', 'Consultar os usuários e acessos desta empresa.', 'administration'],
  ['team.manage', 'Gerenciar equipe e permissões', 'Convidar usuários e alterar os acessos que você pode conceder.', 'administration'],
  ['settings.view', 'Visualizar configurações', 'Consultar as configurações operacionais da empresa.', 'administration'],
  ['settings.manage', 'Gerenciar configurações', 'Alterar configurações operacionais da empresa.', 'administration'],
  ['audit.view', 'Visualizar registros de atividade', 'Consultar registros de operações e eventos.', 'administration']
];
export const permissionCatalog = Object.freeze(capabilities.map(([id, label, description, group]) => Object.freeze({ id, label, description, group })));
export const allPermissions = Object.freeze(permissionCatalog.map(item => item.id));
export const roles = Object.freeze([
  { id: 'atendente', label: 'Atendente' }, { id: 'sdr', label: 'SDR' },
  { id: 'comercial', label: 'Comercial' }, { id: 'closer', label: 'Closer' },
  { id: 'administrador', label: 'Administrador' }, { id: 'gerente', label: 'Gerente' },
  { id: 'regional', label: 'Regional' }
]);
const attendance = ['inbox.view','inbox.reply','leads.view','leads.view_unassigned','leads.create','leads.edit','channels.view','email.view','email.send','calendar.view','calendar.manage','meetings.transcribe','tasks.view','tasks.create','company.view'];
const commercial = [...attendance, 'tags.manage','quickReplies.manage','campaigns.view','dashboard.view'];
const management = [...commercial, 'inbox.assign','pipeline.manage','automations.view','campaigns.manage','ai.view','integrations.view','dashboard.export','tracking.view','ads.view','team.view','settings.view','audit.view','leads.view_all','dashboard.view_team','tasks.manage','tasks.view_team','calendar.view_team','company.manage'];
export const permissionPresets = Object.freeze({
  atendente: Object.freeze(attendance), sdr: Object.freeze([...attendance,'tags.manage','quickReplies.manage']),
  comercial: Object.freeze(commercial), closer: Object.freeze([...commercial.filter(id => id !== 'leads.view_unassigned'),'inbox.assign']),
  administrador: allPermissions, gerente: Object.freeze(management),
  regional: Object.freeze([...management,'team.manage'])
});
const validPermissions = new Set(allPermissions);
export function normalizePermissions(value) {
  if (!Array.isArray(value) || value.length > allPermissions.length || value.some(id => typeof id !== 'string' || !validPermissions.has(id))) {
    throw new TypeError('Escolha apenas permissões disponíveis no catálogo.');
  }
  const chosen = new Set(value);
  return allPermissions.filter(id => chosen.has(id));
}
export function normalizeStoredMembershipPermissions(value) {
  return Array.isArray(value) ? normalizePermissions(value.filter(id => validPermissions.has(id))) : [];
}
export function hasPermission(user, permission) {
  return validPermissions.has(permission) && Array.isArray(user?.permissions) && user.permissions.includes(permission);
}

export function canReadTeamDirectory(user) {
  return ['inbox.view', 'inbox.assign', 'tasks.view', 'calendar.view', 'email.view'].some(capability => hasPermission(user, capability));
}
export function canDelegate(user, permissions) {
  try { return normalizePermissions(permissions).every(permission => hasPermission(user, permission)); }
  catch { return false; }
}
export function permissionMetadata() {
  return { catalog: permissionCatalog, groups: permissionGroups, roles, presets: permissionPresets };
}

/** Data visibility is scoped independently of role labels and mutation capabilities. */
export function canAccessLead(user, lead) {
  if (!user?.id || !lead || !(hasPermission(user, 'leads.view') || hasPermission(user, 'inbox.view'))) return false;
  if (hasPermission(user, 'leads.view_all')) return true;
  const assigned = lead.assigned_user_id ?? lead.assignedUserId ?? lead.assignedTo ?? null;
  return assigned ? assigned === user.id : hasPermission(user, 'leads.view_unassigned');
}
