import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { buildAdsPayload } from '../../ads/providers.js';

const paths = Object.freeze({ meta: '/validation/meta/purchase', google: '/validation/google/conversions' });
const googleFixture = Object.freeze({ provider: 'google', customerId: '1234567890', conversionActionId: '80101' });
const unavailable = () => new Error('O receptor de validação não confirmou a conversão.');
const syntheticClicks = Object.freeze({
  ctwa_clid: 'CTWA_PROVA_INTENCAO_CIFRADA', gclid: 'GCLID_PROVA_INTENCAO_CIFRADA'
});

export function isSyntheticConversionClick(provider, clicks) {
  const key = provider === 'meta' ? 'ctwa_clid' : provider === 'google' ? 'gclid' : null;
  return key !== null && Object.keys(clicks).length === 1 && clicks[key] === syntheticClicks[key];
}

export function createSyntheticAdConversionRelay(port, certificate) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new TypeError('Informe a porta do receptor de validação.');
  const trusted = new X509Certificate(certificate);
  const verifyCollector = (host, peer) => checkServerIdentity(host, peer)
    ?? (peer.fingerprint256 === trusted.fingerprint256 ? undefined : unavailable());
  return ({ provider, eventId, occurredAt, value, currency, clicks }) => {
    if (!Object.hasOwn(paths, provider) || !isSyntheticConversionClick(provider, clicks)) throw unavailable();
    const connection = provider === 'google' ? googleFixture : { provider: 'meta' };
    const body = Buffer.from(JSON.stringify(buildAdsPayload(connection, { eventId, occurredAt, value, currency, touch: clicks })));
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(5000);
      const outgoing = request({ hostname: '127.0.0.1', port, path: paths[provider], method: 'POST', signal,
        minVersion: 'TLSv1.2', rejectUnauthorized: true, ca: trusted.toString(), checkServerIdentity: verifyCollector,
        agent: false, headers: { 'Content-Type': 'application/json',
          'Content-Length': String(body.length), 'Idempotency-Key': eventId }
      }, response => {
        if (response.statusCode !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
          response.destroy();
          return reject(unavailable());
        }
        let size = 0;
        const chunks = [];
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 1024) {
            response.destroy();
            reject(unavailable());
          } else chunks.push(chunk);
        });
        response.once('error', () => reject(unavailable()));
        response.once('aborted', () => reject(unavailable()));
        response.once('end', () => {
          try {
            const receipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
            if (receipt?.eventId !== eventId || receipt.accepted !== true || Object.keys(receipt).length !== 2) throw unavailable();
            resolve(receipt.eventId);
          } catch { reject(unavailable()); }
        });
      });
      outgoing.once('error', () => reject(unavailable()));
      outgoing.once('close', () => body.fill(0));
      outgoing.end(body, () => body.fill(0));
    });
  };
}
