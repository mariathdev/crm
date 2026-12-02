import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const version = 1;
const algorithm = 'aes-256-gcm';
const nonceLength = 12;
const tagLength = 16;
const keyIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Match the envelope fingerprint used by the offline archive audit. */
export function archiveEnvelopeProof({ version, keyId, nonce, tag, ciphertext }) {
  return [version, keyId, createHash('sha256').update(nonce).update(tag).update(ciphertext).digest('hex')];
}

function validKeyId(id) {
  return typeof id === 'string' && keyIdPattern.test(id);
}

function keyUnavailable() {
  return Object.assign(new Error('Chave de cifra indisponível para este registro.'), {
    code: 'RECORD_KEY_UNAVAILABLE'
  });
}

function invalidEnvelope() {
  return Object.assign(new Error('O conteúdo cifrado do registro é inválido.'), {
    code: 'RECORD_ENVELOPE_INVALID'
  });
}

function authenticatedData(context, formatVersion, keyId, binary) {
  const { workspaceId, purpose, recordId, contactId = null, direction = null, createdAt = null } = context;
  const fields = binary
    ? ['follow-leadz.crm.bytes', formatVersion, keyId, workspaceId, purpose, recordId, context.messageId, context.objectVersion]
    : ['follow-leadz.crm', formatVersion, keyId, workspaceId, purpose, recordId, contactId, direction, createdAt];
  return Buffer.from(JSON.stringify(fields));
}

export function createRecordEncryption(keyProvider, scopeIsActive = () => true) {
  if (typeof keyProvider?.getActiveKey !== 'function' || typeof keyProvider?.getKey !== 'function') {
    throw new TypeError('Informe um provedor de chaves de cifra.');
  }

  async function seal(context, value, binary) {
    const { workspaceId, purpose } = context;
    let activeKey;
    try {
      activeKey = await keyProvider.getActiveKey({ workspaceId, purpose });
    } catch {
      throw keyUnavailable();
    }
    if (!scopeIsActive() || !validKeyId(activeKey?.id) || !Buffer.isBuffer(activeKey.key) || activeKey.key.length !== 32) {
      throw keyUnavailable();
    }

    const { id: keyId, key } = activeKey;
    const nonce = randomBytes(nonceLength);
    const cipher = createCipheriv(algorithm, key, nonce, { authTagLength: tagLength });
    cipher.setAAD(authenticatedData(context, version, keyId, binary));
    const plaintext = binary ? value : Buffer.from(JSON.stringify(value));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { version, keyId, nonce, tag: cipher.getAuthTag(), ciphertext };
  }

  async function open(context, envelope, binary) {
    const { version: formatVersion, keyId, nonce, tag, ciphertext } = envelope;
    if (formatVersion !== version || !validKeyId(keyId)
      || !Buffer.isBuffer(nonce) || nonce.length !== nonceLength
      || !Buffer.isBuffer(tag) || tag.length !== tagLength
      || !Buffer.isBuffer(ciphertext) || !ciphertext.length) {
      throw invalidEnvelope();
    }

    const { workspaceId, purpose } = context;
    let key;
    try {
      key = await keyProvider.getKey({ workspaceId, purpose, keyId });
    } catch {
      throw keyUnavailable();
    }
    if (!scopeIsActive() || !Buffer.isBuffer(key) || key.length !== 32) throw keyUnavailable();

    let part, final;
    try {
      const decipher = createDecipheriv(algorithm, key, nonce, { authTagLength: tagLength });
      decipher.setAAD(authenticatedData(context, formatVersion, keyId, binary));
      decipher.setAuthTag(tag);
      part = decipher.update(ciphertext);
      final = decipher.final();
      return Buffer.concat([part, final]);
    } catch {
      throw invalidEnvelope();
    } finally {
      part?.fill(0);
      final?.fill(0);
    }
  }

  return {
    seal(context, value) {
      return seal(context, value, false);
    },
    async open(context, envelope) {
      const plaintext = await open(context, envelope, false);
      try {
        return JSON.parse(plaintext.toString('utf8'));
      } catch {
        throw invalidEnvelope();
      } finally { plaintext.fill(0); }
    },
    sealBytes(context, bytes) {
      return seal(context, bytes, true);
    },
    openBytes(context, envelope) {
      return open(context, envelope, true);
    }
  };
}

