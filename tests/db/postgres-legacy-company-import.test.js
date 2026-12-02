import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';
import pg from 'pg';
import { createOperations } from '../../src/operations/index.js';
import { createCompanyArchive } from '../../src/db/company/archive.js';
import { applyImportBatch, deterministicImportBatchId } from '../../src/db/import/batches.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { importLegacyCompanies } from '../../src/db/legacy/company-import.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { companyProfileFixture, document, documentId, marker, operationEdit, png, selectedId } from '../fixtures/legacy-company-profile-fixture.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
const privateName = 'MIG42_PRIVADO_SEM_MARCADOR';
const first = 'company-import-fixture-first';
const second = 'company-import-fixture-second';
const failure = (reason, position) => ({ code: 'LEGACY_COMPANY_IMPORT_FAILED', reason, position });
const mismatch = 'COMPANY_IMPORT_DESTINATION_MISMATCH';

function destinationKeys() {
  const keys = new Map();
  const getKey = ({ workspaceId, purpose, keyId }) => {
    assert.ok(['company-profile', 'company-material','company-material-directory'].includes(purpose));
    const coordinate = JSON.stringify([workspaceId, purpose, keyId]);
    if (!keys.has(coordinate)) keys.set(coordinate, randomBytes(32));
    return keys.get(coordinate);
  };
  return { active: first, getKey, getActiveKey(scope) { return { id: this.active, key: getKey({ ...scope, keyId: this.active }) }; } };
}

function intercept(pool, query) {
  return { async connect() {
    const client = await pool.connect();
    return { release: error => client.release(error), query: (sql, args) => query(client, sql, args) };
  } };
}

