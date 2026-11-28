import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import pg from 'pg';
import { createAuth } from '../auth.js';
import { openCrm } from '../crm.js';
import { createContactMessageRepository } from '../storage/contact-messages.js';
import { withLegacyHistorySnapshot } from '../storage/legacy-history.js';
import { importLegacyHistory } from '../storage/legacy-history-import.js';
import { createFilesystemAttachmentStore, createMessageAttachmentRepository } from '../storage/message-attachments.js';
import { withWorkspaceTransaction } from '../storage/postgres.js';

const pgPassword = process.env.CRM_TEST_PG_PASSWORD;
const childFixture = process.env.CRM_TEST_HTTP_HISTORY_FIXTURE;
const workspaceModule = new URL('../workspace-runtime.js', import.meta.url).href;
const serverModule = new URL('../server.js', import.meta.url);
const ownerEmail = 'dono-dat10@example.test';
const readerEmail = 'restrito-dat10@example.test';
const timestamp = '2026-11-28T15:30:09.001Z';

function fixturePool(port = 5432) {
  assert.match(pgPassword, /^[0-9a-f]{64}$/);
  return new pg.Pool({
    host: 'postgres-fixture', port, database: 'crm_http_fixture', user: 'crm_runtime', password: pgPassword,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
}

async function until(check) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(30);
  }
  throw new Error('A condição da prova HTTP não foi atingida no prazo.');
}

function fixtureKeys(secret, directory) {
  const keyFor = ({ workspaceId, purpose }) => createHmac('sha256', secret).update(`${workspaceId}/${purpose}`).digest();
  return {
    async getActiveKey(scope) {
      return { id: 'http-fixture-v1', key: keyFor(scope) };
    },
    async getKey(scope) {
      if (existsSync(join(directory, 'key-offline'))) return undefined;
      const blocked = join(directory, 'hold-read');
      if (existsSync(blocked)) {
        writeFileSync(join(directory, 'read-started'), '');
        await until(() => !existsSync(blocked));
      }
      return scope.keyId === 'http-fixture-v1' ? keyFor(scope) : undefined;
    }
  };
}

async function stores(pool, { secret, directory }) {
  const keyProvider = fixtureKeys(secret, directory);
  const objects = join(directory, 'objects');
  mkdirSync(objects, { mode: 0o700, recursive: true });
  const store = await createFilesystemAttachmentStore(objects);
  return {
    repository: createContactMessageRepository({ pool, keyProvider }),
    attachments: createMessageAttachmentRepository({ pool, keyProvider, store })
  };
}

function asLeadMessage(message) {
  const { id, contactId, direction, body, externalId, metadata } = message;
  const row = {
    id: Number(id), lead_id: Number(contactId), external_id: externalId, direction, body,
    created_at: metadata.sourceCreatedAt, audio_id: metadata.legacyAttachmentId ? Number(metadata.legacyAttachmentId) : null,
    account: metadata.account, pipeline_id: metadata.pipelineId, raw_external_id: metadata.rawExternalId,
    channel_id: metadata.channelId, sender_user_id: metadata.senderUserId, sender_user_name: metadata.senderUserName,
    sender_kind: metadata.senderKind, received_kind: metadata.receivedKind
  };
  if (row.audio_id) row.attachment = { kind: metadata.attachmentKind, name: metadata.attachmentName, mime: metadata.attachmentMime };
  return row;
}

function asExportMessage(row) {
  return {
    id: row.id, data: row.created_at, direcao: row.direction, autor: row.sender_user_name,
    tipo_autor: row.sender_kind, conta: row.account, canal_id: row.channel_id, texto: row.body,
    anexos: row.attachment ? [{ nome: row.attachment.name, tipo: row.attachment.kind, mime: row.attachment.mime }] : []
  };
}

