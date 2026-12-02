import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, lstatSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { acquireRuntimeWriterLock } from '../../src/db/core/runtime-writer-lock.js';
import { temporaryDirectory } from '../fixtures/private-storage-fixture.js';

test('recusa outro processo no mesmo diretório e libera a trava após morte do escritor', { timeout: 10000 }, async t => {
  const { directory } = temporaryDirectory(t, 'follow-crm-runtime-lock-');
  const module = new URL('../../src/db/core/runtime-writer-lock.js', import.meta.url).href;
  const script = `import { acquireRuntimeWriterLock } from ${JSON.stringify(module)};
    const release = acquireRuntimeWriterLock(process.argv[1]);
    process.once('exit', release);
    process.stdout.write('locked\\n');
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', script, directory], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  try {
    const [line] = await Promise.race([once(child.stdout, 'data'), exited.then(() => assert.fail('O escritor encerrou antes de obter a trava.'))]);
    assert.equal(line.toString().trim(), 'locked');
    assert.throws(() => acquireRuntimeWriterLock(directory), /Já existe um processo/);
    if (process.platform === 'linux') {
      const entry = lstatSync(join(directory, '.crm-runtime-writer.lock'));
      assert.equal(entry.size, 0);
      assert.equal(entry.mode & 0o777, 0o600);
      assert.equal(existsSync(join(directory, '.crm-runtime-writer.sqlite')), false);
    }
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  const release = acquireRuntimeWriterLock(directory);
  release();
  if (process.platform === 'linux') {
    const following = acquireRuntimeWriterLock(directory);
    try {
      release();
      assert.throws(() => acquireRuntimeWriterLock(directory), /Já existe um processo/);
    } finally { following(); }
  }
});

test('a trava Linux exige um diretório com escrita restrita', { skip: process.platform !== 'linux' }, t => {
  const { directory } = temporaryDirectory(t, 'follow-crm-shared-lock-');
  chmodSync(directory, 0o770);
  assert.throws(() => acquireRuntimeWriterLock(directory), /escrita restrita/);
});

test('a trava Linux recusa um arquivo substituído por link simbólico', { skip: process.platform !== 'linux' }, t => {
  const { directory } = temporaryDirectory(t, 'follow-crm-unsafe-lock-');
  const unrelated = join(directory, 'unrelated');
  symlinkSync(unrelated, join(directory, '.crm-runtime-writer.lock'));
  assert.throws(() => acquireRuntimeWriterLock(directory), { code: 'ELOOP' });
  assert.equal(existsSync(unrelated), false);
});
