import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createCompanyMaterialRepository } from '../../src/db/company/materials.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { legacyCompanyMaterialMaxBytes, planLegacyCompanyProfile, readLegacyPrivateCompanyMaterial } from '../../src/db/legacy/company-profile.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { at } from '../fixtures/legacy-calendar-fixture.js';
import { companyProfileFixture, document, documentId, marker, operationEdit, png, selectedId, selectMaterial } from '../fixtures/legacy-company-profile-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const mismatch = { code: 'IMPORT_COMPANY_MATERIAL_MISMATCH' };
const ids = ['material-fixture-first', 'material-fixture-second'];
const peerName = 'MIG41_MATERIAL_PRIVADO.txt';
const peerText = 'MIG41_TEXTO_PRIVADO\0😀';
const differentBytes = Buffer.from('MIG41_BYTES_PRIVADOS');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function destinationKeys() {
  const keys = new Map();
  const read = ({ workspaceId, purpose, keyId }) => {
    assert.ok(['company-material','company-material-directory'].includes(purpose));
    const entry = JSON.stringify([workspaceId,purpose,keyId]);
    if (!keys.has(entry)) keys.set(entry, randomBytes(32));
    return keys.get(entry);
  };
  return {
    active: 0,
    omitHistorical: false,
    getActiveKey(scope) {
      const id = ids[this.active];
      return { id, key: read({ ...scope, keyId: id }) };
    },
    getKey(scope) { return this.omitHistorical && scope.keyId === ids[0] ? null : read(scope); }
  };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('archives intact company materials and restores them with historical keys', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const database = 'crm_company_material_fixture';
  const pool = connect(database);
  const audit = connect(database, 'crm_backup', backupPassword);
  const restored = connect('crm_company_material_restore_fixture');
  t.after(async () => { await Promise.all([pool.end(), audit.end(), restored.end()]); });
  const { directory, peer, peerDirectory, absent, unprovisioned, custody, keys } = await companyProfileFixture(t);
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('A carga de materiais não deve contatar provedores.'); });
  const largestLogo = Buffer.alloc(legacyCompanyMaterialMaxBytes, 71);
  largestLogo.set(png);
  operationEdit(directory, db => db.prepare('UPDATE op_company_files SET size=?, bytes=?, hash=? WHERE id=?')
    .run(largestLogo.length, largestLogo, hash(largestLogo), selectedId));
  operationEdit(peerDirectory, db => {
    db.exec('DELETE FROM op_company');
    db.prepare('UPDATE op_company_files SET name=?, extracted=?, bytes=?, size=?, hash=? WHERE id=?')
      .run(peerName, peerText, differentBytes, differentBytes.length, hash(differentBytes), documentId);
    db.prepare('INSERT INTO op_company_files VALUES (?,?,?,?,?,?,?,?,?)')
      .run('mig41-pending-id', 'MIG41_REVISAR_PRIVADO.txt', 'text/plain', 'document', 1, Buffer.from('x'), '', hash('y'), at(2));
  });
  const manifest = await inventoryLegacyCopy(directory);
  const plan = await planLegacyCompanyProfile(directory, manifest);
  const selection = (ordinal, workspaceId = 'default') => selectMaterial(workspaceId, plan, ordinal);
  const valid = [selection(1), selection(2), selection(3), selection(4), selection(1, peer)];
  const keyProvider = destinationKeys();
  const repository = (db = pool) => createCompanyMaterialRepository({ pool: db, keyProvider });
  const load = (chosen = valid[0], db = pool, authorization = custody) => repository(db).importMaterial(directory, manifest, chosen, authorization);
  const stored = [];
  const counts = async () => (await audit.query(`SELECT (SELECT count(*)::int FROM crm.company_materials) AS materials,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain='materiais-empresa') AS checkpoints`)).rows[0];

  await t.test('reports pending files and missing sources before connecting to the destination', async () => {
    const unused = { connect() { assert.fail('Um arquivo sem evidência abriu o destino.'); } };
    await assert.rejects(load(valid[0], unused, { getLegacyKey: () => keys.get(peer) }), { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
    for (const [workspaceId, status] of [[absent, 'absent'], [unprovisioned, 'unprovisioned']]) {
      assert.deepEqual(await load(selection(1, workspaceId), unused), { status, ordinal: 1, diagnostics: [], checkpoint: null });
    }
    for (const [ordinal, code] of [[2, 'file_logo_without_profile'], [3, 'file_hash_mismatch']]) {
      assert.deepEqual(await load(selection(ordinal, peer), unused), { status: 'requires_review', ordinal,
        diagnostics: [{ code, domain: 'files', ordinal }], checkpoint: null });
    }
    await assert.rejects(load(selection(5), unused), { code: 'LEGACY_COMPANY_PROFILE_INVALID' });
    assert.deepEqual(await counts(), { materials: 0, checkpoints: 0 });
  });

  await t.test('requires the matching identity and commits bytes and checkpoint together', async () => {
    await assert.rejects(load(), mismatch);
    const identity = await reconcileLegacyIdentity(directory, manifest);
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(pool, identity, workspaceId);
    const wrongOrdinal = intercept(pool, (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.company_materials')) return client.query(sql, args);
      const changed = [...args];
      changed[3] += 1;
      return client.query(sql, changed);
    });
    await assert.rejects(load(valid[0], wrongOrdinal), mismatch);
    const interrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('INSERT INTO crm.company_materials')) throw new Error('Interrupção sintética após a escrita.');
      return result;
    });
    await assert.rejects(load(valid[3], interrupted), /Interrupção sintética/);
    assert.deepEqual(await counts(), { materials: 0, checkpoints: 0 });
  });

  await t.test('authenticates retries, preserves different files with coincident IDs and accepts the size limit', async () => {
    const observed = intercept(pool, (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.company_materials')) {
        for (const value of [marker, selectedId, documentId, peerName, peerText, differentBytes, hash(largestLogo)]) {
          const needle = Buffer.from(value);
          assert.ok(args.every(arg => Buffer.isBuffer(arg) ? !arg.includes(needle) : !String(arg).includes(needle.toString())));
        }
      }
      return client.query(sql, args);
    });
    const concurrent = await Promise.all([load(valid[0], observed), load(valid[0], observed)]);
    assert.deepEqual(concurrent.map(item => item.checkpoint.replayed).sort(), [false, true]);
    stored.push(concurrent.find(item => !item.checkpoint.replayed));
    keyProvider.active = 1;
    for (const chosen of valid.slice(1)) stored.push(await load(chosen, observed));
    assert.ok(stored.every(item => item.status === 'ready' && item.publicationPaused && item.checkpoint.expectedCount === 1));
    assert.doesNotMatch(JSON.stringify(stored), /MIG41_|MIG39_PERFIL_PRIVADO|selected-id/);
    const [retained, image, text, logo, other] = await Promise.all(valid.map(chosen => repository().readMaterial(chosen)));
    assert.equal(retained.role, 'retained_logo');
    assert.deepEqual([image.kind, image.extracted], ['document', '']);
    assert.equal(hash(image.bytes), hash(retained.bytes));
    assert.deepEqual([text.id, text.bytes], [documentId, document]);
    assert.deepEqual([logo.id, logo.role, logo.bytes.length, logo.hash],
      [selectedId, 'selected_logo', legacyCompanyMaterialMaxBytes, hash(largestLogo)]);
    assert.ok(logo.bytes.equals(largestLogo));
    assert.deepEqual([other.id, other.name, other.extracted, other.bytes], [documentId, peerName, peerText, differentBytes]);
    assert.ok([retained, image, text, logo, other].every(item => item.publicationPaused));
    assert.deepEqual(await counts(), { materials: 5, checkpoints: 5 });
    const { rows } = await audit.query("SELECT key_id FROM crm.company_materials WHERE workspace_id='default' ORDER BY file_ordinal");
    assert.deepEqual(rows.map(row => row.key_id), [ids[0], ids[1], ids[1], ids[1]]);
  });

  await t.test('applies workspace policies and detects substituted content and pause metadata', async () => {
    assert.deepEqual((await pool.query('SELECT file_ordinal FROM crm.company_materials')).rows, []);
    const isolated = await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT workspace_id, file_ordinal FROM crm.company_materials'));
    assert.deepEqual(isolated.rows, [{ workspace_id: peer, file_ordinal: 1 }]);
    await assert.rejects(withWorkspaceTransaction(pool, peer, tx => tx.query('UPDATE crm.company_materials SET publication_paused=false')),
      { code: '42501' });
    await assert.rejects(audit.query('DELETE FROM crm.company_materials'), { code: '42501' });
    keyProvider.omitHistorical = true;
    try { await assert.rejects(repository().readMaterial(valid[0]), { code: 'RECORD_KEY_UNAVAILABLE' }); }
    finally { keyProvider.omitHistorical = false; }
    const changed = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.company_materials m') && result.rows[0]) result.rows[0].publicationPaused = false;
      return result;
    });
    const replaced = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.company_materials m') && result.rows[0]) result.rows[0].ciphertext[0] ^= 1;
      return result;
    });
    for (const db of [changed, replaced]) {
      await assert.rejects(repository(db).readMaterial(valid[0]), { code: 'RECORD_ENVELOPE_INVALID' });
      await assert.rejects(load(valid[0], db), { code: 'RECORD_ENVELOPE_INVALID' });
    }
  });

  await t.test('restores five paused materials and their matching checkpoints', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_company_material_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: materiais de empresa prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    const beforeProjection=await withWorkspaceTransaction(restored,valid[0].workspaceId,tx=>
      tx.query('SELECT count(*)::int AS count FROM crm.company_material_directory'));
    assert.equal(beforeProjection.rows[0].count,0);
    const replay=await Promise.all([load(valid[0],restored),load(valid[0],restored)]);
    assert.ok(replay.every(result=>result.checkpoint.replayed));
    const afterProjection=await withWorkspaceTransaction(restored,valid[0].workspaceId,tx=>
      tx.query('SELECT count(*)::int AS count FROM crm.company_material_directory'));
    assert.equal(afterProjection.rows[0].count,1);
    for (const [index, chosen] of valid.entries()) {
      const { material } = await readLegacyPrivateCompanyMaterial(directory, manifest, chosen, custody);
      assert.deepEqual(await repository(restored).readMaterial(chosen), { ...material, publicationPaused: true });
      assert.deepEqual(await load(chosen, restored),
        { ...stored[index], checkpoint: { ...stored[index].checkpoint, replayed: true } });
    }
    assert.equal(network.mock.callCount(), 0);
  });
});
