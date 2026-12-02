import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import pg from 'pg';
import { contactIdentifiers, contactLookupPurpose, createContactLookup, normalizeContactIdentifier } from '../../src/db/contacts/identifiers.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const firstWorkspace = '99999999-9999-4999-8999-999999999999';
const secondWorkspace = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const oldKeyId = 'contact-search-v1';
const newKeyId = 'contact-search-v2';
const email = 'dat08_pii_marta@example.test';
const phone = '5500000000043';
const empty = { contactIds: [], nextCursor: null };

function fixtureKeys() {
  const keys = new Map();
  const scopeKey = ({ workspaceId, purpose, keyId }) => `${workspaceId}/${purpose}/${keyId}`;
  let activeId;
  return {
    accesses: [],
    failScope: undefined,
    activate(keyId) {
      for (const workspaceId of [firstWorkspace, secondWorkspace]) {
        for (const purpose of ['contact', 'message', contactLookupPurpose]) {
          keys.set(scopeKey({ workspaceId, purpose, keyId }), randomBytes(32));
        }
      }
      activeId = keyId;
    },
    async getActiveKey(scope) {
      const id = activeId;
      return { id, key: await this.getKey({ ...scope, keyId: id }) };
    },
    async getKey(scope) {
      this.accesses.push(scope);
      if (this.failScope?.(scope)) throw new Error('Indisponibilidade sintética da chave.');
      return keys.get(scopeKey(scope));
    }
  };
}

function pair(id, contact = {}, message = {}) {
  return {
    contact: { id, channel: 'whatsapp', name: 'DAT08_PII_Marta', address: `${phone}@s.whatsapp.net`, email, ...contact },
    message: { id, direction: 'in', createdAt: '2026-11-28T13:15:00.000Z', body: 'DAT08_PII_Mensagem', externalId: `fixture-${id}`, ...message }
  };
}

test('normalização reaproveita a Central e distingue telefone WhatsApp de identificador local', () => {
  assert.equal(normalizeContactIdentifier('email', ` ${email.toUpperCase()} `), email);
  assert.equal(normalizeContactIdentifier('phone', '+55 (00) 00000-0043'), phone);
  assert.equal(normalizeContactIdentifier('phone', ` ${phone}@s.whatsapp.net `), phone);
  assert.throws(() => normalizeContactIdentifier('phone', `${phone}@lid`), /Telefone inválido/);
  assert.deepEqual(contactIdentifiers({ channel: 'whatsapp', address: `${phone}@lid`, email }), [{ kind: 'email', value: email }]);
  assert.deepEqual(contactIdentifiers({ channel: 'email', address: ` ${email.toUpperCase()} `, email }), [{ kind: 'email', value: email }]);
  assert.deepEqual(contactIdentifiers({ channel: 'demo', address: email, email: 'inválido' }), []);
});

test('HMAC separa empresa, finalidade, espécie e versão e não usa históricos fora do limite', async () => {
  const key = randomBytes(32);
  const calls = [];
  const provider = {
    async getActiveKey(scope) {
      calls.push(scope);
      return { id: 'v2', key };
    },
    async getKey(scope) {
      calls.push(scope);
      return key;
    }
  };
  const lookup = createContactLookup(provider, () => ['v1', 'v1', 'v2']);
  const [active, historical] = await lookup.toSearch(firstWorkspace, { kind: 'email', value: email });
  assert.deepEqual(calls, [
    { workspaceId: firstWorkspace, purpose: contactLookupPurpose },
    { workspaceId: firstWorkspace, purpose: contactLookupPurpose, keyId: 'v1' }
  ]);
  assert.notDeepEqual(active.digest, historical.digest);
  assert.notDeepEqual(active.digest, (await lookup.toSearch(secondWorkspace, { kind: 'email', value: email }))[0].digest);
  assert.notDeepEqual(active.digest, (await lookup.toSearch(firstWorkspace, { kind: 'phone', value: email }))[0].digest);
  assert.deepEqual(await lookup.toWrite(firstWorkspace, [{ kind: 'email', value: email }]), [{ kind: 'email', ...active }]);
  const invalid = createContactLookup(provider, () => ['v1', 'v2', 'v3', 'v4', 'v5']);
  await assert.rejects(invalid.toSearch(firstWorkspace, { kind: 'email', value: email }), { code: 'RECORD_KEY_UNAVAILABLE' });
  const missingActive = createContactLookup(provider, () => ['v1']);
  await assert.rejects(missingActive.toSearch(firstWorkspace, { kind: 'email', value: email }), { code: 'RECORD_KEY_UNAVAILABLE' });
});

