import { X509Certificate, createHash } from 'node:crypto';
import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';
import { RequestError } from '../server-utils.js';

const clientId = 'follow-leadz-local-validation';
const token = /^[A-Za-z0-9_-]{43}$/;
const provider = 'google';
export const syntheticOAuthCalendarsPath = /^\/api\/integration-oauth\/accounts\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/resources$/;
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

  function requestJson({ path, payload, limit = 1024, rejectResponse = unavailable }, authorizeTransport) {
    return new Promise((resolve, reject) => {
      const outgoing = request({ hostname: '127.0.0.1', port, path, method: payload ? 'POST' : 'GET',
        signal: AbortSignal.timeout(5000), minVersion: 'TLSv1.2', rejectUnauthorized: true, ca: trusted.toString(),
        checkServerIdentity: verifyIssuer, agent: false, headers: payload ? {
          'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(payload.length)
        } : { Accept: 'application/json' }
      }, response => {
        if (response.statusCode !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '')) {
          response.destroy();
          return reject(rejectResponse());
        }
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > limit) {
            response.destroy();
            reject(rejectResponse());
          } else chunks.push(chunk);
        });
        response.once('close', () => { for (const chunk of chunks) chunk.fill(0); });
        response.once('error', () => reject(rejectResponse()));
        response.once('aborted', () => reject(rejectResponse()));
        response.once('end', () => {
          const bytes = Buffer.concat(chunks);
          try { resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); }
          catch { reject(rejectResponse()); }
          finally {
            bytes.fill(0);
          }
        });
      });
      outgoing.once('error', () => reject(rejectResponse()));
      outgoing.once('close', () => payload?.fill(0));
      outgoing.once('socket', socket => {
        socket.once('secureConnect', () => {
          void (async () => {
            if (!socket.authorized) throw rejectResponse();
            const authorization = await authorizeTransport();
            if (outgoing.destroyed || socket.destroyed) throw rejectResponse();
            if (authorization) outgoing.setHeader('Authorization', authorization);
            outgoing.end(payload, () => payload?.fill(0));
          })().catch(error => {
            reject(error);
            outgoing.destroy();
          });
        });
      });
    });
  }

  return {
    registration,
    authorizationUrl({ state, codeChallenge, codeChallengeMethod }) {
      const url = new URL('/authorize', issuer);
      url.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state,
        scope: 'calendar.validation', code_challenge: codeChallenge, code_challenge_method: codeChallengeMethod }).toString();
      return url.href;
    },

    async exchange({ code, codeVerifier }, authorizeTransport) {
      const challenge = createHash('sha256').update(codeVerifier).digest('base64url');
      const payload = Buffer.from(new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId,
        redirect_uri: redirectUri, code, code_verifier: codeVerifier }).toString());
      const receipt = await requestJson({ path: '/token', payload }, authorizeTransport);
      if (receipt?.accepted !== true || receipt.challenge !== challenge || Object.keys(receipt).length !== 3) throw unavailable();
      const { accountId, scopes, accessToken, refreshToken, expiresIn } = receipt.authorization ?? {};
      if (typeof accountId !== 'string' || !/^[a-zA-Z0-9_-]{8,96}$/.test(accountId) ||
        !Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== 'calendar.validation' ||
        typeof accessToken !== 'string' || !token.test(accessToken) || typeof refreshToken !== 'string' ||
        !token.test(refreshToken) || accessToken === refreshToken || !Number.isInteger(expiresIn) || expiresIn < 1 || expiresIn > 900 ||
        Object.keys(receipt.authorization).length !== 5) throw unavailable();
      return { accountId, scopes, accessToken, refreshToken, expiresIn };
    },

    async readCalendars(authorizeTransport) {
      const rejectResponse = () => new RequestError(502, 'O emissor de validação não retornou as agendas autorizadas.');
      let accountId;
      const result = await requestJson({ path: '/calendars', limit: 8192, rejectResponse }, async () => {
        const authorization = await authorizeTransport();
        if (typeof authorization?.accessToken !== 'string' || !token.test(authorization.accessToken)) throw rejectResponse();
        accountId = authorization.accountId;
        return 'Bearer ' + authorization.accessToken;
      });
      if (typeof accountId !== 'string' || result?.accountId !== accountId || Object.keys(result).length !== 2 ||
        !Array.isArray(result.calendars) || result.calendars.length > 20) throw rejectResponse();
      const ids = new Set();
      const resources = [];
      for (const calendar of result.calendars) {
        const { id, name, timezone } = calendar ?? {};
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id) || ids.has(id) ||
          typeof name !== 'string' || !name.trim() || name.length > 100 || !name.isWellFormed() || /[\u0000-\u001f\u007f]/.test(name) ||
          typeof timezone !== 'string' || !/^[A-Za-z0-9_/+-]{1,64}$/.test(timezone) ||
          Object.keys(calendar).length !== 3) throw rejectResponse();
        try { new Intl.DateTimeFormat('pt-BR', { timeZone: timezone }); }
        catch { throw rejectResponse(); }
        ids.add(id);
        resources.push({ id, name, timezone, writable: false });
      }
      return resources;
    }
  };
}
