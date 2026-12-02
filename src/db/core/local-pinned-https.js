import { request } from 'node:https';
import { checkServerIdentity } from 'node:tls';

/** Strict JSON transport to an explicitly pinned loopback peer. */
export function createPinnedLoopbackJson({ port,trusted,unavailable }) {
  const verifyPeer = (host, peer) => checkServerIdentity(host, peer)
    ?? (peer.fingerprint256 === trusted.fingerprint256 ? undefined : unavailable());

  return function requestJson({ path,payload,limit=1024,rejectResponse=unavailable,headers={}, signal }, authorizeTransport) {
    return new Promise((resolve, reject) => {
      const timeout = AbortSignal.timeout(5000);
      const outgoing = request({ hostname:'127.0.0.1',port,path,method:payload?'POST':'GET',
        signal:signal?AbortSignal.any([signal,timeout]):timeout,minVersion:'TLSv1.2',rejectUnauthorized:true,ca:trusted.toString(),
        checkServerIdentity:verifyPeer,agent:false,headers:{
          Accept:'application/json',...(payload&&{ 'Content-Type':'application/x-www-form-urlencoded','Content-Length':String(payload.length) }),
          ...headers
        }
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
  };
}