if (childFixture) {
  const configuration = JSON.parse(childFixture);
  const online = fixturePool();
  const offline = fixturePool(55432);
  const pool = { connect() {
    return (existsSync(join(configuration.directory, 'database-offline')) ? offline : online).connect();
  } };
  const { repository, attachments } = await stores(pool, configuration);

  globalThis.crmFixtureUsePostgres = function usePostgres(runtime, workspaceId) {
    const scoped = configuration.workspaces[workspaceId];
    if (!scoped) throw new Error('Empresa fora da prova HTTP cifrada.');
    const media = new Map(scoped.media.map(item => [Number(item.legacyAttachmentId), item]));
    runtime.crm.page = async (contactId, before) => {
      const page = await repository.page(workspaceId, contactId, before || undefined);
      return { ...page, messages: page.messages.map(asLeadMessage) };
    };
    runtime.crm.chatHistory = async contactId => {
      const pages = [];
      let before;
      let page;
      do {
        page = await runtime.crm.page(contactId, before);
        pages.unshift(page.messages.map(asExportMessage));
        before = page.messages[0]?.id;
      } while (page.hasMore);
      return pages.flat();
    };
    runtime.crm.attachment = async mediaId => {
      const mapping = media.get(mediaId);
      if (!mapping) return null;
      const value = await attachments.get(workspaceId, { id: mapping.id, messageId: mapping.messageId });
      return value && { kind: mapping.kind, name: value.name, mime: value.mime, bytes: value.bytes };
    };
    return runtime;
  };

  const source = `import { createWorkspaceRuntime as original } from ${JSON.stringify(workspaceModule)};
    export const createWorkspaceRuntime = options => globalThis.crmFixtureUsePostgres(original(options), options.workspaceId);`;
  const fixtureModule = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      return context.parentURL === serverModule.href && result.url === workspaceModule ? next(fixtureModule, context) : result;
    }
  });
} else {
  test('o CRM serve histórico e download equivalentes a partir da fatia PostgreSQL cifrada', {
    skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 45000
  }, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'crm-pg-http-'));
    const pool = fixturePool();
    const password = randomBytes(24).toString('base64url');
    const configuration = { secret: randomBytes(32).toString('base64url'), directory, workspaces: {} };
    const dataDirectory = join(directory, 'data');
    const { repository, attachments } = await stores(pool, configuration);
    try {
      const auth = createAuth({ directory: dataDirectory, ownerEmail });
      const request = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
      let workspaces;
      try {
        const token = new URL(auth.bootstrapUrl).hash.slice('#setup='.length);
        const owner = await auth.setup({ email: ownerEmail, password, token }, request);
        const authorized = { ...request, headers: { cookie: cookieHeader(owner.cookies) } };
        auth.createTeamMember({ email: readerEmail, name: 'Atendente restrito', password, jobRole: 'sdr',
          permissions: ['inbox.view', 'leads.view'] }, authorized);
        const second = auth.createWorkspace({ name: 'Segunda empresa sintética' }, authorized).workspace.id;
        workspaces = ['default', second].map(id => ({ id, directory: auth.workspaceDirectory(id) }));
      } finally { auth.close(); }

      for (const [index, workspace] of workspaces.entries()) {
        const filename = join(workspace.directory, 'inbox.sqlite');
        mkdirSync(workspace.directory, { recursive: true });
        const crm = openCrm(filename, { externalAutomations: true });
        let contactId;
        try {
          const label = `Empresa ${index + 1}`;
          const contact = crm.receive({ channel: 'email', address: 'import-http@example.test', name: label, body: `${label} · Entrada`,
            externalId: 'entrada-curta', createdAt: timestamp, channelId: 'demo', suppressAutomation: true });
          contactId = contact.id;
          crm.assignLead(contactId, { id: 'owner', name: 'Dono sintético' });
          for (let i = 0; i < 84; i += 1) {
            const media = i === 16 ? { kind: 'document', name: 'Cotação & dados.pdf', mime: 'application/pdf', bytes: Buffer.from(`%PDF-${label}`) }
              : i === 17 ? Buffer.from(`OggS-áudio-${label}`) : null;
            crm.recordOutbound(contactId, `envio-${i}`, `${label} · Ação ${i}`, false, media, 'demo', {
              channelId: 'demo', createdAt: timestamp, userId: 'owner', userName: 'Dono sintético', senderKind: 'human'
            });
          }
        } finally { crm.close(); }
        const source = { filename, workspaceId: workspace.id, contactId };
        const manifest = await withLegacyHistorySnapshot(source, snapshot => snapshot.listMessages().messages
          .map(message => message.attachment).filter(item => item.status === 'ready'));
        configuration.workspaces[workspace.id] = { contactId, media: manifest.result };
        const expected = { status: 'imported', contactId: String(contactId), messages: 85, media: 2 };
        if (index === 0) {
          const interrupted = { ...attachments, async create() { throw new Error('Interrupção sintética de mídia.'); } };
          await assert.rejects(importLegacyHistory({ repository, attachments: interrupted }, source), /Interrupção sintética/);
          assert.equal(await repository.countMessages(workspace.id, contactId), 18);
          assert.equal(await attachments.countForContact(workspace.id, contactId), 0);
        }
        assert.deepEqual(await importLegacyHistory({ repository, attachments }, source), expected);
        if (index === 0) {
          assert.deepEqual(await importLegacyHistory({ repository, attachments }, source), expected);
          await repository.addMessage(workspace.id, contactId, {
            id: '99990', direction: 'in', createdAt: timestamp, body: 'Somente no destino', externalId: 'extra'
          });
          await assert.rejects(importLegacyHistory({ repository, attachments }, source), /ausentes da cópia legada/);
          await withWorkspaceTransaction(pool, workspace.id, tx => tx.query('DELETE FROM crm.messages WHERE id=$1', ['99990']));
        }
      }

      const legacy = await withServer(dataDirectory, null, async api => collect(api, password, workspaces));
      await withServer(dataDirectory, configuration, async api => {
        assert.deepEqual(await collect(api, password, workspaces), legacy);
        const restricted = await api('/api/auth/login', { email: readerEmail, password });
        assert.equal((await api('/api/leads/1', undefined, restricted.cookie)).status, 404);
        assert.equal((await api('/api/media/1', undefined, restricted.cookie)).status, 404);

        const owner = await api('/api/auth/login', { email: ownerEmail, password });
        writeFileSync(join(directory, 'key-offline'), '');
        assert.equal((await api('/api/leads/1', undefined, owner.cookie)).status, 500);
        assert.equal((await api('/api/media/1', undefined, owner.cookie)).status, 500);
        rmSync(join(directory, 'key-offline'));
        writeFileSync(join(directory, 'database-offline'), '');
        assert.equal((await api('/api/leads/1', undefined, owner.cookie)).status, 500);
        rmSync(join(directory, 'database-offline'));

        const hold = join(directory, 'hold-read');
        writeFileSync(hold, '');
        const pending = api('/api/leads/1', undefined, owner.cookie);
        try {
          await until(() => existsSync(join(directory, 'read-started')));
          const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, owner.cookie);
          assert.equal(switched.status, 200);
        } finally { rmSync(hold); }
        const afterSwitch = await pending;
        assert.equal(afterSwitch.status, 401);
        assert.equal(afterSwitch.body.includes('Empresa 1'), false);

        const secondLogin = await api('/api/auth/login', { email: ownerEmail, password });
        const connected = await api('/api/auth/connect', { email: readerEmail, password }, secondLogin.cookie);
        assert.equal(connected.status, 200);
        rmSync(join(directory, 'read-started'));
        writeFileSync(hold, '');
        const pendingIdentity = api('/api/media/1', undefined, connected.cookie);
        try {
          await until(() => existsSync(join(directory, 'read-started')));
          const target = JSON.parse(restricted.body).user.id;
          const switched = await api('/api/auth/switch-user', { userId: target }, connected.cookie);
          assert.equal(switched.status, 200);
          assert.equal((await api('/api/media/1', undefined, switched.cookie)).status, 404);
        } finally { rmSync(hold); }
        assert.equal((await pendingIdentity).status, 401);

        await repository.addMessage('default', 1, {
          id: '99991', direction: 'in', createdAt: timestamp, body: 'x'.repeat(4 * 1024 * 1024), externalId: 'large-fixture',
          metadata: { sourceCreatedAt: timestamp }
        });
        try {
          const capped = await api('/api/leads/1', undefined, (await api('/api/auth/login', { email: ownerEmail, password })).cookie);
          assert.equal(capped.status, 422);
          assert.equal(capped.body.length < 200, true);
        } finally {
          await withWorkspaceTransaction(pool, 'default', tx => tx.query('DELETE FROM crm.messages WHERE id=$1', ['99991']));
        }
      });
      for (const workspace of workspaces) {
        await withWorkspaceTransaction(pool, workspace.id, async tx => {
          const count = await tx.query('SELECT count(*)::int AS messages FROM crm.messages WHERE contact_id=1');
          assert.equal(count.rows[0].messages, 85);
        });
      }
    } finally {
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

function cookieHeader(values) {
  return values.map(value => value.split(';', 1)[0]).join('; ');
}

async function withServer(directory, encrypted, run) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const args = encrypted ? ['--import', fileURLToPath(import.meta.url), fileURLToPath(serverModule)] : [fileURLToPath(serverModule)];
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH, DATA_DIR: directory, PORT: String(port), WHATSAPP_ENABLED: '0',
      CRM_TEST_PG_PASSWORD: pgPassword, ...(encrypted && { CRM_TEST_HTTP_HISTORY_FIXTURE: JSON.stringify(encrypted) }) },
    stdio: 'ignore'
  });
  const done = once(child, 'exit');
  async function api(path, input, cookies, headers = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { ...headers, ...(cookies && { Cookie: cookies }), ...(input !== undefined && { 'Content-Type': 'application/json' }) },
      body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(8000)
    });
    const cookie = response.headers.getSetCookie();
    const session = cookie.map(value => value.split(';', 1)[0]);
    const previous = (cookies ?? '').split('; ').filter(value => value && !session.some(next => next.split('=')[0] === value.split('=')[0]));
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: bytes.toString('utf8'), bytes, cookie: [...session, ...previous].join('; '), headers: response.headers };
  }
  try {
    await until(async () => {
      if (child.exitCode !== null) throw new Error('O CRM encerrou durante a inicialização da prova HTTP.');
      return (await api('/api/auth/status').catch(() => null))?.status === 200;
    });
    return await run(api);
  } finally {
    child.kill();
    await done;
  }
}

