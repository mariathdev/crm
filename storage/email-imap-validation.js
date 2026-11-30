import { X509Certificate } from 'node:crypto';
import { checkServerIdentity } from 'node:tls';
import { ImapFlow } from 'imapflow';
import { sealableOversizedMessage } from './email-imap-message-metadata.js';
import { maxImapMessageBytes, maxImapUid } from './email-imap-inbound.js';

const failed = () => Object.assign(new Error('A caixa IMAP de validação não confirmou o lote.'), { code: 'IMAP_VALIDATION_FAILED' });

export function createSyntheticImapSampler({ port, certificate, password }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535
    || typeof password !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(password)) throw failed();
  const pinned = new X509Certificate(certificate);
  return {
    async sync(repository, workspaceId, accountId, commitOptions) {
      const expected = await repository.readCursor(workspaceId, accountId);
      const client = new ImapFlow({
        host: '127.0.0.1', port, secure: true, auth: { user: 'crm-imap@example.test', pass: password },
        logger: false, disableAutoIdle: true, disableCompression: true, connectionTimeout: 4000,
        greetingTimeout: 4000, socketTimeout: 4000, maxLineLength: 65536, maxLiteralSize: maxImapMessageBytes,
        maxResponseSize: maxImapMessageBytes + 65536, tls: {
          minVersion: 'TLSv1.2', ca: pinned.toString(), rejectUnauthorized: true,
          checkServerIdentity: (host, peer) => checkServerIdentity(host, peer)
            ?? (peer.fingerprint256 === pinned.fingerprint256 ? undefined : failed())
        }
      });
      client.on('error', () => {});
      const timer = setTimeout(() => client.close(), 10000);
      timer.unref();
      const messages = [];
      let uidValidity, throughUid, remainingBackfill;
      try {
        await client.connect();
        const lock = await client.getMailboxLock('INBOX', { readOnly: true, acquireTimeout: 4000 });
        try {
          uidValidity = Number(client.mailbox.uidValidity);
          const nextUid = Number(client.mailbox.uidNext);
          const lastUid = uidValidity === expected?.uidValidity ? expected.lastUid : 0;
          if (!Number.isInteger(uidValidity) || uidValidity < 1 || uidValidity > maxImapUid
            || !Number.isInteger(nextUid) || nextUid < 1 || nextUid > maxImapUid || nextUid <= lastUid) throw failed();
          throughUid = Math.min(nextUid - 1, lastUid + 4);
          remainingBackfill = throughUid < nextUid - 1;
          if (throughUid > lastUid) {
            const span = `${lastUid + 1}:${throughUid}`;
            const found = await client.search({ uid: span }, { uid: true });
            if (!Array.isArray(found) || found.length > throughUid - lastUid || new Set(found).size !== found.length
              || found.some(uid => !Number.isInteger(uid) || uid <= lastUid || uid > throughUid)) throw failed();
            const expectedUids = new Set(found);
            const indexed = new Map();
            if (found.length) {
              for await (const item of client.fetch(span,
                { uid: true, size: true, envelope: true, internalDate: true }, { uid: true })) {
                const { uid, size, internalDate } = item;
                if (!expectedUids.has(uid) || indexed.has(uid) || !Number.isSafeInteger(size) || size < 1 || size > maxImapUid
                  || !(internalDate instanceof Date) || !Number.isFinite(Number(internalDate))) throw failed();
                indexed.set(uid, item);
              }
            }
            if (indexed.size !== expectedUids.size) throw failed();
            const literals = new Set();
            for (const { uid, size, envelope, internalDate } of indexed.values()) {
              if (size > maxImapMessageBytes) {
                messages.push({ uid, internalDate, receiptKind: 'oversized', source: sealableOversizedMessage(envelope, size) });
              } else literals.add(uid);
            }
            if (literals.size) {
              for await (const { uid, source, size, internalDate } of client.fetch([...literals],
                { uid: true, source: true, internalDate: true, size: true }, { uid: true })) {
                const expectedMetadata = indexed.get(uid);
                if (!literals.has(uid) || !Buffer.isBuffer(source) || size !== source.length
                  || expectedMetadata.size !== size || Number(expectedMetadata.internalDate) !== Number(internalDate)) {
                  source?.fill?.(0);
                  throw failed();
                }
                messages.push({ uid, source, internalDate });
                literals.delete(uid);
              }
            }
            if (literals.size) throw failed();
            messages.sort((a, b) => a.uid - b.uid);
          }
          if (Number(client.mailbox.uidValidity) !== uidValidity) throw failed();
        } finally { lock.release(); }
        await client.logout();
      } catch {
        for (const { source } of messages) source.fill(0);
        throw failed();
      } finally {
        clearTimeout(timer);
        client.close();
      }
      try {
        const result = await repository.commitBatch(workspaceId, accountId, expected, { uidValidity, throughUid, messages }, commitOptions);
        return { ...result, remainingBackfill };
      }
      finally { for (const { source } of messages) source.fill(0); }
    }
  };
}
