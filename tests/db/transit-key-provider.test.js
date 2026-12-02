import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { createOAuthInstallationTransitKeyProvider, createTransitKeyProvider, oauthInstallationTransitKeyContext,
  transitKeyContext } from '../../src/db/core/transit-key-provider.js';

const scope = { workspaceId: 'default', purpose: 'contact' };
const keyId = 'fixture-v1';
const unavailable = { code: 'RECORD_KEY_UNAVAILABLE', message: 'Chave de cifra indisponível para este registro.' };

function providerOptions() {
  return {
    origin: 'https://127.0.0.1:1',
    keyName: 'fixture-crm',
    catalog: {
      async readActive() { return { id: keyId, wrappedKey: 'vault:v1:bm90LXJlYWw=' }; },
      async readVersion() { return { id: keyId, wrappedKey: 'vault:v1:bm90LXJlYWw=' }; }
    },
    getToken() { throw new Error('Uma credencial sensível que não pode aparecer no erro público.'); }
  };
}

test('Transit aceita somente um destino HTTPS canônico e segmentos de configuração explícitos', () => {
  for (const origin of [
    'http://127.0.0.1', 'https://host:443', 'https://host/elsewhere/..', 'https://host?token=x',
    'https://host/#fragment', 'https://token@host', ' https://host', 'https://host\\', new URL('https://host')
  ]) {
    assert.throws(() => createTransitKeyProvider({ ...providerOptions(), origin }), TypeError);
  }

  for (const invalid of [{ mount: '../transit' }, { keyName: 'tenant/name' }, { timeoutMs: Infinity }, { ca: {} }]) {
    assert.throws(() => createTransitKeyProvider({ ...providerOptions(), ...invalid }), TypeError);
  }
});

test('Transit usa codificação inequívoca e versionada para identificar o envelope', () => {
  const input = { ...scope, keyId };
  const context = transitKeyContext(input);
  assert.deepEqual(JSON.parse(Buffer.from(context, 'base64')), ['follow-leadz.crm.dek', 1, 'default', 'contact', keyId]);
  assert.notEqual(transitKeyContext({ ...input, workspaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }), context);
  assert.notEqual(transitKeyContext({ ...input, purpose: 'message' }), context);
  assert.notEqual(transitKeyContext({ ...input, keyId: 'fixture-v2' }), context);
});

test('Transit da instalação OAuth recusa propósitos e empresas fora do escopo antes do catálogo', async () => {
  const central = { workspaceId: 'platform', purpose: 'oauth-registration' };
  let reads = 0;
  const readActive = () => { reads += 1; };
  const options = { ...providerOptions(), catalog: { ...providerOptions().catalog, readActive } };
  assert.deepEqual(JSON.parse(Buffer.from(oauthInstallationTransitKeyContext({ ...central, keyId }), 'base64')),
    ['follow-leadz.crm.dek', 1, 'platform', 'oauth-registration', keyId]);
  assert.throws(() => transitKeyContext({ ...central, keyId }), unavailable);
  await assert.rejects(createTransitKeyProvider(options).getActiveKey(central), unavailable);
  const registration = createOAuthInstallationTransitKeyProvider(options);
  await assert.rejects(registration.getActiveKey({ ...central, workspaceId: 'default' }), unavailable);
  await assert.rejects(registration.getActiveKey({ ...central, purpose: 'contact' }), unavailable);
  assert.equal(reads, 0);
});

test('Transit recusa catálogo ausente, envelopes inválidos ou versões divergentes antes de consultar a credencial', async () => {
  let tokenReads = 0;
  for (const record of [undefined, { id: keyId, wrappedKey: 'cleartext' }, { id: keyId, wrappedKey: `vault:v1:${'a'.repeat(512)}` }]) {
    const provider = createTransitKeyProvider({
      ...providerOptions(),
      catalog: { readActive: async () => record, readVersion: async () => record },
      getToken: () => { tokenReads += 1; }
    });
    await assert.rejects(provider.getActiveKey(scope), unavailable);
  }

  const provider = createTransitKeyProvider({ ...providerOptions(), getToken: () => { tokenReads += 1; } });
  await assert.rejects(provider.getKey({ ...scope, keyId: 'fixture-v2' }), unavailable);
  await assert.rejects(provider.getKey(scope), unavailable);
  await assert.rejects(provider.getActiveKey({ ...scope, workspaceId: 'difícil de isolar' }), unavailable);
  await assert.rejects(provider.getActiveKey({ ...scope, purpose: 'message/other' }), unavailable);
  assert.equal(tokenReads, 0);
});

test('Transit aplica um prazo ao catálogo e impede que uma resposta tardia dispare a requisição', async () => {
  const options = providerOptions();
  let observedSignal;
  let tokenReads = 0;
  let finishRead;
  const provider = createTransitKeyProvider({
    ...options,
    timeoutMs: 20,
    catalog: {
      ...options.catalog,
      readActive(_scope, { signal }) {
        observedSignal = signal;
        return new Promise(resolve => { finishRead = resolve; });
      }
    },
    getToken: () => { tokenReads += 1; }
  });

  await assert.rejects(provider.getActiveKey(scope), unavailable);
  assert.equal(observedSignal.aborted, true);
  finishRead(await options.catalog.readActive());
  await sleep(0);
  assert.equal(tokenReads, 0);
});

test('Transit cancela a consulta pendente e recusa novas operações ao fechar', async () => {
  const options = providerOptions();
  const deferred = Promise.withResolvers();
  let observedSignal;
  let tokenReads = 0;
  const provider = createTransitKeyProvider({
    ...options,
    catalog: { ...options.catalog, readActive(_scope, { signal }) {
      observedSignal = signal;
      return deferred.promise;
    } },
    getToken: () => { tokenReads += 1; }
  });

  const pending = provider.getActiveKey(scope);
  provider.close();
  await assert.rejects(pending, unavailable);
  assert.equal(observedSignal.aborted, true);
  deferred.resolve(await options.catalog.readActive());
  await assert.rejects(provider.getActiveKey(scope), unavailable);
  await assert.rejects(provider.getKey({ ...scope, keyId }), unavailable);
  assert.equal(tokenReads, 0);
});

test('Transit devolve erro íntegro sem preservar informação do fornecedor ou da credencial', async () => {
  const options = providerOptions();
  await assert.rejects(createTransitKeyProvider(options).getActiveKey(scope), error => {
    assert.equal(error.code, unavailable.code);
    assert.equal(error.message, unavailable.message);
    assert.equal(error.cause, undefined);
    return true;
  });
  const provider = createTransitKeyProvider({ ...options, getToken: () => 'unsafe\r\nX-Injected: x' });
  await assert.rejects(provider.getKey({ ...scope, keyId }), unavailable);
});
