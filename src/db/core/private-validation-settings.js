import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const invalid = () => new Error('O arquivo de validação deve ser privado.');

export async function readPrivateValidationSettings(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw invalid();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || stat.mode & 0o077
      || stat.size < 1 || stat.size > 2048) throw invalid();
    const bytes = Buffer.alloc(stat.size + 1);
    try {
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size) throw invalid();
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
    } finally { bytes.fill(0); }
  } finally { await handle.close(); }
}
