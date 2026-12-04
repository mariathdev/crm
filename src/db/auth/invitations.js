import { randomBytes, randomUUID } from 'node:crypto';
import { AuthError, invitationGrant, isCanonicalIdentityEmail, nameFor, normalizedEmail } from '../../auth/index.js';
import { hashAuthToken } from '../../auth/session.js';
import { canDelegate, hasPermission, permissionCatalog, roles } from '../../auth/permissions.js';
import { isPostgresWorkspaceId, withPostgresTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';
import { closeInvitationDelivery, reconcileInterruptedInvitationDelivery, reserveInvitationDelivery } from './invitation-delivery.js';

const invitationLifetime = 48 * 60 * 60 * 1000;
const activeLimit = 500;
const historyLimit = 50;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const columns = 'workspace_id,id,token_hash,status,created_at,expires_at,accepted_by,delivery_attempt_id,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext';
const envelopeValues = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const context = row => ({ workspaceId: row.workspace_id, purpose: 'auth-invitation', recordId: JSON.stringify([
  row.id, row.token_hash, row.status, String(row.created_at), String(row.expires_at), row.accepted_by,
  ...(row.delivery_attempt_id ? [row.delivery_attempt_id] : [])
]) });
const scope = (tx, workspaceId) => tx.query("SELECT pg_catalog.set_config('crm.workspace_id',$1,true)", [workspaceId]);
const unavailable = () => new AuthError(410, 'Este convite expirou, foi cancelado ou já foi utilizado. Solicite um novo convite.', 'invitation_unavailable');
const notFound = () => new AuthError(404, 'Convite não encontrado nesta empresa.');
const manager = actor => {
  if (!hasPermission(actor, 'team.manage')) throw new AuthError(403, 'Seu acesso não permite gerenciar os convites desta empresa.', 'permission_denied');
  return actor;
};
const deliveryStates = { started: 'sending', declined: 'failed', uncertain: 'uncertain' };
const deliveryErrors = {
  declined: 'O relay recusou o convite. Verifique o destinatário antes de reenviar.',
  uncertain: 'O relay não confirmou o envio. Confira a entrega antes de gerar um novo link.'
};
const declinedCodes = new Set(['smtp_not_accepted', 'smtp_authentication', 'smtp_tls', 'invalid_mail_address', 'invalid_invitation_url', 'invitation_expired']);

function metadata(row, value, workspace, now, publicView) {
  const { email, name, jobRole, permissions, inviterId, inviterName, acceptedAt, deliveredAt } = value;
  const result = { id: row.id, name, email, jobRole, permissions, workspaceId: row.workspace_id,
    workspaceName: workspace.name, expiresAt: Number(row.expires_at), invitedByName: inviterName,
    roleLabel: roles.find(role => role.id === jobRole)?.label,
    permissionLabels: permissionCatalog.filter(item => permissions.includes(item.id)).map(item => item.label) };
  return publicView ? result : { ...result, status: row.status === 'pending' && Number(row.expires_at) <= now ? 'expired' : row.status,
    createdAt: Number(row.created_at), acceptedAt, invitedBy: inviterId,
    deliveryStatus: deliveredAt ? 'sent' : deliveryStates[row.delivery_state] ?? 'not_sent',
    lastSentAt: deliveredAt, deliveryError: deliveryErrors[row.delivery_state] ?? null };
}

export function createPostgresInvitations({ writePool, keyProvider, identity, allowsRecipient = address => address.endsWith('.test'), clock = Date.now }) {
  const encryption = createRecordEncryption(keyProvider);

  async function open(row) {
    const value = await encryption.open(context(row), row);
    const tokenMatches = typeof value.token === 'string' && tokenPattern.test(value.token) && hashAuthToken(value.token) === row.token_hash;
    const shouldHoldToken = row.status === 'pending' && value.deliveredAt === null && !row.delivery_attempt_id;
    if (shouldHoldToken ? !tokenMatches : value.token !== null) {
      throw new Error('O segredo cifrado diverge do convite PostgreSQL.');
    }
    return value;
  }

  async function readById(tx, workspaceId, id) {
    if (!uuid.test(id)) throw notFound();
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.auth_invitations WHERE workspace_id=$1 AND id=$2`, [workspaceId, id]);
    if (!row) throw notFound();
    return row;
  }

  async function save(tx, row, value, previous) {
    const fields = envelopeValues(await encryption.seal(context(row), value));
    if (!previous) {
      await tx.query(`INSERT INTO crm.auth_invitations (workspace_id,id,token_hash,status,created_at,expires_at,accepted_by,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [row.workspace_id,row.id,row.token_hash,row.status,row.created_at,row.expires_at,row.accepted_by,...fields]);
      return;
    }
    const changed = await tx.query(`UPDATE crm.auth_invitations SET token_hash=$3,status=$4,expires_at=$5,accepted_by=$6,
      envelope_version=$7,key_id=$8,nonce=$9,tag=$10,ciphertext=$11,delivery_attempt_id=$12
      WHERE workspace_id=$1 AND id=$2 AND token_hash=$13 AND status='pending'`,
    [row.workspace_id,row.id,row.token_hash,row.status,row.expires_at,row.accepted_by,...fields,row.delivery_attempt_id ?? null,previous.token_hash]);
    if (changed.rowCount !== 1) throw unavailable();
  }

  async function withManager(requireActor, operation) {
    return withPostgresTransaction(writePool, async tx => {
      const actor = manager(await requireActor(tx));
      await scope(tx, actor.workspaceId);
      return operation(tx, actor);
    });
  }

  async function issue(tx, actor, input, current) {
    const workspaceId = actor.workspaceId, now = clock();
    const name = nameFor(input.name), email = normalizedEmail(input.email);
    if (!name.isWellFormed() || !isCanonicalIdentityEmail(email) || email.length > 254 || !allowsRecipient(email)) {
      throw new AuthError(400, 'Informe um nome válido e um endereço de e-mail autorizado.');
    }
    const grant = invitationGrant(actor, input);
    const profile = await identity.invitationProfile(tx, email);
    if (profile && await identity.hasInvitationMembership(tx, workspaceId, profile.id)) {
      throw new AuthError(409, 'Este usuário já está na equipe. Edite o acesso pela lista de membros.', 'already_member');
    }
    const { rows } = await tx.query(`SELECT ${columns} FROM crm.auth_invitations
      WHERE workspace_id=$1 AND status='pending' AND expires_at>$2 AND id IS DISTINCT FROM $3::uuid LIMIT $4`,
    [workspaceId, now, current?.id ?? null, activeLimit]);
    for (const row of rows) {
      if ((await open(row)).email === email) throw new AuthError(409, 'Já existe um convite pendente para este e-mail.', 'invitation_pending');
    }
    if (rows.length === activeLimit) throw new AuthError(409, 'Esta empresa atingiu o limite de convites pendentes.');
    const token = randomBytes(32).toString('base64url');
    const row = { workspace_id: workspaceId, id: current?.id ?? randomUUID(), token_hash: hashAuthToken(token),
      status: 'pending', created_at: current?.created_at ?? now, expires_at: now + invitationLifetime, accepted_by: null };
    const value = { name, email, ...grant, inviterId: actor.id, inviterName: actor.name, token, acceptedAt: null, deliveredAt: null };
    await save(tx, row, value, current);
    return { invitation: metadata(row, value, actor.workspace, now), issuedVersion: row.token_hash };
  }

  async function checkInviter(tx, row, value) {
    const inviter = await identity.workspaceUser(row.workspace_id, value.inviterId, tx);
    return hasPermission(inviter, 'team.manage') && canDelegate(inviter, value.permissions);
  }

  async function deliveryState(tx, row) {
    const { rows: [record] } = await tx.query(`SELECT state FROM crm.auth_invitation_delivery_attempts
      WHERE workspace_id=$1 AND invitation_id=$2 AND token_hash=$3 AND attempt_id=$4`,
    [row.workspace_id, row.id, row.token_hash, row.delivery_attempt_id]);
    return record?.state;
  }

  async function publicAction(data, request, action) {
    const { workspaceId, token } = data ?? {};
    const checked = isPostgresWorkspaceId(workspaceId) && typeof token === 'string' && tokenPattern.test(token);
    const hash = checked ? hashAuthToken(token) : null;
    const result = await withPostgresTransaction(writePool, async tx => {
      const attempt = await identity.guardAttempts(tx, request, 'invitation', hash ?? 'invalid');
      async function reject(error = unavailable()) {
        await attempt.count();
        return { error };
      }
      const workspace = checked && identity.getWorkspace(workspaceId);
      if (!workspace) return reject();
      await scope(tx, workspaceId);
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.auth_invitations
        WHERE workspace_id=$1 AND token_hash=$2 AND status='pending' AND expires_at>$3`, [workspaceId,hash,clock()]);
      if (!row) return reject();
      const value = await open(row);
      if (value.deliveredAt === null || !await checkInviter(tx, row, value)) return reject();
      if (row.delivery_attempt_id && await deliveryState(tx, row) !== 'accepted') return reject();
      if (!value.permissions.length) {
        return reject(new AuthError(409, 'Peça um novo convite com permissões de acesso.', 'invitation_no_permissions'));
      }
      const profile = await identity.invitationProfile(tx, value.email);
      return action(tx, row, value, profile, workspace, attempt, reject);
    });
    if (result.error) throw result.error;
    return result;
  }

  return {
    list: requireActor => withManager(requireActor, async (tx, actor) => {
      const now = clock();
      const { rows } = await tx.query(`SELECT ${columns},(SELECT state FROM crm.auth_invitation_delivery_attempts a
        WHERE a.workspace_id=i.workspace_id AND a.invitation_id=i.id AND a.token_hash=i.token_hash AND a.attempt_id=i.delivery_attempt_id) AS delivery_state
        FROM crm.auth_invitations i WHERE workspace_id=$1
        ORDER BY (status='pending' AND expires_at>$2) DESC,created_at DESC,id LIMIT $3`, [actor.workspaceId, now, activeLimit + historyLimit]);
      const invitations = [];
      for (const row of rows) invitations.push(metadata(row, await open(row), actor.workspace, now));
      return { invitations };
    }),
    create: (data, requireActor) => withManager(requireActor, (tx, actor) => issue(tx, actor, data ?? {})),
    resend: (id, requireActor) => withManager(requireActor, async (tx, actor) => {
      const row = await readById(tx, actor.workspaceId, id);
      if (row.status !== 'pending') throw new AuthError(409, 'Este convite já foi aceito ou revogado.');
      if (row.delivery_attempt_id && await deliveryState(tx, row) === 'started') {
        throw new AuthError(409, 'Aguarde a confirmação do relay ou revogue o convite.', 'invitation_sending');
      }
      return issue(tx, actor, await open(row), row);
    }),
    revoke: (id, requireActor) => withManager(requireActor, async (tx, actor) => {
      const row = await readById(tx, actor.workspaceId, id);
      const value = await open(row);
      if (row.status === 'accepted') throw new AuthError(409, 'Este convite já foi aceito. Edite o acesso pela lista de membros.');
      if (row.status === 'pending') await save(tx, { ...row, status: 'revoked' }, { ...value, token: null }, row);
      return { invitation: metadata({ ...row, status: 'revoked' }, value, actor.workspace, clock()) };
    }),
    inspect: (data, request) => publicAction(data, request, async (tx, row, value, profile, workspace) => ({
      invitation: metadata(row, value, workspace, clock(), true), existingUser: Boolean(profile), authenticatedAsRecipient: false
    })),
    accept: (data, request, finish) => publicAction(data, request, async (tx, row, value, profile, workspace, attempt, reject) => {
      if (profile && !identity.verifyInvitationPassword(profile, data?.password)) {
        return reject(new AuthError(401, 'A senha atual não confere.', 'invalid_credentials'));
      }
      if (profile && await identity.hasInvitationMembership(tx, row.workspace_id, profile.id)) {
        return reject(new AuthError(409, 'Você já está na equipe. Consulte o responsável pela empresa.', 'already_member'));
      }
      const name = data.name === undefined ? value.name : nameFor(data.name);
      if (!name.isWellFormed()) throw new AuthError(400, 'Informe um nome válido.', 'invalid_invitation_name');
      const member = await identity.acceptInvitation(tx, workspace.id, { ...value, name }, profile, data.password);
      await save(tx, { ...row, status: 'accepted', accepted_by: member.user.id }, { ...value, token: null, acceptedAt: clock() }, row);
      await attempt.clear();
      return { ...await finish(member, tx), acceptedInvitation: { id: row.id } };
    }),
    async deliver(workspaceId, id, issuedVersion, requireActor, transport) {
      return withManager(requireActor, async (tx, actor) => {
        if (actor.workspaceId !== workspaceId) throw notFound();
        const row = await readById(tx, workspaceId, id);
        const value = await open(row);
        if (value.inviterId !== actor.id || row.status !== 'pending' || row.token_hash !== issuedVersion || Number(row.expires_at) <= clock()
          || !await checkInviter(tx, row, value)) throw unavailable();
        if (value.deliveredAt === null) {
          await transport({ ...metadata(row, value, actor.workspace, clock(), true), token: value.token });
          value.deliveredAt = clock();
          value.token = null;
          await save(tx, row, value, row);
        }
        return { invitation: metadata(row, value, actor.workspace, clock()) };
      });
    },
    async deliverWithRelay(workspaceId, id, version, requireActor, relay) {
      const reserved = await withManager(requireActor, async (tx, actor) => {
        if (actor.workspaceId !== workspaceId) throw notFound();
        const row = await readById(tx, workspaceId, id);
        const value = await open(row);
        const now = clock();
        if (value.inviterId !== actor.id || row.status !== 'pending' || row.token_hash !== version || value.deliveredAt !== null
          || row.delivery_attempt_id || Number(row.expires_at) <= now || !await checkInviter(tx, row, value)) throw unavailable();
        const attemptId = await reserveInvitationDelivery(tx, row, now);
        if (!attemptId) throw unavailable();
        await save(tx, { ...row, delivery_attempt_id: attemptId }, { ...value, token: null }, row);
        return { attemptId, message: { ...metadata(row, value, actor.workspace, now, true), token: value.token } };
      });
      let outcome;
      try {
        const authorize = async () => {
          try {
            return await withManager(requireActor, async (tx, actor) => {
              if (actor.workspaceId !== workspaceId) return false;
              const row = await readById(tx, workspaceId, id);
              const value = await open(row);
              return value.inviterId === actor.id && row.status === 'pending' && row.token_hash === version
                && row.delivery_attempt_id === reserved.attemptId && Number(row.expires_at) > clock()
                && await deliveryState(tx, row) === 'started' && await checkInviter(tx, row, value);
            });
          } catch (error) {
            if (error instanceof AuthError && [401, 403, 404, 409].includes(error.status)) return false;
            throw error;
          }
        };
        const receipt = await relay({ ...reserved.message, authorize });
        outcome = receipt?.accepted === true ? 'accepted' : 'uncertain';
      } catch (error) {
        outcome = error?.smtpRejected === true || declinedCodes.has(error?.code) ? 'declined' : 'uncertain';
      }
      return withPostgresTransaction(writePool, async tx => {
        await scope(tx, workspaceId);
        const row = await readById(tx, workspaceId, id);
        const value = await open(row);
        const current = row.status === 'pending' && row.token_hash === version && row.delivery_attempt_id === reserved.attemptId
          && Number(row.expires_at) > clock() && await checkInviter(tx, row, value);
        const now = clock();
        const disposition = current ? outcome : 'obsolete';
        const closed = await closeInvitationDelivery(tx, { workspaceId, id, attemptId: reserved.attemptId, version }, disposition, now);
        if (!current || !closed) return { stale: true };
        if (disposition === 'accepted') {
          value.deliveredAt = now;
          value.token = null;
          await save(tx, row, value, row);
        }
        return { invitation: metadata({ ...row, delivery_state: disposition }, value, identity.getWorkspace(workspaceId), now) };
      });
    },
    async reconcileRelay() {
      for (const { id } of identity.allWorkspaces()) {
        await withPostgresTransaction(writePool, async tx => {
          await scope(tx, id);
          await reconcileInterruptedInvitationDelivery(tx, id, clock());
        });
      }
    },
    async revokeRestoredPending(tx) {
      const revoked = [];
      const now = clock();
      for (const { id: workspaceId } of identity.allWorkspaces()) {
        await scope(tx, workspaceId);
        const { rows } = await tx.query(`SELECT ${columns} FROM crm.auth_invitations
          WHERE workspace_id=$1 AND status='pending' AND expires_at>$2`, [workspaceId, now]);
        for (const row of rows) {
          const value = await open(row);
          await save(tx, { ...row, status: 'revoked' }, { ...value, token: null }, row);
          if (row.delivery_attempt_id) {
            await closeInvitationDelivery(tx, { workspaceId, id: row.id, attemptId: row.delivery_attempt_id, version: row.token_hash },
              'obsolete', now);
          }
          revoked.push(row.id);
        }
      }
      return revoked;
    }
  };
}
