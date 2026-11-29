import { createHmac, randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AuthError, equalHex, normalizedEmail, passwordHash } from '../auth.js';
import { hashAuthToken } from '../auth-session.js';
import { isLegacyActorId } from './import-memberships.js';
import { isPostgresWorkspaceId, withPostgresTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const defaultWorkspace = 'default';
const loginWindow = 15 * 60 * 1000;
const envelopeColumns = 'envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext';
const envelopeFields = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const scope = (tx, setting, value) => tx.query('SELECT pg_catalog.set_config($1,$2,true)', [setting, value]);
const identityContext = (id, lookup) => ({ workspaceId: defaultWorkspace, purpose: 'auth-identity', recordId: JSON.stringify([id, lookup]) });
const workspaceContext = id => ({ workspaceId: id, purpose: 'auth-workspace', recordId: id });
export const membershipContext = (workspaceId, userId) => ({ workspaceId, purpose: 'auth-membership', recordId: userId });

function mismatch() {
  return Object.assign(new Error('A identidade PostgreSQL diverge da cópia aceita.'), { code: 'DEMO_IDENTITY_MISMATCH' });
}

export function createDemoAuthIdentity({ pool, keyProvider, directory, ownerEmail, clock = Date.now }) {
  const encryption = createRecordEncryption(keyProvider);
  const dummySalt = randomBytes(16).toString('hex');
  const dummyHash = randomBytes(64).toString('hex');

  async function authIndex(purpose, input) {
    const { key } = await keyProvider.getActiveKey({ workspaceId: defaultWorkspace, purpose });
    try { return createHmac('sha256', key).update(JSON.stringify(input)).digest('hex'); }
    finally { key.fill(0); }
  }

  async function openUser(row) {
    if (!row) return null;
    const user = await encryption.open(identityContext(row.id, row.login_digest), row);
    if (user.id !== row.id || await authIndex('auth-email-index', user.email) !== row.login_digest) throw mismatch();
    return user;
  }

  async function readUser(tx, id) {
    await scope(tx, 'crm.auth_actor', id);
    const { rows: [row] } = await tx.query(`SELECT id,login_digest,${envelopeColumns} FROM crm.auth_identity WHERE id=$1`, [id]);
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
    const { rows } = await tx.query(`SELECT workspace_id AS "workspaceId",user_id AS "userId",${envelopeColumns}
      FROM crm.auth_workspace_membership WHERE ($1::text IS NULL OR user_id=$1)
        AND ($2::text IS NULL OR workspace_id=$2) ORDER BY workspace_id COLLATE "C",user_id COLLATE "C"${lock ? ' FOR SHARE' : ''}`,
    [userId, workspaceId]);
    const memberships = [];
    for (const row of rows) {
      const membership = await encryption.open(membershipContext(row.workspaceId, row.userId), row);
      if (row.workspaceId !== membership.workspaceId || row.userId !== membership.userId) throw mismatch();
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

  async function compareSnapshot(tx, snapshot, workspaces) {
    if (!isDeepStrictEqual(workspaces, snapshot.workspaces)) throw mismatch();
    const { rows: [{ total }] } = await tx.query('SELECT crm.auth_identity_count() AS total');
    if (total !== String(snapshot.users.length)) throw mismatch();
    for (const user of snapshot.users) {
      if (!isDeepStrictEqual(await readUser(tx, user.id), user)) throw mismatch();
    }
    for (const workspace of workspaces) {
      const memberships = await readMemberships(tx, { workspaceId: workspace.id });
      if (!isDeepStrictEqual(memberships, snapshot.memberships.filter(member => member.workspaceId === workspace.id))) throw mismatch();
    }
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

  async function openRuntime() {
    const workspaces = await withPostgresTransaction(pool, async tx => {
      const catalog = await readWorkspaces(tx);
      const owner = await readUser(tx, 'owner');
      const [member] = await readMemberships(tx, { workspaceId: defaultWorkspace, userId: 'owner' });
      if (!owner?.active || owner.email !== ownerEmail || !owner.passwordHash || !member?.active || !member.protectedOwner
        || !catalog.some(row => row.id === defaultWorkspace)) throw mismatch();
      return catalog.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    });
    const workspaceById = new Map(workspaces.map(row => [row.id, row]));

    async function readActor(tx, workspaceId, userId, lock = false) {
      const [member] = await readMemberships(tx, { workspaceId, userId, lock });
      const profile = member?.active && await readUser(tx, userId);
      return { user: userDto(member, profile, workspaceById.get(workspaceId)), profile };
    }

    async function verifyPasswordIdentity(data, request) {
      const email = normalizedEmail(data?.email);
      const address = String(request?.socket?.remoteAddress ?? 'local').slice(0, 128);
      const peer = await authIndex('auth-rate-index', ['peer', address]);
      const subject = await authIndex('auth-rate-index', ['login', address, email]);
      const loginDigest = await authIndex('auth-email-index', email);
      const result = await withPostgresTransaction(pool, async tx => {
        await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))', [peer]);
        await scope(tx, 'crm.auth_rate_peer', peer);
        await scope(tx, 'crm.auth_rate_subject', subject);
        const now = clock();
        const cutoff = now - loginWindow;
        const { rows: attempts } = await tx.query('SELECT rate_key,attempt_count FROM crm.auth_login_attempts WHERE started_at > $1', [cutoff]);
        if (attempts.some(row => row.attempt_count >= (row.rate_key === peer ? 500 : 10))) return 'limited';
        await scope(tx, 'crm.auth_login', loginDigest);
        const { rows: [row] } = await tx.query(`SELECT id,login_digest,${envelopeColumns} FROM crm.auth_identity WHERE login_digest=$1`, [loginDigest]);
        const profile = await openUser(row);
        const password = data?.password;
        const validPassword = typeof password === 'string' && password.length <= 256
          && equalHex(passwordHash(password, profile?.salt ?? dummySalt), profile?.passwordHash ?? dummyHash);
        async function reject(reason) {
          await tx.query(`INSERT INTO crm.auth_login_attempts (rate_key,attempt_count,started_at) VALUES ($1,1,$3),($2,1,$3)
            ON CONFLICT (rate_key) DO UPDATE SET
            attempt_count=CASE WHEN auth_login_attempts.started_at > $4 THEN auth_login_attempts.attempt_count+1 ELSE 1 END,
            started_at=CASE WHEN auth_login_attempts.started_at > $4 THEN auth_login_attempts.started_at ELSE EXCLUDED.started_at END`,
          [peer, subject, now, cutoff]);
          return reason;
        }
        if (!validPassword || !profile?.active || !profile.passwordHash) return reject('denied');
        const memberships = (await readMemberships(tx, { userId: profile.id })).filter(member => member.active);
        const member = memberships.find(item => item.workspaceId === data.workspaceId)
          ?? workspaces.map(workspace => memberships.find(item => item.workspaceId === workspace.id)).find(Boolean);
        if (!member) return reject('no-workspace');
        const installation = profile.id === 'owner' ? profile : await readUser(tx, 'owner');
        await tx.query('DELETE FROM crm.auth_login_attempts WHERE rate_key=$1', [subject]);
        return accessIdentity(userDto(member, profile, workspaceById.get(member.workspaceId)), profile, installation);
      });
      if (result === 'limited') throw new AuthError(429, 'Muitas tentativas de acesso. Aguarde 15 minutos antes de tentar novamente.');
      if (result === 'denied') throw new AuthError(401, 'E-mail ou senha incorretos.', 'invalid_credentials');
      if (result === 'no-workspace') throw new AuthError(403, 'Este usuário não possui acesso a uma conta de trabalho ativa.');
      return result;
    }

    return {
      status: () => ({ initialized: true, setupRequired: false }),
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
      browserIdentity: (workspaceId, userId) => withPostgresTransaction(pool, async tx => {
        const { user, profile } = await readActor(tx, workspaceId, userId);
        if (!user) return null;
        const installation = userId === 'owner' ? profile : await readUser(tx, 'owner');
        return accessIdentity(user, profile, installation);
      }),
      verifyPasswordIdentity
    };
  }

  return {
    openRuntime,
    importSnapshot: snapshot => withPostgresTransaction(pool, async tx => {
      await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const workspaces = await readWorkspaces(tx);
      if (workspaces.length) await compareSnapshot(tx, snapshot, workspaces);
      else {
        await putSnapshot(tx, snapshot);
        await compareSnapshot(tx, snapshot, await readWorkspaces(tx));
      }
      return { users: snapshot.users.length, workspaces: snapshot.workspaces.length, memberships: snapshot.memberships.length,
        replayed: workspaces.length > 0 };
    }),
    async assertReturnSnapshot(snapshot) {
      await withPostgresTransaction(pool, async tx => {
        await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        await compareSnapshot(tx, snapshot, await readWorkspaces(tx));
      });
    }
  };
}
