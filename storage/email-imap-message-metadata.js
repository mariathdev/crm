import { isDeepStrictEqual } from 'node:util';
import { addresses } from '../email-service.js';
import { maxImapMessageBytes } from './email-imap-inbound.js';

export const normalizeImapHeader = (value, limit) => String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ')
  .trim().slice(0, limit).toWellFormed();
export const imapParticipants = value => addresses(value).slice(0, 30)
  .map(({ address, name }) => ({ address, name: normalizeImapHeader(name, 96) }));
const metadataParticipants = value => imapParticipants(value).map(({ address, name }) => ({ address, name: name.trimEnd() }));
const metadataHeader = value => normalizeImapHeader(value, 1000).trimEnd();
const invalid = () => Object.assign(new Error('Os metadados da mensagem IMAP são inválidos.'), { code: 'IMAP_INBOUND_INVALID' });

function safeMetadata(envelope, size) {
  if (!Number.isSafeInteger(size) || size <= maxImapMessageBytes || size > 4_294_967_295
    || !envelope || typeof envelope !== 'object' || Array.isArray(envelope)) throw invalid();
  return {
    from: metadataParticipants(envelope.from), to: metadataParticipants(envelope.to), cc: metadataParticipants(envelope.cc),
    subject: metadataHeader(envelope.subject) || 'Sem assunto',
    messageId: metadataHeader(envelope.messageId) || null,
    inReplyTo: metadataHeader(envelope.inReplyTo) || null,
    size
  };
}

export function sealableOversizedMessage(envelope, size) {
  return Buffer.from(JSON.stringify(safeMetadata(envelope, size)));
}

export function openOversizedMessage(source) {
  let metadata;
  try { metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(source)); }
  catch { throw invalid(); }
  if (!isDeepStrictEqual(metadata, safeMetadata(metadata, metadata?.size))) throw invalid();
  const { size, ...privateHeaders } = metadata;
  return { ...privateHeaders, remoteSize: size, importStatus: 'oversized' };
}
