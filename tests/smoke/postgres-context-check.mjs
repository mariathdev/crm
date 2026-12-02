import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { importLegacyContactPair } from '../../src/db/legacy/snapshot.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { checkMessageAttachments } from './postgres-attachment-check.mjs';

const password = process.env.CRM_TEST_PG_PASSWORD;
if (!/^[a-f0-9]{64}$/.test(password ?? '')) throw new Error('Execute pelo verificador de PostgreSQL descartável.');
const connectionOptions = {
  host: 'postgres-fixture',
  database: 'crm_fixture',
  user: 'crm_runtime',
  password,
  connectionTimeoutMillis: 5000,
  statement_timeout: 5000
};
const pool = new pg.Pool({ ...connectionOptions, max: 1 });

const secondWorkspace = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const insert = 'INSERT INTO crm.workspace_records (workspace_id, record_id, parent_record_id) VALUES ($1, $2, $3)';
const select = 'SELECT workspace_id, record_id FROM crm.workspace_records ORDER BY record_id';
const firstWorkspace = 'default';
const firstKeyId = 'fixture-v1';
const secondKeyId = 'fixture-v2';
const pairIds = { contactId: '41', messageId: '71' };
const rotatedIds = { contactId: '42', messageId: '72' };
const legacyIds = { contactId: '51', messageId: '81' };
const unavailable = { code: 'RECORD_KEY_UNAVAILABLE' };
const invalidEnvelope = { code: 'RECORD_ENVELOPE_INVALID' };
const personalMarker = 'DAT03_PII_';

function fixturePair(label, { contactId, messageId }) {
  return {
    contact: {
      id: contactId,
      channel: 'whatsapp',
      name: `${personalMarker}${label} João`,
      address: `${personalMarker}${label} WhatsApp`,
      email: `${personalMarker}${label}@example.test`
    },
    message: {
      id: messageId,
      direction: 'in',
      createdAt: '2026-11-28T13:29:18.012Z',
      body: `${personalMarker}${label} Olá 👋\nLinha dois`,
      externalId: `${personalMarker}${label} Provedor`
    }
  };
}

function projectedPair(pair) {
  return { contact: pair.contact, message: { ...pair.message, contactId: pair.contact.id } };
}

function fixtureKeys() {
  const keys = new Map();
  const scopeKey = ({ workspaceId, purpose, keyId }) => `${workspaceId}/${purpose}/${keyId}`;
  let activeKeyId;
  return {
    activate(keyId) {
      for (const workspaceId of [firstWorkspace, secondWorkspace]) {
        for (const purpose of ['contact', 'message']) {
          keys.set(scopeKey({ workspaceId, purpose, keyId }), randomBytes(32));
        }
      }
      activeKeyId = keyId;
    },
    async getActiveKey(scope) {
      const id = activeKeyId;
      const key = await this.getKey({ ...scope, keyId: id });
      return { id, key };
    },
    async getKey(scope) {
      return keys.get(scopeKey(scope));
    }
  };
}

