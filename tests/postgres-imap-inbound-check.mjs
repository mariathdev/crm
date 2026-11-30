import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:tls';
import pg from 'pg';
import { createEmailImapInbound } from '../storage/email-imap-inbound.js';
import { createSyntheticImapSampler } from '../storage/email-imap-validation.js';

const accountId = '4ed6e8d6-26f6-455d-a9ef-798b278396b3';
const tenant = 'af2c07d6-ecd0-4534-bf00-3edb31f97aca';
const settings = { host: 'postgres-fixture', port: 5432, database: process.argv[2] ?? 'crm_fixture',
  user: 'crm_runtime', password: process.env.CRM_TEST_PG_PASSWORD };
assert.match(settings.password, /^[a-f0-9]{64}$/);
const previousSecret = createHmac('sha256', settings.password);
const master = previousSecret.update('imap-test-keys').digest();
let unavailable = false;
const key = ({ workspaceId, purpose }) => createHmac('sha256', master).update(JSON.stringify([workspaceId, purpose])).digest();
const keyProvider = {
  getActiveKey(scope) {
    if (unavailable && scope.purpose === 'email-imap-message') return undefined;
    return { id: 'imap-test-v1', key: key(scope) };
  },
  getKey: key
};

const firstMessage = Buffer.from('From: fixture@example.test\r\nSubject: IMAP_ENVELOPE_CONFIDENTIAL\r\n\r\nOne\r\n');
const secondMessage = Buffer.from('From: fixture@example.test\r\nSubject: Another message\r\n\r\nTwo\r\n');
const restoreOnly = process.argv.includes('--restore');

