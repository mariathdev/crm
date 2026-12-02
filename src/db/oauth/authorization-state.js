import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { RequestError } from '../../http/utils.js';
import { isPostgresWorkspaceId, withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const providers = new Set(['google', 'microsoft', 'meta']);
const token = /^[A-Za-z0-9_-]{43}$/;
const sha = /^[a-f0-9]{64}$/;
const actorKey = /^(?:owner|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const random = () => randomBytes(32).toString('base64url');
const hash = (purpose, value) => createHash('sha256').update(purpose + '\0' + value).digest('hex');
const challenge = verifier => createHash('sha256').update(verifier).digest('base64url');
const expired = () => new RequestError(410, 'A autorização OAuth expirou ou foi encerrada.');
const invalid = () => new RequestError(400, 'A autorização OAuth é inválida.');
const forbidden = () => new RequestError(403, 'A sessão não pode concluir esta autorização.');

const columns = `actor_id AS "actorId", permission_revision AS revision, state_digest AS "stateDigest",
  ticket_digest AS "ticketDigest", journal_required AS "journalRequired", provider, issued_at AS "issuedAt", expires_at AS "expiresAt", status,
  envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext`;
const envelopeValues = data => [data.version, data.keyId, data.nonce, data.tag, data.ciphertext];
const context = (workspaceId, state) => ({
  workspaceId, purpose: 'oauth-authorization-state',
  recordId: JSON.stringify([state.stateDigest, state.ticketDigest, state.actorId, state.revision, state.provider,
    state.issuedAt.toISOString(), state.expiresAt.toISOString(), state.status,
    ...(state.journalRequired ? [{ journalRequired: true }] : [])])
});

function authorized(actor, workspaceId) {
  if (!actor || actor.workspaceId !== workspaceId || typeof actor.id !== 'string' || !actorKey.test(actor.id)
    || !Number.isInteger(actor.permissionRevision) || actor.permissionRevision < 1 ||
    typeof actor.sessionHash !== 'string' || !sha.test(actor.sessionHash)) throw forbidden();
  const { id, permissionRevision, sessionHash } = actor;
  return { id, permissionRevision, sessionHash };
}

function sameActor(left, right) {
  return left.id === right.id && left.permissionRevision === right.permissionRevision &&
    timingSafeEqual(Buffer.from(left.sessionHash, 'hex'), Buffer.from(right.sessionHash, 'hex'));
}

function validHttps(value) {
  if (typeof value !== 'string' || value.length > 512 || !value.isWellFormed()
    || /[\s\u0000-\u001f\u007f]/u.test(value)) throw invalid();
  let url;
  try { url = new URL(value); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw invalid();
  return url;
}

function target({ provider, issuer, redirectUri, registrationRevision } = {}) {
  if (!providers.has(provider) || typeof registrationRevision !== 'string' || !uuid.test(registrationRevision)) throw invalid();
  validHttps(issuer);
  const callback = validHttps(redirectUri);
  if (callback.pathname !== '/oauth/callback/' + provider || callback.href !== redirectUri) throw invalid();
  return { provider, issuer, redirectUri, registrationRevision };
}

export function oauthAuthorizationWorkspace(state) {
  if (typeof state !== 'string' || state.length > 80) return null;
  const [workspaceId, secret, other] = state.split('.');
  return other === undefined && isPostgresWorkspaceId(workspaceId) && token.test(secret) ? workspaceId : null;
}

export function createPostgresOAuthAuthorizationState({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  const remember = (workspaceId, row, payload) => encryption.seal(context(workspaceId, row), payload);
  async function checkedPayload(workspaceId, row) {
    const payload = await encryption.open(context(workspaceId, row), row);
    if (!payload || !sha.test(payload.sessionHash) || !token.test(payload.verifier)
      || (row.status === 'staged' && (typeof payload.code !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(payload.code)))) throw invalid();
    const binding = target(payload);
    if (binding.provider !== row.provider) throw invalid();
    return payload;
  }

  async function purgeExpired(tx, workspaceId) {
    const { rowCount } = await tx.query(`WITH expired AS (
      SELECT state_digest FROM crm.oauth_authorization_states WHERE workspace_id=$1 AND expires_at<=statement_timestamp() AND exchange_id IS NULL
      ORDER BY expires_at,state_digest LIMIT 250 FOR UPDATE SKIP LOCKED
    ) DELETE FROM crm.oauth_authorization_states AS pending USING expired
      WHERE pending.workspace_id=$1 AND pending.state_digest=expired.state_digest`, [workspaceId]);
    return rowCount;
  }

  async function issue(workspaceId, registration, requireActor) {
    const binding = target(registration);
    const state = `${workspaceId}.${random()}`, verifier = random();
    return withWorkspaceTransaction(pool, workspaceId, async tx => {
      const actor = authorized(await requireActor(tx), workspaceId);
      await purgeExpired(tx, workspaceId);
      const { rows: [clock] } = await tx.query(`SELECT pg_catalog.date_trunc('milliseconds',statement_timestamp()) AS "issuedAt",
        pg_catalog.date_trunc('milliseconds',statement_timestamp())+INTERVAL '10 minutes' AS "expiresAt",
        (SELECT count(*) FROM crm.oauth_authorization_states WHERE workspace_id=$1 AND actor_id=$2
          AND status IN ('issued','staged') AND expires_at>statement_timestamp()) AS open`,
      [workspaceId, actor.id]);
      if (Number(clock.open) >= 8) throw new RequestError(429, 'Há autorizações em andamento. Tente mais tarde.');
      const row = { ...clock, actorId: actor.id, revision: actor.permissionRevision, provider: binding.provider,
        stateDigest: hash('oauth-state', state), ticketDigest: null, status: 'issued', journalRequired: true };
      const data = await remember(workspaceId, row, { ...binding, sessionHash: actor.sessionHash, verifier });
      if (!sameActor(authorized(await requireActor(tx), workspaceId), actor)) throw forbidden();
      await tx.query(`INSERT INTO crm.oauth_authorization_states
        (workspace_id,actor_id,permission_revision,state_digest,provider,issued_at,expires_at,status,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,'issued',$8,$9,$10,$11,$12)`,
      [workspaceId, row.actorId, row.revision, row.stateDigest, row.provider, row.issuedAt, row.expiresAt, ...envelopeValues(data)]);
      return { state, codeChallenge: challenge(verifier), codeChallengeMethod: 'S256' };
    });
  }

  function stage(state, { provider, issuer, redirectUri, code } = {}) {
    const workspaceId = oauthAuthorizationWorkspace(state);
    if (!workspaceId || !providers.has(provider) || typeof code !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(code)) throw invalid();
    return withWorkspaceTransaction(pool, workspaceId, async tx => {
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.oauth_authorization_states
        WHERE workspace_id=$1 AND state_digest=$2 AND status='issued' AND expires_at>statement_timestamp() FOR UPDATE`,
      [workspaceId, hash('oauth-state', state)]);
      if (!row) throw expired();
      const payload = await checkedPayload(workspaceId, row);
      if (row.provider !== provider || payload.issuer !== issuer || payload.redirectUri !== redirectUri) throw invalid();
      const ticket = random();
      const staged = { ...row, ticketDigest: hash('oauth-ticket', ticket), status: 'staged' };
      const data = await remember(workspaceId, staged, { ...payload, code });
      const updated = await tx.query(`UPDATE crm.oauth_authorization_states
        SET status='staged',ticket_digest=$3,envelope_version=$4,key_id=$5,nonce=$6,tag=$7,ciphertext=$8
        WHERE workspace_id=$1 AND state_digest=$2 AND expires_at>clock_timestamp()`,
      [workspaceId, staged.stateDigest, staged.ticketDigest, ...envelopeValues(data)]);
      if (updated.rowCount !== 1) throw expired();
      return { ticket };
    });
  }

  /** This method hands the grant materials only to trusted server-side exchange code. */
  function take(workspaceId, ticket, requireActor, requireRegistration, recordAttempt) {
    if (typeof ticket !== 'string' || !token.test(ticket)) throw invalid();
    return withWorkspaceTransaction(pool, workspaceId, async tx => {
      const actor = authorized(await requireActor(tx), workspaceId);
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.oauth_authorization_states
        WHERE workspace_id=$1 AND ticket_digest=$2 AND status='staged' AND expires_at>statement_timestamp() FOR UPDATE`,
      [workspaceId, hash('oauth-ticket', ticket)]);
      if (!row) throw expired();
      const payload = await checkedPayload(workspaceId, row);
      if (!sameActor({ id: row.actorId, permissionRevision: row.revision, sessionHash: payload.sessionHash }, actor)) throw forbidden();
      const binding = target(payload);
      await requireRegistration(tx, binding);
      const current = authorized(await requireActor(tx), workspaceId);
      if (!sameActor(current, actor)) throw forbidden();
      const attemptId = recordAttempt ? await recordAttempt(tx, {
        stateDigest: row.stateDigest, actorId: row.actorId, registration: binding
      }) : null;
      if (typeof attemptId !== 'string' || !uuid.test(attemptId)) throw invalid();
      const updated = await tx.query(`UPDATE crm.oauth_authorization_states
        SET status='consumed',ticket_digest=NULL,envelope_version=NULL,key_id=NULL,nonce=NULL,tag=NULL,ciphertext=NULL,exchange_id=$3
        WHERE workspace_id=$1 AND state_digest=$2 AND expires_at>clock_timestamp()`, [workspaceId, row.stateDigest, attemptId]);
      if (updated.rowCount !== 1) throw expired();
      return { ...binding, code: payload.code, codeVerifier: payload.verifier, attemptId };
    });
  }

  async function cancelRestored(tx, workspaceId) {
    const { rowCount } = await tx.query(`UPDATE crm.oauth_authorization_states
      SET status='cancelled',ticket_digest=NULL,envelope_version=NULL,key_id=NULL,nonce=NULL,tag=NULL,ciphertext=NULL
      WHERE workspace_id=$1 AND status IN ('issued','staged')`, [workspaceId]);
    return rowCount;
  }

  return { issue, stage, take, cancelRestored, purgeExpired };
}
