import assert from 'node:assert/strict';
import test from 'node:test';
import { createPublicOriginPolicy } from '../../src/http/origin.js';

const configuredOrigin = 'https://crm.example.test:8443';
const publicHost = new URL(configuredOrigin).host;
const options = { port: 4183, bindAddress: '127.0.0.1' };
const reject = { status: 403 };

function request({ host, origin, scheme, address = '127.0.0.1' } = {}) {
  const headersDistinct = {};
  for (const [header, value] of Object.entries({ host, origin, 'x-forwarded-proto': scheme })) {
    if (value !== undefined) headersDistinct[header] = Array.isArray(value) ? value : [value];
  }
  return { headersDistinct, socket: { remoteAddress: address } };
}

test('normaliza a origem HTTPS explícita com ou sem porta pública', () => {
  assert.equal(createPublicOriginPolicy({ ...options, configuredOrigin }).origin, configuredOrigin);
  const policy = createPublicOriginPolicy({ ...options, configuredOrigin: 'https://CRM.EXAMPLE.TEST:443' });
  assert.equal(policy.origin, 'https://crm.example.test');
  assert.equal(policy.validate(request({ host: 'crm.example.test', scheme: 'https' })), true);
});

test('recusa configurações que não indicam uma origem HTTPS utilizável', () => {
  for (const value of ['', 'crm.example.test', 'http://crm.example.test', 'https://',
    'https://login@crm.example.test', 'https://crm.example.test/', 'https://crm.example.test/login',
    'https://crm.example.test?', 'https://crm.example.test#', 'https://crm.example.test:0',
    'https://crm.example.test:65536', 'https://crm.example.test\n', ' https://crm.example.test']) {
    assert.throws(() => createPublicOriginPolicy({ ...options, configuredOrigin: value }), /CRM_PUBLIC_ORIGIN/);
  }
  assert.throws(() => createPublicOriginPolicy({ ...options, configuredOrigin, bindAddress: '0.0.0.0' }),
    /CRM_BIND_ADDRESS=127.0.0.1/);
});

test('preserva o acesso HTTP pelo loopback na instalação nativa e na prévia Docker', () => {
  for (const bindAddress of ['127.0.0.1', '0.0.0.0']) {
    const policy = createPublicOriginPolicy({ ...options, bindAddress });
    assert.equal(policy.origin, undefined);
    for (const host of ['127.0.0.1:4183', 'localhost:4183']) {
      assert.equal(policy.validate(request({ host, origin: `http://${host}` })), false);
      assert.throws(() => policy.validate(request({ host, origin: configuredOrigin })), reject);
    }
    assert.throws(() => policy.validate(request({ host: publicHost, scheme: 'https' })), reject);
  }
});

test('confia no HTTPS do host configurado quando o endereço do proxy é o loopback IPv4', () => {
  const policy = createPublicOriginPolicy({ ...options, configuredOrigin });
  for (const address of ['127.0.0.1', '::ffff:127.0.0.1']) {
    assert.equal(policy.validate(request({ host: publicHost, scheme: 'https', address })), true);
    assert.equal(policy.validate(request({ host: publicHost, origin: configuredOrigin, scheme: 'https', address })), true);
  }
  assert.throws(() => policy.validate(request({ host: publicHost, scheme: 'https', address: '192.0.2.1' })), reject);
  for (const scheme of [undefined, 'http', ['https', 'https']]) {
    assert.throws(() => policy.validate(request({ host: publicHost, scheme })), reject);
  }
});

test('a origem da requisição corresponde ao host com a porta e o protocolo autorizados', () => {
  const policy = createPublicOriginPolicy({ ...options, configuredOrigin });
  const forwarded = { scheme: 'https', origin: configuredOrigin };
  for (const host of [undefined, 'crm.example.test', 'tenant.example.test:8443', [publicHost, publicHost]]) {
    assert.throws(() => policy.validate(request({ ...forwarded, host })), reject);
  }
  for (const origin of ['', 'null', 'https://tenant.example.test', 'http://crm.example.test:8443',
    [configuredOrigin, configuredOrigin]]) {
    assert.throws(() => policy.validate(request({ ...forwarded, host: publicHost, origin })), reject);
  }
  assert.equal(policy.validate(request({ host: 'localhost:4183', origin: 'http://localhost:4183' })), false);
  assert.throws(() => policy.validate(request({ ...forwarded, host: 'localhost:4183' })), reject);
});

test('a captura pode receber formulários externos por um host autorizado', () => {
  const policy = createPublicOriginPolicy({ ...options, configuredOrigin });
  const capture = { host: publicHost, origin: 'https://formulario.example.test', scheme: 'https' };
  assert.equal(policy.validate(request(capture), { allowCrossOrigin: true }), true);
  assert.throws(() => policy.validate(request(capture)), reject);
  assert.throws(() => policy.validate(request({ ...capture, host: 'formulario.example.test' }),
    { allowCrossOrigin: true }), reject);
});
