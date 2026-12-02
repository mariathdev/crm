import { connect, createServer } from 'node:net';

createServer(client => {
  const upstream = connect({ host:'app', port:4185 });
  client.pipe(upstream).pipe(client);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.on('close', () => upstream.destroy());
}).listen(4184, '0.0.0.0');
