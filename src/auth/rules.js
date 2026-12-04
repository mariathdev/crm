import { scryptSync, timingSafeEqual } from 'node:crypto';
import { roles, normalizePermissions, hasPermission, canDelegate } from './permissions.js';

// Regras puras de identidade e equipe: normalização de e-mail, senha, validação de nomes, funções e permissões, e alterações de vínculo.
export const passwordHash = (value, salt) => scryptSync(value, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
export const equalHex = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length > 0 && a.length === b.length
  && a.length % 2 === 0 && /^[a-f0-9]+$/.test(a) && /^[a-f0-9]+$/.test(b)
  && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
export const normalizedEmail = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
export const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isCanonicalIdentityEmail(value) {
  return emailPattern.test(value) && normalizedEmail(value) === value;
}

export class AuthError extends Error {
  constructor(status, message, code = 'auth_error') { super(message); this.status = status; this.code = code; }
}
export const fail = (status, message, code) => { throw new AuthError(status, message, code); };

export function assertWorkspaceIdentity(request, user, expectedWorkspace) {
  const expectedUser = request?.headers?.['x-user-id'];
  if (expectedUser !== undefined && expectedUser !== user.id) fail(409, 'O usuário conectado mudou. Atualize o painel antes de continuar.', 'session_changed');
  const expected = expectedWorkspace ?? request?.headers?.['x-workspace-id'];
  if (expected !== undefined && expected !== user.workspaceId) fail(409, 'A conta de trabalho mudou. Atualize o painel antes de continuar.', 'workspace_changed');
}
export const nameFor = (value, label = 'Nome', max = 80) => {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) fail(400, `${label}: use de 1 a ${max} caracteres.`);
  return value.trim();
};

export function roleFor(value) {
  const legacy = { admin: 'administrador', agent: 'atendente', administrator: 'administrador', manager: 'gerente', attendant: 'atendente' };
  const id = legacy[value] ?? value;
  if (!roles.some(role => role.id === id)) fail(400, 'Escolha uma função disponível.');
  return id;
}
export function permissionsFor(value) {
  try { return normalizePermissions(value); } catch (error) { fail(400, error.message, 'invalid_permissions'); }
}
export function delegate(actor, permissions) {
  if (!canDelegate(actor, permissions)) fail(403, 'Você só pode conceder permissões que possui nesta empresa.', 'permission_delegation_denied');
}

export function invitationGrant(actor, data) {
  if (data.jobRole === undefined || data.permissions === undefined) fail(400, 'Informe a função e selecione explicitamente as permissões do convite.');
  const jobRole = roleFor(data.jobRole), permissions = permissionsFor(data.permissions);
  if (!permissions.length) fail(400, 'Selecione pelo menos uma permissão para enviar o convite.', 'invitation_no_permissions');
  delegate(actor, permissions);
  return { jobRole, permissions };
}
const editableMembershipFields = new Set(['name', 'role', 'jobRole', 'permissions', 'active']);

export function updatedTeamMembership(actor, current, data, team) {
  if (!current) fail(404, 'Este usuário não participa desta conta.');
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !editableMembershipFields.has(key))) {
    fail(400, 'Altere apenas nome, função, permissões ou acesso nesta conta.');
  }
  const name = data.name === undefined ? current.name : nameFor(data.name);
  const jobRole = roleFor(data.jobRole ?? (data.role === undefined ? current.jobRole : data.role));
  // A label change never grants the corresponding preset implicitly.
  const permissions = permissionsFor(data.permissions ?? current.permissions);
  if (data.active !== undefined && typeof data.active !== 'boolean') fail(400, 'Informe se o acesso está ativo.');
  const active = data.active ?? current.active;
  const permissionsChanged = JSON.stringify(permissions) !== JSON.stringify(current.permissions);
  if (permissionsChanged || (active && !current.active)) delegate(actor, permissions);
  if (current.protectedOwner && (!active || permissionsChanged)) {
    fail(409, 'O acesso do responsável pela empresa é protegido.', 'protected_owner');
  }
  if (current.active && hasPermission(current, 'team.manage') && (!active || !permissions.includes('team.manage'))
    && team.filter(member => member.active && hasPermission(member, 'team.manage')).length <= 1) {
    fail(409, 'Mantenha pelo menos um responsável ativo com permissão de gerenciar a equipe.', 'last_team_manager');
  }
  return { ...current, name, role: jobRole === 'administrador' ? 'admin' : 'agent', jobRole, permissions, active,
    permissionRevision: current.permissionRevision + 1 };
}
