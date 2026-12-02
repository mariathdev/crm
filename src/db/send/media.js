import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isLegacyAttachmentMetadata } from '../legacy/history.js';
import { maximumAttachmentBytes } from '../inbox/message-attachments.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = () => Object.assign(new Error('O anexo da intenção de envio é inválido.'), { code: 'SEND_MEDIA_INVALID' });
const maxHeader = 512;
const sha256 = /^[a-f0-9]{64}$/;

export function describeSendMedia({ kind, name, mime, bytes, sourceSha256 }) {
  if (!Buffer.isBuffer(bytes)) throw invalid();
  const described = { kind, name, mime, length: bytes.length, sha256: digest(bytes), ...(sourceSha256 !== undefined && { sourceSha256 }) };
  if (!validSendMediaDescriptor(described)) {
    throw invalid();
  }
  return described;
}

export function validSendMediaDescriptor(descriptor) {
  return Boolean(descriptor && Object.getPrototypeOf(descriptor) === Object.prototype
    && Object.keys(descriptor).length === 5 + Number(Object.hasOwn(descriptor, 'sourceSha256')) && isLegacyAttachmentMetadata(descriptor)
    && Number.isSafeInteger(descriptor.length) && descriptor.length >= 1 && descriptor.length <= maximumAttachmentBytes
    && typeof descriptor.sha256 === 'string' && sha256.test(descriptor.sha256)
    && (!Object.hasOwn(descriptor, 'sourceSha256')
      || (descriptor.kind === 'audio' && typeof descriptor.sourceSha256 === 'string' && sha256.test(descriptor.sourceSha256))));
}

export function sameSendMedia(original, replay) {
  if (original?.sourceSha256 && replay?.sourceSha256) {
    return original.sourceSha256 === replay.sourceSha256 && original.kind === replay.kind
      && original.name === replay.name && original.mime === replay.mime;
  }
  return isDeepStrictEqual(original, replay);
}

function scope(workspaceId, jobId, descriptor) {
  return { workspaceId, purpose: 'send-media', recordId: [jobId, descriptor.kind, descriptor.name, descriptor.mime,
    descriptor.length, descriptor.sha256, descriptor.sourceSha256 ?? null],
    messageId: jobId, objectVersion: jobId };
}

export function createSendMediaStore({ store, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  const verify = (descriptor, bytes) => {
    if (!validSendMediaDescriptor(descriptor) || bytes.length !== descriptor.length || digest(bytes) !== descriptor.sha256) throw invalid();
  };
  return {
    async stage(workspaceId, jobId, descriptor, bytes) {
      verify(descriptor, bytes);
      const context = scope(workspaceId, jobId, descriptor);
      const { version, keyId, nonce, tag, ciphertext } = await encryption.sealBytes(context, bytes);
      const header = Buffer.from(JSON.stringify({ version, keyId, nonce: nonce.toString('hex'), tag: tag.toString('hex') }));
      if (header.length > maxHeader) throw invalid();
      const length = Buffer.alloc(2);
      length.writeUInt16BE(header.length);
      await store.publish(context, Buffer.concat([length, header, ciphertext]));
    },
    async use(workspaceId, jobId, descriptor, consume) {
      if (!validSendMediaDescriptor(descriptor) || typeof consume !== 'function') throw invalid();
      const context = scope(workspaceId, jobId, descriptor);
      const object = await store.read(context);
      if (object.length < 3) throw invalid();
      const length = object.readUInt16BE();
      if (!length || length > maxHeader || object.length !== length + 2 + descriptor.length) throw invalid();
      let header;
      try { header = JSON.parse(object.subarray(2, length + 2).toString('utf8')); }
      catch { throw invalid(); }
      if (!header || typeof header.nonce !== 'string' || !/^[a-f0-9]{24}$/.test(header.nonce)
        || typeof header.tag !== 'string' || !/^[a-f0-9]{32}$/.test(header.tag)) throw invalid();
      const bytes = await encryption.openBytes(context, {
        version: header.version, keyId: header.keyId, nonce: Buffer.from(header.nonce, 'hex'),
        tag: Buffer.from(header.tag, 'hex'), ciphertext: object.subarray(length + 2)
      });
      try {
        verify(descriptor, bytes);
        return await consume(bytes);
      } finally { bytes.fill(0); }
    }
  };
}
