import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPrivateBootstrapDelivery } from '../../src/auth/bootstrap.js';

test('rotates the private bootstrap file and removes it after consumption', t => {
  const directory = mkdtempSync(join(tmpdir(), 'crm-private-bootstrap-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const delivery = createPrivateBootstrapDelivery(directory);
  const first = 'https://crm.example.test/login#setup=fixture-one';
  const second = 'https://crm.example.test/login#setup=fixture-two';
  delivery.clear();
  delivery.write(first);
  assert.equal(readFileSync(delivery.filename, 'utf8'), first + '\n');
  if (process.platform !== 'win32') assert.equal(statSync(delivery.filename).mode & 0o777, 0o600);
  delivery.write(second);
  assert.equal(readFileSync(delivery.filename, 'utf8'), second + '\n');
  delivery.clear();
  assert.equal(existsSync(delivery.filename), false);
});

test('rejects unsafe filesystem setup for hosted bootstrap delivery', t => {
  const directory = mkdtempSync(join(tmpdir(), 'crm-bootstrap-permissions-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const privateDirectory = join(directory, 'setup-private');
  const delivery = createPrivateBootstrapDelivery(directory);
  const link = 'https://crm.example.test/login#setup=fixture';
  writeFileSync(privateDirectory, 'Keep unrelated file');
  assert.throws(() => delivery.write(link));
  assert.equal(readFileSync(privateDirectory, 'utf8'), 'Keep unrelated file');
  if (process.platform !== 'win32') {
    rmSync(privateDirectory);
    mkdirSync(privateDirectory, { mode: 0o755 });
    assert.throws(() => delivery.write(link), /acesso restrito/);
  }
  assert.equal(existsSync(delivery.filename), false);
});
