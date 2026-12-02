import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

/** All server modes and the rollback command acquire the same local process lock before opening CRM data. */
export function acquireRuntimeWriterLock(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === 'linux') return acquireLinuxLock(directory);
  const filename = join(directory, '.crm-runtime-writer.sqlite');
  try { closeSync(openSync(filename, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const entry = lstatSync(filename);
  if (!entry.isFile() || entry.nlink !== 1) throw new Error('O arquivo de trava do CRM é inválido.');
  const lock = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(filename);
  try { lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
  catch {
    lock.close();
    throw new Error('Já existe um processo usando este diretório do CRM.');
  }
  return () => lock.close();
}

function acquireLinuxLock(directory) {
  const volume = lstatSync(directory);
  if (!volume.isDirectory() || volume.uid !== process.geteuid() || (volume.mode & 0o022) !== 0) {
    throw new Error('O diretório de dados do CRM precisa pertencer à conta do processo e ter escrita restrita.');
  }
  const filename = join(directory, '.crm-runtime-writer.lock');
  const fd = openSync(filename, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1 || file.uid !== process.geteuid() || (file.mode & 0o077) !== 0) {
      throw new Error('O arquivo de trava do CRM precisa pertencer à conta do processo e ter acesso restrito.');
    }
    // flock applies to the open file description shared by the inherited descriptor and the parent.
    // Closing the parent's descriptor releases the lock, including when the process dies.
    const result = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'],
      { stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000 });
    if (result.status === 75) throw new Error('Já existe um processo usando este diretório do CRM.');
    if (result.status !== 0) throw new Error('Não foi possível adquirir a trava Linux do CRM com flock.', { cause: result.error });
    const current = lstatSync(filename);
    if (current.dev !== file.dev || current.ino !== file.ino || current.nlink !== 1) throw new Error('O arquivo de trava do CRM mudou.');
    let released = false;
    return () => {
      if (released) return;
      released = true;
      closeSync(fd);
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
