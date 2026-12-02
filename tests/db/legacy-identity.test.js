import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { allPermissions, permissionPresets } from '../../src/auth/permissions.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

const ownerEmail = 'proprietaria-identidade@example.test';
const memberEmail = 'membro-identidade@example.test';
const password = 'Senha sintética para reconciliação!';
const ownerRequest = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };

function withCookies(result) {
  return { ...ownerRequest, headers: { cookie: result.cookies.map(cookie => cookie.split(';')[0]).join('; ') } };
}

function modifyDatabase(file, sql, ...parameters) {
  const database = new DatabaseSync(file);
  try { database.prepare(sql).run(...parameters); } finally { database.close(); }
}

function fixture(t) {
  const { directory } = temporaryDirectory(t, 'follow-crm-identity-');
  const auth = createAuth({ directory, ownerEmail });
  const authDb = join(directory, 'auth.sqlite');
  const inboxDb = join(directory, 'inbox.sqlite');
  let otherInbox;
  let second;
  let member;
  let revoked;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const root = withCookies(auth.setup({ email: ownerEmail, password, token }, ownerRequest));
    member = auth.createTeamMember({ name: 'Nome sintético do membro', email: memberEmail, password,
      jobRole: 'sdr', permissions: ['inbox.view'] }, root).member;
    revoked = auth.createTeamMember({ name: 'Nome sintético revogado', email: 'revogada-identidade@example.test', password,
      permissions: ['inbox.view'] }, root).member;
    auth.updateTeamMember(revoked.id, { active: false }, root);
    auth.createInvitation({ name: 'Nome sintético do convite', email: 'convidada-identidade@example.test',
      permissions: ['inbox.view'], jobRole: 'atendente' }, root);
    second = auth.createWorkspace({ name: 'Segunda empresa sintética' }, root).workspace.id;
    const other = withCookies(auth.switchWorkspace(second, root));
    const sameMember = auth.createTeamMember({ name: 'Outro nome sintético', email: memberEmail,
      jobRole: 'closer', permissions: ['inbox.view', 'inbox.reply'] }, other).member;
    assert.equal(sameMember.id, member.id);
    otherInbox = join(auth.workspaceDirectory(second), 'inbox.sqlite');
    mkdirSync(auth.workspaceDirectory(second), { recursive: true });
    for (const file of [inboxDb, otherInbox]) {
      const crm = openCrm(file, { externalAutomations: true });
      try {
        crm.receive({ channel: 'demo', address: 'cliente-identidade@example.test', name: 'Cliente sintético',
          body: 'Corpo sintético da conversa', externalId: 'msg-identidade', suppressAutomation: true });
      } finally { crm.close(); }
    }
  } finally { auth.close(); }
  modifyDatabase(inboxDb, 'UPDATE messages SET sender_user_id = ?', revoked.id);
  modifyDatabase(otherInbox, 'UPDATE leads SET assigned_user_id = ?', member.id);
  return { directory, authDb, inboxDb, otherInbox, second, member, revoked };
}

test('reconcilia proprietário, escopos e autores históricos sem divulgar material de autenticação', async t => {
  const { directory, authDb, second, member, revoked } = fixture(t);
  const database = new DatabaseSync(pathToFileURL(authDb).href + '?immutable=1', { readOnly: true });
  let sensitive;
  try {
    sensitive = [ownerEmail, memberEmail, password, 'Nome sintético', 'Corpo sintético', 'cliente-identidade@',
      ...Object.values(database.prepare('SELECT salt, password_hash FROM auth_owner').get()),
      ...Object.values(database.prepare("SELECT id, token_hash AS token FROM auth_invitations WHERE status='pending'").get()),
      database.prepare('SELECT token_hash AS token FROM auth_sessions LIMIT 1').get().token];
  } finally { database.close(); }
  const before = createHash('sha256').update(readFileSync(authDb)).digest('hex');
  const inventory = await inventoryLegacyCopy(directory);
  const result = await reconcileLegacyIdentity(directory, inventory);
  assert.equal(result.ownerId, 'owner');
  assert.deepEqual(new Set(result.workspaceIds), new Set(['default', second]));
  assert.equal(result.manifestSha256, createHash('sha256').update(JSON.stringify(inventory)).digest('hex'));
  assert.deepEqual(result.memberships.find(row => row.workspaceId === 'default' && row.userId === 'owner').permissions,
    allPermissions);
  const scoped = Object.fromEntries(result.memberships.filter(row => row.userId === member.id)
    .map(({ workspaceId, jobRole, permissions, active }) => [workspaceId, { jobRole, permissions, active }]));
  assert.deepEqual(scoped, { [second]: { jobRole: 'closer', permissions: ['inbox.view', 'inbox.reply'], active: true },
    default: { jobRole: 'sdr', permissions: ['inbox.view'], active: true } });
  assert.equal(result.memberships.find(row => row.userId === revoked.id).active, false);
  assert.deepEqual(result.authorReferences.filter(row => row.distinctAuthors === 1).map(({ workspaceId, column }) =>
    [workspaceId, column]), [['default', 'sender_user_id'], [second, 'assigned_user_id']]);
  const projection = JSON.stringify(result);
  for (const value of sensitive) assert.equal(projection.includes(value), false);
  assert.equal(createHash('sha256').update(readFileSync(authDb)).digest('hex'), before);
});

