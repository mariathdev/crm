import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const pgPassword = process.env.CRM_TEST_PG_PASSWORD;
const ownerEmail = 'mig04-sintetico@example.test';
const password = 'Senha sintética de importação MIG04';
const peer = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };

function sessionRequest(result) {
  return { ...peer, headers: { cookie: result.cookies.map(value => value.split(';')[0]).join('; ') } };
}

async function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-import-memberships-');
  const auth = createAuth({ directory, ownerEmail });
  let workspace;
  let revoked;
  let shared;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const owner = sessionRequest(auth.setup({ email: ownerEmail, password, token }, peer));
    const sharedIdentity = { name: 'Nome sintético compartilhado MIG04', email: 'mig04-duas@example.test' };
    shared = auth.createTeamMember({ ...sharedIdentity, password, permissions: ['inbox.view'] }, owner).member;
    revoked = auth.createTeamMember({ name: 'Nome sintético revogado MIG04', email: 'mig04-revogado@example.test',
      password, permissions: [] }, owner).member;
    auth.updateTeamMember(revoked.id, { active: false }, owner);
    workspace = auth.createWorkspace({ name: 'Outra empresa sintética' }, owner).workspace.id;
    const other = sessionRequest(auth.switchWorkspace(workspace, owner));
    auth.createTeamMember({ ...sharedIdentity, jobRole: 'closer', permissions: ['inbox.view', 'inbox.reply'] }, other);
    openCrm(join(directory, 'inbox.sqlite'), { externalAutomations: true }).close();
  } finally { auth.close(); }
  const database = new DatabaseSync(join(directory, 'auth.sqlite'));
  try {
    database.prepare('UPDATE auth_memberships SET permission_revision = ? WHERE workspace_id = ? AND user_id = ?')
      .run(2_147_483_648, workspace, shared.id);
  } finally { database.close(); }
  const snapshot = await reconcileLegacyIdentity(directory, await inventoryLegacyCopy(directory));
  return { workspace, snapshot, shared, revoked };
}

function interruptAfterWrite(pool) {
  return { async connect() {
    const client = await pool.connect();
    return {
      release: error => client.release(error),
      async query(sql, parameters) {
        const result = await client.query(sql, parameters);
        if (sql.includes('INSERT INTO crm.imported_memberships')) throw new Error('interrupção sintética antes do commit');
        return result;
      }
    };
  } };
}

function listMemberships(pool, workspaceId) {
  return withWorkspaceTransaction(pool, workspaceId, async tx => (await tx.query(`
    SELECT user_id, active, permission_revision, permissions FROM crm.imported_memberships ORDER BY user_id
  `)).rows);
}

test('confere empresa e vínculo com identidade antes da carga', async () => {
  const pool = { connect() { assert.fail('A projeção inválida não pode abrir conexão.'); } };
  await assert.rejects(importLegacyMemberships(pool, {}, 'default'), TypeError);
  await assert.rejects(importLegacyMemberships(pool, {
    manifestSha256: 'a'.repeat(64), workspaceIds: ['default'], users: [], memberships: [{ workspaceId: 'default', userId: 'owner' }]
  }, 'default'), TypeError);
});

test('carrega a projeção de identidade, retoma o lote e confere o escopo no PostgreSQL', {
  skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 25_000
}, async t => {
  assert.match(pgPassword, /^[a-f0-9]{64}$/);
  const pool = new pg.Pool({ host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password: pgPassword,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
  t.after(() => pool.end());
  const { snapshot, workspace, shared, revoked } = await fixture(t);
  let otherBatchId;

  await t.test('reverte o lote inteiro quando a execução para depois da escrita', async () => {
    await assert.rejects(importLegacyMemberships(interruptAfterWrite(pool), snapshot, 'default'), /interrupção sintética/);
    assert.deepEqual(await listMemberships(pool, 'default'), []);
    const { rows: [visible] } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(
      "SELECT EXISTS (SELECT 1 FROM crm.import_batches WHERE domain = 'identidade') AS exists"));
    assert.equal(visible.exists, false);
  });

  await t.test('importa duas empresas e compara o resultado de uma reaplicação', async () => {
    const first = await importLegacyMemberships(pool, snapshot, 'default');
    const second = await importLegacyMemberships(pool, snapshot, workspace);
    otherBatchId = second.batchId;
    assert.equal(first.expectedCount, 3);
    assert.equal(second.expectedCount, 2);
    assert.equal(first.manifestSha256, snapshot.manifestSha256);
    assert.notEqual(first.batchId, second.batchId);
    const again = await importLegacyMemberships(pool, snapshot, 'default');
    assert.deepEqual(again, { ...first, replayed: true });
    const rootMembers = await listMemberships(pool, 'default');
    const otherMembers = await listMemberships(pool, workspace);
    assert.equal(rootMembers.find(row => row.user_id === revoked.id).active, false);
    assert.equal(rootMembers.find(row => row.user_id === revoked.id).permission_revision, '2');
    assert.equal(otherMembers.find(row => row.user_id === shared.id).permission_revision, '2147483648');
    assert.deepEqual(rootMembers.find(row => row.user_id === shared.id).permissions, ['inbox.view']);
    assert.deepEqual(otherMembers.find(row => row.user_id === shared.id).permissions, ['inbox.view', 'inbox.reply']);
    const divergent = structuredClone(snapshot);
    divergent.memberships.find(row => row.workspaceId === 'default' && row.userId === shared.id).permissions = [];
    await assert.rejects(importLegacyMemberships(pool, divergent, 'default'), { code: 'IMPORT_MEMBERSHIPS_MISMATCH' });
    assert.deepEqual(await listMemberships(pool, 'default'), rootMembers);
  });

  await t.test('restringe escrita fora da empresa e nega alterações posteriores', async () => {
    assert.deepEqual((await pool.query('SELECT user_id FROM crm.imported_memberships')).rows, []);
    await assert.rejects(withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      INSERT INTO crm.imported_memberships (workspace_id, batch_id, user_id, role, job_role,
        active, user_active, protected_owner, permission_revision, permissions)
      SELECT $1, batch_id, user_id, role, job_role, active, user_active, protected_owner, permission_revision, permissions
      FROM crm.imported_memberships WHERE user_id = 'owner'
    `, [workspace])), { code: '42501' });
    await assert.rejects(withWorkspaceTransaction(pool, 'default', tx => tx.query(`
      INSERT INTO crm.imported_memberships (workspace_id, batch_id, user_id, role, job_role,
        active, user_active, protected_owner, permission_revision, permissions)
      SELECT workspace_id, $1, user_id, role, job_role, active, user_active, protected_owner, permission_revision, permissions
      FROM crm.imported_memberships WHERE user_id = 'owner'
    `, [otherBatchId])), { code: '23503' });
    await assert.rejects(withWorkspaceTransaction(pool, 'default', tx => tx.query(
      'UPDATE crm.imported_memberships SET active = false')), { code: '42501' });
  });
});
