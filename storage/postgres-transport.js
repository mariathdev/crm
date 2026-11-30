import { X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';

const configurationError = () => new Error('Informe a autoridade certificadora privada do PostgreSQL.');
const maxCaBytes = 128 * 1024;
const dnsHostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const certificates = /-----BEGIN CERTIFICATE-----[\r\n][A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;

export async function postgresTransport(host, tls, required) {
  if (tls === undefined && !required) return {};
  if (!tls || typeof tls !== 'object' || Array.isArray(tls) || Object.keys(tls).length !== 1
    || typeof tls.caFile !== 'string' || !isAbsolute(tls.caFile)
    || !dnsHostname.test(host) || host.length > 253 || isIP(host)) throw configurationError();
  let handle;
  try {
    handle = await open(tls.caFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o022) || stat.size < 1 || stat.size > maxCaBytes) {
      throw configurationError();
    }
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    if (bytesRead !== stat.size) throw configurationError();
    const pem = data.toString('utf8', 0, bytesRead).trim();
    const roots = pem.match(certificates) ?? [];
    if (!roots.length || pem.replace(certificates, '').trim() || roots.some(root => !new X509Certificate(root).ca)) {
      throw configurationError();
    }
    return { ssl: { ca: roots, rejectUnauthorized: true, minVersion: 'TLSv1.2' }, enableChannelBinding: true };
  } catch { throw configurationError(); }
  finally { await handle?.close(); }
}