test('recusa cópia divergente do inventário e proprietário inconsistente', async t => {
  const { directory, authDb } = fixture(t);
  const inventory = await inventoryLegacyCopy(directory);
  modifyDatabase(authDb, "UPDATE auth_users SET name='Nome sintético alterado' WHERE id='owner'");
  await assert.rejects(reconcileLegacyIdentity(directory, inventory), { code: 'LEGACY_INVENTORY_MISMATCH' });
  modifyDatabase(authDb, "UPDATE auth_users SET email='outro@example.test' WHERE id='owner'");
  await assert.rejects(reconcileLegacyIdentity(directory, await inventoryLegacyCopy(directory)),
    { code: 'LEGACY_IDENTITY_INVALID' });
});

test('recusa autor de outra empresa e vínculo sem usuário', async t => {
  const { directory, authDb, otherInbox, revoked } = fixture(t);
  modifyDatabase(otherInbox, 'UPDATE leads SET assigned_user_id = ?', revoked.id);
  await assert.rejects(reconcileLegacyIdentity(directory, await inventoryLegacyCopy(directory)),
    { code: 'LEGACY_IDENTITY_INVALID' });
  modifyDatabase(otherInbox, 'UPDATE leads SET assigned_user_id = NULL');
  modifyDatabase(authDb, 'UPDATE auth_memberships SET user_id = ? WHERE user_id = ?', randomUUID(), revoked.id);
  await assert.rejects(reconcileLegacyIdentity(directory, await inventoryLegacyCopy(directory)),
    { code: 'LEGACY_IDENTITY_INVALID' });
});

test('recusa permissão ilegível ou ampliação do proprietário e valida e-mail dos membros', async t => {
  const { directory, authDb, member } = fixture(t);
  const current = () => inventoryLegacyCopy(directory).then(inventory => reconcileLegacyIdentity(directory, inventory));
  modifyDatabase(authDb, 'UPDATE auth_memberships SET permissions = ? WHERE user_id = ?', '{', member.id);
  await assert.rejects(current(), { code: 'LEGACY_IDENTITY_INVALID' });
  modifyDatabase(authDb, 'UPDATE auth_memberships SET permissions = ? WHERE user_id = ?', '[]', member.id);
  const empty = await current();
  assert.deepEqual(empty.memberships.find(row => row.userId === member.id).permissions, []);
  modifyDatabase(authDb, "UPDATE auth_memberships SET permissions = NULL WHERE workspace_id = 'default' AND user_id = 'owner'");
  await assert.rejects(current(), { code: 'LEGACY_IDENTITY_INVALID' });
  modifyDatabase(authDb, "UPDATE auth_memberships SET permissions = ? WHERE workspace_id = 'default' AND user_id = 'owner'", '["inbox.view"]');
  await assert.rejects(current(), { code: 'LEGACY_IDENTITY_INVALID' });
  modifyDatabase(authDb, "UPDATE auth_memberships SET permissions = ? WHERE user_id = 'owner'", JSON.stringify(allPermissions));
  modifyDatabase(authDb, 'UPDATE auth_users SET email = ? WHERE id = ?', 'Maiúscula@example.test', member.id);
  await assert.rejects(current(), { code: 'LEGACY_IDENTITY_INVALID' });
});

test('confere destinatário histórico da atribuição mesmo depois de uma nova atribuição', async t => {
  const { directory, otherInbox, revoked } = fixture(t);
  modifyDatabase(otherInbox, `INSERT INTO lead_events (lead_id, type, user_id, created_at, details)
    SELECT id, 'assignment', 'owner', '2026-11-28T12:00:00.000Z', ? FROM leads LIMIT 1`, JSON.stringify({ userId: revoked.id }));
  await assert.rejects(reconcileLegacyIdentity(directory, await inventoryLegacyCopy(directory)),
    { code: 'LEGACY_IDENTITY_INVALID' });
});

test('lê vínculos anteriores às colunas de permissões e recusa caixa ausente de uma empresa provisionada', async t => {
  const { directory, authDb, otherInbox, member } = fixture(t);
  for (const column of ['job_role', 'permissions', 'permission_revision', 'protected_owner']) {
    modifyDatabase(authDb, `ALTER TABLE auth_memberships DROP COLUMN ${column}`);
  }
  const migrated = await reconcileLegacyIdentity(directory, await inventoryLegacyCopy(directory));
  const owner = migrated.memberships.find(row => row.workspaceId === 'default' && row.userId === 'owner');
  const existingMember = migrated.memberships.find(row => row.workspaceId === 'default' && row.userId === member.id);
  assert.deepEqual([owner.protectedOwner, owner.permissionRevision, owner.permissions], [true, 1, allPermissions]);
  assert.deepEqual([existingMember.jobRole, existingMember.permissionRevision, existingMember.permissions],
    ['atendente', 1, permissionPresets.atendente]);
  unlinkSync(otherInbox);
  await assert.rejects(reconcileLegacyIdentity(directory, await inventoryLegacyCopy(directory)),
    { code: 'LEGACY_IDENTITY_INVALID' });
});
