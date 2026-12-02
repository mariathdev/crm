import { randomBytes, randomUUID } from 'node:crypto';
import { permissionCatalog, hasPermission, canDelegate } from './permissions.js';
import { hashAuthToken as digest } from './session.js';
import { fail, delegate, equalHex, nameFor, passwordHash, invitationGrant } from './rules.js';
const HOUR = 60 * 60 * 1000;

// Convites de equipe: criação, reenvio, cancelamento, registro de entrega, inspeção pública e aceite.
export function createInvitations({ invitationTtl, storedPermissions, getWorkspace, db, roleLabel, clock, requirePermission, cleanExpired, validateIdentity, activeMembership, requireTrustedAccess, guardAttempts, initialized, failed, readSession, sessionRow, mfa, dummySalt, dummyHash, validatePassword, transaction, userFrom, identityRecord, createSession, completeAccess }) {
  const invitationLifetime = Math.max(HOUR, Math.min(7 * 24 * HOUR, Number(invitationTtl) || 48 * HOUR));
  function invitationMetadata(row, { publicView = false } = {}) {
    const permissions = storedPermissions(row);
    const workspace = getWorkspace(row.workspace_id);
    const inviter = db.prepare('SELECT name FROM auth_memberships WHERE workspace_id=? AND user_id=?').get(row.workspace_id, row.created_by);
    const value = {
      id: row.id, name: row.name, email: row.email, jobRole: row.job_role, roleLabel: roleLabel(row.job_role),
      permissions, permissionLabels: permissionCatalog.filter(item => permissions.includes(item.id)).map(item => item.label),
      workspaceId: row.workspace_id, workspaceName: workspace?.name ?? '', expiresAt: row.expires_at,
      invitedByName: inviter?.name ?? 'Equipe da empresa'
    };
    if (!publicView) Object.assign(value, {
      status: row.status === 'pending' && row.expires_at <= clock() ? 'expired' : row.status,
      createdAt: row.created_at, acceptedAt: row.accepted_at ?? null, invitedBy: row.created_by,
      deliveryStatus: row.delivery_status, lastSentAt: row.last_sent_at ?? null,
      deliveryError: row.delivery_error ?? null
    });
    return value;
  }
  function invitationLink(row, token, options = {}) {
    if (!options.publicBaseUrl) return undefined;
    let base;
    try { base = new URL(options.publicBaseUrl); } catch { fail(400, 'Configure uma URL pública válida para os convites.'); }
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) fail(400, 'Configure uma URL pública válida para os convites.');
    return new URL(`/invite/${encodeURIComponent(row.workspace_id)}#token=${encodeURIComponent(token)}`, base).href;
  }
  function invitationRow(id, workspaceId) {
    return db.prepare('SELECT * FROM auth_invitations WHERE id=? AND workspace_id=?').get(id, workspaceId);
  }
  function invitations(request) {
    const actor = requirePermission(request, 'team.manage');
    cleanExpired();
    return { invitations: db.prepare('SELECT * FROM auth_invitations WHERE workspace_id=? ORDER BY created_at DESC,id').all(actor.workspaceId).map(row => invitationMetadata(row)) };
  }
  function createInvitation(data, request, options = {}) {
    const actor = requirePermission(request, 'team.manage'), { name, email } = validateIdentity(data);
    const { jobRole, permissions } = invitationGrant(actor, data);
    cleanExpired();
    const existing = db.prepare('SELECT id FROM auth_users WHERE email=?').get(email);
    if (existing && activeMembership(actor.workspaceId, existing.id)) fail(409, 'Este usuário já participa desta conta.', 'already_member');
    if (db.prepare("SELECT id FROM auth_invitations WHERE workspace_id=? AND email=? AND status='pending'").get(actor.workspaceId, email)) fail(409, 'Já existe um convite pendente para este e-mail. Reenvie ou cancele o convite existente.', 'invitation_pending');
    if (db.prepare("SELECT count(*) AS count FROM auth_invitations WHERE workspace_id=? AND status='pending'").get(actor.workspaceId).count >= 500) fail(429, 'Esta empresa atingiu o limite de convites pendentes.');
    const token = randomBytes(32).toString('base64url'), id = randomUUID();
    const row = { id, workspace_id: actor.workspaceId, email, name, job_role: jobRole, permissions: JSON.stringify(permissions),
      token_hash: digest(token), status: 'pending', created_by: actor.id, created_at: clock(), expires_at: clock() + invitationLifetime,
      delivery_status: 'not_sent' };
    // Validate the configured URL before persisting so invalid configuration leaves no unusable invite.
    const url = invitationLink(row, token, options);
    db.prepare(`INSERT INTO auth_invitations (id,workspace_id,email,name,job_role,permissions,token_hash,status,created_by,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?,'pending',?,?,?)`).run(id, actor.workspaceId, email, name, jobRole, row.permissions, row.token_hash, actor.id, row.created_at, row.expires_at);
    return { invitation: invitationMetadata(row), token, deliveryVersion: row.token_hash, ...(url && { url }) };
  }
  function resendInvitation(id, request, options = {}) {
    const actor = requirePermission(request, 'team.manage');
    cleanExpired();
    const current = invitationRow(id, actor.workspaceId);
    if (!current) fail(404, 'Convite não encontrado nesta empresa.');
    if (!['pending', 'expired'].includes(current.status)) fail(409, 'Este convite já foi utilizado ou cancelado.');
    delegate(actor, storedPermissions(current));
    if (db.prepare("SELECT id FROM auth_invitations WHERE workspace_id=? AND email=? AND status='pending' AND id<>?").get(actor.workspaceId, current.email, current.id)) fail(409, 'Já existe outro convite pendente para este e-mail.', 'invitation_pending');
    const existing = db.prepare('SELECT id FROM auth_users WHERE email=?').get(current.email);
    if (existing && activeMembership(actor.workspaceId, existing.id)) fail(409, 'Este usuário já participa desta conta.', 'already_member');
    const token = randomBytes(32).toString('base64url');
    const row = { ...current, token_hash: digest(token), expires_at: clock() + invitationLifetime, status: 'pending', created_by: actor.id,
      delivery_status: 'not_sent', last_sent_at: null, delivery_error: null };
    const url = invitationLink(row, token, options);
    db.prepare("UPDATE auth_invitations SET token_hash=?,expires_at=?,status='pending',created_by=?,delivery_status='not_sent',last_sent_at=NULL,delivery_error=NULL,message_id=NULL WHERE id=? AND workspace_id=?")
      .run(row.token_hash, row.expires_at, actor.id, id, actor.workspaceId);
    return { invitation: invitationMetadata(row), token, deliveryVersion: row.token_hash, ...(url && { url }) };
  }
  function revokeInvitation(id, request) {
    const actor = requirePermission(request, 'team.manage');
    const current = invitationRow(id, actor.workspaceId);
    if (!current) fail(404, 'Convite não encontrado nesta empresa.');
    if (current.status === 'accepted') fail(409, 'Este convite já foi aceito. Gerencie o acesso na equipe.');
    db.prepare("UPDATE auth_invitations SET status='revoked' WHERE id=? AND workspace_id=?").run(id, actor.workspaceId);
    return { invitation: invitationMetadata({ ...current, status: 'revoked' }) };
  }
  // Delivery is recorded only after the mail transport reports its actual result.
  function markInvitationDelivery(id, data) {
    if (!['sent', 'failed'].includes(data?.status)) fail(400, 'Estado de entrega inválido.');
    const row = db.prepare('SELECT * FROM auth_invitations WHERE id=?').get(id);
    if (!row) fail(404, 'Convite não encontrado.');
    if (typeof data.deliveryVersion !== 'string') fail(400, 'Informe a versão da entrega do convite.');
    if (!equalHex(row.token_hash, data.deliveryVersion)) return { invitation: invitationMetadata(row), stale: true };
    const error = data.status === 'failed' ? String(data.error || 'Não foi possível entregar o convite.').slice(0, 300) : null;
    const sentAt = data.status === 'sent' ? (Number.isFinite(data.sentAt) ? data.sentAt : clock()) : row.last_sent_at ?? null;
    db.prepare('UPDATE auth_invitations SET delivery_status=?,last_sent_at=?,delivery_error=?,message_id=? WHERE id=?')
      .run(data.status, sentAt, error, typeof data.messageId === 'string' ? data.messageId.slice(0, 200) : null, id);
    return { invitation: invitationMetadata({ ...row, delivery_status: data.status, last_sent_at: sentAt, delivery_error: error }) };
  }
  function publicInvitation(data, request) {
    requireTrustedAccess(request);
    const key = guardAttempts(request);
    const token = typeof data?.token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(data.token) ? data.token : '';
    const workspaceId = typeof data?.workspaceId === 'string' ? data.workspaceId.slice(0, 100) : '';
    cleanExpired();
    const row = token && db.prepare("SELECT * FROM auth_invitations WHERE token_hash=? AND workspace_id=? AND status='pending' AND expires_at>?").get(digest(token), workspaceId, clock());
    if (!initialized() || !row) { failed(key); fail(410, 'Este convite expirou, foi cancelado ou já foi utilizado. Peça um novo convite ao responsável.', 'invitation_unavailable'); }
    return { row, key };
  }
  function invitationSession(row, record, request) {
    if (!record || readSession(request)?.id !== record.id) return null;
    const current = sessionRow(request);
    const needsProof = mfa.requiresProof({ role: record.global_role, permissions: storedPermissions(row) });
    return !needsProof || mfa.proofValid(current) ? current : null;
  }
  function inspectInvitation(data, request) {
    const { row } = publicInvitation(data, request);
    const existing = db.prepare('SELECT id,global_role FROM auth_users WHERE email=?').get(row.email);
    return { invitation: invitationMetadata(row, { publicView: true }), existingUser: Boolean(existing), authenticatedAsRecipient: Boolean(invitationSession(row, existing, request)) };
  }
  function acceptInvitation(data, request) {
    const { row, key } = publicInvitation(data, request);
    const name = data.name === undefined ? row.name : nameFor(data.name);
    const existing = db.prepare('SELECT * FROM auth_users WHERE email=?').get(row.email);
    const current = invitationSession(row, existing, request);
    if (existing) {
      if (!existing.active) { failed(key); fail(403, 'Esta identidade está desativada. Solicite ajuda ao responsável.', 'identity_inactive'); }
      if (!current) {
        const supplied = typeof data.password === 'string' && data.password.length <= 256 ? data.password : '';
        const hash = passwordHash(supplied, existing.salt ?? dummySalt);
        if (!equalHex(hash, existing.password_hash ?? dummyHash)) { failed(key); fail(401, 'Informe a senha atual da sua conta para aceitar o convite.', 'invalid_credentials'); }
      }
    } else validatePassword(data.password);
    const id = existing?.id ?? randomUUID(), salt = existing ? null : randomBytes(16).toString('hex');
    const hash = existing ? null : passwordHash(data.password, salt);
    const result = transaction(() => {
      // Recheck under the write lock so the token can create only one membership.
      const fresh = db.prepare("SELECT * FROM auth_invitations WHERE id=? AND token_hash=? AND workspace_id=? AND status='pending' AND expires_at>?").get(row.id, row.token_hash, row.workspace_id, clock());
      if (!fresh) fail(410, 'Este convite não está mais disponível.', 'invitation_unavailable');
      const inviter = userFrom({ user_id: fresh.created_by, workspace_id: fresh.workspace_id });
      if (!inviter || !hasPermission(inviter, 'team.manage') || !canDelegate(inviter, storedPermissions(fresh))) fail(410, 'As permissões deste convite precisam ser revisadas pelo responsável. Solicite um novo convite.', 'invitation_unavailable');
      if (existing && activeMembership(fresh.workspace_id, existing.id)) fail(409, 'Você já participa desta conta de trabalho.', 'already_member');
      if (!existing) db.prepare('INSERT INTO auth_users VALUES (?,?,?,?,?,?,1,?,?)').run(id, fresh.email, name, salt, hash, 'user', clock(), clock());
      db.prepare(`INSERT INTO auth_memberships (workspace_id,user_id,role,name,active,created_at,job_role,permissions) VALUES (?,?,?,?,1,?,?,?)
        ON CONFLICT(workspace_id,user_id) DO UPDATE SET name=excluded.name,role=excluded.role,job_role=excluded.job_role,permissions=excluded.permissions,active=1,permission_revision=permission_revision+1`)
        .run(fresh.workspace_id, id, fresh.job_role === 'administrador' ? 'admin' : 'agent', name, clock(), fresh.job_role, fresh.permissions);
      db.prepare("UPDATE auth_invitations SET status='accepted',accepted_at=?,accepted_by=? WHERE id=? AND status='pending'").run(clock(), id, fresh.id);
      db.prepare('DELETE FROM auth_attempts WHERE peer=?').run(key.scoped);
      const record = identityRecord(id), user = userFrom({ user_id: id, workspace_id: fresh.workspace_id });
      if (mfa.requiresProof(user) && !mfa.proofValid(current)) return { record, workspaceId: user.workspaceId };
      return createSession(request, id, user.workspaceId, { proof: current });
    });
    return result.record ? completeAccess('invitation', result.record, result.workspaceId, request) : result;
  }

  return { invitations, createInvitation, resendInvitation, revokeInvitation, inspectInvitation, acceptInvitation, markInvitationDelivery };
}
