import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createPostgresOAuthAuthorizationState, oauthAuthorizationWorkspace } from '../storage/oauth-authorization-state.js';
import { withWorkspaceTransaction } from '../storage/postgres.js';
import { createRecordEncryption } from '../storage/record-encryption.js';
import { RequestError } from '../server-utils.js';

const password = process.env.CRM_TEST_PG_PASSWORD;

function writer(pool, backdate = false) {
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

  const deliveries = [];
  const pending = [one, second].map(pool => broker(pool).take('default', ticket, authorize, currentApplication).then(material => {
    assert.ok(material.code === syntheticCode);
    assert.ok(createHash('sha256').update(material.codeVerifier).digest('base64url') === attempt.codeChallenge);
    deliveries.push(material.provider);
  }));
  const exchanged = await Promise.allSettled(pending);
  assert.equal(exchanged.filter(item => item.status === 'rejected' && item.reason.status === 410).length, 1);
  assert.deepEqual(deliveries, ['google']);
  await assert.rejects(exchange.take('default', ticket, authorize, currentApplication), { status: 410 });

  const elapsed = await broker(writer(original, true)).issue('default', registration, authorize);
  await assert.rejects(issue.stage(elapsed.state, callback), { status: 410 });
  assert.equal(await withWorkspaceTransaction(one, 'default', tx => issue.purgeExpired(tx, 'default')), 1);
  const left = await issue.issue('default', registration, authorize);
  const leftStaged = await issue.stage(left.state, callback);
  const untouched = await issue.issue('default', registration, authorize);
  const peerIssue = await issue.issue(peer, registration, peerAuthorize);
  const peerStaged = await issue.stage(peerIssue.state, callback);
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
  await assert.rejects(parked.take('default', leftStaged.ticket, authorize, currentApplication), { status: 410 });
  await assert.rejects(parked.take(peer, peerStaged.ticket, peerAuthorize, currentApplication), { status: 410 });
  await assert.rejects(parked.stage(untouched.state, callback), { status: 410 });
  const statuses = await withWorkspaceTransaction(writer(restored), 'default', tx => tx.query(
    'SELECT status, ciphertext IS NULL AS cleared FROM crm.oauth_authorization_states WHERE workspace_id=$1 ORDER BY status', ['default']));
  assert.deepEqual(statuses.rows, [{ status: 'cancelled', cleared: true }, { status: 'cancelled', cleared: true }, { status: 'consumed', cleared: true }]);
});
