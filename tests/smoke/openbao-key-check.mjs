import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { contactLookupPurpose } from '../../src/db/contacts/identifiers.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { withWorkspaceTransaction } from '../../src/db/core/postgres.js';
import { createPostgresTransitKeyCatalog } from '../../src/db/core/transit-key-catalog.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { createCampaignArchive } from '../../src/db/campaigns/archive.js';
import { createCampaignArchiveTransit } from '../../src/db/campaigns/archive-transit.js';
import { createOAuthInstallationTransitKeyProvider, createTransitKeyProvider, oauthInstallationTransitKeyContext,
  transitKeyContext } from '../../src/db/core/transit-key-provider.js';

const password = process.env.CRM_TEST_PG_PASSWORD;
const custodianPassword = process.env.CRM_TEST_PG_CUSTODIAN_PASSWORD;
if (![password, custodianPassword].every(value => /^[a-f0-9]{64}$/.test(value ?? ''))) {
  throw new Error('Use o verificador descartável do OpenBao.');
}

const origin = 'https://127.0.0.1:8200';
const keyName = 'crm-fixture';
const workspaceA = 'default';
const workspaceB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const legacyWorkspace = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const emptyWorkspace = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const version1 = 'fixture-v1';
const version2 = 'fixture-v2';
const unavailable = { code: 'RECORD_KEY_UNAVAILABLE' };

const database = {
  host: 'postgres-fixture',
  database: 'crm_fixture',
  user: 'crm_runtime',
  password,
  max: 1,
  connectionTimeoutMillis: 1000,
  query_timeout: 4000,
  statement_timeout: 5000
};
const pool = new pg.Pool(database);
const catalogPool = new pg.Pool(database);
const custodyPool = new pg.Pool({ ...database, user: 'crm_fixture_key_operator', password: custodianPassword, max: 2 });
let archiveKeys;

function api(ca) {
  return (path, { token, data } = {}) => new Promise((resolve, reject) => {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const pending = request(new URL(`/v1/${path}`, origin), {
      method: body === undefined ? 'GET' : 'POST',
      ca,
      rejectUnauthorized: true,
      signal: AbortSignal.timeout(3000),
      headers: {
        ...(token ? { 'X-Vault-Token': token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
      }
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, body: chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined });
        } catch {
          reject(new Error('Resposta inválida da instância descartável.'));
        }
      });
    });
    pending.on('error', reject);
    pending.end(body);
  });
}

async function started(call) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const health = await call('sys/health').catch(() => null);
    if (health?.status === 501) return;
    await sleep(100);
  }
  throw new Error('A instância descartável de chaves não iniciou.');
}

function catalogFor(records, activeVersion) {
  return {
    readActive({ workspaceId, purpose }) {
      return this.readVersion({ workspaceId, purpose, keyId: activeVersion() });
    },
    readVersion({ workspaceId, purpose, keyId }) {
      return records.get(`${workspaceId}/${purpose}/${keyId}`);
    }
  };
}

function contactPair(suffix, id) {
  return {
    contact: { id, channel: 'whatsapp', name: `DAT06_PII_Àgata ${suffix}`, address: `DAT06_PII_${suffix}`, email: `${suffix}@example.test` },
    message: { id, direction: 'in', createdAt: '2026-11-28T13:00:00.000Z', body: `DAT06_PII_Texto ${suffix}`, externalId: `DAT06_PII_${suffix}` }
  };
}

