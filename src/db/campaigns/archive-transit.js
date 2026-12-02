import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createPostgresTransitKeyCatalog } from '../core/transit-key-catalog.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';
import { createTransitKeyProvider } from '../core/transit-key-provider.js';
import { readPrivateTlsAuthority } from '../core/transport.js';

const purposes = new Set(['campaign-archive', 'campaign-archive-manifest', 'campaign-archive-audience']);
const requiredFields = ['caFile', 'keyName', 'mount', 'origin', 'tokenFile'];
const configurationError = () => new Error('Confira os arquivos privados e a configuração Transit do arquivo de campanhas.');
const unavailable = () => Object.assign(new Error('Chave de cifra indisponível para este registro.'), { code: 'RECORD_KEY_UNAVAILABLE' });

async function readToken(path) {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const file = await handle.stat();
    if (!file.isFile() || file.nlink !== 1 || file.size < 1 || file.size > 4098
      || file.uid !== process.getuid() || (file.mode & 0o077)) throw unavailable();
    const buffer = Buffer.alloc(file.size + 1);
    try {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== file.size) throw unavailable();
      const token = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)).replace(/\r?\n$/, '');
      if (!/^[A-Za-z0-9._-]{1,4096}$/.test(token)) throw unavailable();
      return token;
    } finally { buffer.fill(0); }
  } catch { throw unavailable(); }
  finally { await handle?.close(); }
}

export async function createCampaignArchiveTransit(configuration, { pool, localProvider, localKeyId }) {
  if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)
    || Object.keys(configuration).sort().join() !== requiredFields.join()
    || requiredFields.some(field => typeof configuration[field] !== 'string')
    || !isAbsolute(configuration.caFile) || !isAbsolute(configuration.tokenFile)) throw configurationError();

  const { origin, mount, keyName, caFile, tokenFile } = configuration;
  let transit;
  try {
    const ca = (await readPrivateTlsAuthority(caFile)).join('\n');
    await readToken(tokenFile);
    transit = createTransitKeyProvider({ origin, mount, keyName, ca, catalog: createPostgresTransitKeyCatalog({ pool }),
      getToken: () => readToken(tokenFile) });
  } catch { throw configurationError(); }

  let closed = false;
  function authorize(scope) {
    if (closed || !purposes.has(scope?.purpose) || !isPostgresWorkspaceId(scope.workspaceId)) throw unavailable();
  }
  return {
    async getActiveKey(scope) {
      authorize(scope);
      const active = await transit.getActiveKey(scope);
      if (closed || active.id === localKeyId) {
        active.key.fill(0);
        throw unavailable();
      }
      return active;
    },
    async getKey(scope) {
      authorize(scope);
      const key = await (scope.keyId === localKeyId ? localProvider.getKey(scope) : transit.getKey(scope));
      if (closed) {
        key?.fill(0);
        throw unavailable();
      }
      return key;
    },
    close() {
      closed = true;
      transit.close();
    }
  };
}
