import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { selectRuntimeDatabase } from '../../src/db/core/deployment-profile.js';

test('o perfil padrão usa PostgreSQL, e a caracterização exige opção explícita', () => {
  assert.equal(selectRuntimeDatabase({ legacy: '0' }), '1');
  assert.equal(selectRuntimeDatabase({ legacy: '0', setting: '1' }), '1');
  assert.equal(selectRuntimeDatabase({ legacy: '1' }), '0');
  assert.equal(selectRuntimeDatabase({ legacy: '1', setting: '0' }), '0');
  assert.throws(() => selectRuntimeDatabase({ legacy: '0', setting: '0' }), /exige um escritor PostgreSQL/);
  assert.throws(() => selectRuntimeDatabase({ legacy: 'sim' }), /parâmetros de armazenamento/);
  for (const flag of ['setting', 'requirePostgres', 'requireTls', 'vpsValidation']) {
    assert.throws(() => selectRuntimeDatabase({ legacy: '1', [flag]: '1' }), /incompatível/);
    assert.throws(() => selectRuntimeDatabase({ legacy: '1', [flag]: 'true' }), /parâmetros de armazenamento/);
  }
});

test('entrada direta e recuperação recusam iniciar sem configuração PostgreSQL', () => {
  const directory = mkdtempSync(join(tmpdir(), 'crm-postgres-required-'));
  const env = { PATH: process.env.PATH, DATA_DIR: directory, WHATSAPP_ENABLED: '0', CRM_OWNER_EMAIL: 'crm-profile@example.test' };
  try {
    for (const argv of [['src/server.js'], ['src/auth/reset.mjs', '--confirm']]) {
      const result = spawnSync(process.execPath, argv, { env, timeout: 10000, encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.match(result.stderr, process.platform === 'linux' ? /Provisione o arquivo privado do escritor/ : /exige Linux/);
      assert.deepEqual(readdirSync(directory).filter(name => /sqlite|setup-private/i.test(name)), []);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
