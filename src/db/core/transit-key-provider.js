import { Agent, request } from 'node:https';
import { isPostgresWorkspaceId } from './postgres.js';

const segmentPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const wrappedKeyPattern = /^vault:v[1-9][0-9]{0,8}:[A-Za-z0-9+/]+={0,2}$/;
const tokenPattern = /^[A-Za-z0-9._-]{1,4096}$/;
const maxResponseBytes = 8 * 1024;

export function isTransitWrappedKey(value) {
  return typeof value === 'string' && value.length <= 512 && wrappedKeyPattern.test(value);
}

function unavailable() {
  return Object.assign(new Error('Chave de cifra indisponível para este registro.'), {
    code: 'RECORD_KEY_UNAVAILABLE'
  });
}

function checkedId(value) {
  if (typeof value !== 'string' || !keyIdPattern.test(value)) throw unavailable();
  return value;
}

function checkedScope(workspaceId, purpose) {
  if (!isPostgresWorkspaceId(workspaceId) || typeof purpose !== 'string' || !segmentPattern.test(purpose)) {
    throw unavailable();
  }
  return { workspaceId, purpose };
}

/** Contexto fixo para emissão e abertura dos envelopes de chaves no Transit. */
export function transitKeyContext({ workspaceId, purpose, keyId }) {
  checkedScope(workspaceId, purpose);
  return encodeKeyContext(workspaceId, purpose, keyId);
}

function installationOAuthScope(workspaceId, purpose) {
  if (workspaceId !== 'platform' || purpose !== 'oauth-registration') throw unavailable();
  return { workspaceId, purpose };
}

export function oauthInstallationTransitKeyContext({ workspaceId, purpose, keyId }) {
  installationOAuthScope(workspaceId, purpose);
  return encodeKeyContext(workspaceId, purpose, keyId);
}

function encodeKeyContext(workspaceId, purpose, keyId) {
  checkedId(keyId);
  return Buffer.from(JSON.stringify(['follow-leadz.crm.dek', 1, workspaceId, purpose, keyId]), 'utf8').toString('base64');
}

function decryptUrl(origin, mount, keyName) {
  const url = typeof origin === 'string' && URL.parse(origin);
  if (!url || url.protocol !== 'https:' || (origin !== url.origin && origin !== `${url.origin}/`)
    || typeof mount !== 'string' || !segmentPattern.test(mount)
    || typeof keyName !== 'string' || !segmentPattern.test(keyName)) {
    throw new TypeError('Configure a origem HTTPS, o caminho Transit e o nome da chave de serviço.');
  }
  return new URL(`/v1/${mount}/decrypt/${keyName}`, url);
}

async function readDataKey(response) {
  const contentType = response.headers['content-type'] ?? '';
  if (response.statusCode !== 200 || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    response.destroy();
    throw unavailable();
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxResponseBytes) throw unavailable();
    chunks.push(chunk);
  }

  const plaintext = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))?.data?.plaintext;
  if (typeof plaintext !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(plaintext)) throw unavailable();
  const key = Buffer.from(plaintext, 'base64');
  if (key.length !== 32 || key.toString('base64') !== plaintext) throw unavailable();
  return key;
}

function openWrappedKey(url, { agent, ca, token, context, wrappedKey, signal }) {
  const body = JSON.stringify({ ciphertext: wrappedKey, context, associated_data: context });
  return new Promise((resolve, reject) => {
    const pending = request(url, {
      method: 'POST',
      agent,
      ca,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      signal,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-vault-token': token
      }
    }, response => readDataKey(response).then(resolve, reject));
    pending.once('error', reject);
    pending.end(body);
  });
}

/** O catálogo retorna { id, wrappedKey } e tem seu próprio orçamento de conexão. */
export function createTransitKeyProvider(options) {
  return createBoundTransitProvider(options, checkedScope, transitKeyContext);
}

/** Prover um serviço Transit próprio, com a credencial da custódia da instalação. */
export function createOAuthInstallationTransitKeyProvider(options) {
  return createBoundTransitProvider(options, installationOAuthScope, oauthInstallationTransitKeyContext);
}

function createBoundTransitProvider({ origin, mount = 'transit', keyName, ca, catalog, getToken, timeoutMs = 2500 } = {},
  validateScope, buildContext) {
  const url = decryptUrl(origin, mount, keyName);
  if (typeof catalog?.readActive !== 'function' || typeof catalog?.readVersion !== 'function'
    || typeof getToken !== 'function' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000
    || (ca !== undefined && typeof ca !== 'string' && !Buffer.isBuffer(ca))) {
    throw new TypeError('Configure catálogo, credencial e limite de tempo do provedor de chaves.');
  }
  const trustedCa = Buffer.isBuffer(ca) ? Buffer.from(ca) : ca;
  const agent = new Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 4 });
  let closed = false;
  const pending = new Set();

  function readKey({ workspaceId, purpose }, requestedId) {
    if (closed) throw unavailable();
    const controller = new AbortController();
    pending.add(controller);
    const { signal } = controller;
    let timer;
    const deadline = new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(unavailable()), { once: true });
      timer = setTimeout(() => controller.abort(), timeoutMs);
    });

    const operation = async () => {
      const scope = validateScope(workspaceId, purpose);
      const record = requestedId === undefined
        ? await catalog.readActive(scope, { signal })
        : await catalog.readVersion({ ...scope, keyId: requestedId }, { signal });
      signal.throwIfAborted();
      const id = checkedId(record?.id);
      const wrappedKey = record.wrappedKey;
      if ((requestedId !== undefined && requestedId !== id)
        || !isTransitWrappedKey(wrappedKey)) {
        throw unavailable();
      }

      const token = await getToken({ signal });
      signal.throwIfAborted();
      if (typeof token !== 'string' || !tokenPattern.test(token)) throw unavailable();
      const context = buildContext({ workspaceId, purpose, keyId: id });
      const key = await openWrappedKey(url, { agent, ca: trustedCa, token, context, wrappedKey, signal });
      if (signal.aborted) {
        key.fill(0);
        throw unavailable();
      }
      return { id, key };
    };

    return Promise.race([operation(), deadline]).catch(() => { throw unavailable(); }).finally(() => {
      clearTimeout(timer);
      pending.delete(controller);
    });
  }

  return {
    async getActiveKey(scope) {
      if (!scope) throw unavailable();
      return readKey(scope);
    },
    async getKey(scope) {
      const keyId = checkedId(scope?.keyId);
      return (await readKey(scope, keyId)).key;
    },
    close() {
      closed = true;
      for (const controller of pending) controller.abort();
      agent.destroy();
    }
  };
}
