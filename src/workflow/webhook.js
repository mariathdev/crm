import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { fail, WorkflowError } from './core.js';

// Chamadas HTTP de saída: só endereços públicos, com resolução e conexão fixadas.
export function checkedWebhookUrl(value) {
  let url; try { url = new URL(value); } catch { fail('Informe uma URL HTTPS válida para o webhook.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) fail('O webhook exige HTTPS público na porta 443, sem credenciais na URL.');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.test') || isIP(host) && !isPublicAddress(host)) fail('Webhooks só podem acessar endereços públicos.');
  return url;
}
export function isPublicAddress(address) {
  const ip = address.toLowerCase().split('%')[0];
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19) || a === 192 && b === 0 && (c === 0 || c === 2) || a === 192 && b === 88 && c === 99 || a === 198 && b === 51 && c === 100 || a === 203 && b === 0 && c === 113);
  }
  if (isIP(ip) !== 6) return false;
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  if (canonical.startsWith('::ffff:')) {
    const [hi, lo] = canonical.slice(7).split(':').map(group => Number.parseInt(group, 16));
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const [high, next] = canonical.split(':');
  const first = Number.parseInt(high || '0', 16);
  const second = Number.parseInt(next || '0', 16);
  // Usar unicast global e excluir os prefixos especiais de protocolo, transição e documentação.
  return (first & 0xe000) === 0x2000
    && !(first === 0x2001 && (second < 0x0200 || second === 0x0db8))
    && first !== 0x2002 && !(first === 0x3fff && second < 0x1000);
}
export async function safeWebhookRequest(urlValue, options = {}, { resolver = lookup, fetcher } = {}) {
  const url = checkedWebhookUrl(urlValue);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const records = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolver(host, { all: true, verbatim: true });
  if (!records.length || records.some(row => !isPublicAddress(row.address))) throw new WorkflowError(400, 'O destino do webhook não é um endereço público permitido.');
  if (fetcher) {
    const result = await fetcher(url.href, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (result.status >= 300 && result.status < 400) throw new Error('Redirecionamento de webhook não permitido.');
    return { ok: result.ok, status: result.status };
  }
  // Pin the checked DNS address to this socket, preventing DNS rebinding between validation and connect.
  const record = records[0];
  return new Promise((resolveRequest, reject) => {
    const req = httpsRequest(url, {
      method: options.method || 'POST', headers: options.headers,
      servername: isIP(host) ? undefined : host,
      lookup: (_hostname, lookupOptions, callback) => callback(null, lookupOptions?.all ? [record] : record.address, lookupOptions?.all ? undefined : record.family),
      timeout: 15000, signal: AbortSignal.timeout(15000)
    }, res => {
      res.on('data', () => {}); res.on('end', () => {
        if (res.statusCode >= 300 && res.statusCode < 400) reject(new Error('Redirecionamento de webhook não permitido.'));
        else resolveRequest({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode });
      });
      let bytes = 0;
      res.on('data', chunk => { bytes += chunk.length; if (bytes > 1024 * 1024) { res.destroy(); reject(new Error('Resposta de webhook excede o limite.')); } });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Webhook excedeu o tempo limite.')));
    req.on('error', reject); if (options.body) req.write(options.body); req.end();
  });
}
