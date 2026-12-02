import { randomUUID } from 'node:crypto';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const reconciliationSeconds = 30;
const batchSize = 64;
const terminal = new Set(['confirmed', 'uncertain', 'cancelled']);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const columns = `id,state_digest AS "stateDigest",actor_id AS "actorId",provider,status,
  started_at AS "startedAt",ended_at AS "endedAt",grant_id AS "grantId",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;
const invalid = () => Object.assign(new Error('O comprovante da troca OAuth é inválido.'), { code: 'OAUTH_EXCHANGE_INVALID' });
const coordinates = (workspaceId, row) => ({ workspaceId, purpose: 'oauth-exchange-attempt',
  recordId: JSON.stringify([row.id, row.stateDigest, row.actorId, row.provider, row.status,
    row.startedAt.toISOString(), row.endedAt?.toISOString() ?? null, ...(row.grantId ? [row.grantId] : [])]) });
const values = data => [data.version, data.keyId, data.nonce, data.tag, data.ciphertext];

async function openAttempt(encryption, workspaceId, row) {
  const payload = await encryption.open(coordinates(workspaceId, row), row);
  if (!payload || !uuid.test(payload.registrationRevision) || Object.keys(payload).length !== 1) throw invalid();
  return payload;
}

async function finish(tx, encryption, workspaceId, row, payload, status, grantId = null) {
  const { rows: [{ time }] } = await tx.query(
    "SELECT GREATEST(pg_catalog.date_trunc('milliseconds',clock_timestamp()),$1::timestamptz) AS time", [row.startedAt]);
  const outcome = { ...row, status, endedAt: time, grantId };
  const sealed = await encryption.seal(coordinates(workspaceId, outcome), payload);
  const result = await tx.query(`UPDATE crm.oauth_exchange_attempts
    SET status=$3,ended_at=$4,envelope_version=$5,key_id=$6,nonce=$7,tag=$8,ciphertext=$9,grant_id=$10
    WHERE workspace_id=$1 AND id=$2 AND status='started'`,
  [workspaceId, row.id, status, time, ...values(sealed), grantId]);
  if (result.rowCount !== 1) throw invalid();
}

export function createOAuthExchangeAttempts({ pool, keyProvider }) {
  async function begin(tx, workspaceId, { stateDigest, actorId, registration }) {
    const { rows: [{ time }] } = await tx.query("SELECT pg_catalog.date_trunc('milliseconds',clock_timestamp()) AS time");
    const id = randomUUID();
    const row = { id, stateDigest, actorId, provider: registration.provider, status: 'started', startedAt: time, endedAt: null };
    const sealed = await withBatchRecordEncryption(keyProvider, encryption =>
      encryption.seal(coordinates(workspaceId, row), { registrationRevision: registration.registrationRevision }));
    await tx.query(`INSERT INTO crm.oauth_exchange_attempts (workspace_id,id,state_digest,actor_id,provider,status,
      started_at,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,'started',$6,$7,$8,$9,$10,$11)`,
    [workspaceId, id, stateDigest, actorId, row.provider, time, ...values(sealed)]);
    return id;
  }

  async function settle(workspaceId, id, status, recordGrant) {
    if (!uuid.test(id) || !terminal.has(status)) throw invalid();
    return withWorkspaceTransaction(pool, workspaceId, async tx => {
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.oauth_exchange_attempts
        WHERE workspace_id=$1 AND id=$2`, [workspaceId, id]);
      if (!row) return false;
      return withBatchRecordEncryption(keyProvider, async encryption => {
        const payload = await openAttempt(encryption, workspaceId, row);
        if (row.status !== 'started') return recordGrant ? false : row.status === status;
        const grant = status === 'confirmed' && recordGrant ? await recordGrant(tx, row) : null;
        if (recordGrant && (!grant || !uuid.test(grant.id))) throw invalid();
        await finish(tx, encryption, workspaceId, row, payload, status, grant?.id);
        return grant ?? true;
      });
    });
  }

  async function mayDispatch(workspaceId, id, requireAccess) {
    if (typeof id !== 'string' || !uuid.test(id)) throw invalid();
    return withWorkspaceTransaction(pool, workspaceId, async tx => {
      const first = await requireAccess(tx);
      if (first?.workspaceId !== workspaceId) return false;
      const { id: actorId, permissionRevision, sessionHash } = first;
      const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.oauth_exchange_attempts
        WHERE workspace_id=$1 AND id=$2 AND status='started' AND started_at>=clock_timestamp()-make_interval(secs=>$3)`,
      [workspaceId, id, reconciliationSeconds]);
      if (!row || actorId !== row.actorId) return false;
      await withBatchRecordEncryption(keyProvider, encryption => openAttempt(encryption, workspaceId, row));
      const current = await requireAccess(tx);
      if (current?.workspaceId !== workspaceId || current.id !== actorId ||
        current.permissionRevision !== permissionRevision || current.sessionHash !== sessionHash) return false;
      const { rows: [{ eligible }] } = await tx.query(
        'SELECT clock_timestamp() <= $1::timestamptz + make_interval(secs=>$2) AS eligible', [row.startedAt, reconciliationSeconds]);
      return eligible;
    });
  }

  async function confirmsGrant(tx, workspaceId, grant, registration) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.oauth_exchange_attempts
      WHERE workspace_id=$1 AND id=$2 AND actor_id=$3 AND grant_id=$4 AND provider=$5 AND status='confirmed'`,
    [workspaceId, grant.exchangeId, grant.actorId, grant.id, registration.provider]);
    if (!row) return false;
    const proof = await withBatchRecordEncryption(keyProvider, encryption => openAttempt(encryption, workspaceId, row));
    return proof.registrationRevision === registration.registrationRevision;
  }

  async function reconcileExpired(tx, workspaceId) {
    const { rows } = await tx.query(`SELECT ${columns} FROM crm.oauth_exchange_attempts
      WHERE workspace_id=$1 AND status='started' AND started_at<clock_timestamp()-make_interval(secs=>$2)
      ORDER BY started_at,id LIMIT ${batchSize} FOR UPDATE SKIP LOCKED`, [workspaceId, reconciliationSeconds]);
    return withBatchRecordEncryption(keyProvider, async encryption => {
      for (const row of rows) await finish(tx, encryption, workspaceId, row, await openAttempt(encryption, workspaceId, row), 'uncertain');
      return rows.length;
    });
  }

  async function prepareRestore(tx, workspaceId) {
    return withBatchRecordEncryption(keyProvider, async encryption => {
      let after = null, paused = 0;
      for (;;) {
        const { rows } = await tx.query(`SELECT ${columns} FROM crm.oauth_exchange_attempts WHERE workspace_id=$1
          AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT ${batchSize}`, [workspaceId, after]);
        for (const row of rows) {
          const payload = await openAttempt(encryption, workspaceId, row);
          if (row.status === 'started') {
            await finish(tx, encryption, workspaceId, row, payload, 'uncertain');
            paused++;
          }
        }
        if (rows.length < batchSize) return paused;
        after = rows.at(-1).id;
      }
    });
  }

  return { begin, settle, mayDispatch, confirmsGrant, reconcileExpired, prepareRestore };
}
