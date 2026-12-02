import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import {
  createFilesystemAttachmentStore, createMessageAttachmentRepository, maximumAttachmentBytes
} from '../../src/db/inbox/message-attachments.js';

const purpose = 'message-attachment';
const firstKeyId = 'fixture-attachment-v1';
const nextKeyId = 'fixture-attachment-v2';
const unavailable = { code: 'RECORD_KEY_UNAVAILABLE' };
const invalidEnvelope = { code: 'RECORD_ENVELOPE_INVALID' };
const invalidObject = { code: 'ATTACHMENT_OBJECT_INVALID' };
const fixtureMarker = 'DAT05_ATTACHMENT_';

function attachmentFixture(messageId) {
  return {
    id: randomUUID(), messageId, name: fixtureMarker + 'áudio (revisão) 🎙.ogg',
    mime: 'audio/ogg', bytes: Buffer.concat([Buffer.from(fixtureMarker), Buffer.from([0, 0xff, 0xfe, 0x80])])
  };
}

export async function checkMessageAttachments({ pool, restorePool, firstWorkspace, secondWorkspace, sharedMessage, firstWorkspaceMessage }) {
  const scopes = [firstWorkspace, secondWorkspace];
  const keys = new Map(scopes.map(workspaceId => [
    workspaceId, new Map([[firstKeyId, randomBytes(32)], [nextKeyId, randomBytes(32)]])
  ]));
  let activeId = firstKeyId;
  const getKey = ({ workspaceId, purpose: requestedPurpose, keyId }) =>
    requestedPurpose === purpose ? keys.get(workspaceId)?.get(keyId) : undefined;
  const keyProvider = {
    getKey,
    getActiveKey: scope => ({ id: activeId, key: getKey({ ...scope, keyId: activeId }) })
  };
  const source = await mkdtemp('/var/lib/crm-attachment-fixture/source-');
  const destination = await mkdtemp('/var/lib/crm-attachment-fixture/restore-');
  const store = await createFilesystemAttachmentStore(source);
  const isolated = await createFilesystemAttachmentStore(destination);
  const repository = createMessageAttachmentRepository({ pool, keyProvider, store });
  const objectPath = (workspaceId, objectVersion) => join(source, `${workspaceId}.${objectVersion}.enc`);
  const first = attachmentFixture(sharedMessage);
  const second = { ...first, bytes: Buffer.from(fixtureMarker + 'empresa-B') };
  const original = await repository.create(firstWorkspace, first);
  assert.equal(await repository.get(secondWorkspace, first), null);
  assert.equal(await repository.get(firstWorkspace, { ...first, messageId: firstWorkspaceMessage }), null);
  const foreign = await repository.create(secondWorkspace, second);
  assert.deepEqual(await repository.get(firstWorkspace, first), { ...first, ...original });
  assert.deepEqual(await repository.get(secondWorkspace, second), { ...second, ...foreign });
  assert.notEqual(original.objectVersion, foreign.objectVersion);
  assert.deepEqual((await pool.query('SELECT id FROM crm.message_attachments')).rows, []);
  await assert.rejects(repository.create(secondWorkspace, attachmentFixture(firstWorkspaceMessage)), { code: 'ATTACHMENT_MESSAGE_MISSING' });
  await assert.rejects(repository.create(firstWorkspace, { ...first, messageId: firstWorkspaceMessage }), { code: 'ATTACHMENT_CONFLICT' });
  await assert.rejects(repository.create(firstWorkspace, { ...first, bytes: second.bytes }), { code: 'ATTACHMENT_CONFLICT' });
  assert.deepEqual(await repository.create(firstWorkspace, first), original);
  for (const metadata of [{ name: 'áudio\r\n.ogg' }, { mime: 'audio/ogg\u0000' }, { name: 'áudio\u007f.ogg' }, { mime: 'audio/ogg\t' }]) {
    await assert.rejects(repository.create(firstWorkspace, { ...attachmentFixture(sharedMessage), ...metadata }), TypeError);
  }

  const loadReference = workspaceId => withWorkspaceTransaction(pool, workspaceId, async tx =>
    (await tx.query('SELECT * FROM crm.message_attachments WHERE id = $1', [first.id])).rows[0]);
  const reference = await loadReference(firstWorkspace);
  const sourcePath = objectPath(firstWorkspace, original.objectVersion);
  const ciphertext = await readFile(sourcePath);
  assert.equal((await stat(sourcePath)).mode & 0o777, 0o600);
  assert.equal((await stat(source)).mode & 0o777, 0o700);
  assert.equal(ciphertext.includes(fixtureMarker), false);
  assert.equal(ciphertext.includes(first.mime), false);
  assert.deepEqual(createHash('sha256').update(ciphertext).digest(), reference.object_digest);
  assert.equal(reference.key_id, firstKeyId);
  await assert.rejects(store.publish({ workspaceId: firstWorkspace, objectVersion: original.objectVersion }, randomBytes(32)), { code: 'EEXIST' });
  assert.deepEqual(await readFile(sourcePath), ciphertext);
  await assert.rejects(store.read({ workspaceId: '../default', objectVersion: original.objectVersion }), TypeError);
  await assert.rejects(withWorkspaceTransaction(pool, firstWorkspace, tx =>
    tx.query('UPDATE crm.message_attachments SET message_id = $1 WHERE id = $2', [firstWorkspaceMessage, first.id])), { code: '42501' });
  const insertReference = (tx, workspaceId, messageId) => tx.query(`
    INSERT INTO crm.message_attachments
      (workspace_id, id, message_id, object_version, envelope_version, key_id, nonce, tag, object_digest)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `, [workspaceId, randomUUID(), messageId, randomUUID(), reference.envelope_version,
    reference.key_id, reference.nonce, reference.tag, reference.object_digest]);
  await assert.rejects(insertReference(pool, firstWorkspace, sharedMessage), { code: '42501' });
  await assert.rejects(withWorkspaceTransaction(pool, secondWorkspace, tx =>
    insertReference(tx, firstWorkspace, sharedMessage)), { code: '42501' });
  await assert.rejects(withWorkspaceTransaction(pool, secondWorkspace, tx =>
    insertReference(tx, secondWorkspace, firstWorkspaceMessage)), { code: '23503' });

  const encryption = createRecordEncryption({ getActiveKey: () => null, getKey: () => keys.get(firstWorkspace).get(firstKeyId) });
  const context = { workspaceId: firstWorkspace, purpose, recordId: first.id, messageId: first.messageId, objectVersion: original.objectVersion };
  const envelope = { ciphertext, version: reference.envelope_version, keyId: reference.key_id, nonce: reference.nonce, tag: reference.tag };
  assert.equal((await encryption.openBytes(context, envelope)).includes(first.bytes), true);
  for (const change of [
    { workspaceId: secondWorkspace }, { purpose: 'message' }, { recordId: randomUUID() },
    { messageId: firstWorkspaceMessage }, { objectVersion: randomUUID() }
  ]) {
    await assert.rejects(encryption.openBytes({ ...context, ...change }, envelope), invalidEnvelope);
  }
  await assert.rejects(encryption.openBytes(context, { ...envelope, keyId: nextKeyId }), invalidEnvelope);
  await assert.rejects(encryption.open(context, envelope), invalidEnvelope);

  const corrupted = Buffer.from(ciphertext);
  corrupted[0] ^= 1;
  await writeFile(sourcePath, corrupted);
  await assert.rejects(repository.get(firstWorkspace, first), invalidObject);
  await unlink(sourcePath);
  await assert.rejects(repository.get(firstWorkspace, first), { code: 'ATTACHMENT_OBJECT_MISSING' });
  await writeFile(sourcePath, ciphertext, { mode: 0o600 });

  activeId = nextKeyId;
  const recovered = attachmentFixture(sharedMessage);
  const rollback = new Error('Intervalo de falha entre arquivo confirmado e commit da referência.');
  let failedVersion;
  const rollbackPool = {
    async connect() {
      const client = await pool.connect();
      return {
        async query(statement, values) {
          const result = await client.query(statement, values);
          if (statement.includes('INSERT INTO crm.message_attachments')) {
            failedVersion = values[3];
            assert.equal(await repository.get(firstWorkspace, recovered), null);
            throw rollback;
          }
          return result;
        },
        release: (...args) => client.release(...args)
      };
    }
  };
  const writeWithFailure = createMessageAttachmentRepository({ pool: rollbackPool, keyProvider, store });
  await assert.rejects(writeWithFailure.create(firstWorkspace, recovered), error => error === rollback);
  assert.equal(await repository.get(firstWorkspace, recovered), null);
  assert.deepEqual(await repository.listOrphanCandidates(firstWorkspace), []);
  const [retried, concurrent] = await Promise.all([
    repository.create(firstWorkspace, recovered), repository.create(firstWorkspace, recovered)
  ]);
  assert.deepEqual(retried, concurrent);
  assert.notEqual(retried.objectVersion, failedVersion);
  assert.deepEqual(await repository.get(firstWorkspace, recovered), { ...recovered, ...retried });
  const oldDate = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const orphanPath = objectPath(firstWorkspace, failedVersion);
  await utimes(orphanPath, oldDate, oldDate);
  await utimes(sourcePath, oldDate, oldDate);
  const pendingVersion = randomUUID();
  const pendingPath = join(source, `${firstWorkspace}.${pendingVersion}.pending`);
  await writeFile(pendingPath, await readFile(orphanPath), { mode: 0o600 });
  await utimes(pendingPath, oldDate, oldDate);
  assert.deepEqual(await repository.listOrphanCandidates(secondWorkspace), []);
  const candidates = await repository.listOrphanCandidates(firstWorkspace);
  assert.deepEqual(new Map(candidates.map(({ state, objectVersion }) => [objectVersion, state])), new Map([
    [failedVersion, 'published'], [pendingVersion, 'pending']
  ]));
  assert.equal((await stat(orphanPath)).size > 0, true);
  assert.equal((await stat(pendingPath)).size > 0, true);

  const boundary = { ...attachmentFixture(sharedMessage), bytes: Buffer.alloc(maximumAttachmentBytes, 0x3a) };
  const boundaryReference = await repository.create(firstWorkspace, boundary);
  assert.deepEqual((await repository.get(firstWorkspace, boundary)).bytes, boundary.bytes);
  await assert.rejects(repository.create(firstWorkspace, {
    ...boundary, bytes: Buffer.alloc(maximumAttachmentBytes + 1)
  }), TypeError);
  console.log('PostgreSQL: anexo cifrado, escopo, falta, adulteração, limite, rollback, repetição e órfão verificados.');

  for (const [workspaceId, result] of [
    [firstWorkspace, original], [secondWorkspace, foreign], [firstWorkspace, retried], [firstWorkspace, boundaryReference]
  ]) {
    const scope = { workspaceId, objectVersion: result.objectVersion };
    await isolated.publish(scope, await store.read(scope));
  }
  const restoreClient = await restorePool.connect();
  try {
    await restoreClient.query('LISTEN crm_test_restore_complete');
    const restoration = once(restoreClient, 'notification', { signal: AbortSignal.timeout(45000) });
    console.log('PostgreSQL: cópia de anexos pronta para exportação.');
    const [notification] = await restoration;
    assert.equal(notification.channel, 'crm_test_restore_complete');
  } finally {
    restoreClient.release();
  }

  const createRestored = provider => createMessageAttachmentRepository({ pool: restorePool, store: isolated, keyProvider: provider });
  const locked = createRestored({ getActiveKey: () => null, getKey: () => null });
  await assert.rejects(locked.get(firstWorkspace, first), unavailable);
  const activeOnly = createRestored({ ...keyProvider, getKey: scope => scope.keyId === nextKeyId ? getKey(scope) : null });
  await assert.rejects(activeOnly.get(firstWorkspace, first), unavailable);
  assert.deepEqual(await activeOnly.get(firstWorkspace, recovered), { ...recovered, ...retried });
  const restored = createRestored(keyProvider);
  assert.deepEqual(await restored.get(firstWorkspace, first), { ...first, ...original });
  assert.deepEqual(await restored.get(secondWorkspace, second), { ...second, ...foreign });
  assert.deepEqual(await restored.listOrphanCandidates(firstWorkspace), []);
  console.log('PostgreSQL: backup lógico e volume restaurados em destinos separados. A chave histórica autorizada abriu o anexo.');
}