async function collect(api, password, workspaces) {
  const login = await api('/api/auth/login', { email: ownerEmail, password });
  assert.equal(login.status, 200);
  const results = [];
  let cookies = login.cookie;
  for (const [index, workspace] of workspaces.entries()) {
    if (index) {
      const switched = await api('/api/accounts/switch', { workspaceId: workspace.id }, cookies);
      assert.equal(switched.status, 200);
      cookies = switched.cookie;
    }
    const recent = await api('/api/leads/1', undefined, cookies);
    assert.equal(recent.status, 200);
    const first = JSON.parse(recent.body);
    assert.equal(first.hasMore, true);
    assert.equal(first.messages.length, 80);
    assert.equal(first.messages[0].body.startsWith(`Empresa ${index + 1}`), true);
    const older = await api(`/api/leads/1?before=${first.messages[0].id}`, undefined, cookies);
    assert.equal(older.status, 200);
    assert.equal(JSON.parse(older.body).messages.length, 5);
    const exported = await api('/api/contact-tools?format=json&history=1', undefined, cookies);
    assert.equal(exported.status, 200);
    assert.equal(JSON.parse(exported.body).rows[0].historico.length, 85);
    const document = await api('/api/media/1', undefined, cookies);
    assert.equal(document.status, 200);
    const audio = await api('/api/audio/2', undefined, cookies, { Range: 'bytes=0-3' });
    assert.equal(audio.status, 206);
    assert.equal(audio.body, 'OggS');
    results.push({ recent: first.messages, older: JSON.parse(older.body).messages, exported: JSON.parse(exported.body),
      document: document.bytes, disposition: document.headers.get('Content-Disposition'),
      audio: audio.bytes, range: audio.headers.get('Content-Range') });
  }
  return results;
}