test('coordinates paused company archives and authenticates the logo relation through restore', {
  skip: !(password && backupPassword) && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 120_000
}, async t => {
  const connect = (database, user = 'crm_runtime', secret = password) => new pg.Pool({ host: 'postgres-fixture', database, user, password: secret,
    max: 4, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
  const database = 'crm_company_import_fixture';
  const restoreDatabase = 'crm_company_import_restore_fixture';
  const pool = connect(database);
  const auditPool = connect(database, 'crm_backup', backupPassword);
  const restored = connect(restoreDatabase);
  const restoredAudit = connect(restoreDatabase, 'crm_backup', backupPassword);
  t.after(async () => { await Promise.all([pool.end(), auditPool.end(), restored.end(), restoredAudit.end()]); });
  const { directory, peer, peerDirectory, pending, pendingDirectory, absent, unprovisioned, custody, keys } =
    await companyProfileFixture(t, { includePending: true });
  const network = t.mock.method(globalThis, 'fetch', () => { throw new Error('A conciliação não deve chamar provedores.'); });
  const missingMarker = join(directory, 'workspaces', absent);
  const operations = createOperations({ directory: missingMarker, workspaceId: absent });
  try { operations.updateCompany({ name: privateName }); }
  finally { operations.close(); }
  operationEdit(missingMarker, db => db.exec("DELETE FROM op_meta WHERE key='meeting_webhook'"));
  const wrongDigest = createHash('sha256').update('MIG42_DIVERGENCIA_PRIVADA').digest('hex');
  operationEdit(peerDirectory, db => db.prepare('UPDATE op_company_files SET hash=? WHERE id=?').run(wrongDigest, selectedId));
  operationEdit(directory, db => {
    const { payload } = db.prepare('SELECT payload FROM op_company').get();
    const start = payload.indexOf(marker);
    const updated = Buffer.concat([Buffer.from(payload.slice(0, start)), Buffer.from([0xff]), Buffer.from(payload.slice(start + marker.length))]);
    db.prepare('UPDATE op_company SET payload=CAST(? AS TEXT)').run(updated);
  });
  operationEdit(pendingDirectory, db => db.exec('DELETE FROM op_company'));
  const manifest = await inventoryLegacyCopy(directory);
  const identity = await reconcileLegacyIdentity(directory, manifest);
  const keyProvider = destinationKeys();
  const ports = { pool, auditPool, keyProvider, legacyCustody: custody };
  const run = overrides => importLegacyCompanies({ ...ports, ...overrides }, directory, manifest);
  const counts = async () => (await auditPool.query(`SELECT (SELECT count(*)::int FROM crm.company_profiles) AS profiles,
    (SELECT count(*)::int FROM crm.company_materials) AS materials,
    (SELECT count(*)::int FROM crm.company_logo_links) AS links,
    (SELECT count(*)::int FROM crm.import_batches WHERE domain IN ('perfis-empresa','materiais-empresa')) AS checkpoints`)).rows[0];
  let completed;

  await t.test('verifies same-database auditing and all source and identity dependencies before any write', async () => {
    const unavailable = { getLegacyKey() { assert.fail('A auditoria inválida alcançou a custódia.'); } };
    await assert.rejects(run({ auditPool: pool, legacyCustody: unavailable }), failure('COMPANY_IMPORT_AUDIT_REQUIRED', { stage: 'destination' }));
    await assert.rejects(run({ auditPool: restoredAudit, legacyCustody: unavailable }),
      failure('COMPANY_IMPORT_AUDIT_DESTINATION_MISMATCH', { stage: 'destination' }));
    await assert.rejects(run({ legacyCustody: { getLegacyKey: ({ workspaceId }) => keys.get(workspaceId === peer ? 'default' : workspaceId) } }),
      failure('LEGACY_COMPANY_PROFILE_INVALID', { stage: 'origin', workspaceId: peer }));
    for (const workspaceId of ['default', peer]) await importLegacyMemberships(pool, identity, workspaceId);
    await assert.rejects(run(), failure(mismatch, { stage: 'profile', ordinal: 1, workspaceId: pending }));
    assert.deepEqual(await counts(), { profiles: 0, materials: 0, links: 0, checkpoints: 0 });
    await importLegacyMemberships(pool, identity, pending);
    const missingDirectoryKey={...keyProvider,getActiveKey(scope){
      if(scope.workspaceId===peer&&scope.purpose==='company-material-directory')return null;
      return keyProvider.getActiveKey(scope);
    }};
    await assert.rejects(run({keyProvider:missingDirectoryKey}),error=>
      error.reason==='RECORD_KEY_UNAVAILABLE'&&error.position.stage==='materials'&&error.position.workspaceId===peer);
    assert.deepEqual(await counts(),{profiles:0,materials:0,links:0,checkpoints:0});
  });

  await t.test('retains committed batches and resumes after interrupted material and logo transactions', async () => {
    const interrupt = (match, accept = () => true) => intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes(match) && accept(args)) throw new Error(privateName);
      return result;
    });
    const failing = interrupt('INSERT INTO crm.company_materials', args => args[0] === 'default' && args[3] === 4);
    await assert.rejects(run({ pool: failing }), error => {
      assert.deepEqual({ code: error.code, reason: error.reason, position: error.position },
        failure('IMPORT_FAILED', { stage: 'materials', ordinal: 4, workspaceId: 'default' }));
      assert.doesNotMatch(error.message, /MIG42_PRIVADO/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.deepEqual(await counts(), { profiles: 1, materials: 3, links: 0, checkpoints: 4 });

    const corrupted = intercept(pool, async (client, sql, args) => {
      const result = await client.query(sql, args);
      if (sql.includes('FROM crm.company_materials m') && args[0] === 'default' && args[3] === 1 && result.rows[0]) {
        result.rows[0].ciphertext[0] ^= 1;
      }
      return result;
    });
    await assert.rejects(run({ pool: corrupted }), failure('RECORD_ENVELOPE_INVALID', { stage: 'materials', ordinal: 1, workspaceId: 'default' }));
    assert.deepEqual(await counts(), { profiles: 1, materials: 3, links: 0, checkpoints: 4 });
    keyProvider.active = second;
    const changedProof = intercept(pool, async (client, sql, args) => {
      if (!sql.includes('INSERT INTO crm.company_logo_links')) return client.query(sql, args);
      const changed = [...args];
      changed[12] = Buffer.alloc(32);
      return client.query(sql, changed);
    });
    await assert.rejects(run({ pool: changedProof }), failure(mismatch, { stage: 'logo', ordinal: 4, workspaceId: 'default' }));
    let reads = 0;
    const changingCode = intercept(pool, async (client, sql, args) => {
      if (sql.includes('INSERT INTO crm.company_logo_links')) {
        throw Object.defineProperty(new Error(privateName), 'code', { get() { return ++reads === 1 ? 'EACCES' : privateName; } });
      }
      return client.query(sql, args);
    });
    await assert.rejects(run({ pool: changingCode }), failure('EACCES', { stage: 'logo', ordinal: 4, workspaceId: 'default' }));
    assert.equal(reads, 1);
    await assert.rejects(run({ pool: interrupt('INSERT INTO crm.company_logo_links') }),
      failure('IMPORT_FAILED', { stage: 'logo', ordinal: 4, workspaceId: 'default' }));
    assert.deepEqual(await counts(), { profiles: 1, materials: 4, links: 0, checkpoints: 5 });
  });

  await t.test('reconciles links and diagnostics and looks up custody once per active workspace', async () => {
    const getLegacyKey = t.mock.fn(custody.getLegacyKey);
    completed = await run({ legacyCustody: { getLegacyKey } });
    const company = id => completed.workspaces.find(item => item.workspaceId === id);
    assert.equal(completed.publicationPaused, true);
    assert.deepEqual(company('default').totals, { profiles: 1, materials: 4, logoLinks: 1, checkpoints: 5 });
    assert.deepEqual([company('default').logo, company('default').logoOrdinal, company('default').replayed], ['linked', 4, 5]);
    assert.deepEqual([company(peer).profile, company(peer).logo, company(peer).pending], ['ready', 'requires_review', [2]]);
    assert.deepEqual(company(peer).diagnostics, [{ code: 'file_hash_mismatch', domain: 'files', ordinal: 2 }]);
    assert.deepEqual([company(pending).profile, company(pending).logo, company(pending).pending], ['absent', 'absent', [2]]);
    assert.deepEqual(company(pending).diagnostics, [{ code: 'file_logo_without_profile', domain: 'files', ordinal: 2 }]);
    assert.deepEqual([company(absent).status, company(absent).profile, company(absent).totals.profiles], ['awaiting_origin', 'awaiting_origin', 0]);
    assert.equal(company(unprovisioned).status, 'unprovisioned');
    assert.deepEqual(new Set(getLegacyKey.mock.calls.map(call => call.arguments[0].workspaceId)), new Set(['default', peer, pending]));
    assert.equal(getLegacyKey.mock.callCount(), 3);
    assert.deepEqual(await counts(), { profiles: 2, materials: 6, links: 1, checkpoints: 8 });
    const { rows: states } = await auditPool.query("SELECT workspace_id, material_ordinal FROM crm.company_logo_links");
    assert.deepEqual(states, [{ workspace_id: 'default', material_ordinal: 4 }]);
    assert.deepEqual((await pool.query('SELECT material_ordinal FROM crm.company_logo_links')).rows, []);
    assert.deepEqual((await withWorkspaceTransaction(pool, peer, tx => tx.query('SELECT material_ordinal FROM crm.company_logo_links'))).rows, []);
    for (const privateValue of [marker, privateName, wrongDigest, selectedId, documentId]) {
      assert.ok(!JSON.stringify(completed).includes(privateValue));
    }
  });

  async function verifyCatalog(db) {
    const archive=createCompanyArchive({pool:db,keyProvider});
    const list=(workspaceId,includeProfile)=>withWorkspaceTransaction(db,workspaceId,tx=>
      archive.readCatalogInTransaction(tx,workspaceId,{includeProfile}));
    const root=await list('default',true);
    assert.equal(root.profile.needsReview,true);
    assert.equal(root.profile.shareWithAgents,false);
    assert.equal(root.files.length,4);
    assert.doesNotMatch(JSON.stringify(root),/sourceManifest|base64|ciphertext|extracted|hash/);
    const unchecked=intercept(db,(client,sql,args)=>{
      assert.doesNotMatch(sql,/m\.ciphertext[,\s]/);
      return client.query(sql,args);
    });
    await withWorkspaceTransaction(unchecked,'default',tx=>archive.readCatalogInTransaction(tx,'default',{includeProfile:false}));
    const download=(workspaceId,id)=>withWorkspaceTransaction(db,workspaceId,tx=>archive.downloadInTransaction(tx,workspaceId,id));
    const [file,logo]=await Promise.all([download('default',documentId),download('default',selectedId)]);
    try{
      assert.deepEqual(file.bytes,document);
      assert.equal(file.mime,'application/octet-stream');
      assert.deepEqual(logo.bytes,png);
      assert.equal(logo.mime,'image/png');
    }finally{file.bytes.fill(0);logo.bytes.fill(0);}
    await assert.rejects(()=>download(peer,selectedId),{status:404});
    const peerProfile=(await list(peer,true)).profile;
    assert.equal(peerProfile.name,marker);
    assert.equal(peerProfile.logoId,null);
    return root;
  }
  let online;
  await t.test('lists verified descriptors without opening material bytes and limits downloads to the source workspace',async()=>{
    online=await verifyCatalog(pool);
  });

  await t.test('restores the archive and rejects mismatched roots, excessive checkpoints and wrong logo links', async () => {
    const listener = await restored.connect();
    try {
      await listener.query('LISTEN crm_test_company_import_restore_complete');
      const ready = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: perfis, materiais e vínculos prontos para exportação.');
      await ready;
    } finally { listener.release(); }
    const restoredRun = () => run({ pool: restored, auditPool: restoredAudit });
    const recovered = await restoredRun();
    assert.deepEqual(recovered, { ...completed, workspaces: completed.workspaces.map(item => ({ ...item, replayed: item.totals.checkpoints })) });
    assert.deepEqual(await verifyCatalog(restored),online);
    const root = Buffer.from(completed.manifestSha256, 'hex');
    await assert.rejects(withWorkspaceTransaction(restored, peer, tx => tx.query(
      'INSERT INTO crm.company_logo_links VALUES ($1,$2,$3)', [peer, Buffer.alloc(32), 1])), { code: '23503' });
    await applyImportBatch(restored, 'default', {
      batchId: deterministicImportBatchId(['MIG42', 'extra']), domain: 'materiais-empresa',
      batchNumber: 20, transformVersion: 1, manifestSha256: completed.companyProfilePlanSha256, expectedCount: 0
    }, () => 0);
    await assert.rejects(restoredRun(), failure(mismatch, { stage: 'preflight', workspaceId: 'default' }));
    await assert.rejects(withWorkspaceTransaction(restored,'default',tx=>
      createCompanyArchive({pool:restored,keyProvider}).readCatalogInTransaction(tx,'default',{includeProfile:true})),{status:409});
    await withWorkspaceTransaction(pool, peer, tx => tx.query('INSERT INTO crm.company_logo_links VALUES ($1,$2,$3)', [peer, root, 1]));
    await assert.rejects(run(), failure(mismatch, { stage: 'preflight', workspaceId: peer }));
    assert.equal(network.mock.callCount(), 0);
  });
});
