import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAuth } from '../../src/auth/index.js';
import { openCrm } from '../../src/crm.js';
import { createPlatformOAuthApps } from '../../src/oauth/platform-apps.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';
import { createWorkspaceRuntime } from '../../src/workspace/runtime.js';

const ownerEmail = 'dona-inventario@example.test';
const ownerPassword = 'Senha sintética de inventário 2026!';
const contactName = 'Contato sintético não exposto';
const message = 'Corpo sintético fora do inventário';

function bytesHash(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function addContact(crm) {
  return crm.receive({ channel: 'demo', address: 'contato-inventario@example.test', name: contactName,
    body: message, externalId: 'legado-inventario', createdAt: '2026-11-28T12:30:00.000Z', suppressAutomation: true }).id;
}

function names(directory) {
  return readdirSync(directory, { recursive: true }).sort();
}

async function createCopy(t, { allDomains = false } = {}) {
  const { directory } = temporaryDirectory(t, 'follow-crm-inventory-');
  const source = join(directory, 'origem');
  const copy = join(directory, 'Cópia #1');
  const auth = createAuth({ directory: source, ownerEmail });
  let second;
  let empty;
  try {
    const token = new URLSearchParams(new URL(auth.bootstrapUrl).hash.slice(1)).get('setup');
    const peer = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
    const session = await auth.setup({ email: ownerEmail, token, password: ownerPassword }, peer);
    const request = { ...peer, headers: { cookie: session.cookies.map(line => line.split(';')[0]).join('; ') } };
    second = auth.createWorkspace({ name: 'Segunda empresa sintética de inventário' }, request).workspace.id;
    empty = auth.createWorkspace({ name: 'Empresa sintética ainda sem runtime' }, request).workspace.id;
    const ids = ['default', second];
    const contactIds = [];
    const registry = allDomains ? createPlatformOAuthApps({ directory: join(source, 'platform-oauth') }) : undefined;
    try {
      for (const workspaceId of ids) {
        const workspacePath = auth.workspaceDirectory(workspaceId);
        mkdirSync(workspacePath, { recursive: true });
        if (allDomains) {
          const runtime = createWorkspaceRuntime({ workspaceId, directory: workspacePath, auth,
            port: 4189, whatsappEnabled: false, appRegistry: registry, aiOptions: { allowEnvironmentCredentials: false } });
          try { contactIds.push(addContact(runtime.crm)); } finally { await runtime.close(); }
        } else {
          const crm = openCrm(join(workspacePath, 'inbox.sqlite'), { externalAutomations: true });
          try { contactIds.push(addContact(crm)); } finally { crm.close(); }
        }
      }
    } finally { registry?.close(); }
    assert.deepEqual(contactIds, [1, 1]);
  } finally { auth.close(); }
  cpSync(source, copy, { recursive: true });
  return { directory, source, copy, second, empty };
}

test('inventário reproduz contagens e hashes das duas empresas sem retornar conteúdo ou caminhos absolutos', async t => {
  const { copy, source, second, empty } = await createCopy(t, { allDomains: true });
  const initialPaths = names(copy);
  const contents = initialPaths.filter(name => name.endsWith('.sqlite'));
  const before = contents.map(path => bytesHash(join(copy, path)));
  const inventory = await inventoryLegacyCopy(copy);
  assert.deepEqual(await inventoryLegacyCopy(copy), inventory);
  assert.deepEqual(names(copy), initialPaths);
  assert.deepEqual(contents.map(path => bytesHash(join(copy, path))), before);
  assert.deepEqual(contents.map(path => bytesHash(join(source, path))), before);
  assert.equal(inventory.formatVersion, 1);
  assert.equal(inventory.installation[0].tables.find(row => row.name === 'auth_workspaces').rows, '3');
  assert.equal(inventory.installation[1].file, 'platform-oauth/integration-oauth.sqlite');
  assert.equal(inventory.installation[1].status, 'present');
  for (const id of ['default', second]) {
    const workspace = inventory.workspaces.find(workspace => workspace.id === id);
    assert.equal(workspace.provisioned, true);
    assert.equal(workspace.databases.length, 11);
    assert.equal(workspace.databases.every(db => db.status === 'present'), true);
    const inbox = workspace.databases[0];
    assert.deepEqual(inbox.tables.filter(row => ['leads', 'messages'].includes(row.name)),
      [{ name: 'leads', rows: '1' }, { name: 'messages', rows: '1' }]);
    assert.equal(inbox.sha256, bytesHash(join(copy, inbox.file)));
    assert.equal(inbox.bytes, String(statSync(join(copy, inbox.file)).size));
    assert.match(inbox.sqliteVersion, /^\d+\.\d+\.\d+/);
  }
  const unprovisioned = inventory.workspaces.find(workspace => workspace.id === empty);
  assert.equal(unprovisioned.provisioned, false);
  assert.equal(unprovisioned.databases[0].status, 'missing');
  assert.equal(unprovisioned.databases[0].scope, 'required');
  const formatted = JSON.stringify(inventory);
  for (const value of [ownerEmail, ownerPassword, contactName, message, 'captureToken', 'vault.key', copy]) {
    assert.equal(formatted.includes(value), false);
  }
});

test('distingue banco obrigatório ausente, arquivo opcional ausente e cópia corrompida', async t => {
  const { directory, copy } = await createCopy(t);
  await assert.rejects(inventoryLegacyCopy('relativa'), { code: 'LEGACY_PATH_INVALID' });
  await assert.rejects(inventoryLegacyCopy(directory), { code: 'LEGACY_IDENTITY_MISSING' });
  const inventory = await inventoryLegacyCopy(copy);
  assert.deepEqual(inventory.workspaces[0].databases[1], { file: 'channels.sqlite', scope: 'optional', status: 'missing' });
  assert.equal(inventory.installation[1].status, 'missing');
  writeFileSync(join(copy, 'channels.sqlite'), Buffer.alloc(4096, 99));
  await assert.rejects(inventoryLegacyCopy(copy), { code: 'LEGACY_DATABASE_INVALID' });
});

test('recusa banco ativo em WAL, mudança durante o inventário e diretório redirecionado', async t => {
  const { directory, copy } = await createCopy(t);
  const inbox = join(copy, 'inbox.sqlite');
  const active = new DatabaseSync(inbox);
  try {
    active.exec('PRAGMA journal_mode=WAL; CREATE TABLE synthetic_probe(id INTEGER PRIMARY KEY)');
    assert.ok(statSync(inbox + '-wal').size > 0);
    await assert.rejects(inventoryLegacyCopy(copy), { code: 'LEGACY_JOURNAL_PENDING' });
  } finally { active.close(); }
  assert.equal((await inventoryLegacyCopy(copy)).workspaces[0].databases[0].status, 'present');
  const redirected = join(directory, 'outro-caminho');
  symlinkSync(copy, redirected, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(inventoryLegacyCopy(redirected), { code: 'LEGACY_PATH_INVALID' });
  const pending = inventoryLegacyCopy(copy);
  appendFileSync(join(copy, 'auth.sqlite'), 'mutable');
  await assert.rejects(pending, { code: 'LEGACY_COPY_CHANGED' });
});

test('recusa lista de empresas inválida antes de resolver diretórios da instalação', async t => {
  const { copy } = await createCopy(t);
  const auth = new DatabaseSync(join(copy, 'auth.sqlite'));
  try {
    auth.prepare('INSERT INTO auth_workspaces VALUES (?,?,?)').run('../outro', 'Identidade inválida', 0);
  } finally { auth.close(); }
  await assert.rejects(inventoryLegacyCopy(copy), { code: 'LEGACY_IDENTITY_INVALID' });
});
