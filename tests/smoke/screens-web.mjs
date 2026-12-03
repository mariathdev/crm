// Servidor estático mínimo para o teste de telas: entrega web/ pelo mesmo módulo de ativos do CRM, sem API.
import { createServer } from 'node:http';
import { assets, sendAsset } from '../../src/http/assets.js';

const server = createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (request.method === 'GET' && Object.hasOwn(assets, path)) {
    const [file, type] = assets[path];
    return sendAsset(request, response, file, type, { shared: path.startsWith('/brand/') });
  }
  response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  response.end('Não encontrado.');
});
server.listen(0, '127.0.0.1', () => console.log(`PORT=${server.address().port}`));
process.on('SIGTERM', () => server.close(() => process.exit(0)));
