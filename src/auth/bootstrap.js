import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function createPrivateBootstrapDelivery(dataDirectory, { folder = 'setup-private', name = 'first-access.txt' } = {}) {
  const directory = resolve(dataDirectory, folder);
  const filename = resolve(directory, name);

  function prepareDirectory() {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(directory);
    if (!info.isDirectory() || (
      process.platform !== 'win32' && (info.uid !== process.geteuid() || (info.mode & 0o077) !== 0)
    )) {
      throw new Error('A pasta de primeiro acesso precisa pertencer à conta do CRM e ter acesso restrito.');
    }
  }

  return {
    filename,
    write(url) {
      prepareDirectory();
      const temporary = resolve(directory, `.${randomUUID()}.tmp`);
      try {
        writeFileSync(temporary, url + '\n', { flag: 'wx', mode: 0o600 });
        renameSync(temporary, filename);
      } finally {
        rmSync(temporary, { force: true });
      }
    },
    clear() {
      try {
        const info = lstatSync(directory);
        if (!info.isDirectory()) throw new Error('A pasta de primeiro acesso precisa ser um diretório.');
        rmSync(filename, { force: true });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  };
}