/** Cache de chaves restrito a uma leitura ou gravação de lote. Consuma os registros em sequência. */
export async function withBatchRecordEncryption(keyProvider, operation) {
  const activeKeys = new Map();
  const readableKeys = new Map();
  let activeScope = true;
  const encryption = createRecordEncryption({
    async getActiveKey(scope) {
      if (!activeScope) return undefined;
      const index = JSON.stringify([scope.workspaceId, scope.purpose]);
      if (!activeKeys.has(index)) {
        const active = await keyProvider.getActiveKey(scope);
        if (!activeScope) return undefined;
        if (!activeKeys.has(index) && Buffer.isBuffer(active?.key) && active.key.length === 32) {
          activeKeys.set(index, { id: active.id, key: Buffer.from(active.key) });
        }
      }
      return activeKeys.get(index);
    },
    async getKey(scope) {
      if (!activeScope) return undefined;
      const index = JSON.stringify([scope.workspaceId, scope.purpose, scope.keyId]);
      if (!readableKeys.has(index)) {
        const key = await keyProvider.getKey(scope);
        if (!activeScope) return undefined;
        if (!readableKeys.has(index) && Buffer.isBuffer(key) && key.length === 32) readableKeys.set(index, Buffer.from(key));
      }
      return readableKeys.get(index);
    }
  }, () => activeScope);
  try {
    return await operation(encryption);
  } finally {
    activeScope = false;
    for (const { key } of activeKeys.values()) key.fill(0);
    for (const key of readableKeys.values()) key.fill(0);
    activeKeys.clear();
    readableKeys.clear();
  }
}

/** Keep equality indexes stable across rotation, while verifying the material read by its pinned ID. */
export async function withPinnedImportKey(keyProvider, keyScope, stored, coordinate, operation) {
  let id, provided;
  try {
    const active = stored ? null : await keyProvider.getActiveKey(keyScope);
    id = stored?.id ?? active?.id;
    if (!validKeyId(id)) throw keyUnavailable();
    provided = await keyProvider.getKey({ ...keyScope, keyId: id });
    if (!Buffer.isBuffer(provided) || provided.length !== 32
      || (!stored && (!Buffer.isBuffer(active?.key) || active.key.length !== 32 || !timingSafeEqual(active.key, provided)))) {
      throw keyUnavailable();
    }
  } catch { throw keyUnavailable(); }
  const key = Buffer.from(provided);
  try {
    const digest = values => createHmac('sha256', key).update(JSON.stringify(values)).digest('hex');
    const verificationTag = digest([...coordinate, id]);
    if (stored && stored.verificationTag !== verificationTag) throw keyUnavailable();
    return await operation({ pin: { id, verificationTag }, digest });
  } finally { key.fill(0); }
}

/** Encode an envelope for SQL bulk imports and verify the key can reopen it before persisting. */
export async function sealImportRecord(encryption, context, value) {
  const envelope = await encryption.seal(context, value);
  if (!isDeepStrictEqual(await encryption.open(context, envelope), value)) throw invalidEnvelope();
  const { version, keyId, nonce, tag, ciphertext } = envelope;
  return { version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex'), ciphertext: ciphertext.toString('hex') };
}

export function openImportRecord(encryption, context, { version, keyId, nonce, tag, ciphertext }) {
  return encryption.open(context, { version, keyId, nonce: Buffer.from(nonce, 'hex'),
    tag: Buffer.from(tag, 'hex'), ciphertext: Buffer.from(ciphertext, 'hex') });
}

/** SQL parameters that identify a previously authenticated archive envelope without its content. */
export function importEnvelopeProof({ version, keyId, nonce, tag, ciphertext }) {
  const bytes = value => typeof value === 'string' ? Buffer.from(value, 'hex') : value;
  return [version, keyId, bytes(nonce), bytes(tag), createHash('sha256').update(bytes(ciphertext)).digest()];
}
