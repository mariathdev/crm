import { createHash, randomUUID } from 'node:crypto';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const provider = 'google';
const scope = 'calendar.validation';
const proofSize = 64;
const identifier = /^[a-zA-Z0-9_-]{8,96}$/;
const secret = /^[A-Za-z0-9_-]{43}$/;
const columns = `id,actor_id AS "actorId",provider,exchange_id AS "exchangeId",state,
  granted_at AS "grantedAt",expires_at AS "expiresAt",envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext,
  material_version AS "materialVersion",material_key_id AS "materialKeyId",material_digest AS "materialDigest"`;
const materialColumns = 'material_nonce AS "materialNonce",material_tag AS "materialTag",material_ciphertext AS "materialCiphertext"';
const invalid = () => Object.assign(new Error('A concessão OAuth de validação é inválida.'), { code: 'OAUTH_VALIDATION_GRANT_INVALID' });
const expired = () => Object.assign(new Error('O material de autorização expirou.'), { code: 'OAUTH_VALIDATION_GRANT_EXPIRED', status: 409 });
const rowIdentity = row => [row.id, row.actorId, row.provider, row.exchangeId, row.state,
  row.grantedAt.toISOString(), row.expiresAt.toISOString()];
const context = (workspaceId, row) => ({ workspaceId, purpose: 'oauth-validation-grant',
  recordId: JSON.stringify([...rowIdentity(row), row.materialVersion, row.materialKeyId, row.materialDigest]) });
const secretContext = (workspaceId, row) => ({ workspaceId, purpose: 'oauth-validation-grant-material',
  recordId: JSON.stringify(rowIdentity(row)) });
const values = data => [data.version, data.keyId, data.nonce, data.tag, data.ciphertext];
const listView = (row, elapsed = false) => ({ id: row.id, provider: row.provider, services: ['calendar'], validation: true,
  status: elapsed ? 'reauthorization_required' : row.state, expiresAt: row.expiresAt.toISOString() });

function validMetadata(payload) {
  const { accountId, scopes } = payload ?? {};
  return typeof accountId === 'string' && identifier.test(accountId) && Array.isArray(scopes) &&
    scopes.length === 1 && scopes[0] === scope && Object.keys(payload).length === 2;
}

function validSecrets(payload) {
  const { accessToken, refreshToken } = payload ?? {};
  return typeof accessToken === 'string' && secret.test(accessToken) &&
    typeof refreshToken === 'string' && secret.test(refreshToken) && accessToken !== refreshToken && Object.keys(payload).length === 2;
}

async function openGrant(encryption, workspaceId, row) {
  const data = await encryption.open(context(workspaceId, row), row);
  if (row.provider !== provider || !validMetadata(data)) throw invalid();
  return data;
}

async function verifyMaterial(encryption, workspaceId, row) {
  const { materialVersion: version, materialKeyId: keyId, materialNonce: nonce,
    materialTag: tag, materialCiphertext: ciphertext } = row;
  const data = await encryption.open(secretContext(workspaceId, row), { version, keyId, nonce, tag, ciphertext });
  if (!validSecrets(data)) throw invalid();
  return data;
}

async function discardMaterial(tx, encryption, workspaceId, row, payload) {
  const held = { ...row, state: 'reauthorization_required', materialVersion: null, materialKeyId: null, materialDigest: null };
  const sealed = await encryption.seal(context(workspaceId, held), payload);
  const result = await tx.query(`UPDATE crm.oauth_validation_grants
    SET state='reauthorization_required',envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7,
      material_version=NULL,material_key_id=NULL,material_nonce=NULL,material_tag=NULL,material_ciphertext=NULL
    WHERE workspace_id=$1 AND id=$2 AND state='authorized'`, [workspaceId, row.id, ...values(sealed)]);
  if (result.rowCount !== 1) throw invalid();
}

