import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AuthError, equalHex, nameFor, normalizedEmail, passwordHash, updatedTeamMembership } from '../../auth/index.js';
import { hashAuthToken } from '../../auth/session.js';
import { allPermissions, hasPermission } from '../../auth/permissions.js';
import { isLegacyActorId } from '../import/memberships.js';
import { isPostgresWorkspaceId, withPostgresTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const defaultWorkspace = 'default';
const loginWindow = 15 * 60 * 1000;
const envelopeColumns = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const envelopeFields = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const scope = (tx, setting, value) => tx.query('SELECT pg_catalog.set_config($1,$2,true)', [setting, value]);
const identityContext = (id, lookup) => ({ workspaceId: defaultWorkspace, purpose: 'auth-identity', recordId: JSON.stringify([id, lookup]) });
const workspaceContext = id => ({ workspaceId: id, purpose: 'auth-workspace', recordId: id });
const creationContext = (id, founder) => ({ workspaceId: id, purpose: 'auth-workspace-creation', recordId: founder });
const membershipContext = (workspaceId, userId) => ({ workspaceId, purpose: 'auth-membership', recordId: userId });
const historyContext = (workspaceId, userId, revision) => ({
  workspaceId, purpose: 'auth-membership-history', recordId: JSON.stringify([userId, String(revision)])
});

function mismatch() {
  return Object.assign(new Error('A identidade PostgreSQL diverge da cópia aceita.'), { code: 'DEMO_IDENTITY_MISMATCH' });
}

function matchesSourceMembership(source, target) {
  // The 047 import predated the team listing and did not capture creation time.
  if (Object.hasOwn(target, 'createdAt')) return isDeepStrictEqual(source, target);
  const { createdAt, ...fields } = source;
  return isDeepStrictEqual(fields, target);
}

export function createDemoAuthIdentity({ pool, writePool, keyProvider, directory, ownerEmail, assertWorkspaceSeed, clock = Date.now }) {
  const encryption = createRecordEncryption(keyProvider);
  const dummySalt = randomBytes(16).toString('hex');
  const dummyHash = randomBytes(64).toString('hex');

  async function authIndex(purpose, input) {
    const { key } = await keyProvider.getActiveKey({ workspaceId: defaultWorkspace, purpose });
    try { return createHmac('sha256', key).update(JSON.stringify(input)).digest('hex'); }
    finally { key.fill(0); }
  }

  async function guardAttempts(tx, request, kind, subjectId, { peerKind = 'peer' } = {}) {
    const address = String(request?.socket?.remoteAddress ?? 'local').slice(0, 128);
    const peer = await authIndex('auth-rate-index', [peerKind, address]);
    const subject = await authIndex('auth-rate-index', [kind, address, subjectId]);
    await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))', [peer]);
    await scope(tx, 'crm.auth_rate_peer', peer);
    await scope(tx, 'crm.auth_rate_subject', subject);
    const now = clock();
    const cutoff = now - loginWindow;
    const { rows: attempts } = await tx.query('SELECT rate_key,attempt_count FROM crm.auth_login_attempts WHERE started_at > $1', [cutoff]);
    if (attempts.some(row => row.attempt_count >= (row.rate_key === peer ? 500 : 10))) {
      throw new AuthError(429, 'Muitas tentativas de acesso. Aguarde 15 minutos antes de tentar novamente.');
    }
    return {
      count: () => tx.query(`INSERT INTO crm.auth_login_attempts (rate_key,attempt_count,started_at) VALUES ($1,1,$3),($2,1,$3)
        ON CONFLICT (rate_key) DO UPDATE SET
        attempt_count=CASE WHEN auth_login_attempts.started_at > $4 THEN auth_login_attempts.attempt_count+1 ELSE 1 END,
        started_at=CASE WHEN auth_login_attempts.started_at > $4 THEN auth_login_attempts.started_at ELSE EXCLUDED.started_at END`,
      [peer, subject, now, cutoff]),
      async clear(relatedKind = kind) {
        const key = relatedKind === kind ? subject : await authIndex('auth-rate-index', [relatedKind, address, subjectId]);
        await scope(tx, 'crm.auth_rate_subject', key);
        await tx.query('DELETE FROM crm.auth_login_attempts WHERE rate_key=$1', [key]);
      }
    };
  }

  async function openUser(row) {
    if (!row) return null;
    const user = await encryption.open(identityContext(row.id, row.login_digest), row);
    if (user.id !== row.id || String(user.passwordRevision ?? 1) !== row.password_revision
      || await authIndex('auth-email-index', user.email) !== row.login_digest) throw mismatch();
    return user;
  }

  async function readUser(tx, id) {
    await scope(tx, 'crm.auth_actor', id);
    const { rows: [row] } = await tx.query(`SELECT id,login_digest,password_revision,${envelopeColumns} FROM crm.auth_identity WHERE id=$1`, [id]);
    return openUser(row);
  }

  async function readWorkspaces(tx) {
    const { rows } = await tx.query(`SELECT id,${envelopeColumns} FROM crm.auth_workspace_catalog ORDER BY id COLLATE "C"`);
    const workspaces = [];
    for (const row of rows) {
      const workspace = await encryption.open(workspaceContext(row.id), row);
      if (row.id !== workspace.id) throw mismatch();
      workspaces.push(workspace);
    }
    return workspaces;
  }

  async function readMemberships(tx, { userId = null, workspaceId = null, lock = false }) {
    if (userId !== null) await scope(tx, 'crm.auth_actor', userId);
    if (workspaceId !== null) await scope(tx, 'crm.workspace_id', workspaceId);
    const { rows } = await tx.query(`SELECT member.workspace_id AS "workspaceId",member.user_id AS "userId",${envelopeColumns},
      (SELECT history.revision FROM crm.auth_membership_history history
        WHERE history.workspace_id=member.workspace_id AND history.user_id=member.user_id
        ORDER BY history.revision DESC LIMIT 1) AS "latestRevision"
      FROM crm.auth_workspace_membership member WHERE ($1::text IS NULL OR member.user_id=$1)
        AND ($2::text IS NULL OR member.workspace_id=$2)
        ORDER BY member.workspace_id COLLATE "C",member.user_id COLLATE "C"${lock ? ' FOR SHARE OF member' : ''}`,
    [userId, workspaceId]);
    const memberships = [];
    for (const row of rows) {
      const membership = await encryption.open(membershipContext(row.workspaceId, row.userId), row);
      if (row.workspaceId !== membership.workspaceId || row.userId !== membership.userId
        || (row.latestRevision !== null && row.latestRevision !== String(membership.permissionRevision))) throw mismatch();
      memberships.push(membership);
    }
    return memberships;
  }

  async function putSnapshot(tx, snapshot) {
    for (const workspace of snapshot.workspaces) {
      const sealed = await encryption.seal(workspaceContext(workspace.id), workspace);
      await tx.query(`INSERT INTO crm.auth_workspace_catalog (id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6)`, [workspace.id, ...envelopeFields(sealed)]);
    }
    for (const user of snapshot.users) {
      const loginDigest = await authIndex('auth-email-index', user.email);
      const sealed = await encryption.seal(identityContext(user.id, loginDigest), user);
      await scope(tx, 'crm.auth_actor', user.id);
      await tx.query(`INSERT INTO crm.auth_identity (id,login_digest,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [user.id, loginDigest, ...envelopeFields(sealed)]);
    }
    for (const membership of snapshot.memberships) {
      const { workspaceId, userId } = membership;
      const sealed = await encryption.seal(membershipContext(workspaceId, userId), membership);
      await scope(tx, 'crm.workspace_id', workspaceId);
      await tx.query(`INSERT INTO crm.auth_workspace_membership (workspace_id,user_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [workspaceId, userId, ...envelopeFields(sealed)]);
    }
  }

  async function readMembershipHistory(tx, workspaceId) {
    const { rows } = await tx.query(`SELECT user_id AS "userId",revision,${envelopeColumns}
      FROM crm.auth_membership_history WHERE workspace_id=$1 ORDER BY user_id COLLATE "C",revision`, [workspaceId]);
    const byUser = new Map();
    for (const row of rows) {
      const entry = await encryption.open(historyContext(workspaceId, row.userId, row.revision), row);
      const { actorId, at, before, after } = entry ?? {};
      const history = byUser.get(row.userId) ?? [];
      if (!actorId || !isLegacyActorId(actorId) || typeof at !== 'string' || !Number.isFinite(Date.parse(at))
        || !Number.isSafeInteger(before?.permissionRevision) || before.permissionRevision < 1
        || !Number.isSafeInteger(after?.permissionRevision) || String(after.permissionRevision) !== row.revision
        || after.permissionRevision !== before.permissionRevision + 1
        || before.workspaceId !== workspaceId || after.workspaceId !== workspaceId
        || before.userId !== row.userId || after.userId !== row.userId || before.protectedOwner !== after.protectedOwner
        || before.createdAt !== after.createdAt
        || (history.length && !isDeepStrictEqual(history.at(-1).after, before))) throw mismatch();
      history.push({ before, after });
      byUser.set(row.userId, history);
    }
    return byUser;
  }

  async function verifyWorkspaceCreation(tx, workspace) {
    if (!workspace.catalogBatchId || !workspace.catalogPlanSha256) throw mismatch();
    await scope(tx, 'crm.workspace_id', workspace.id);
    const { rows: [row] } = await tx.query(`SELECT founder_id,${envelopeColumns} FROM crm.auth_workspace_creations
      WHERE workspace_id=$1`, [workspace.id]);
    if (!row) throw mismatch();
    const receipt = await encryption.open(creationContext(workspace.id, row.founder_id), row);
    const [member] = await readMemberships(tx, { workspaceId: workspace.id, userId: row.founder_id });
    if (receipt.founderId !== row.founder_id || !isDeepStrictEqual(receipt.workspace, workspace)
      || !member?.protectedOwner || !member.active || member.createdAt !== workspace.createdAt) throw mismatch();
    await assertWorkspaceSeed(tx, workspace);
  }

  async function compareSnapshot(tx, snapshot, workspaces, { returnChanges = false } = {}) {
    const expected = new Set(snapshot.workspaces.map(workspace => workspace.id));
    const imported = [];
    for (const workspace of workspaces) {
      if (expected.has(workspace.id)) {
        imported.push(workspace);
        continue;
      }
      if (returnChanges) {
        throw Object.assign(new Error('As empresas criadas no PostgreSQL exigem conciliação antes do retorno.'),
          { code: 'DEMO_WORKSPACE_RETURN_UNAVAILABLE' });
      }
      await verifyWorkspaceCreation(tx, workspace);
    }
    if (!isDeepStrictEqual(imported, snapshot.workspaces)) throw mismatch();
    const { rows: [{ total }] } = await tx.query('SELECT crm.auth_identity_count() AS total');
    if (total !== String(snapshot.users.length)) throw mismatch();
    for (const user of snapshot.users) {
      if (!isDeepStrictEqual(await readUser(tx, user.id), user)) throw mismatch();
    }
    const changes = [];
    for (const workspace of imported) {
      const memberships = await readMemberships(tx, { workspaceId: workspace.id });
      const source = snapshot.memberships.filter(member => member.workspaceId === workspace.id);
      if (memberships.length !== source.length) throw mismatch();
      if (!returnChanges) {
        if (!memberships.every((target, index) => matchesSourceMembership(source[index], target))) throw mismatch();
        continue;
      }
      const history = await readMembershipHistory(tx, workspace.id);
      for (const [index, after] of memberships.entries()) {
        const before = source[index];
        if (before.userId !== after.userId) throw mismatch();
        const entries = history.get(after.userId) ?? [];
        if (entries.length && !isDeepStrictEqual(entries.at(-1).after, after)) throw mismatch();
        if (matchesSourceMembership(before, after)) continue;
        if (!entries.length || ![entries[0].before, ...entries.map(entry => entry.after)].some(state => matchesSourceMembership(before, state))) throw mismatch();
        changes.push({ before, after });
      }
    }
    return changes;
  }

  function userDto(member, profile, workspace) {
    if (!member?.active || !profile?.active || !workspace) return null;
    return { id: profile.id, email: profile.email, name: member.name || profile.name,
      role: profile.globalRole === 'owner' ? 'owner' : member.role, workspaceId: workspace.id, workspaceRole: member.role,
      jobRole: member.jobRole, permissions: member.permissions, permissionRevision: member.permissionRevision,
      workspace: { id: workspace.id, name: workspace.name } };
  }

  function accessIdentity(user, profile, installation) {
    if (!user || !profile?.passwordHash || !installation?.active || !installation.passwordHash) return null;
    return { user, accessVersion: hashAuthToken(JSON.stringify([installation.passwordHash, profile.passwordHash, user.permissionRevision])) };
  }

  const memberDto = ({ userId, createdAt, ...membership }, profile) => ({ id: userId, email: profile.email, ...membership });

  async function openRuntime() {
    const workspaces = await withPostgresTransaction(pool, async tx => {
      const catalog = await readWorkspaces(tx);
      const owner = await readUser(tx, 'owner');
      const [member] = await readMemberships(tx, { workspaceId: defaultWorkspace, userId: 'owner' });
      if (!owner?.active || owner.email !== ownerEmail || !owner.passwordHash || !member?.active || !member.protectedOwner
        || !catalog.some(row => row.id === defaultWorkspace)) throw mismatch();
      for (const workspace of catalog) if (workspace.catalogBatchId) await verifyWorkspaceCreation(tx, workspace);
      return catalog.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    });
    const workspaceById = new Map(workspaces.map(row => [row.id, row]));

    function workspaceList(rows, memberships) {
      const active = new Map(memberships.filter(row => row.active).map(row => [row.workspaceId, row]));
      return rows.filter(workspace => active.has(workspace.id)).map(workspace => {
        const { role, jobRole, name } = active.get(workspace.id);
        return { id: workspace.id, name: workspace.name, role, jobRole, memberName: name };
      });
    }

    async function readActor(tx, workspaceId, userId, lock = false) {
      const [member] = await readMemberships(tx, { workspaceId, userId, lock });
      const profile = member?.active && await readUser(tx, userId);
      return { user: userDto(member, profile, workspaceById.get(workspaceId)), profile };
    }

    async function browserIdentityInTransaction(tx, workspaceId, userId) {
      const { user, profile } = await readActor(tx, workspaceId, userId);
      if (!user) return null;
      const installation = userId === 'owner' ? profile : await readUser(tx, 'owner');
      return accessIdentity(user, profile, installation);
    }

    async function invitationProfile(tx, email) {
      const loginDigest = await authIndex('auth-email-index', email);
      await scope(tx, 'crm.auth_login', loginDigest);
      const { rows: [row] } = await tx.query(`SELECT id,login_digest,password_revision,${envelopeColumns}
        FROM crm.auth_identity WHERE login_digest=$1`, [loginDigest]);
      return openUser(row);
    }

    function verifyInvitationPassword(profile, password) {
      return typeof password === 'string' && password.length <= 256
        && equalHex(passwordHash(password, profile?.salt ?? dummySalt), profile?.passwordHash ?? dummyHash)
        && Boolean(profile?.active && profile.passwordHash);
    }

    async function verifyPasswordIdentity(data, request, { strictWorkspace = false } = {}) {
      const email = normalizedEmail(data?.email);
      const result = await withPostgresTransaction(pool, async tx => {
        const attempt = await guardAttempts(tx, request, 'login', email);
        const profile = await invitationProfile(tx, email);
        async function reject(reason) {
          await attempt.count();
          return reason;
        }
        if (!verifyInvitationPassword(profile, data?.password)) return reject('denied');
        const memberships = (await readMemberships(tx, { userId: profile.id })).filter(member => member.active);
        const preferred = memberships.find(item => item.workspaceId === data.workspaceId);
        if (strictWorkspace && data.workspaceId !== undefined && !preferred) return reject('workspace-unavailable');
        const member = preferred
          ?? workspaces.map(workspace => memberships.find(item => item.workspaceId === workspace.id)).find(Boolean);
        if (!member) return reject('no-workspace');
        const installation = profile.id === 'owner' ? profile : await readUser(tx, 'owner');
        await attempt.clear();
        return accessIdentity(userDto(member, profile, workspaceById.get(member.workspaceId)), profile, installation);
      });
      if (result === 'denied') throw new AuthError(401, 'E-mail ou senha incorretos.', 'invalid_credentials');
      if (result === 'workspace-unavailable') throw new AuthError(403, 'Este usuário não possui acesso a esta conta de trabalho.', 'workspace_unavailable');
      if (result === 'no-workspace') throw new AuthError(403, 'Este usuário não possui acesso a uma conta de trabalho ativa.');
      return result;
    }

    return {
      status: () => ({ initialized: true, setupRequired: false }),
      invitationProfile,
      verifyInvitationPassword,
      async hasInvitationMembership(tx, workspaceId, userId) {
        const [member] = await readMemberships(tx, { workspaceId, userId });
        return Boolean(member);
      },
      async acceptInvitation(tx, workspaceId, { name, email, jobRole, permissions }, existing, password) {
        let profile = existing;
        if (!profile) {
          if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
            throw new AuthError(400, 'Escolha uma senha de 12 a 256 caracteres.', 'invalid_invitation_password');
          }
          const salt = randomBytes(16).toString('hex');
          profile = { id: randomUUID(), email, name, salt, passwordHash: passwordHash(password, salt), globalRole: 'user', active: true };
        }
        const membership = { workspaceId, userId: profile.id, role: jobRole === 'administrador' ? 'admin' : 'agent', name,
          active: true, createdAt: clock(), jobRole, permissions, protectedOwner: false, permissionRevision: 1 };
        await putSnapshot(tx, { workspaces: [], users: existing ? [] : [profile], memberships: [membership] });
        return browserIdentityInTransaction(tx, workspaceId, profile.id);
      },
      async createWorkspace(name, requireActor, seedWorkspace, publishWorkspace) {
        const checkedName = nameFor(name, 'Nome da conta');
        if (!checkedName.isWellFormed()) throw new AuthError(400, 'Informe um nome de conta válido.');
        const result = await withPostgresTransaction(writePool, async tx => {
          const user = await requireActor(tx);
          const memberships = await readMemberships(tx, { userId: user.id });
          if (memberships.filter(member => member.active).length >= 100) throw new AuthError(400, 'Use até 100 contas de trabalho por usuário.');
          const workspace = { id: randomUUID(), name: checkedName, createdAt: clock() };
          await scope(tx, 'crm.workspace_id', workspace.id);
          const catalog = await seedWorkspace(tx, workspace);
          workspace.catalogBatchId = catalog.batchId;
          workspace.catalogPlanSha256 = catalog.planSha256;
          const membership = { workspaceId: workspace.id, userId: user.id, role: 'admin', name: user.name, active: true,
            createdAt: workspace.createdAt, jobRole: 'administrador', permissions: [...allPermissions], protectedOwner: true, permissionRevision: 1 };
          await putSnapshot(tx, { workspaces: [workspace], users: [], memberships: [membership] });
          await scope(tx, 'crm.auth_actor', user.id);
          const record = await encryption.seal(creationContext(workspace.id, user.id), { workspace, founderId: user.id });
          await tx.query(`INSERT INTO crm.auth_workspace_creations (workspace_id,founder_id,envelope_version,key_id,nonce,tag,ciphertext)
            VALUES ($1,$2,$3,$4,$5,$6,$7)`, [workspace.id, user.id, ...envelopeFields(record)]);
          return { workspace, user, catalog, accounts: workspaceList([...workspaces, workspace], [...memberships, membership]) };
        });
        const { workspace, user, catalog, accounts } = result;
        workspaceById.set(workspace.id, workspace);
        workspaces.push(workspace);
        publishWorkspace(workspace.id, catalog);
        return { workspace: { id: workspace.id, name: workspace.name, createdAt: workspace.createdAt }, workspaces: accounts, user };
      },
      async changePassword(tx, userId, tokenHash, password) {
        if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
          throw new AuthError(400, 'Escolha uma senha de 12 a 256 caracteres.');
        }
        const profile = await readUser(tx, userId);
        if (!profile?.active) throw new AuthError(401, 'Entre na sua conta para continuar.');
        if (verifyInvitationPassword(profile, password)) throw new AuthError(400, 'Escolha uma senha diferente da atual.');
        const loginDigest = await authIndex('auth-email-index', profile.email);
        const passwordRevision = (profile.passwordRevision ?? 1) + 1;
        const salt = randomBytes(16).toString('hex');
        const record = await encryption.seal(identityContext(userId, loginDigest),
          { ...profile, passwordRevision, salt, passwordHash: passwordHash(password, salt) });
        await scope(tx, 'crm.password_change_token', tokenHash);
        const changed = await tx.query(`UPDATE crm.auth_identity SET password_revision=$2,
          envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7 WHERE id=$1`, [userId, passwordRevision, ...envelopeFields(record)]);
        if (changed.rowCount !== 1) throw new AuthError(409, 'A autorização da troca de senha mudou.');
      },
      async recoveryIdentity(tx, email, requiresProof) {
        const profile = await invitationProfile(tx, email);
        if (!profile?.active) return null;
        const memberships = (await readMemberships(tx, { userId: profile.id })).filter(member => member.active);
        const active = workspaces.flatMap(workspace => {
          const membership = memberships.find(item => item.workspaceId === workspace.id);
          const user = userDto(membership, profile, workspace);
          return user ? [user] : [];
        });
        const user = profile.id === 'owner' ? active.find(item => item.workspaceId === defaultWorkspace)
          : active.find(requiresProof) ?? active[0];
        const installation = profile.id === 'owner' ? profile : await readUser(tx, 'owner');
        return accessIdentity(user, profile, installation);
      },
      async recoverPassword(tx, { user }, { tokenHash, salt, verifier }) {
        const profile = await readUser(tx, user.id);
        const loginDigest = await authIndex('auth-email-index', profile.email);
        const passwordRevision = (profile.passwordRevision ?? 1) + 1;
        const record = await encryption.seal(identityContext(profile.id, loginDigest),
          { ...profile, passwordRevision, salt, passwordHash: verifier });
        await scope(tx, 'crm.auth_recovery_hash', tokenHash);
        const changed = await tx.query(`UPDATE crm.auth_identity SET password_revision=$1,
          envelope_version=$2,key_id=$3,nonce=$4,tag=$5,ciphertext=$6 WHERE id=$7`, [passwordRevision, ...envelopeFields(record), user.id]);
        if (changed.rowCount !== 1) throw new Error('A autorização de recuperação deixou de estar disponível.');
        return browserIdentityInTransaction(tx, user.workspaceId, profile.id);
      },
      getWorkspace: id => workspaceById.get(id),
      allWorkspaces: () => workspaces,
      workspaceDirectory(id) {
        if (!workspaceById.has(id)) throw new AuthError(404, 'Conta de trabalho não encontrada.');
        return id === defaultWorkspace ? directory : resolve(directory, 'workspaces', id);
      },
      async workspaceUser(workspaceId, userId, tx) {
        if (!isPostgresWorkspaceId(workspaceId) || !userId || !isLegacyActorId(userId)) return null;
        const { user } = tx ? await readActor(tx, workspaceId, userId, true)
          : await withPostgresTransaction(pool, connection => readActor(connection, workspaceId, userId));
        return user;
      },
      browserIdentity: (workspaceId, userId, tx) => tx ? browserIdentityInTransaction(tx, workspaceId, userId)
        : withPostgresTransaction(pool, connection => browserIdentityInTransaction(connection, workspaceId, userId)),
      team: (workspaceId, { activeOnly = false } = {}) => withPostgresTransaction(pool, async tx => {
        const memberships = await readMemberships(tx, { workspaceId });
        const members = activeOnly ? memberships.filter(membership => membership.active) : memberships;
        members.sort((a, b) => (a.createdAt ?? Number.MAX_SAFE_INTEGER) - (b.createdAt ?? Number.MAX_SAFE_INTEGER)
          || a.userId.localeCompare(b.userId));
        const result = [];
        for (const membership of members) {
          const profile = await readUser(tx, membership.userId);
          if (activeOnly && !profile?.active) continue;
          result.push(memberDto(membership, profile));
        }
        return result;
      }),
      updateTeamMember: ({ workspaceId, userId, data, requireActor }) => withPostgresTransaction(writePool, async tx => {
        const actor = await requireActor(tx);
        if (actor.workspaceId !== workspaceId || !hasPermission(actor, 'team.manage')) {
          throw new AuthError(403, 'Seu acesso não permite esta ação nesta empresa.', 'permission_denied');
        }
        const members = await readMemberships(tx, { workspaceId });
        const before = members.find(member => member.userId === userId);
        const after = updatedTeamMembership(actor, before, data, members);
        if (!Number.isSafeInteger(after.permissionRevision)) throw mismatch();
        const profile = await readUser(tx, userId);
        const sealed = await encryption.seal(membershipContext(workspaceId, userId), after);
        const audit = await encryption.seal(historyContext(workspaceId, userId, after.permissionRevision),
          { actorId: actor.id, at: new Date(clock()).toISOString(), before, after });
        const update = await tx.query(`UPDATE crm.auth_workspace_membership SET envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7
          WHERE workspace_id=$1 AND user_id=$2`, [workspaceId, userId, ...envelopeFields(sealed)]);
        if (update.rowCount !== 1) throw mismatch();
        await tx.query(`INSERT INTO crm.auth_membership_history (workspace_id,user_id,revision,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [workspaceId, userId, after.permissionRevision, ...envelopeFields(audit)]);
        return { member: memberDto(after, profile) };
      }),
      verifyPasswordIdentity,
      listWorkspaces: userId => withPostgresTransaction(pool, async tx => workspaceList(workspaces, await readMemberships(tx, { userId }))),
      guardAttempts
    };
  }

  return {
    openRuntime,
    importSnapshot: (snapshot, importFactors, { beforeFirstWrite } = {}) => withPostgresTransaction(writePool, async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const workspaces = await readWorkspaces(tx);
      if (workspaces.length) await compareSnapshot(tx, snapshot, workspaces);
      else {
        await beforeFirstWrite?.(tx);
        await putSnapshot(tx, snapshot);
        await compareSnapshot(tx, snapshot, await readWorkspaces(tx));
      }
      const factors = importFactors && await importFactors(tx, snapshot, { replayed: workspaces.length > 0 });
      return { users: snapshot.users.length, workspaces: snapshot.workspaces.length, memberships: snapshot.memberships.length, ...factors,
        replayed: workspaces.length > 0 };
    }),
    planReturnSnapshot(snapshot) {
      return withPostgresTransaction(pool, async tx => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        return compareSnapshot(tx, snapshot, await readWorkspaces(tx), { returnChanges: true });
      });
    }
  };
}
