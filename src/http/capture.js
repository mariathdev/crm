import { timingSafeEqual } from 'node:crypto';
import { RequestError } from './utils.js';

// Limite de capturas públicas por empresa e origem, e comparação de tokens em tempo constante.
const captureLimits=new Map();
export function acceptCapture(request,workspaceId){const key=workspaceId+':'+request.socket.remoteAddress,now=Date.now();const row=captureLimits.get(key);if(row&&now-row.start<60000&&row.count>=120)throw new RequestError(429,'Muitos eventos recebidos. Aguarde um minuto.');if(!row||now-row.start>=60000)captureLimits.set(key,{start:now,count:1});else row.count++;if(captureLimits.size>1000)for(const [entry,value]of captureLimits)if(now-value.start>60000)captureLimits.delete(entry);}
export function tokenMatches(actual,expected){const a=Buffer.from(String(actual||'')),b=Buffer.from(String(expected||''));return a.length===b.length&&timingSafeEqual(a,b);}
