import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createPostgresOAuthAuthorizationState, oauthAuthorizationWorkspace } from '../../src/db/oauth/authorization-state.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { createOAuthExchangeAttempts } from '../../src/db/oauth/exchange-attempts.js';
import { createOAuthValidationGrants } from '../../src/db/oauth/validation-grants.js';
import { RequestError } from '../../src/http/utils.js';

const password = process.env.CRM_TEST_PG_PASSWORD;

function writer(pool, backdate = false, backdateExchange = false, audit = null) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: discard => client.release(discard),
      async query(sql, args) {
        const result = await client.query(sql, args);
        if (sql === 'BEGIN') await client.query(
          "SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
        if (backdate && sql.includes("pg_catalog.date_trunc('milliseconds'")) {
          for (const key of ['issuedAt', 'expiresAt']) result.rows[0][key] = new Date(result.rows[0][key].getTime() - 601000);
        }
        if (backdateExchange && sql === "SELECT pg_catalog.date_trunc('milliseconds',clock_timestamp()) AS time") {
          result.rows[0].time = new Date(result.rows[0].time.getTime() - 31000);
        }
        audit?.(sql,result);
        return result;
      }
    };
  } };
}

test('uses an OAuth ticket once for the configured issuer, browser session and company after PostgreSQL restart', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 90000
}, async t => {
  const connection = database => new pg.Pool({ host: 'postgres-fixture', database, user: 'crm_runtime', password,
    max: 5, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const original = connection('crm_oauth_state_fixture');
  const restored = connection('crm_oauth_state_restore');
  const reopened = connection('crm_oauth_state_fixture');
  t.after(() => Promise.all([original.end(), reopened.end(), restored.end()]));
  const master = randomBytes(32), keyId = 'oauth-state-fixture';
  t.after(() => master.fill(0));
  const key = ({ workspaceId, purpose }) => createHmac('sha256', master).update(JSON.stringify([workspaceId, purpose])).digest();
  const keyProvider = { getActiveKey: scope => ({ id: keyId, key: key(scope) }), getKey: scope => scope.keyId === keyId ? key(scope) : undefined };
  const crypto = createRecordEncryption(keyProvider);
  const one = writer(original), second = writer(reopened);
  const broker = pool => createPostgresOAuthAuthorizationState({ pool, keyProvider });
  const issue = broker(one), exchange = broker(second);
  const journal = pool => createOAuthExchangeAttempts({ pool, keyProvider });
  const attempts = journal(one), grants = createOAuthValidationGrants(keyProvider);
  const grantMaterial = {
    accountId: 'OAUTH_STATE_SYNTHETIC_ACCOUNT', scopes: ['calendar.validation'],
    accessToken: randomBytes(32).toString('base64url'), refreshToken: randomBytes(32).toString('base64url'), expiresIn: 600
  };
  const storeGrant = workspaceId => (tx, receipt) => grants.record(tx, workspaceId, receipt, grantMaterial);
  const visibleGrants = (pool, workspaceId, actorId) => withWorkspaceTransaction(pool, workspaceId, tx => grants.list(tx, workspaceId, actorId));
  const writeAttempt = (workspace, port = attempts) => (tx, evidence) => port.begin(tx, workspace, evidence);
  const peer = randomUUID(), another = randomUUID();
  const actor = { id: 'owner', workspaceId: 'default', permissionRevision: 3, sessionHash: randomBytes(32).toString('hex') };
  const authorize = () => actor;
  const peerActor = { ...actor, workspaceId: peer, sessionHash: randomBytes(32).toString('hex') };
  const peerAuthorize = () => peerActor;
  const registration = { provider: 'google', issuer: 'https://issuer.oauth.example.test',
    redirectUri: 'https://crm.oauth.example.test/oauth/callback/google', registrationRevision: randomUUID() };
  const syntheticCode = 'OAUTH_STATE_SYNTHETIC_CODE';
  const callback = { ...registration, code: syntheticCode };
  const currentApplication = (_tx, observed) => { assert.deepEqual(observed, registration); };
  const appRetired = () => { throw new RequestError(409, 'Inscricao de teste inativa.'); };

  await withWorkspaceTransaction(one, 'default', async tx => {
    await tx.query("SELECT pg_catalog.set_config('crm.auth_actor',$1,true)", [actor.id]);
    const data = await crypto.seal({ workspaceId: 'test', purpose: 'auth-user', recordId: actor.id }, { synthetic: true });
    await tx.query(`INSERT INTO crm.auth_identity (id,login_digest,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [actor.id, randomBytes(32).toString('hex'), data.version, data.keyId, data.nonce, data.tag, data.ciphertext]);
  });
  for (const workspace of ['default', peer]) {
    await withWorkspaceTransaction(one, workspace, async tx => {
      const data = await crypto.seal({ workspaceId: workspace, purpose: 'test-actor', recordId: actor.id }, { synthetic: true });
      const fields = [data.version, data.keyId, data.nonce, data.tag, data.ciphertext];
      await tx.query(`INSERT INTO crm.auth_workspace_catalog(id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6)`, [workspace, ...fields]);
      await tx.query(`INSERT INTO crm.auth_workspace_membership(workspace_id,user_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [workspace, actor.id, ...fields]);
    });
  }

  await assert.rejects(issue.issue(peer, registration, authorize), { status: 403 });
  const attempt = await issue.issue('default', registration, authorize);
  assert.equal(oauthAuthorizationWorkspace(attempt.state), 'default');
  assert.equal(attempt.codeChallengeMethod, 'S256');
  assert.deepEqual(Object.keys(attempt).sort(), ['codeChallenge', 'codeChallengeMethod', 'state']);
  await assert.rejects(issue.stage(attempt.state, { ...callback, issuer: 'https://other.oauth.example.test' }), { status: 400 });
  await assert.rejects(issue.stage(attempt.state, { ...callback, redirectUri: callback.redirectUri + '/' }), { status: 400 });
  await assert.rejects(issue.stage(attempt.state, { ...callback, provider: 'microsoft' }), { status: 400 });
  await assert.rejects(issue.stage(attempt.state.replace(/^default\./, peer + '.'), callback), { status: 410 });

  const candidates = await Promise.allSettled([issue.stage(attempt.state, callback), exchange.stage(attempt.state, callback)]);
  const staged = candidates.find(item => item.status === 'fulfilled')?.value;
  assert.ok(staged && Object.keys(staged).length === 1);
  assert.equal(candidates.filter(item => item.status === 'rejected' && item.reason.status === 410).length, 1);
  const ticket = staged.ticket;
  await assert.rejects(exchange.take(peer, ticket, peerAuthorize, currentApplication), { status: 410 });
  await assert.rejects(exchange.take('default', ticket, peerAuthorize, currentApplication), { status: 403 });
  await assert.rejects(exchange.take('default', ticket, () => ({ ...peerActor, workspaceId: 'default' }), currentApplication), { status: 403 });
  await assert.rejects(exchange.take('default', ticket, () => ({ ...actor, workspaceId: peer }), currentApplication), { status: 403 });
  await assert.rejects(exchange.take('default', ticket, () => ({ ...actor, id: another }), currentApplication), { status: 403 });
  await assert.rejects(exchange.take('default', ticket, () => ({ ...actor, permissionRevision: 4 }), currentApplication), { status: 403 });
  await assert.rejects(exchange.take('default', ticket, authorize, appRetired), { status: 409 });
  let actorReads = 0;
  await assert.rejects(exchange.take('default', ticket, () => ++actorReads === 1 ? actor : peerActor, currentApplication), { status: 403 });

  await assert.rejects(exchange.take('default', ticket, authorize, currentApplication), { status: 400 });
  await assert.rejects(exchange.take('default', ticket, authorize, currentApplication, async (tx, proof) => {
    await attempts.begin(tx, 'default', proof);
    throw new Error('Atomic rollback fixture');
  }), /Atomic rollback fixture/);
  const deliveries = [];
  const pending = [one, second].map(pool => broker(pool).take('default', ticket, authorize, currentApplication,
    writeAttempt('default')).then(async material => {
    assert.ok(material.code === syntheticCode);
    assert.ok(createHash('sha256').update(material.codeVerifier).digest('base64url') === attempt.codeChallenge);
    const grant = await attempts.settle('default', material.attemptId, 'confirmed', storeGrant('default'));
    assert.deepEqual(Object.keys(grant).sort(), ['expiresAt','id','provider','services','status','validation']);
    deliveries.push({ id: material.attemptId, provider: material.provider, grant: grant.id });
  }));
  const exchanged = await Promise.allSettled(pending);
  assert.equal(exchanged.filter(item => item.status === 'rejected' && item.reason.status === 410).length, 1);
  assert.deepEqual(deliveries.map(item => item.provider), ['google']);
  const confirmed = deliveries[0].id;
  assert.equal(await attempts.settle('default', confirmed, 'confirmed'), true);
  assert.equal(await attempts.settle('default', confirmed, 'uncertain'), false);
  assert.equal(await attempts.settle(peer, confirmed, 'confirmed'), false);
  await assert.rejects(exchange.take('default', ticket, authorize, currentApplication), { status: 410 });

  const elapsed = await broker(writer(original, true)).issue('default', registration, authorize);
  await assert.rejects(issue.stage(elapsed.state, callback), { status: 410 });
  assert.equal(await withWorkspaceTransaction(one, 'default', tx => issue.purgeExpired(tx, 'default')), 1);
  const left = await issue.issue('default', registration, authorize);
  const leftStaged = await issue.stage(left.state, callback);
  const untouched = await issue.issue('default', registration, authorize);
  const peerIssue = await issue.issue(peer, registration, peerAuthorize);
  const peerStaged = await issue.stage(peerIssue.state, callback);

  const claimSynthetic = async (workspaceId, checkActor, port = attempts, connection = one) => {
    const authorization = await issue.issue(workspaceId, registration, checkActor);
    const { ticket } = await issue.stage(authorization.state, callback);
    const material = await broker(connection).take(workspaceId, ticket, checkActor, currentApplication,
      writeAttempt(workspaceId, port));
    return material.attemptId;
  };
  const incomplete = await claimSynthetic('default', authorize);
  const peerConfirmed = await claimSynthetic(peer, peerAuthorize);
  await assert.rejects(attempts.settle(peer, peerConfirmed, 'confirmed', async (tx, proof) => {
    await storeGrant(peer)(tx, proof);
    throw new RequestError(403, 'Autorizacao devolvida pelo teste.');
  }), { status: 403 });
  assert.deepEqual(await visibleGrants(one, peer, actor.id), []);
  const peerGrant = await attempts.settle(peer, peerConfirmed, 'confirmed', storeGrant(peer));
  const ownGrants = await visibleGrants(one, 'default', actor.id);
  assert.deepEqual(ownGrants.map(grant => grant.id), [deliveries[0].grant]);
  const metadataOnly = createOAuthValidationGrants({ ...keyProvider, getKey(scope) {
    assert.notEqual(scope.purpose, 'oauth-validation-grant-material');
    return keyProvider.getKey(scope);
  } });
  assert.deepEqual(await withWorkspaceTransaction(one, 'default', tx => metadataOnly.list(tx, 'default', actor.id)), ownGrants);
  assert.deepEqual((await visibleGrants(one, peer, actor.id)).map(grant => grant.id), [peerGrant.id]);
  assert.deepEqual(await visibleGrants(one, 'default', another), []);
  const exactGrant = deliveries[0].grant;
  const readScoped = (workspaceId, actorId, recordId, current, port = grants, includeToken = true) =>
    withWorkspaceTransaction(one, workspaceId, tx => port.readAuthorized(tx, workspaceId, {
      id: recordId, actorId, includeToken, checkRegistration: row => attempts.confirmsGrant(tx, workspaceId, row, current)
    }));
  const metadata = await readScoped('default', actor.id, exactGrant, registration, metadataOnly, false);
  assert.equal(metadata.accountId, grantMaterial.accountId);
  assert.equal(Object.hasOwn(metadata, 'accessToken'), false);
  assert.equal((await readScoped('default', actor.id, exactGrant, registration)).accessToken === grantMaterial.accessToken, true);
  assert.equal(await readScoped('default', another, exactGrant, registration, metadataOnly), null);
  assert.equal(await readScoped(peer, actor.id, exactGrant, registration, metadataOnly), null);
  assert.equal(await readScoped('default', actor.id, exactGrant, { ...registration, registrationRevision: randomUUID() }, metadataOnly), null);
  const failed = await claimSynthetic(peer, peerAuthorize);
  assert.equal(await attempts.settle(peer, failed, 'uncertain'), true);
  const old = writer(original, false, true);
  const elapsedAttempt = await claimSynthetic('default', authorize, journal(old), old);
  await assert.rejects(attempts.settle('default', elapsedAttempt, 'confirmed',
    (tx, proof) => grants.record(tx, 'default', proof, { ...grantMaterial, expiresIn: 1 })),
  { code: 'OAUTH_VALIDATION_GRANT_EXPIRED' });
  const reconcile = tx => attempts.reconcileExpired(tx, 'default');
  assert.equal(await attempts.mayDispatch('default', incomplete, authorize), true);
  assert.equal(await attempts.mayDispatch('default', incomplete, () => ({ ...actor, id: another })), false);
  const mutableActor = { ...actor };
  let transportReads = 0;
  assert.equal(await attempts.mayDispatch('default', incomplete, () => {
    if (++transportReads === 2) mutableActor.permissionRevision++;
    return mutableActor;
  }), false);
  assert.equal(await attempts.mayDispatch(peer, incomplete, peerAuthorize), false);
  assert.equal(await attempts.mayDispatch('default', elapsedAttempt, authorize), false);
  assert.equal(await attempts.mayDispatch('default', confirmed, authorize), false);
  assert.equal(await withWorkspaceTransaction(one, 'default', reconcile), 1);
  assert.equal(await attempts.settle('default', elapsedAttempt, 'confirmed'), false);
  assert.equal(await withWorkspaceTransaction(one, 'default', reconcile), 0);
  const { rows } = await withWorkspaceTransaction(one, 'default', tx => tx.query(
    'SELECT DISTINCT workspace_id FROM crm.oauth_authorization_states'));
  assert.deepEqual(rows, [{ workspace_id: 'default' }]);

  const listener = await restored.connect();
  try {
    await listener.query('LISTEN crm_test_oauth_state_restore_complete');
    const copied = once(listener, 'notification', { signal: AbortSignal.timeout(55000) });
    console.log('PostgreSQL: estado OAuth pronto para exportacao.');
    await copied;
  } finally { listener.release(); }

  const parked = broker(writer(restored));
  const cancel = workspace => withWorkspaceTransaction(writer(restored), workspace, tx => parked.cancelRestored(tx, workspace));
  assert.equal(await cancel('default'), 2);
  assert.equal(await cancel('default'), 0);
  assert.equal(await cancel(peer), 1);
  const restoredConnection = writer(restored);
  const restoredAttempts = journal(restoredConnection);
  const prepare = workspace => withWorkspaceTransaction(restoredConnection, workspace,
    tx => restoredAttempts.prepareRestore(tx, workspace));
  const badReader = writer(restored, false, false, (sql, result) => {
    if (sql.includes('FROM crm.oauth_exchange_attempts') && result.rows[0]) result.rows[0].tag[0] ^= 1;
  });
  await assert.rejects(withWorkspaceTransaction(badReader, 'default', tx => restoredAttempts.prepareRestore(tx, 'default')),
    { code: 'RECORD_ENVELOPE_INVALID' });
  assert.equal(await prepare('default'), 1);
  assert.equal(await prepare('default'), 0);
  assert.equal(await prepare(peer), 0);
  const hold = workspace => withWorkspaceTransaction(restoredConnection, workspace, tx => grants.pauseRestored(tx, workspace));
  assert.equal(await hold('default'), 1);
  assert.equal(await hold(peer), 1);
  assert.equal(await hold('default'), 0);
  const visible = await visibleGrants(restoredConnection, 'default', actor.id);
  assert.deepEqual(visible.map(grant => [grant.id, grant.status]), [[deliveries[0].grant, 'reauthorization_required']]);
  const absentMaterials = await withWorkspaceTransaction(restoredConnection, 'default', tx => tx.query(
    'SELECT count(*)::int AS total FROM crm.oauth_validation_grants WHERE material_ciphertext IS NOT NULL'));
  assert.equal(absentMaterials.rows[0].total, 0);
  assert.equal(await restoredAttempts.settle('default', incomplete, 'confirmed'), false);
  assert.equal(await restoredAttempts.settle('default', confirmed, 'confirmed'), true);
  assert.equal(await restoredAttempts.settle(peer, failed, 'uncertain'), true);
  await assert.rejects(parked.take('default', leftStaged.ticket, authorize, currentApplication), { status: 410 });
  await assert.rejects(parked.take(peer, peerStaged.ticket, peerAuthorize, currentApplication), { status: 410 });
  await assert.rejects(parked.stage(untouched.state, callback), { status: 410 });
  const statuses = await withWorkspaceTransaction(writer(restored), 'default', tx => tx.query(
    'SELECT status, ciphertext IS NULL AS cleared FROM crm.oauth_authorization_states WHERE workspace_id=$1 ORDER BY status', ['default']));
  assert.deepEqual(statuses.rows.map(row => row.status), ['cancelled','cancelled','consumed','consumed','consumed']);
  assert.ok(statuses.rows.every(row => row.cleared));
});
