import { simpleParser } from 'mailparser';
import { compile } from 'html-to-text';
import { incomingAttachments } from '../email-service.js';
import { deterministicImportBatchId } from './import-batches.js';
import { imapParticipants, normalizeImapHeader, openOversizedMessage } from './email-imap-message-metadata.js';
import { maxImapMessageBytes } from './email-imap-inbound.js';

const idFor = (messageId, index) => deterministicImportBatchId(['follow-leadz.email-imap-attachment', messageId, index]);
const htmlText = compile({ wordwrap: false, limits: { maxInputLength: maxImapMessageBytes, maxDepth: 50, maxChildNodes: 2000 },
  selectors: [{ selector: 'img', format: 'skip' }, { selector: 'script', format: 'skip' },
    { selector: 'style', format: 'skip' }, { selector: 'a', options: { ignoreHref: true } }] });

export async function withImapPresentation(messageId, source, internalDate, use, receiptKind = 'mime') {
  if (!Buffer.isBuffer(source) || !source.length || source.length > maxImapMessageBytes
    || !Number.isFinite(Number(internalDate))) throw new TypeError('A mensagem IMAP não pode ser aberta.');
  if (receiptKind === 'oversized') {
    const text = 'Consulte o corpo e os anexos desta mensagem no provedor de e-mail.';
    return use({ text, attachments: [], summary: { ...openOversizedMessage(source), date: internalDate.toISOString(),
      textSnippet: text, direction: 'in', status: 'received', attachmentsCount: 0 } });
  }
  const parsed = await simpleParser(source, {
    skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true, maxHtmlLengthToParse: maxImapMessageBytes
  });
  let attachments = [];
  try {
    attachments = incomingAttachments(parsed).map(({ name, mime, bytes }, index) => ({
      id: idFor(messageId, index), name, mime, bytes, size: bytes.length
    }));
    const text = (parsed.text?.trim() ? parsed.text : typeof parsed.html === 'string' ? htmlText(parsed.html) : '')
      .replaceAll('\0', '').trimEnd().slice(0, 200000).toWellFormed();
    const summary = {
      from: imapParticipants(parsed.from), to: imapParticipants(parsed.to), cc: imapParticipants(parsed.cc),
      subject: normalizeImapHeader(parsed.subject, 1000) || 'Sem assunto',
      date: internalDate.toISOString(), messageId: normalizeImapHeader(parsed.messageId, 1000) || null,
      inReplyTo: normalizeImapHeader(parsed.inReplyTo, 1000) || null, textSnippet: text.slice(0, 220).toWellFormed(),
      direction: 'in', status: 'received', attachmentsCount: attachments.length
    };
    return await use({ summary, text, attachments });
  } finally {
    for (const { bytes } of attachments) bytes.fill(0);
    for (const { content } of parsed.attachments ?? []) content?.fill?.(0);
  }
}
