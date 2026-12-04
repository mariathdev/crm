import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwnerTotp } from '../../src/db/auth/owner-totp.js';

test('usa os valores do RFC 6238 e avança o passo somente uma vez', async () => {
  // RFC 6238, apêndice B, SHA-1 reduzido a seis dígitos.
  const factor = createOwnerTotp({ secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' }, () => 59_000);
  let last = -1;
  const tx = { async query(statement, parameters) {
    if (statement.startsWith('SELECT')) {
      assert.deepEqual(parameters, ['owner']);
      return {};
    }
    const [fingerprint, step] = parameters;
    assert.equal(fingerprint, factor.credentialHash);
    if (step <= last) return { rowCount: 0 };
    last = step;
    return { rowCount: 1 };
  } };
  assert.equal(await factor.verify(tx, 'member', '287082'), null);
  assert.equal(await factor.verify(tx, 'owner', '000000'), null);
  assert.equal(await factor.verify(tx, 'owner', '28708'), null);
  assert.deepEqual(await factor.verify(tx, 'owner', '287082'),
    { credentialHash: factor.credentialHash, factor: 'totp', verifiedAt: 59_000 });
  assert.equal(last, 1);
  assert.equal(await factor.verify(tx, 'owner', '287082'), null);
  assert.equal(await factor.verify(tx, 'owner', '755224'), null);
});

test('rejeita arquivo com segredo fora do formato', () => {
  assert.throws(() => createOwnerTotp({ secret: 'incorreto' }), /segredo privado/);
});
