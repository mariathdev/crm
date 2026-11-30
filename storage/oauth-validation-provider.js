import { X509Certificate, createHash } from 'node:crypto';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { RequestError } from '../server-utils.js';

const clientId = 'follow-leadz-local-validation';
const token = /^[A-Za-z0-9_-]{43}$/;
const provider = 'google';
const unavailable = () => new RequestError(502, 'O emissor OAuth de validação não confirmou a troca.');

export function createSyntheticOAuthProvider({ port, certificate, origin }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || !origin?.startsWith('https://')) throw unavailable();
  const trusted = new X509Certificate(certificate);
  const issuer = `https://127.0.0.1:${port}`;
  const redirectUri = new URL('/oauth/callback/' + provider, origin).href;
  const registrationDigest = createHash('sha256').update(JSON.stringify([issuer, redirectUri, trusted.fingerprint256])).digest('hex');
  const registrationRevision = registrationDigest.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5');
  const registration = Object.freeze({ issuer, redirectUri, provider, registrationRevision });
  const verifyIssuer = (host, peer) => checkServerIdentity(host, peer)
    ?? (peer.fingerprint256 === trusted.fingerprint256 ? undefined : unavailable());

  return {
    registration,
    authorizationUrl({ state, codeChallenge, codeChallengeMethod }) {
      const url = new URL('/authorize', issuer);
      url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
        scope: 'calendar.validation', code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod }).toString();
      return url.href;
    },

    exchange({ code, codeVerifier }, authorizeTransport) {
      const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
      const payload = Buffer.from(new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
        redirect_uri: redirectUri, code, code_verifier: codeVerifier }).toString());
      return new Promise((resolve, reject) => {
        const outgoing = request({ hostname: '127.0.0.1', port, path: '/token', method: 'POST',
          signal: AbortSignal.timeout(5000), minVersion: 'TLSv1.2', rejectUnauthorized: true, ca: trusted.toString(),
          checkServerIdentity: verifyIssuer, agent: false, headers: {
            'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(payload.length)
          }
        }, response => {
          if (response.statusCode !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
            response.destroy();
            return reject(unavailable());
          }
          const chunks = [];
          let size = 0;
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
              if (receipt?.accepted !== true || receipt.challenge !== challenge || Object.keys(receipt).length !== 3) throw unavailable();
              const { accountId, scopes, accessToken, refreshToken, expiresIn } = receipt.authorization ?? {};
              if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]{8,96}$/.test(accountId) ||
                !Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== 'calendar.validation' ||
                typeof accessToken !== 'string' || !token.test(accessToken) || typeof refreshToken !== 'string' ||
                !token.test(refreshToken) || accessToken === refreshToken || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 900 ||
                Object.keys(receipt.authorization).length !== 5) throw unavailable();
              resolve({ accountId, scopes, accessToken, refreshToken, expiresIn });
            } catch { reject(unavailable()); }
          });
        });
        outgoing.once('error', () => reject(unavailable()));
        outgoing.once('close', () => payload.fill(0));
        outgoing.once('socket', socket => {
          socket.once('secureConnect', () => {
            void (async () => {
              if (!socket.authorized) throw unavailable();
              await authorizeTransport();
              if (outgoing.destroyed || socket.destroyed) throw unavailable();
              outgoing.end(payload, () => payload.fill(0));
            })().catch(error => {
              reject(error);
              outgoing.destroy();
            });
          });
        });
      });
    }
  };
}
