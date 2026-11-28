import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function temporaryDirectory(t, prefix, { privateStorage = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const resources = new DisposableStack();
  resources.defer(() => rmSync(directory, { recursive: true, force: true }));
  t.after(() => resources.dispose());
  if (privateStorage && process.platform === 'win32') {
    windowsAcl({ directory });
  }
  return { directory, resources };
}

export function assertPrivateStorageFiles(directory, ...names) {
  const files = names.map(name => join(directory, name));
  for (const file of files) {
    closeSync(openSync(file, 'r'));
    if (process.platform !== 'win32') {
      const { mode, uid } = statSync(file);
      assert.equal(uid, process.geteuid(), file);
      assert.equal(mode & 0o777, 0o600, file);
    }
  }
  if (process.platform === 'win32') {
    windowsAcl({ files });
  }
}

function windowsAcl(fixture) {
  const script = readFileSync(new URL('./private-storage-acl.ps1', import.meta.url));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))'], {
    env: { ...process.env, CRM_TEST_PRIVATE_STORAGE: JSON.stringify(fixture) },
    input: script,
    windowsHide: true,
    timeout: 30000
  });
}
