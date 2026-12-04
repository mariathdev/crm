import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { AuthError, isCanonicalIdentityEmail, normalizedEmail } from '../../auth/index.js';
import { hashAuthToken } from '../../auth/session.js';
import { withPostgresTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const workspaceId = 'default';
const cooldown = 5 * 60 * 1000;
const lifetime = 30 * 60 * 1000;
const terminalLifetime = 24 * 60 * 60 * 1000;
const columns = 'id,subject_digest,state,created_at,token_hash,expires_at,user_id,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext';
const values = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const context = row => ({ workspaceId, purpose: 'auth-email-recovery', recordId: JSON.stringify([
  row.id, row.subject_digest, row.state, String(row.created_at), row.token_hash, row.expires_at === null ? null : String(row.expires_at), ...(row.user_id ? [row.user_id] : [])
]) });

export function createEmailRecoveryRequests({ writePool, identity, keyProvider, relay, resolveIdentity, canRecover, clock = Date.now }) {
  const encryption = createRecordEncryption(keyProvider);
  let processing = false;
  let cleanupAt = 0;

  async function subject(email) {
    const { key } = await keyProvider.getActiveKey({ workspaceId, purpose: 'auth-email-recovery-index' });
    try { return createHmac('sha256', key).update(email).digest('hex'); }
    finally { key.fill(0); }
  }

  async function change(tx, row, state, fields, payload) {
    const replacement = { ...row, ...fields, state };
    const envelope = await encryption.seal(context(replacement), payload);
    const result = await tx.query(`UPDATE crm.auth_recovery_requests SET state=$2,token_hash=$3,expires_at=$4,
      envelope_version=$5,key_id=$6,nonce=$7,tag=$8,ciphertext=$9,user_id=$11 WHERE id=$1 AND state=$10`,
    [row.id, state, replacement.token_hash, replacement.expires_at, ...values(envelope), row.state, replacement.user_id ?? null]);
    if (result.rowCount !== 1) throw new Error('A solicitação de recuperação mudou.');
    return replacement;
  }

  async function claim() {
    return withPostgresTransaction(writePool, async tx => {
      const now = clock();
      if (cleanupAt <= now) {
        await tx.query(`DELETE FROM crm.auth_recovery_requests WHERE id IN (
          SELECT id FROM crm.auth_recovery_requests WHERE created_at<$1 AND (expires_at IS NULL OR expires_at<=$2)
            AND state IN ('sent','uncertain','skipped','consumed') ORDER BY created_at,id LIMIT 128)`, [now - terminalLifetime, now]);
        cleanupAt = now + 60_000;
      }
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.auth_recovery_requests
        WHERE state='queued' ORDER BY created_at,id LIMIT 1`);
      if (!row) return null;
      const { email } = await encryption.open(context(row), row);
      const member = await resolveIdentity(tx, email);
      if (!member || Number(row.created_at) + lifetime <= clock() || !await canRecover(tx, member)) {
        await change(tx, row, 'skipped', {}, {});
        return null;
      }
      const token = randomBytes(32).toString('base64url');
      const expiresAt = clock() + lifetime;
      const version = { accessVersion: member.accessVersion, workspaceId: member.user.workspaceId };
      const userId = member.user.id;
      const entry = await change(tx, row, 'sending', { token_hash: hashAuthToken(token), expires_at: expiresAt, user_id: userId }, version);
      return { entry, version, message: { email, token, expiresAt } };
    });
  }

  return {
    async request(emailInput, request) {
      const email = normalizedEmail(emailInput);
      if (email.length > 254 || !isCanonicalIdentityEmail(email)) {
        throw new AuthError(400, 'Informe um endereço de e-mail válido.');
      }
      const subjectDigest = await subject(email);
      await withPostgresTransaction(writePool, async tx => {
        const attempt = await identity.guardAttempts(tx, request, 'email-recovery-request', subjectDigest, { peerKind: 'email-recovery-peer' });
        await attempt.count();
        const now = clock();
        const { rows: [{ recent, full }] } = await tx.query(`SELECT
          EXISTS (SELECT 1 FROM crm.auth_recovery_requests WHERE subject_digest=$1 AND created_at>$2) AS recent,
          (SELECT count(*) FROM (SELECT 1 FROM crm.auth_recovery_requests WHERE state='queued' LIMIT 200) bounded)=200 AS full`,
        [subjectDigest, now - cooldown]);
        if (recent || full) return;
        const row = { id: randomUUID(), subject_digest: subjectDigest, state: 'queued', created_at: now, token_hash: null, expires_at: null };
        const envelope = await encryption.seal(context(row), { email });
        await tx.query(`INSERT INTO crm.auth_recovery_requests
          (id,subject_digest,state,created_at,envelope_version,key_id,nonce,tag,ciphertext)
          VALUES ($1,$2,'queued',$3,$4,$5,$6,$7,$8)`, [row.id, subjectDigest, now, ...values(envelope)]);
      });
      return { accepted: true };
    },
    async reclaimOnStartup() {
      await withPostgresTransaction(writePool, async tx => {
        const { rows } = await tx.query(`SELECT ${columns} FROM crm.auth_recovery_requests WHERE state='sending'`);
        for (const row of rows) await change(tx, row, 'uncertain', {}, await encryption.open(context(row), row));
      });
    },
    async tick() {
      if (processing) return;
      processing = true;
      try {
        const item = await claim();
        if (!item) return;
      async function stillEligible(tx) {
        const member = await resolveIdentity(tx, item.message.email);
        return member?.user.id === item.entry.user_id && member.user.workspaceId === item.version.workspaceId
          && member.accessVersion === item.version.accessVersion && Number(item.entry.expires_at) > clock() && await canRecover(tx, member);
      }
      let accepted = false;
      try {
        accepted = (await relay({ ...item.message, authorize: () => withPostgresTransaction(writePool, stillEligible) }))?.accepted === true;
      }
        catch { /* O resultado sem confirmação permanece inconclusivo. */ }
        await withPostgresTransaction(writePool, async tx => {
          const row = item.entry;
          await change(tx, row, accepted && await stillEligible(tx) ? 'sent' : 'uncertain', {}, item.version);
        });
      } finally { processing = false; }
    },
    async live(tx, hash, member) {
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.auth_recovery_requests
        WHERE token_hash=$1 AND state='sent' AND expires_at>$2`, [hash, clock()]);
      if (!row) return null;
      const payload = await encryption.open(context(row), row);
      const matches = row.user_id === member.user.id && payload.workspaceId === member.user.workspaceId;
      const legacyOwner = row.user_id === null && member.user.id === 'owner' && member.user.workspaceId === workspaceId;
      return (matches || legacyOwner) && payload.accessVersion === member.accessVersion ? { row, payload } : null;
    },
    consume(tx, { row, payload }) {
      return change(tx, row, 'consumed', {}, payload);
    }
  };
}