export function createOAuthValidationGrants(keyProvider) {
  async function record(tx, workspaceId, claim, authorization) {
    const { expiresIn, accountId, scopes, accessToken, refreshToken } = authorization ?? {};
    const metadata = { accountId, scopes }, secrets = { accessToken, refreshToken };
    if (claim.provider !== provider || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 900 ||
      !validMetadata(metadata) || !validSecrets(secrets)) throw invalid();
    const row = { id: randomUUID(), actorId: claim.actorId, provider, exchangeId: claim.id, state: 'authorized',
      grantedAt: claim.startedAt, expiresAt: new Date(claim.startedAt.getTime() + expiresIn * 1000) };
    const { rows: [{ eligible }] } = await tx.query('SELECT $1::timestamptz > clock_timestamp() AS eligible', [row.expiresAt]);
    if (!eligible) throw expired();
    await withBatchRecordEncryption(keyProvider, async encryption => {
      const material = await encryption.seal(secretContext(workspaceId, row), secrets);
      Object.assign(row, { materialVersion: material.version, materialKeyId: material.keyId,
        materialDigest: createHash('sha256').update(material.nonce).update(material.tag).update(material.ciphertext).digest('hex') });
      const sealed = await encryption.seal(context(workspaceId, row), metadata);
      const result = await tx.query(`INSERT INTO crm.oauth_validation_grants (workspace_id,id,actor_id,provider,exchange_id,state,granted_at,
        expires_at,envelope_version,key_id,nonce,tag,ciphertext,material_version,material_key_id,material_nonce,material_tag,material_ciphertext)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18
        WHERE $8::timestamptz > clock_timestamp()`,
      [workspaceId, row.id, row.actorId, row.provider, row.exchangeId, row.state, row.grantedAt, row.expiresAt, ...values(sealed), ...values(material)]);
      if (result.rowCount !== 1) throw expired();
    });
    return listView(row);
  }

  async function list(tx, workspaceId, actorId, checkRegistration) {
    const { rows } = await tx.query(`SELECT ${columns},expires_at<=statement_timestamp() AS elapsed FROM crm.oauth_validation_grants
      WHERE workspace_id=$1 AND actor_id=$2 ORDER BY granted_at DESC,id DESC LIMIT 20`, [workspaceId, actorId]);
    return withBatchRecordEncryption(keyProvider, async encryption => {
      const accounts = [];
      for (const row of rows) {
        await openGrant(encryption, workspaceId, row);
        const obsolete = row.state === 'authorized' && checkRegistration && !await checkRegistration(row);
        accounts.push(listView(row, row.elapsed || obsolete));
      }
      return accounts;
    });
  }

  async function readAuthorized(tx, workspaceId, { id, actorId, checkRegistration, includeToken = false }) {
    const { rows: [row] } = await tx.query(`SELECT ${columns} FROM crm.oauth_validation_grants
      WHERE workspace_id=$1 AND id=$2 AND actor_id=$3 AND state='authorized' AND expires_at>clock_timestamp()`,
    [workspaceId, id, actorId]);
    if (!row) return null;
    return withBatchRecordEncryption(keyProvider, async encryption => {
      const metadata = await openGrant(encryption, workspaceId, row);
      if (!await checkRegistration(row)) return null;
      if (!includeToken) return { accountId: metadata.accountId, expiresAt: row.expiresAt };
      const { rows: [material] } = await tx.query(`SELECT ${materialColumns} FROM crm.oauth_validation_grants
        WHERE workspace_id=$1 AND id=$2 AND material_digest=$3 AND state='authorized' AND expires_at>clock_timestamp()`,
      [workspaceId, id, row.materialDigest]);
      if (!material) return null;
      const { accessToken } = await verifyMaterial(encryption, workspaceId, { ...row, ...material });
      return { accountId: metadata.accountId, accessToken, expiresAt: row.expiresAt };
    });
  }

  async function pauseRestored(tx, workspaceId) {
    return withBatchRecordEncryption(keyProvider, async encryption => {
      let after = null, paused = 0;
      for (;;) {
        const { rows } = await tx.query(`SELECT ${columns},${materialColumns} FROM crm.oauth_validation_grants WHERE workspace_id=$1
          AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT ${proofSize}`, [workspaceId, after]);
        for (const row of rows) {
          const data = await openGrant(encryption, workspaceId, row);
          if (row.state === 'authorized') {
            await verifyMaterial(encryption, workspaceId, row);
            await discardMaterial(tx, encryption, workspaceId, row, data);
            paused++;
          }
        }
        if (rows.length < proofSize) return paused;
        after = rows.at(-1).id;
      }
    });
  }

  async function expire(tx, workspaceId) {
    const { rows } = await tx.query(`SELECT ${columns} FROM crm.oauth_validation_grants
      WHERE workspace_id=$1 AND state='authorized' AND expires_at<=statement_timestamp()
      ORDER BY expires_at,id LIMIT ${proofSize} FOR UPDATE SKIP LOCKED`, [workspaceId]);
    return withBatchRecordEncryption(keyProvider, async encryption => {
      for (const row of rows) await discardMaterial(tx, encryption, workspaceId, row,
        await openGrant(encryption, workspaceId, row));
      return rows.length;
    });
  }

  return { record, list, readAuthorized, expire, pauseRestored };
}