test('busca exata protege e autentica os candidatos em PostgreSQL', {
  skip: !password && 'Requer o PostgreSQL interno do verificador Compose.'
}, async t => {
  assert.match(password, /^[a-f0-9]{64}$/, 'Execute pelo verificador de PostgreSQL descartável.');
  const pool = new pg.Pool({
    host: 'postgres-fixture', database: 'crm_fixture', user: 'crm_runtime', password,
    max: 1, connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
  t.after(() => pool.end());
  const keyProvider = fixtureKeys();
  keyProvider.activate(oldKeyId);
  let readable = [oldKeyId];
  const repository = createContactMessageRepository({ pool, keyProvider, readLookupKeyIds: () => readable });
  const unindexed = createContactMessageRepository({ pool, keyProvider });
  const findEmail = (workspaceId, overrides = {}) => repository.findContactIdsByIdentifier(workspaceId, {
    kind: 'email', value: ` ${email.toUpperCase()} `, allowedContactIds: null, ...overrides
  });
  const findPhone = workspaceId => repository.findContactIdsByIdentifier(workspaceId, {
    kind: 'phone', value: '+55 (00) 00000-0043', allowedContactIds: null
  });
  await repository.createContactWithMessage(firstWorkspace, pair('1'));
  await repository.createContactWithMessage(firstWorkspace, pair('2', { address: `${phone}@lid` }));
  await repository.createContactWithMessage(firstWorkspace, pair('3', { channel: 'email', address: email, email: null }));
  await repository.createContactWithMessage(secondWorkspace, pair('1'));
  await unindexed.createContactWithMessage(firstWorkspace, pair('4', { email: null }));
  assert.deepEqual(await findEmail(firstWorkspace), { contactIds: ['1', '2', '3'], nextCursor: null });
  assert.deepEqual(await findEmail(secondWorkspace), { contactIds: ['1'], nextCursor: null });
  assert.deepEqual(await findPhone(firstWorkspace), { contactIds: ['1'], nextCursor: null });
  await assert.rejects(findEmail(firstWorkspace, { allowedContactIds: undefined }), TypeError);
  assert.deepEqual(await findEmail(firstWorkspace, { allowedContactIds: [] }), empty);
  keyProvider.accesses.length = 0;
  assert.deepEqual(await findEmail(firstWorkspace, { allowedContactIds: ['2', '4'] }), { contactIds: ['2'], nextCursor: null });
  assert.equal(keyProvider.accesses.filter(scope => scope.purpose === 'contact').length, 1);
  assert.deepEqual(await findEmail(firstWorkspace, { value: 'ausente@example.test' }), empty);
  assert.deepEqual(await repository.reindexContactIdentifiers(firstWorkspace, '4'), { contactId: '4', identifiers: 1 });
  assert.deepEqual(await findPhone(firstWorkspace), { contactIds: ['1', '4'], nextCursor: null });
  assert.equal(await repository.reindexContactIdentifiers(secondWorkspace, '4'), null);

  const schemas = await pool.query('SELECT count(*)::integer AS count FROM crm.contact_identifiers');
  assert.equal(schemas.rows[0].count, 0);
  const scoped = workspaceId => withWorkspaceTransaction(pool, workspaceId, tx => tx.query(`
    SELECT kind, key_id, digest FROM crm.contact_identifiers WHERE contact_id=1 ORDER BY kind, key_id
  `));
  const [first, second] = [await scoped(firstWorkspace), await scoped(secondWorkspace)];
  assert.equal(first.rowCount, 2);
  assert.equal(second.rowCount, 2);
  for (let index = 0; index < first.rowCount; index++) {
    assert.equal(first.rows[index].digest.length, 32);
    assert.notDeepEqual(first.rows[index].digest, second.rows[index].digest);
  }
  await assert.rejects(withWorkspaceTransaction(pool, secondWorkspace, tx => tx.query(`
    INSERT INTO crm.contact_identifiers VALUES ($1, 2, 'email', $2, $3)
  `, [secondWorkspace, oldKeyId, second.rows[0].digest])), { code: '23503' });
  await assert.rejects(repository.createContactWithMessage(firstWorkspace, pair('5', {}, { id: '1' })), { code: '23505' });
  assert.deepEqual(await findEmail(firstWorkspace, { allowedContactIds: ['5'] }), empty);

  readable = [oldKeyId, newKeyId];
  keyProvider.activate(newKeyId);
  await repository.createContactWithMessage(firstWorkspace, pair('5', { address: `${phone}@lid` }));
  assert.deepEqual(await findEmail(firstWorkspace), { contactIds: ['1', '2', '3', '5'], nextCursor: null });
  assert.deepEqual(await repository.reindexContactIdentifiers(firstWorkspace, '1'), { contactId: '1', identifiers: 2 });
  assert.deepEqual(await repository.reindexContactIdentifiers(firstWorkspace, '1'), { contactId: '1', identifiers: 2 });
  assert.equal((await scoped(firstWorkspace)).rowCount, 4);
  assert.deepEqual(await findEmail(firstWorkspace), { contactIds: ['1', '2', '3', '5'], nextCursor: null });
  keyProvider.failScope = ({ purpose, keyId }) => purpose === contactLookupPurpose && keyId === oldKeyId;
  await assert.rejects(findEmail(firstWorkspace), { code: 'RECORD_KEY_UNAVAILABLE' });
  keyProvider.failScope = undefined;

  await repository.createContactWithMessage(firstWorkspace, pair('6', { email: 'dat08_pii_outro@example.test' }));
  const emailDigest = (await scoped(firstWorkspace)).rows.find(row => row.kind === 'email' && row.key_id === newKeyId).digest;
  await withWorkspaceTransaction(pool, firstWorkspace, tx => tx.query(`
    INSERT INTO crm.contact_identifiers VALUES ($1, 6, 'email', $2, $3)
  `, [firstWorkspace, newKeyId, emailDigest]));
  await assert.rejects(findEmail(firstWorkspace), { code: 'CONTACT_LOOKUP_INVALID' });
  await withWorkspaceTransaction(pool, firstWorkspace, async tx => {
    await tx.query('DELETE FROM crm.messages WHERE workspace_id=$1 AND contact_id=6', [firstWorkspace]);
    await tx.query('DELETE FROM crm.contacts WHERE workspace_id=$1 AND id=6', [firstWorkspace]);
    const result = await tx.query('SELECT 1 FROM crm.contact_identifiers WHERE workspace_id=$1 AND contact_id=6', [firstWorkspace]);
    assert.equal(result.rowCount, 0);
  });

  for (let id = 10; id < 245; id++) {
    const address = id < 60 ? email : `dat08_pii_${id}@example.test`;
    await repository.createContactWithMessage(firstWorkspace, pair(String(id), { channel: 'email', address, email: null }));
  }
  keyProvider.accesses.length = 0;
  const firstPage = await findEmail(firstWorkspace);
  assert.equal(firstPage.contactIds.length, 50);
  assert.equal(firstPage.nextCursor, '55');
  assert.deepEqual(keyProvider.accesses.filter(scope => scope.purpose === 'contact').map(scope => scope.keyId), [oldKeyId, newKeyId]);
  assert.deepEqual(await findEmail(firstWorkspace, { after: firstPage.nextCursor }), { contactIds: ['56', '57', '58', '59'], nextCursor: null });

  for (const id of ['2', '3', '4']) await repository.reindexContactIdentifiers(firstWorkspace, id);
  await repository.reindexContactIdentifiers(secondWorkspace, '1');
  readable = [newKeyId];
  keyProvider.failScope = ({ purpose, keyId }) => purpose === contactLookupPurpose && keyId === oldKeyId;
  assert.deepEqual(await findEmail(firstWorkspace), firstPage);
  assert.deepEqual(await findEmail(secondWorkspace), { contactIds: ['1'], nextCursor: null });
  assert.deepEqual(await findPhone(firstWorkspace), { contactIds: ['1', '4'], nextCursor: null });
  keyProvider.failScope = undefined;
  readable = [oldKeyId, newKeyId];

  const timings = [];
  for (let sample = 0; sample < 21; sample++) {
    const start = performance.now();
    assert.deepEqual(await findEmail(firstWorkspace, { value: 'dat08_pii_244@example.test' }), { contactIds: ['244'], nextCursor: null });
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  t.diagnostic(`Busca exata em 240 contatos sintéticos e duas versões. Mediana ${timings[10].toFixed(2)} ms, p95 ${timings[19].toFixed(2)} ms com chaves locais.`);
});
