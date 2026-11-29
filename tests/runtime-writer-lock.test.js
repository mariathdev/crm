import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { acquireRuntimeWriterLock } from '../storage/runtime-writer-lock.js';
import { temporaryDirectory } from './private-storage-fixture.js';

test('recusa outro processo no mesmo diretório e libera a trava após morte do escritor', { timeout: 10000 }, async t => {
  const { directory } = temporaryDirectory(t, 'follow-crm-runtime-lock-');
  const module = new URL('../storage/runtime-writer-lock.js', import.meta.url).href;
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
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
  const release = acquireRuntimeWriterLock(directory);
  release();
});
