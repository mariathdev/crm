import { createHash } from 'node:crypto';

export const sessionCookie = 'follow_leadz_session';
export const sessionTtlMs = 12 * 60 * 60 * 1000;

export const hashAuthToken = token => createHash('sha256').update(token).digest('hex');

export function readAuthCookie(request, name = sessionCookie) {
  const cookie = request?.headers?.cookie;
  if (typeof cookie !== 'string' || cookie.length > 16384) return null;
  const token = cookie.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
  return token && /^[a-zA-Z0-9_-]{43}$/.test(token) ? token : null;
}

export function formatAuthCookie(request, { token = '', name = sessionCookie, clear = false, ttl = sessionTtlMs } = {}) {
  const secure = request?.socket?.encrypted || request?.crmTrustedHttps === true ? '; Secure' : '';
  return `${name}=${clear ? '' : token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : Math.floor(ttl / 1000)}${secure}`;
}
