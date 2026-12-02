import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeImapHeader, openOversizedMessage, sealableOversizedMessage } from '../../src/db/email/imap-message-metadata.js';

test('o recorte do cabecalho grande conserva o contrato de leitura do MIME anterior', () => {
  const padding = 'a'.repeat(999) + ' b';
  const from = [{ address: 'cliente@example.test', name: 'a'.repeat(95) + ' b' }];
  const oversized = sealableOversizedMessage({ from, subject: padding, messageId: padding, inReplyTo: padding }, 1100000);
  const summary = openOversizedMessage(oversized);
  assert.equal(summary.subject, 'a'.repeat(999));
  assert.equal(summary.messageId, summary.subject);
  assert.equal(summary.inReplyTo, summary.subject);
  assert.equal(summary.from[0].name, 'a'.repeat(95));
  assert.equal(normalizeImapHeader(padding, 1000), 'a'.repeat(999) + ' ');
  assert.equal(summary.remoteSize, 1100000);
});
