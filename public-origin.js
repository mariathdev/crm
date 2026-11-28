import { RequestError } from './server-utils.js';

const proxyAddresses = new Set(['127.0.0.1', '::ffff:127.0.0.1']);

function parsePublicOrigin(value) {
  if (value === undefined) return undefined;
  const url = URL.parse(value);
  if (!/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::[0-9]{1,5})?$/i.test(value) ||
      value.trim() !== value || !url || url.port === '0') {
    throw new Error('CRM_PUBLIC_ORIGIN deve ser uma origem HTTPS no formato https://dominio[:porta], sem credenciais, caminho, parâmetros ou fragmento.');
  }
  return url;
}

export function createPublicOriginPolicy({ configuredOrigin, port, bindAddress }) {
  const publicUrl = parsePublicOrigin(configuredOrigin);
  if (publicUrl && bindAddress !== '127.0.0.1') {
    throw new Error('CRM_PUBLIC_ORIGIN exige CRM_BIND_ADDRESS=127.0.0.1.');
  }
  const localHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  function validate(request, { allowCrossOrigin = false } = {}) {
    const { host: hosts = [], origin: origins = [], 'x-forwarded-proto': schemes = [] } = request.headersDistinct;
    const [host] = hosts;
    const trustedHttps = Boolean(publicUrl && host === publicUrl.host &&
      schemes.length === 1 && schemes[0] === 'https' && proxyAddresses.has(request.socket.remoteAddress));
    const localHttp = localHosts.has(host) && (!publicUrl || schemes.length === 0);
    const expectedOrigin = trustedHttps ? publicUrl.origin : `http://${host}`;

    if (hosts.length !== 1 || (!trustedHttps && !localHttp) ||
        (!allowCrossOrigin && origins.length !== 0 && (origins.length !== 1 || origins[0] !== expectedOrigin))) {
      throw new RequestError(403, 'Acesso restrito à origem autorizada.');
    }
    return trustedHttps;
  }

  return { origin: publicUrl?.origin, validate };
}
