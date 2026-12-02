import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createEmailImapInbound } from '../../src/db/email/imap-inbound.js';
import { openOversizedMessage } from '../../src/db/email/imap-message-metadata.js';
import { verifyEmailImapRestore } from '../../src/db/email/imap-receipt-proof.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { tlsFixture } from '../fixtures/imap-fixture.mjs';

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
const damagedOnly = process.argv.includes('--damaged');
const windowsOnly = process.argv.includes('--windows');

async function database() {
  const client = new pg.Client(settings);
  await client.connect();
  await client.query("SELECT pg_advisory_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))");
  let tail = Promise.resolve();
  const pool = { async connect() {
    const waiting = tail;
    const release = Promise.withResolvers();
    tail = release.promise;
    await waiting;
    return { query: (...args) => client.query(...args), release: () => release.resolve() };
  } };
  return { client, pool, repository: createEmailImapInbound({ keyProvider, pool }) };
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

async function verifyOversized(repository) {
  const result = await repository.withMessage('default', accountId, 41, 2, ({ source, receiptKind }) => {
    assert.equal(receiptKind, 'oversized');
    return openOversizedMessage(source);
  });
  assert.equal(result.importStatus, 'oversized');
  assert.equal(result.remoteSize, 1100000);
  assert.equal(result.subject, 'Mensagem grande registrada');
}

const directory = await mkdtemp(join(tmpdir(), 'crm-imap-inbound-'));
let store, fixture;
try {
  store = await database();
  const { repository } = store;
  const encryption = createRecordEncryption(keyProvider);
  const verify = workspaceId => withWorkspaceTransaction(store.pool, workspaceId,
    tx => verifyEmailImapRestore(tx, encryption, workspaceId));
  if (windowsOnly) {
    fixture = await tlsFixture(directory, [[1, firstMessage], [9, secondMessage]]);
    fixture.control.uidValidity = 43;
    assert.deepEqual(await fixture.sampler.sync(repository, 'default', accountId),
      { status: 'committed', imported: 1, remainingBackfill: true });
    assert.deepEqual(await repository.readCursor('default', accountId), { uidValidity: 43, lastUid: 4 });
    await store.client.end();
    store = await database();
    const next = store.repository;
    assert.deepEqual(await fixture.sampler.sync(next, 'default', accountId),
      { status: 'committed', imported: 0, remainingBackfill: true });
    assert.deepEqual(await next.readCursor('default', accountId), { uidValidity: 43, lastUid: 8 });
    assert.deepEqual(await fixture.sampler.sync(next, 'default', accountId),
      { status: 'committed', imported: 1, remainingBackfill: false });
    assert.deepEqual(await fixture.sampler.sync(next, 'default', accountId),
      { status: 'unchanged', imported: 0, remainingBackfill: false });
    assert.deepEqual(await next.readCursor('default', accountId), { uidValidity: 43, lastUid: 9 });
    assert.equal(fixture.control.fetches.length, 2);
    await open(next, 'default', 43, 1, firstMessage);
    await open(next, 'default', 43, 9, secondMessage);
    console.log('IMAP PostgreSQL: três janelas, intervalo vazio e reinício continuaram pelo último UID confirmado.');
  } else if (damagedOnly) {
    await assert.rejects(verify('default'), { code: 'IMAP_RESTORE_INCOMPLETE' });
    assert.deepEqual(await verify(tenant), { verifiedGenerations: 1, partialGenerations: 0, earlierGenerations: 0, verifiedMessages: 1 });
    console.log('IMAP PostgreSQL: prova de restauro recusou mensagem ausente somente na empresa afetada.');
  } else if (restoreOnly) {
    assert.deepEqual(await verify('default'), { verifiedGenerations: 2, partialGenerations: 0, earlierGenerations: 0, verifiedMessages: 4 });
    assert.deepEqual(await verify(tenant), { verifiedGenerations: 1, partialGenerations: 0, earlierGenerations: 0, verifiedMessages: 1 });
    assert.deepEqual(await repository.readCursor('default', accountId), { uidValidity: 42, lastUid: 1 });
    assert.deepEqual(await repository.readCursor(tenant, accountId), { uidValidity: 42, lastUid: 1 });
    await open(repository, 'default', 41, 1, firstMessage);
    await verifyOversized(repository);
    await open(repository, 'default', 42, 1, secondMessage);
    await open(repository, tenant, 42, 1, secondMessage);
    console.log('IMAP PostgreSQL: cópia lógica abriu as duas gerações e isolou duas empresas.');
  } else {
    fixture = await tlsFixture(directory, [[1, firstMessage], [2, Buffer.from('oversized fixture'), 1100000], [3, secondMessage]]);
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
    assert.equal(concurrency.reduce((sum, result) => sum + result.imported, 0), 3);
    assert.deepEqual(await repository.readCursor('default', accountId), { uidValidity: 41, lastUid: 3 });
    await open(repository, 'default', 41, 1, firstMessage);
    await verifyOversized(repository);
    assert.equal(await repository.withMessage(tenant, accountId, 41, 1, () => assert.fail()), null);
    await store.client.end();
    store = await database();
    assert.deepEqual(await sampler.sync(store.repository, 'default', accountId), { status: 'unchanged', imported: 0, remainingBackfill: false });
    assert.equal(control.fetches.length, 5);
    control.uidValidity = 42;
    control.nextUid = 2;
    control.messages = [[1, secondMessage]];
    assert.deepEqual(await sampler.sync(store.repository, 'default', accountId), { status: 'committed', imported: 1, remainingBackfill: false });
    assert.deepEqual(await sampler.sync(store.repository, tenant, accountId), { status: 'committed', imported: 1, remainingBackfill: false });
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
