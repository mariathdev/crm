import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createCompanyProfileRepository } from '../../src/db/company/profiles.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { legacyCompanyProfilePlanSha256, planLegacyCompanyProfile, readLegacyPrivateCompanyProfile } from '../../src/db/legacy/company-profile.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { companyProfileFixture, marker, operationEdit, selectedId, selectProfile, website } from '../fixtures/legacy-company-profile-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_COMPANY_PROFILE_MISMATCH' };
const keyIds = ['profile-fixture-first', 'profile-fixture-second'];
const pendingLogo = 'MIG40_LOGO_PENDENTE_PRIVADO';

function destinationKeys() {
  const keys = new Map();
  const read = ({ workspaceId, purpose, keyId }) => {
    assert.equal(purpose, 'company-profile');
    const entry = JSON.stringify([workspaceId, keyId]);
    if (!keys.has(entry)) keys.set(entry, randomBytes(32));
    return keys.get(entry);
  };
  return {
    active: 0,
    omitHistorical: false,
    getActiveKey(scope) {
      const id = keyIds[this.active];
      return { id, key: read({ ...scope, keyId: id }) };
    },
    getKey(scope) { return this.omitHistorical && scope.keyId === keyIds[0] ? null : read(scope); }
  };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('archives and restores encrypted company profiles under the matching identity checkpoint', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 100_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 8000 });
  const database = 'crm_company_profile_fixture';
  const pool = connect(database);
  const audit = connect(database, 'crm_backup', backupPassword);
  const restored = connect('crm_company_profile_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), audit.end(), restored.end()]); });
  const { directory, custody, peer, peerDirectory, pending, pendingDirectory, absent, unprovisioned, member } =
    await companyProfileFixture(t, { includePending: true });
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('A carga de perfis não deve contatar provedores.'); });
  operationEdit(peerDirectory, db => db.exec("UPDATE op_company SET payload = json_remove(payload, '$.shareWithAgents')"));
  operationEdit(pendingDirectory, db => db.prepare("UPDATE op_company SET payload = json_set(payload, '$.logoId', ?)").run(pendingLogo));
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyCompanyProfile(directory, manifest);
  const selections = ['default', peer, pending].map(workspaceId => selectProfile(workspaceId, plan));
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createCompanyProfileRepository({ pool: db, keyProvider });
  const load = (selection = selections[0], db = pool) => repository(db).importProfile(directory, manifest, selection, custody);
  const counts = async () => (await audit.query(`SELECT (SELECT count(*)::int FROM crm.company_profiles) AS profiles,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='perfis-empresa') AS checkpoints`)).rows[0];
  const loaded = [];

  await t.test('handles absence without touching PostgreSQL and checks identity and author before writing', async () => {
    const unused = { connect() { assert.fail('A ausência do perfil abriu o destino.'); } };
    assert.deepEqual(await load(selectProfile(absent, plan), unused), { status: 'absent', checkpoint: null });
    assert.deepEqual(await load(selectProfile(unprovisioned, plan), unused), { status: 'unprovisioned', checkpoint: null });
    await assert.rejects(load({ ...selections[0], companyProfilePlanSha256: 'e'.repeat(64) }, unused), mismatch);
    await assert.rejects(load(), mismatch);
    const identity = await reconcileLegacyIdentity(directory, manifest);
    for (const { workspaceId } of selections) await importLegacyMemberships(pool, identity, workspaceId);
    const differentActivity = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('active AND user_active AS active') && result.rows[0]) result.rows[0].active = true;
      return result;
    });
    await assert.rejects(load(selections[0], differentActivity), mismatch);
    const wrongIdentity = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.company_profiles')) return client.query(sql, args);
      const changed = [...args];
      changed[3] = changed[4];
      return client.query(sql, changed);
    });
    await assert.rejects(load(selections[0], wrongIdentity), mismatch);
    assert.deepEqual(await counts(), { profiles: 0, checkpoints: 0 });
  });

  await t.test('rolls back a partial write and imports once under a concurrent retry', async () => {
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.company_profiles')) throw new Error('Interrupção sintética após a escrita.');
      return result;
    });
    await assert.rejects(load(selections[0], interrupted), /Interrupção sintética/);
    assert.deepEqual(await counts(), { profiles: 0, checkpoints: 0 });
    const testedSql = intercept(pool, async (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.company_profiles')) {
        const serialized = JSON.stringify(args);
        for (const value of [marker, website, selectedId, pendingLogo, member.id]) {
          assert.ok(!serialized.includes(value));
          assert.ok(!serialized.includes(Buffer.from(value).toString('hex')));
        }
      }
      return client.query(sql, args);
    });
    const results = await Promise.all([load(selections[0], testedSql), load(selections[0], testedSql)]);
    assert.deepEqual(results.map(result => result.checkpoint.replayed).sort(), [false, true]);
    loaded.push(results.find(result => !result.checkpoint.replayed));
    keyProvider.active = 1;
    for (const selection of selections.slice(1)) loaded.push(await load(selection, testedSql));
    assert.deepEqual(loaded.map(result => result.status), ['ready', 'ready', 'requires_review']);
    assert.ok(loaded.every(result => result.publicationPaused && result.checkpoint.expectedCount === 1));
    assert.doesNotMatch(JSON.stringify(loaded), /MIG39_PERFIL_PRIVADO|MIG40_LOGO_PENDENTE_PRIVADO|shareWithAgents|selected-id/);
    assert.deepEqual(await counts(), { profiles: 3, checkpoints: 3 });
  });

  await t.test('preserves historical opt-in and constraints without releasing data to agents', async () => {
    const [root, privatePeer, reviewing] = await Promise.all(selections.map(selection => repository().readProfile(selection)));
    assert.deepEqual([root.shareWithAgents, root.sharing, root.author, root.authorId, root.logoOrdinal],
      [true, 'explicit', 'inactive', member.id, 4]);
    assert.equal(JSON.parse(Buffer.from(root.source.payload.base64, 'base64').toString()).logoId, selectedId);
    assert.deepEqual([privatePeer.shareWithAgents, privatePeer.sharing, privatePeer.author], [false, 'default_private', 'active']);
    assert.deepEqual([reviewing.author, reviewing.authorId, reviewing.logo, reviewing.logoOrdinal],
      ['outside_scope', null, 'requires_review', null]);
    assert.equal(JSON.parse(Buffer.from(reviewing.source.payload.base64, 'base64').toString()).logoId, pendingLogo);
    assert.deepEqual(reviewing.diagnostics.map(issue => issue.code), ['profile_author_outside_scope', 'profile_logo_missing']);
    assert.ok([root, privatePeer, reviewing].every(profile => profile.publicationPaused));
    const { rows } = await audit.query('SELECT workspace_id, publication_paused, key_id FROM crm.company_profiles');
    assert.deepEqual(new Map(rows.map(row => [row.workspace_id, row.key_id])),
      new Map([['default', keyIds[0]], [peer, keyIds[1]], [pending, keyIds[1]]]));
    assert.ok(rows.every(row => row.publication_paused));
    assert.deepEqual((await pool.query('SELECT workspace_id FROM crm.company_profiles')).rows, []);
    const visible = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id FROM crm.company_profiles'));
    assert.deepEqual(visible.rows, [{ workspace_id: peer }]);
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.company_profiles SET publication_paused=false')),
      { code: '42501' });
    await assert.rejects(audit.query('DELETE FROM crm.company_profiles'), { code: '42501' });
  });

  await t.test('rejects a different root, missing historical key and divergent stored context', async () => {
    const wrongRoot = 'e'.repeat(64);
    await assert.rejects(repository().readProfile({ ...selections[0], sourceManifestSha256: wrongRoot,
      companyProfilePlanSha256: legacyCompanyProfilePlanSha256(wrongRoot) }), mismatch);
    keyProvider.omitHistorical = true;
    try { await assert.rejects(repository().readProfile(selections[0]), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.omitHistorical = false; }
    const changed = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.company_profiles p') && result.rows[0]) result.rows[0].publicationPaused = false;
      return result;
    });
    await assert.rejects(repository(changed).readProfile(selections[0]), { code: 'RECORD_ENVELOPE_INVALID' });
    await assert.rejects(load(selections[0], changed), { code: 'RECORD_ENVELOPE_INVALID' });
  });

  await t.test('restores three profiles and their checkpoints with historical keys', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_company_profile_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(45_000) });
      console.log('PostgreSQL: perfis de empresa prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    for (const [index, selection] of selections.entries()) {
      const { profile } = await readLegacyPrivateCompanyProfile(directory, manifest, selection, custody);
      assert.deepEqual(await repository(restored).readProfile(selection), { ...profile, publicationPaused: true });
      assert.deepEqual(await load(selection, restored),
        { ...loaded[index], checkpoint: { ...loaded[index].checkpoint, replayed: true } });
    }
    assert.equal(network.mock.callCount(), 0);
  });
});