async function verifyTransportBounds(options, tls) {
  let scenario;
  let hits = 0;
  const server = createServer(tls, (incoming, response) => {
    hits += 1;
    incoming.resume();
    if (scenario === 'redirect') {
      response.writeHead(307, { location: '/external', 'content-type': 'application/json' }).end('{}');
      return;
    }
    response.setHeader('content-type', 'application/json');
    if (scenario === 'over-limit') {
      response.write(' '.repeat(4600));
      response.write(' '.repeat(4600));
    } else if (scenario === 'invalid-key') {
      response.end(JSON.stringify({ data: { plaintext: Buffer.alloc(31).toString('base64') } }));
    } else {
      response.write('{');
    }
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const mockOrigin = `https://127.0.0.1:${server.address().port}`;
  const provider = createTransitKeyProvider({ ...options, origin: mockOrigin, timeoutMs: 250 });
  const bodyLimitProvider = createTransitKeyProvider({ ...options, origin: mockOrigin, timeoutMs: 4000 });
  const scope = { workspaceId: workspaceA, purpose: 'contact' };
  try {
    let expectedHits = 0;
    for (scenario of ['redirect', 'over-limit', 'invalid-key', 'stalled-body']) {
      const before = performance.now();
      const currentProvider = scenario === 'over-limit' ? bodyLimitProvider : provider;
      await assert.rejects(currentProvider.getActiveKey(scope), unavailable);
      expectedHits += 1;
      assert.equal(hits, expectedHits);
      assert.ok(performance.now() - before < 2000);
    }
    const wrongHost = createTransitKeyProvider({ ...options, origin: `https://localhost:${server.address().port}` });
    await assert.rejects(wrongHost.getActiveKey(scope), unavailable);
    const untrustedCertificate = createTransitKeyProvider({ ...options, origin: mockOrigin, ca: undefined });
    await assert.rejects(untrustedCertificate.getActiveKey(scope), unavailable);
    assert.equal(hits, expectedHits);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function verify(call, ca, key, stop, certificatePath, tokenPath) {
  const initialized = await call('sys/init', { data: { secret_shares: 1, secret_threshold: 1 } });
  assert.equal(initialized.status, 200);
  let authority = initialized.body.root_token;
  const unseal = await call('sys/unseal', { data: { key: initialized.body.keys_base64[0] } });
  assert.equal(unseal.status, 200);
  assert.equal(unseal.body.sealed, false);

  async function provision(path, data, expectedStatus = 204) {
    const result = await call(path, { token: authority, data });
    assert.equal(result.status, expectedStatus, `Falha ao provisionar etapa de teste ${path}.`);
    return result.body;
  }

  await provision('sys/mounts/transit', { type: 'transit' });
  await provision(`transit/keys/${keyName}`, { type: 'aes256-gcm96', derived: true }, 200);
  await provision('sys/policies/acl/crm-decrypt', {
    policy: `path "transit/decrypt/${keyName}" { capabilities = ["update"] }`
  });
  const { auth: { client_token: decryptToken } } = await provision('auth/token/create', {
    policies: ['crm-decrypt'], no_default_policy: true, renewable: false, ttl: '5m'
  }, 200);
  const archiveKeyName = 'crm-fixture-campaign-archive';
  await provision(`transit/keys/${archiveKeyName}`, { type: 'aes256-gcm96', derived: true }, 200);
  await provision('sys/policies/acl/crm-campaign-archive-decrypt', {
    policy: `path "transit/decrypt/${archiveKeyName}" { capabilities = ["update"] }`
  });
  const { auth: { client_token: archiveToken } } = await provision('auth/token/create', {
    policies: ['crm-campaign-archive-decrypt'], no_default_policy: true, renewable: false, ttl: '5m'
  }, 200);
  assert.equal((await call(`transit/decrypt/${archiveKeyName}`, { token: decryptToken, data: {} })).status, 403);
  assert.equal((await call(`transit/decrypt/${keyName}`, { token: archiveToken, data: {} })).status, 403);

  const oauthKeyName = 'crm-fixture-oauth-archive';
  const oauthScope = { workspaceId: 'platform', purpose: 'oauth-registration' };
  await provision(`transit/keys/${oauthKeyName}`, { type: 'aes256-gcm96', derived: true }, 200);
  await provision('sys/policies/acl/crm-oauth-archive-decrypt', {
    policy: `path "transit/decrypt/${oauthKeyName}" { capabilities = ["update"] }`
  });
  const { auth: { client_token: oauthToken } } = await provision('auth/token/create', {
    policies: ['crm-oauth-archive-decrypt'], no_default_policy: true, renewable: false, ttl: '5m'
  }, 200);
  const oauthRecords = new Map();
  let oauthActive = version1;
  const oauthProvider = createOAuthInstallationTransitKeyProvider({ origin, keyName: oauthKeyName, ca,
    catalog: catalogFor(oauthRecords, () => oauthActive), getToken: () => oauthToken });
  async function issueOAuth(keyId) {
    const context = oauthInstallationTransitKeyContext({ ...oauthScope, keyId });
    const generated = await provision(`transit/datakey/wrapped/${oauthKeyName}`, { bits: 256, context, associated_data: context }, 200);
    const ciphertext = generated.data.ciphertext;
    oauthRecords.set(`platform/oauth-registration/${keyId}`, { id: keyId, wrappedKey: ciphertext });
    const denied = await call(`transit/decrypt/${oauthKeyName}`, { token: decryptToken, data: { ciphertext, context, associated_data: context } });
    assert.equal(denied.status, 403);
  }
  await issueOAuth(version1);
  const oauthEncryption = createRecordEncryption(oauthProvider);
  const oauthRecord = { ...oauthScope, recordId: 'aplicativo-sintetico' };
  const oauthValue = { application: 'MIG44_APLICATIVO_SINTETICO' };
  const historicalOAuth = await oauthEncryption.seal(oauthRecord, oauthValue);
  await provision(`transit/keys/${oauthKeyName}/rotate`, {}, 200);
  await issueOAuth(version2);
  oauthActive = version2;
  assert.equal((await oauthEncryption.seal(oauthRecord, oauthValue)).keyId, version2);
  assert.deepEqual(await oauthEncryption.open(oauthRecord, historicalOAuth), oauthValue);
  assert.equal((await call(`transit/decrypt/${keyName}`, { token: oauthToken, data: {} })).status, 403);
  console.log('OpenBao: custódia de aplicativos OAuth isolada e chave histórica recuperada.');

  for (const [path, data] of [
    [`transit/keys/${keyName}`], [`transit/keys/${keyName}/rotate`, {}],
    [`transit/datakey/wrapped/${keyName}`, {}], [`transit/encrypt/${keyName}`, {}],
    ['transit/decrypt/another-key', {}]
  ]) {
    assert.equal((await call(path, { token: decryptToken, data })).status, 403);
  }

  let lookupVersions = [version1];
  const catalog = createPostgresTransitKeyCatalog({ pool: catalogPool });
  const custody = createPostgresTransitKeyCatalog({ pool: custodyPool });
  const options = { origin, keyName, ca, catalog, getToken: () => decryptToken };
  const keyProvider = createTransitKeyProvider(options);
  const repository = createContactMessageRepository({ pool, keyProvider });
  const indexedRepository = createContactMessageRepository({ pool, keyProvider, readLookupKeyIds: () => lookupVersions });
  const findEmail = (workspaceId, value) => indexedRepository.findContactIdsByIdentifier(workspaceId, {
    kind: 'email', value, allowedContactIds: null
  });

  async function issue(keyId, wrappingVersion) {
    for (const workspaceId of [workspaceA, workspaceB]) {
      for (const purpose of ['contact', 'message', 'message-attachment', contactLookupPurpose,
        'campaign-archive', 'campaign-archive-manifest', 'campaign-archive-audience']) {
        const context = transitKeyContext({ workspaceId, purpose, keyId });
        const serviceKey = purpose.startsWith('campaign-archive') ? archiveKeyName : keyName;
        const generated = await provision(`transit/datakey/wrapped/${serviceKey}`, {
          bits: 256, context, associated_data: context
        }, 200);
        assert.equal(typeof generated.data.ciphertext, 'string');
        assert.equal(generated.data.ciphertext.startsWith(`vault:v${wrappingVersion}:`), true);
        assert.equal(generated.data.plaintext, undefined);
        const publication = { workspaceId, purpose, id: keyId, wrappedKey: generated.data.ciphertext,
          expectedActive: keyId === version1 ? null : version1 };
        if (workspaceId === workspaceA && purpose === 'contact') {
          const receipts = await Promise.all([custody.publish(publication), custody.publish(publication)]);
          assert.deepEqual(receipts.map(receipt => receipt.replayed).sort(), [false, true]);
        } else {
          assert.deepEqual(await custody.publish(publication), { id: keyId, replayed: false });
        }
      }
    }
  }

  await issue(version1, 1);
  const aContact = { workspaceId: workspaceA, purpose: 'contact' };
  const originalKey = await catalog.readActive(aContact);
  assert.equal(originalKey.id, version1);
  const proposedKey = { ...aContact, ...originalKey, id: 'fixture-rejected', expectedActive: version1 };
  await assert.rejects(catalog.publish(proposedKey), { code: '42501' });
  await assert.rejects(withWorkspaceTransaction(custodyPool, workspaceA, tx => tx.query(
    'UPDATE crm.workspace_transit_key_versions SET wrapped_key = wrapped_key'
  )), { code: '42501' });
  await assert.rejects(custodyPool.query('SELECT id FROM crm.contacts LIMIT 1'), { code: '42501' });
  await assert.rejects(custody.publish({ ...proposedKey, expectedActive: null }), { code: 'TRANSIT_KEY_ROTATION_CONFLICT' });
  await assert.rejects(custody.publish({ ...proposedKey, ...originalKey,
    wrappedKey: 'vault:v1:AAAA' }), { code: 'TRANSIT_KEY_ROTATION_CONFLICT' });
  assert.equal(await catalog.readVersion({ ...aContact, keyId: proposedKey.id }), undefined);
  assert.equal((await catalogPool.query('SELECT count(*)::int AS count FROM crm.workspace_transit_key_versions')).rows[0].count, 0);
  const otherRows = await withWorkspaceTransaction(catalogPool, workspaceB, tx => tx.query(
    'SELECT key_id FROM crm.workspace_transit_key_versions WHERE workspace_id = $1', [workspaceA]
  ));
  assert.deepEqual(otherRows.rows, []);
  const oldPair = contactPair('antigo', '61');
  const sharedId = { contactId: '61', messageId: '61' };
  await indexedRepository.createContactWithMessage(workspaceA, oldPair);
  assert.equal(await repository.getContactWithMessage(workspaceB, sharedId), null);
  assert.deepEqual(await findEmail(workspaceB, oldPair.contact.email), { contactIds: [], nextCursor: null });
  const otherWorkspace = contactPair('outra-empresa', '61');
  await indexedRepository.createContactWithMessage(workspaceB, otherWorkspace);
  writeFileSync(tokenPath, archiveToken, { mode: 0o600, flag: 'wx' });
  const localKeyId = 'private-fallback-fixture';
  const localSecret = randomBytes(32);
  const localKey = ({ workspaceId, purpose }) => createHmac('sha256', localSecret).update(`${workspaceId}/${purpose}`).digest();
  archiveKeys = await createCampaignArchiveTransit({ origin, keyName: archiveKeyName, mount: 'transit', caFile: certificatePath, tokenFile: tokenPath },
    { pool: catalogPool, localProvider: {
      getActiveKey: () => assert.fail('O arquivo ativado não pode gravar com a chave local.'),
      getKey: localKey
    }, localKeyId });
  const localArchive = createCampaignArchive({ pool, keyProvider: {
    getActiveKey: scope => ({ id: localKeyId, key: localKey(scope) }), getKey: localKey
  } });
  const archive = createCampaignArchive({ pool, keyProvider: archiveKeys });
  const workspaceSnapshot = (name, address) => ({
    *campaigns() { yield { id: 1, title: name, account: 'demo', interval: 10,
      endsAt: '2026-11-28T13:30:00.000Z', nextAt: '2026-11-28T13:00:00.000Z' }; },
    *steps() { yield { record: { id: 1, campaignId: 1, contactId: 61, status: 'uncertain',
      body: 'CAMPANHA_TRANSIT_SINTETICA', dueAt: '2026-11-28T13:00:00.000Z', account: 'demo' },
      sourceChannel: 'whatsapp', sourceAddress: address }; }
  });
  const importArchive = (workspaceId, snapshot) => archive.importSnapshot(workspaceId, snapshot, async (tx, contactId, address, channel) => {
    const contact = await repository.readContactInTransaction(tx, workspaceId, contactId, { lock: true });
    return contact?.address === address && contact.channel === channel;
  });
  const writer = await pool.connect();
  try { await writer.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0))"); }
  finally { writer.release(); }
  const emptySnapshot = { ...workspaceSnapshot('CAMPANHA_TRANSIT_LOCAL', null), *steps() {} };
  const legacy = await localArchive.importSnapshot(legacyWorkspace, emptySnapshot, () => assert.fail('Sem contatos.'));
  const historicalName = 'CAMPANHA_TRANSIT_HISTORICA';
  const historicalSnapshot = workspaceSnapshot(historicalName, oldPair.contact.address);
  const historical = await importArchive(workspaceA, historicalSnapshot);
  assert.equal(historical.records, 2);
  assert.equal(historical.replayed, false);

  await provision(`transit/keys/${keyName}/rotate`, {}, 200);
  await provision(`transit/keys/${archiveKeyName}/rotate`, {}, 200);
  await issue(version2, 2);
  const rotatedSnapshot = workspaceSnapshot('CAMPANHA_TRANSIT_NOVA', otherWorkspace.contact.address);
  assert.equal((await importArchive(workspaceB, rotatedSnapshot)).records, 2);
  assert.deepEqual(await archive.verify(workspaceA), { records: historical.records, manifest: historical.manifest });
  assert.equal((await importArchive(workspaceA, historicalSnapshot)).replayed, true);
  const summaries = await withWorkspaceTransaction(pool, workspaceA, tx => archive.list(tx, workspaceA, () => true));
  assert.equal(summaries[0].title, historicalName);
  const versions = await Promise.all([workspaceA, workspaceB].map(workspaceId => withWorkspaceTransaction(pool, workspaceId, async tx =>
    (await tx.query(`SELECT key_id FROM crm.campaign_archives UNION SELECT key_id FROM crm.campaign_archive_steps
      UNION SELECT key_id FROM crm.campaign_archive_audiences UNION SELECT key_id FROM crm.campaign_archive_pins`)).rows.map(row => row.key_id)
  )));
  assert.deepEqual(versions, [[version1], [version2]]);
  await assert.rejects(archiveKeys.getActiveKey(aContact), unavailable);
  chmodSync(tokenPath, 0o644);
  try { await assert.rejects(archive.verify(workspaceA), unavailable); }
  finally { chmodSync(tokenPath, 0o600); }
  const emptyScope = { workspaceId: emptyWorkspace, purpose: 'campaign-archive-manifest', keyId: version2 };
  const context = transitKeyContext(emptyScope);
  const emptyEnvelope = await provision(`transit/datakey/wrapped/${archiveKeyName}`, { context, associated_data: context, bits: 256 }, 200);
  await custody.publish({ ...emptyScope, id: version2, wrappedKey: emptyEnvelope.data.ciphertext, expectedActive: null });
  const active = await archiveKeys.getActiveKey(emptyScope);
  assert.equal(active.id, version2);
  active.key.fill(0);
  console.log('OpenBao: arquivo de campanhas, audiência e manifesto verificados durante a rotação.');
  lookupVersions = [version1, version2];
  assert.equal((await catalog.readActive(aContact)).id, version2);
  await assert.rejects(custody.publish({ ...aContact, ...originalKey, expectedActive: version2 }),
    { code: 'TRANSIT_KEY_ROTATION_CONFLICT' });
  authority = undefined;

  const newPair = contactPair('novo', '62');
  const newIds = { contactId: '62', messageId: '62' };
  await indexedRepository.createContactWithMessage(workspaceA, newPair);
  assert.deepEqual((await repository.getContactWithMessage(workspaceA, newIds)).contact, newPair.contact);
  assert.deepEqual((await repository.getContactWithMessage(workspaceA, sharedId)).contact, oldPair.contact);
  assert.deepEqual((await repository.getContactWithMessage(workspaceB, sharedId)).contact, otherWorkspace.contact);
  assert.deepEqual((await repository.getContactWithMessage(workspaceA, sharedId)).message, { ...oldPair.message, contactId: '61' });
  console.log('OpenBao: autorização só para abrir a chave e leitura após rotação, com as duas versões em PostgreSQL.');

  assert.deepEqual(await findEmail(workspaceA, newPair.contact.email), { contactIds: ['62'], nextCursor: null });
  assert.deepEqual(await findEmail(workspaceA, otherWorkspace.contact.email), { contactIds: [], nextCursor: null });
  assert.deepEqual(await findEmail(workspaceB, otherWorkspace.contact.email), { contactIds: ['61'], nextCursor: null });
  const lookupTimings = [];
  for (let sample = 0; sample < 21; sample++) {
    const start = performance.now();
    assert.deepEqual(await findEmail(workspaceA, oldPair.contact.email), { contactIds: ['61'], nextCursor: null });
    lookupTimings.push(performance.now() - start);
  }
  lookupTimings.sort((a, b) => a - b);
  assert.deepEqual(await indexedRepository.reindexContactIdentifiers(workspaceA, '61'), { contactId: '61', identifiers: 1 });
  lookupVersions = [version2];
  assert.deepEqual(await findEmail(workspaceA, oldPair.contact.email), { contactIds: ['61'], nextCursor: null });
  console.log(`OpenBao: 21 buscas exatas com chave do índice no Transit, mediana ${lookupTimings[10].toFixed(2)} ms e p95 ${lookupTimings[19].toFixed(2)} ms.`);

  const oldVersion = await catalog.readVersion({ ...aContact, keyId: version1 });
  assert.deepEqual(oldVersion, originalKey);
  const oldWrappedKey = oldVersion.wrappedKey;
  const tamperedKeyProvider = createTransitKeyProvider({
    ...options,
    catalog: {
      ...catalog,
      readVersion: ({ keyId }) => ({ id: keyId, wrappedKey: oldWrappedKey })
    }
  });
  for (const scope of [
    { workspaceId: workspaceB, purpose: 'contact', keyId: version1 },
    { workspaceId: workspaceA, purpose: 'message', keyId: version1 },
    { workspaceId: workspaceA, purpose: 'contact', keyId: version2 }
  ]) {
    await assert.rejects(tamperedKeyProvider.getKey(scope), unavailable);
  }
  console.log('OpenBao: o envelope recusa troca de empresa, finalidade ou versão.');

  const { rows: [originalEnvelope] } = await withWorkspaceTransaction(pool, workspaceA, tx => tx.query(`
    SELECT envelope_version AS version, key_id AS "keyId", nonce, tag, ciphertext
      FROM crm.contacts WHERE id = $1
  `, [sharedId.contactId]));
  const savedCopy = JSON.stringify({ catalog: [[`${workspaceA}/contact/${version1}`, oldVersion]], envelope: originalEnvelope });
  assert.equal(savedCopy.includes(decryptToken), false);
  assert.equal(savedCopy.includes(oldPair.contact.name), false);
  const copied = JSON.parse(savedCopy);
  const copiedCatalog = catalogFor(new Map(copied.catalog), () => version2);
  const copiedEnvelope = {
    ...copied.envelope,
    nonce: Buffer.from(copied.envelope.nonce.data),
    tag: Buffer.from(copied.envelope.tag.data),
    ciphertext: Buffer.from(copied.envelope.ciphertext.data)
  };
  const contactScope = { workspaceId: workspaceA, purpose: 'contact', recordId: sharedId.contactId };
  const missingCredential = createTransitKeyProvider({ ...options, catalog: copiedCatalog, getToken: () => undefined });
  await assert.rejects(createRecordEncryption(missingCredential).open(contactScope, copiedEnvelope), unavailable);
  const deniedProvider = createTransitKeyProvider({ ...options, catalog: copiedCatalog, getToken: () => 'no-fixture-permission' });
  await assert.rejects(createRecordEncryption(deniedProvider).open(contactScope, copiedEnvelope), unavailable);
  const restoreProvider = createTransitKeyProvider({ ...options, catalog: copiedCatalog });
  const { id: contactId, ...copiedContact } = oldPair.contact;
  assert.equal(contactId, contactScope.recordId);
  assert.deepEqual(await createRecordEncryption(restoreProvider).open(contactScope, copiedEnvelope), copiedContact);
  console.log('OpenBao: o catálogo copiado e os registros cifrados exigem credencial independente.');

  await verifyTransportBounds(options, { cert: ca, key });
  console.log('OpenBao: cadeia e nome TLS, limite do corpo, chave de tamanho inválido, prazo e recusa de redirecionamento verificados.');

  await stop();
  assert.deepEqual(await archive.verify(legacyWorkspace), { records: legacy.records, manifest: legacy.manifest });
  localSecret.fill(0);
  await assert.rejects(archive.verify(workspaceA), unavailable);
  await assert.rejects(importArchive(workspaceB, rotatedSnapshot), unavailable);
  await assert.rejects(importArchive(emptyWorkspace, emptySnapshot), unavailable);
  assert.deepEqual(await archive.verify(emptyWorkspace), { records: 0, manifest: null });
  const unchanged = await withWorkspaceTransaction(pool, workspaceB, tx =>
    tx.query('SELECT count(*) AS total FROM crm.campaign_archives'));
  assert.equal(unchanged.rows[0].total, '1');
  const unavailablePair = contactPair('indisponível', '63');
  await assert.rejects(repository.getContactWithMessage(workspaceA, sharedId), unavailable);
  await assert.rejects(repository.createContactWithMessage(workspaceA, unavailablePair), unavailable);
  await assert.rejects(findEmail(workspaceA, oldPair.contact.email), unavailable);
  const counts = await withWorkspaceTransaction(pool, workspaceA, tx => tx.query(`
    SELECT (SELECT count(*) FROM crm.contacts) AS contacts, (SELECT count(*) FROM crm.messages) AS messages
  `));
  assert.deepEqual(counts.rows, [{ contacts: '2', messages: '2' }]);
  console.log('OpenBao: indisponibilidade recusa leitura e escrita com transação revertida.');
}

const directory = mkdtempSync(join(tmpdir(), 'crm-openbao-'));
let stop = async () => {};
try {
  const keyPath = join(directory, 'tls.key');
  const certificatePath = join(directory, 'tls.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '1',
    '-subj', '/CN=crm-openbao-fixture', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', keyPath, '-out', certificatePath
  ], { stdio: 'ignore' });
  const configPath = join(directory, 'fixture.hcl');
  writeFileSync(configPath, `disable_mlock = true
api_addr = "${origin}"
storage "inmem" {}
listener "tcp" {
  address = "127.0.0.1:8200"
  tls_cert_file = "${certificatePath}"
  tls_key_file = "${keyPath}"
}
`, { mode: 0o600 });
  const child = spawn('bao', ['server', `-config=${configPath}`], { stdio: 'ignore' });
  const closed = new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
  };
  const ca = readFileSync(certificatePath);
  const call = api(ca);
  await Promise.race([started(call), closed.then(() => { throw new Error('O serviço de teste encerrou antes da inicialização.'); })]);
  await verify(call, ca, readFileSync(keyPath), stop, certificatePath, join(directory, 'decrypt-token'));
} finally {
  await stop();
  archiveKeys?.close();
  await Promise.all([pool.end(), catalogPool.end(), custodyPool.end()]);
  rmSync(directory, { recursive: true });
}