async function checkContactMessages() {
  const keyProvider = fixtureKeys();
  keyProvider.activate(firstKeyId);
  const repository = createContactMessageRepository({ pool, keyProvider });
  const firstPair = fixturePair('empresa-A', pairIds);
  const secondPair = fixturePair('empresa-B', pairIds);

  await assert.rejects(repository.createContactWithMessage('', firstPair), TypeError);
  assert.deepEqual(await repository.createContactWithMessage(firstWorkspace, firstPair), pairIds);
  assert.equal(await repository.getContactWithMessage(secondWorkspace, pairIds), null);
  assert.deepEqual(await repository.createContactWithMessage(secondWorkspace, secondPair), pairIds);
  assert.deepEqual(await repository.getContactWithMessage(firstWorkspace, pairIds), projectedPair(firstPair));
  assert.deepEqual(await repository.getContactWithMessage(secondWorkspace, pairIds), projectedPair(secondPair));
  assert.deepEqual((await pool.query('SELECT id FROM crm.contacts')).rows, []);
  assert.deepEqual((await pool.query('SELECT id FROM crm.messages')).rows, []);

  const duplicateMessage = fixturePair('gravacao-revertida', { contactId: '43', messageId: pairIds.messageId });
  await assert.rejects(repository.createContactWithMessage(firstWorkspace, duplicateMessage), { code: '23505' });
  await withWorkspaceTransaction(pool, firstWorkspace, async tx => {
    assert.deepEqual((await tx.query('SELECT id FROM crm.contacts')).rows, [{ id: pairIds.contactId }]);
    assert.deepEqual((await tx.query('SELECT id FROM crm.messages')).rows, [{ id: pairIds.messageId }]);
  });

  keyProvider.activate(secondKeyId);
  const rotatedPair = fixturePair('chave-nova', rotatedIds);
  assert.deepEqual(await repository.createContactWithMessage(firstWorkspace, rotatedPair), rotatedIds);
  for (const recordType of ['contacts', 'messages']) {
    const { rows } = await withWorkspaceTransaction(pool, firstWorkspace, tx =>
      tx.query(`SELECT key_id, nonce, tag, ciphertext FROM crm.${recordType} ORDER BY id`));
    assert.deepEqual(rows.map(row => row.key_id), [firstKeyId, secondKeyId]);
    for (const row of rows) {
      assert.equal(row.nonce.length, 12);
      assert.equal(row.tag.length, 16);
      assert.equal(row.ciphertext.includes(personalMarker), false);
    }
  }
  assert.deepEqual(await repository.getContactWithMessage(firstWorkspace, pairIds), projectedPair(firstPair));
  assert.deepEqual(await repository.getContactWithMessage(firstWorkspace, rotatedIds), projectedPair(rotatedPair));

  const activeKeyOnly = createContactMessageRepository({
    pool,
    keyProvider: {
      getActiveKey: keyProvider.getActiveKey,
      getKey: scope => scope.keyId === secondKeyId ? keyProvider.getKey(scope) : undefined
    }
  });
  await assert.rejects(activeKeyOnly.getContactWithMessage(firstWorkspace, pairIds), unavailable);
  assert.deepEqual(await activeKeyOnly.getContactWithMessage(firstWorkspace, rotatedIds), projectedPair(rotatedPair));
  const noKey = createContactMessageRepository({ pool, keyProvider: { getActiveKey: () => null, getKey: () => null } });
  await assert.rejects(noKey.getContactWithMessage(firstWorkspace, rotatedIds), unavailable);
  await assert.rejects(noKey.createContactWithMessage(firstWorkspace, duplicateMessage), unavailable);
  console.log('PostgreSQL: leitura por empresa, gravação atômica, rotação e ausência de chave verificadas.');

  const { rows: [firstEnvelope] } = await withWorkspaceTransaction(pool, firstWorkspace, tx =>
    tx.query('SELECT * FROM crm.messages WHERE id = $1', [pairIds.messageId]));
  const { rows: [secondEnvelope] } = await withWorkspaceTransaction(pool, secondWorkspace, tx =>
    tx.query('SELECT * FROM crm.messages WHERE id = $1', [pairIds.messageId]));
  assert.notDeepEqual(firstEnvelope.nonce, secondEnvelope.nonce);
  const replaceEnvelope = (workspaceId, envelope) => withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
    UPDATE crm.messages SET envelope_version = $2, key_id = $3, nonce = $4, tag = $5, ciphertext = $6
     WHERE id = $1
  `, [pairIds.messageId, envelope.envelope_version, envelope.key_id, envelope.nonce, envelope.tag, envelope.ciphertext]));

  await assert.rejects(pool.query(`
    INSERT INTO crm.contacts SELECT $1, $2, 1, $3, $4, $5, $6
  `, [firstWorkspace, '100', firstKeyId, firstEnvelope.nonce, firstEnvelope.tag, firstEnvelope.ciphertext]), { code: '42501' });
  await assert.rejects(withWorkspaceTransaction(pool, firstWorkspace, tx =>
    tx.query('UPDATE crm.contacts SET workspace_id = $1 WHERE id = $2', [secondWorkspace, rotatedIds.contactId])), { code: '42501' });
  await assert.rejects(withWorkspaceTransaction(pool, secondWorkspace, tx =>
    tx.query('UPDATE crm.messages SET contact_id = $1 WHERE id = $2', [rotatedIds.contactId, pairIds.messageId])), { code: '23503' });

  const corrupted = Buffer.from(firstEnvelope.ciphertext);
  corrupted[0] ^= 1;
  await replaceEnvelope(firstWorkspace, { ...firstEnvelope, ciphertext: corrupted });
  await assert.rejects(repository.getContactWithMessage(firstWorkspace, pairIds), invalidEnvelope);
  await replaceEnvelope(firstWorkspace, { ...firstEnvelope, key_id: 'fixture-unknown' });
  await assert.rejects(repository.getContactWithMessage(firstWorkspace, pairIds), unavailable);
  await replaceEnvelope(firstWorkspace, { ...firstEnvelope, envelope_version: 2 });
  await assert.rejects(repository.getContactWithMessage(firstWorkspace, pairIds), invalidEnvelope);
  await replaceEnvelope(firstWorkspace, firstEnvelope);

  const moveMessage = (id, newId, contactId) => withWorkspaceTransaction(pool, firstWorkspace, tx =>
    tx.query('UPDATE crm.messages SET id = $2, contact_id = $3 WHERE id = $1', [id, newId, contactId]));
  await moveMessage(pairIds.messageId, '171', pairIds.contactId);
  await assert.rejects(repository.getContactWithMessage(firstWorkspace, { ...pairIds, messageId: '171' }), invalidEnvelope);
  await moveMessage('171', pairIds.messageId, rotatedIds.contactId);
  await assert.rejects(repository.getContactWithMessage(firstWorkspace, { ...pairIds, contactId: rotatedIds.contactId }), invalidEnvelope);
  await moveMessage(pairIds.messageId, pairIds.messageId, pairIds.contactId);

  const updateMessageMetadata = (direction, timestamp) => withWorkspaceTransaction(pool, firstWorkspace, tx =>
    tx.query('UPDATE crm.messages SET direction = $2, created_at = $3 WHERE id = $1', [pairIds.messageId, direction, timestamp]));
  await updateMessageMetadata('out', firstPair.message.createdAt);
  await assert.rejects(repository.getContactWithMessage(firstWorkspace, pairIds), invalidEnvelope);
  await updateMessageMetadata('in', '2026-11-28T13:29:18.013Z');
  await assert.rejects(repository.getContactWithMessage(firstWorkspace, pairIds), invalidEnvelope);
  await updateMessageMetadata('in', firstPair.message.createdAt);

  // Disponibiliza a chave original no outro contexto para testar a AAD independentemente da chave.
  const withForeignKey = createContactMessageRepository({
    pool,
    keyProvider: {
      getActiveKey: keyProvider.getActiveKey,
      getKey: scope => keyProvider.getKey(scope.purpose === 'message' ? { ...scope, workspaceId: firstWorkspace } : scope)
    }
  });
  await replaceEnvelope(secondWorkspace, firstEnvelope);
  await assert.rejects(withForeignKey.getContactWithMessage(secondWorkspace, pairIds), invalidEnvelope);
  await replaceEnvelope(secondWorkspace, secondEnvelope);
  assert.deepEqual(await repository.getContactWithMessage(secondWorkspace, pairIds), projectedPair(secondPair));

  const sameKey = await keyProvider.getKey({ workspaceId: firstWorkspace, purpose: 'message', keyId: firstKeyId });
  const encryption = createRecordEncryption({ getActiveKey: () => null, getKey: () => sameKey });
  const scope = {
    workspaceId: firstWorkspace, recordId: pairIds.messageId, contactId: pairIds.contactId,
    direction: firstPair.message.direction, createdAt: firstPair.message.createdAt
  };
  const envelope = {
    version: firstEnvelope.envelope_version, keyId: firstEnvelope.key_id, nonce: firstEnvelope.nonce,
    tag: firstEnvelope.tag, ciphertext: firstEnvelope.ciphertext
  };
  await assert.rejects(encryption.open({ ...scope, purpose: 'contact' }, envelope), invalidEnvelope);
  await assert.rejects(encryption.open({ ...scope, purpose: 'message' }, { ...envelope, keyId: secondKeyId }), invalidEnvelope);
  assert.deepEqual(await repository.getContactWithMessage(firstWorkspace, pairIds), projectedPair(firstPair));
  console.log('PostgreSQL: RLS, referência composta, integridade da cifra e vínculo ao registro verificados.');

  await checkLegacyPairImports(repository);
}

async function checkLegacyPairImports(repository) {
  const folder = mkdtempSync(join(tmpdir(), 'crm-postgres-legacy-'));
  try {
    for (const [workspaceId, suffix] of [[firstWorkspace, 'A'], [secondWorkspace, 'B']]) {
      const filename = join(folder, `crm-${suffix}.sqlite`);
      const pair = fixturePair(`legado-${suffix}`, legacyIds);
      const source = new DatabaseSync(filename);
      try {
        source.exec(`
          CREATE TABLE leads (id INTEGER PRIMARY KEY, channel TEXT, address TEXT, name TEXT, email TEXT);
          CREATE TABLE messages (
            id INTEGER PRIMARY KEY, lead_id INTEGER REFERENCES leads(id),
            direction TEXT, created_at TEXT, body TEXT, external_id TEXT, audio_id INTEGER
          );
        `);
        const { id, channel, address, name, email } = pair.contact;
        source.prepare('INSERT INTO leads VALUES (?, ?, ?, ?, ?)').run(id, channel, address, name, email);
        const { id: messageId, direction, createdAt, body, externalId } = pair.message;
        source.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, NULL)').run(messageId, id, direction, createdAt, body, externalId);
      } finally {
        source.close();
      }
      const sourceHash = () => createHash('sha256').update(readFileSync(filename)).digest('hex');
      const before = sourceHash();
      const input = { filename, contactId: legacyIds.contactId };
      assert.deepEqual(await importLegacyContactPair(repository, workspaceId, input), { status: 'imported', ...legacyIds });
      assert.deepEqual(await importLegacyContactPair(repository, workspaceId, input), { status: 'already_imported', ...legacyIds });
      assert.equal(sourceHash(), before);
      assert.deepEqual(await repository.getContactWithMessage(workspaceId, legacyIds), projectedPair(pair));
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  console.log('PostgreSQL: duas cópias SQLite com os mesmos IDs, carga repetível e origem preservada.');
}

try {
  await assert.rejects(pool.query(insert, ['default', 'without-scope', null]), { code: '42501' });
  assert.deepEqual((await pool.query(select)).rows, []);
  const pid = (await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await withWorkspaceTransaction(pool, 'default', async tx => {
    await tx.query(insert, ['default', 'parent', null]);
    await tx.query(insert, ['default', 'shared-id', 'parent']);
  });
  await withWorkspaceTransaction(pool, secondWorkspace, async tx => {
    await tx.query(insert, [secondWorkspace, 'shared-id', null]);
    assert.deepEqual((await tx.query(select)).rows, [{ workspace_id: secondWorkspace, record_id: 'shared-id' }]);
  });

  await assert.rejects(withWorkspaceTransaction(pool, secondWorkspace, async tx => {
    await tx.query(insert, [secondWorkspace, 'rolled-back', null]);
    await tx.query(insert, [secondWorkspace, 'cross-parent', 'parent']);
  }), { code: '23503' });
  await assert.rejects(withWorkspaceTransaction(pool, 'default', tx =>
    tx.query(insert, [secondWorkspace, 'cross-write', null])), { code: '42501' });
  await assert.rejects(withWorkspaceTransaction(pool, secondWorkspace, async tx => {
    await tx.query(insert, [secondWorkspace, 'before-caught-failure', null]);
    await assert.rejects(tx.query(insert, [secondWorkspace, 'shared-id', null]), { code: '23505' });
  }), /reverteu/);

  assert.deepEqual((await pool.query(select)).rows, []);
  assert.equal((await pool.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, pid);
  await withWorkspaceTransaction(pool, secondWorkspace, async tx => {
    assert.deepEqual((await tx.query(select)).rows, [{ workspace_id: secondWorkspace, record_id: 'shared-id' }]);
  });
  console.log('PostgreSQL: mesma conexão reutilizada, contexto limpo e operações cruzadas recusadas.');
  await checkContactMessages();
  const attachmentPool = new pg.Pool({ ...connectionOptions, max: 3 });
  const restorePool = new pg.Pool({ ...connectionOptions, database: 'crm_restore_fixture', max: 1 });
  try {
    await checkMessageAttachments({
      pool: attachmentPool, restorePool, firstWorkspace, secondWorkspace,
      sharedMessage: pairIds.messageId, firstWorkspaceMessage: rotatedIds.messageId
    });
  } finally {
    await Promise.all([attachmentPool.end(), restorePool.end()]);
  }
} finally {
  await pool.end();
}
