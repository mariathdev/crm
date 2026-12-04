import { randomBytes } from 'node:crypto';
import { AuthError } from '../../auth/index.js';
import { hashAuthToken } from '../../auth/session.js';
import { withPostgresTransaction } from '../core/postgres.js';

const lifetime = 15 * 60 * 1000;
const cooldown = 60 * 1000;
const scope = (tx, userId) => tx.query("SELECT pg_catalog.set_config('crm.password_change_actor',$1,true)", [userId]);
const invalidCode = () => new AuthError(400, 'O código expirou ou não confere. Confira o e-mail ou solicite outro código.', 'password_change_code_invalid');

export function createPasswordChanges({ writePool, identity, relay, clock = Date.now }) {
  return {
    async request(data, request, requireActor) {
      const code = randomBytes(18).toString('base64url');
      const tokenHash = hashAuthToken(code);
      const result = await withPostgresTransaction(writePool, async tx => {
        const { user, hash, accessVersion } = await requireActor(tx);
        await scope(tx, user.id);
        const attempt = await identity.guardAttempts(tx, request, 'password-change-request', user.id, { peerKind: 'password-change-peer' });
        const profile = await identity.invitationProfile(tx, user.email);
        if (profile?.id !== user.id || !identity.verifyInvitationPassword(profile, data?.currentPassword)) {
          await attempt.count();
          return { error: new AuthError(401, 'Confira sua senha atual.', 'invalid_credentials') };
        }
        const now = clock();
        const expiresAt = now + lifetime;
        const { rowCount } = await tx.query(`INSERT INTO crm.auth_password_changes
          (user_id,session_hash,access_version,token_hash,created_at,expires_at,state)
          VALUES ($1,$2,$3,$4,$5,$6,'sending')
          ON CONFLICT (user_id) DO UPDATE SET session_hash=EXCLUDED.session_hash,access_version=EXCLUDED.access_version,
            token_hash=EXCLUDED.token_hash,created_at=EXCLUDED.created_at,expires_at=EXCLUDED.expires_at,state='sending'
          WHERE auth_password_changes.created_at <= $7`,
        [user.id, hash, accessVersion, tokenHash, now, expiresAt, now - cooldown]);
        if (!rowCount) return { error: new AuthError(429, 'Aguarde um minuto antes de solicitar outro código.', 'password_change_cooldown') };
        await attempt.clear();
        return { user, hash, accessVersion, expiresAt };
      });
      if (result.error) throw result.error;
      const stillAuthorized = async tx => {
        try {
          const current = await requireActor(tx);
          if (current.user.id !== result.user.id || current.user.email !== result.user.email
            || current.hash !== result.hash || current.accessVersion !== result.accessVersion) return false;
          await scope(tx, result.user.id);
          const { rowCount } = await tx.query(
            "SELECT 1 FROM crm.auth_password_changes WHERE user_id=$1 AND token_hash=$2 AND state='sending' AND expires_at>$3",
            [result.user.id, tokenHash, clock()]);
          return rowCount === 1;
        } catch (error) {
          if (error instanceof AuthError && [401, 403].includes(error.status)) return false;
          throw error;
        }
      };
      let accepted = false;
      try {
        accepted = (await relay({ email: result.user.email, code, expiresAt: result.expiresAt,
          authorize: () => withPostgresTransaction(writePool, stillAuthorized) }))?.accepted === true;
      } catch { /* Um resultado sem confirmação não autoriza a troca. */ }
      const changed = await withPostgresTransaction(writePool, async tx => {
        if (accepted && !await stillAuthorized(tx)) accepted = false;
        await scope(tx, result.user.id);
        return (await tx.query(`UPDATE crm.auth_password_changes SET state=$3
          WHERE user_id=$1 AND token_hash=$2 AND state='sending'`,
        [result.user.id, tokenHash, accepted ? 'accepted' : 'uncertain'])).rowCount === 1;
      });
      if (!accepted || !changed) throw new AuthError(502, 'O envio do código não foi confirmado. Aguarde um minuto e solicite outro.', 'password_change_delivery');
      return { accepted: true };
    },
    async confirm(data, request, requireActor) {
      const result = await withPostgresTransaction(writePool, async tx => {
        const { user, hash, accessVersion } = await requireActor(tx);
        await scope(tx, user.id);
        const attempt = await identity.guardAttempts(tx, request, 'password-change-confirm', user.id, { peerKind: 'password-change-peer' });
        const code = typeof data?.code === 'string' ? data.code.trim() : '';
        const tokenHash = /^[A-Za-z0-9_-]{24}$/.test(code) ? hashAuthToken(code) : null;
        const { rows: [challenge] } = await tx.query(`SELECT 1 FROM crm.auth_password_changes
          WHERE user_id=$1 AND session_hash=$2 AND access_version=$3 AND token_hash=$4
            AND state='accepted' AND expires_at>$5 FOR UPDATE`, [user.id, hash, accessVersion, tokenHash, clock()]);
        if (!challenge) {
          await attempt.count();
          return { error: invalidCode() };
        }
        await identity.changePassword(tx, user.id, tokenHash, data?.password);
        await tx.query('DELETE FROM crm.auth_password_changes WHERE user_id=$1 AND token_hash=$2', [user.id, tokenHash]);
        await attempt.clear();
        return { changed: true };
      });
      if (result.error) throw result.error;
      return result;
    }
  };
}