async function database() {
  const client = new pg.Client(settings);
  await client.connect();
  await client.query("SELECT pg_advisory_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
  let tail = Promise.resolve();
  const repository = createEmailImapInbound({ keyProvider, pool: { async connect() {
    const waiting = tail;
    const release = Promise.withResolvers();
    tail = release.promise;
    await waiting;
    return { query: (...args) => client.query(...args), release: () => release.resolve() };
  } } });
  return { client, repository };
}

async function open(repository, workspaceId, uidValidity, uid, expected) {
  let privateBuffer;
  const date = await repository.withMessage(workspaceId, accountId, uidValidity, uid, ({ source, internalDate }) => {
    privateBuffer = source;
    assert.deepEqual(source, expected);
    return internalDate.toISOString();
  });
  assert.equal(date, '2026-11-12T11:22:33.000Z');
  assert.ok(privateBuffer.every(byte => byte === 0));
}

async function tlsFixture(directory) {
  const keyPath = join(directory, 'mail-key.pem');
  const certificatePath = join(directory, 'mail-cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certificatePath], { stdio: 'ignore' });
  const certificate = await readFile(certificatePath);
  const password = randomBytes(32).toString('base64url');
  const control = { uidValidity: 41, nextUid: 4, messages: [[1, firstMessage], [3, secondMessage]],
    interrupted: false, incomplete: false, readOnly: 0, authenticated: 0, fetches: [] };
  const connections = new Set();
  const service = createServer({ key: await readFile(keyPath), cert: certificate }, socket => {
    connections.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => connections.delete(socket));
    socket.write('* OK Caixa de ensaio\r\n');
    socket.setEncoding('utf8');
    let pending = '', authenticated = false;
    socket.on('data', chunk => {
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\r\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        const [, tag, command, argument = ''] = /^(\w+)\s+(\w+)(?:\s+(.*))?$/.exec(line) ?? [];
        const reply = (status, text) => socket.write(`${tag} ${status} ${text}\r\n`);
        if (command === 'CAPABILITY') {
          socket.write('* CAPABILITY IMAP4rev1\r\n');
          reply('OK', 'CAPABILITY');
        } else if (command === 'LOGIN' && argument.replaceAll('"', '') === 'crm-imap@example.test ' + password) {
          authenticated = true;
          control.authenticated += 1;
          reply('OK', 'LOGIN');
        } else if (command === 'LOGOUT') {
          socket.end(`* BYE Fim\r\n${tag} OK LOGOUT\r\n`);
        } else if (!authenticated) {
          reply('NO', 'Autenticação inválida');
        } else if (command === 'LIST') {
          socket.write('* LIST (\\Noselect) "/" ""\r\n');
          reply('OK', 'LIST');
        } else if (command === 'EXAMINE' && argument.replaceAll('"', '') === 'INBOX') {
          control.readOnly += 1;
          socket.write(`* FLAGS (\\Seen)\r\n* ${control.messages.length} EXISTS\r\n* 0 RECENT\r\n`
            + `* OK [UIDVALIDITY ${control.uidValidity}] geração\r\n* OK [UIDNEXT ${control.nextUid}] próximo\r\n`);
          reply('OK', '[READ-ONLY] EXAMINE');
        } else if (command === 'UID' && /^SEARCH UID \d+:\d+$/.test(argument)) {
          const [, start, stop] = /^SEARCH UID (\d+):(\d+)$/.exec(argument);
          const matching = control.messages.filter(([uid]) => uid >= Number(start) && uid <= Number(stop));
          socket.write(`* SEARCH${matching.map(([uid]) => ' ' + uid).join('')}\r\n`);
          reply('OK', 'SEARCH');
        } else if (command === 'UID' && /^FETCH \d+:\d+ /.test(argument)) {
          const [, start, stop, fields] = /^FETCH (\d+):(\d+) (.*)$/.exec(argument);
          assert.match(fields, /BODY\.PEEK\[\]/i);
          control.fetches.push([Number(start), Number(stop)]);
          for (let index = 0; index < control.messages.length; index += 1) {
            const [uid, content] = control.messages[index];
            if (uid < Number(start) || uid > Number(stop)) continue;
            if (control.incomplete && index === 0) continue;
            socket.write(`* ${index + 1} FETCH (UID ${uid} RFC822.SIZE ${content.length} INTERNALDATE "12-Nov-2026 11:22:33 +0000" BODY[] {${content.length}}\r\n`);
            socket.write(content);
            socket.write(')\r\n');
            if (control.interrupted) {
              socket.end();
              return;
            }
          }
          reply('OK', 'FETCH');
        } else {
          reply('BAD', 'Comando não suportado no ensaio');
        }
      }
    });
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  return { control, sampler: createSyntheticImapSampler({ port: service.address().port, certificate, password }),
    async close() { for (const connection of connections) connection.destroy(); await new Promise(resolve => service.close(resolve)); } };
}

const directory = await mkdtemp(join(tmpdir(), 'crm-imap-inbound-'));
let store, fixture;
try {
  store = await database();
  const { repository } = store;
  if (restoreOnly) {
    assert.deepEqual(await repository.readCursor('default', accountId), { uidValidity: 42, lastUid: 1 });
    assert.deepEqual(await repository.readCursor(tenant, accountId), { uidValidity: 42, lastUid: 1 });
    await open(repository, 'default', 41, 1, firstMessage);
    await open(repository, 'default', 42, 1, secondMessage);
    await open(repository, tenant, 42, 1, secondMessage);
    console.log('IMAP PostgreSQL: cópia lógica abriu as duas gerações e isolou duas empresas.');
  } else {
    fixture = await tlsFixture(directory);
    const { control, sampler } = fixture;
    assert.equal(await repository.readCursor('default', accountId), null);
    control.interrupted = true;
    await assert.rejects(sampler.sync(repository, 'default', accountId), { code: 'IMAP_VALIDATION_FAILED' });
    assert.equal(await repository.readCursor('default', accountId), null);
    control.interrupted = false;
    control.incomplete = true;
    await assert.rejects(sampler.sync(repository, 'default', accountId), { code: 'IMAP_VALIDATION_FAILED' });
    assert.equal(await repository.readCursor('default', accountId), null);
    control.incomplete = false;
    unavailable = true;
    await assert.rejects(sampler.sync(repository, 'default', accountId), { code: 'RECORD_KEY_UNAVAILABLE' });
    assert.equal(await repository.readCursor('default', accountId), null);
    unavailable = false;
    const concurrency = await Promise.all([
      sampler.sync(repository, 'default', accountId), sampler.sync(repository, 'default', accountId)
    ]);
    assert.deepEqual(concurrency.map(result => result.status).sort(), ['committed', 'stale']);
    assert.equal(concurrency.reduce((sum, result) => sum + result.imported, 0), 2);
    assert.deepEqual(await repository.readCursor('default', accountId), { uidValidity: 41, lastUid: 3 });
    await open(repository, 'default', 41, 1, firstMessage);
    assert.equal(await repository.withMessage(tenant, accountId, 41, 1, () => assert.fail()), null);
    await store.client.end();
    store = await database();
    assert.deepEqual(await sampler.sync(store.repository, 'default', accountId), { status: 'unchanged', imported: 0 });
    assert.equal(control.fetches.length, 5);
    control.uidValidity = 42;
    control.nextUid = 2;
    control.messages = [[1, secondMessage]];
    assert.deepEqual(await sampler.sync(store.repository, 'default', accountId), { status: 'committed', imported: 1 });
    assert.deepEqual(await sampler.sync(store.repository, tenant, accountId), { status: 'committed', imported: 1 });
    await open(store.repository, 'default', 41, 1, firstMessage);
    await open(store.repository, 'default', 42, 1, secondMessage);
    control.uidValidity = 41;
    await assert.rejects(sampler.sync(store.repository, 'default', accountId), { code: 'IMAP_INBOUND_INVALID' });
    assert.deepEqual(await store.repository.readCursor('default', accountId), { uidValidity: 42, lastUid: 1 });
    assert.equal(control.authenticated, control.readOnly);
    const { rowCount } = await store.client.query('SELECT uid FROM crm.email_imap_received');
    assert.equal(rowCount, 0);
    console.log('IMAP PostgreSQL: EXAMINE TLS, concorrência, falha de chave, desconexão, reinício e UIDVALIDITY verificados.');
  }
} finally {
  await fixture?.close();
  await store?.client.end();
  await rm(directory, { recursive: true, force: true });
  master.fill(0);
}
