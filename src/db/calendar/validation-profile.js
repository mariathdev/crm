import { createHash, X509Certificate } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isPostgresWorkspaceId } from '../core/postgres.js';
import { readPrivateTlsAuthority } from '../core/transport.js';
import { readPrivateValidationSettings } from '../core/private-validation-settings.js';
import { createPinnedLoopbackJson } from '../core/local-pinned-https.js';

const fields=['calendarId','certificateFile','ownerUserId','port','resourceId','workspaceId'];
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const invalid=()=>new Error('Confira o perfil privado do receptor de agenda de validação.');
const unavailable=()=>new Error('O receptor de agenda de validação não confirmou a publicação.');
const stableId=fields=>createHash('sha256').update(JSON.stringify(fields)).digest('hex')
  .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,'$1-$2-$3-$4-$5');

export async function readCalendarValidationProfile(path) {
  try {
    const input=await readPrivateValidationSettings(path);
    if (!input || Object.keys(input).sort().join()!==fields.join()) throw invalid();
    const { workspaceId,calendarId,ownerUserId,port,certificateFile,resourceId }=input;
    if (!isPostgresWorkspaceId(workspaceId) || !uuid.test(calendarId??'') ||
      !(ownerUserId==='owner' || (ownerUserId!=='default' && isPostgresWorkspaceId(ownerUserId))) ||
      !Number.isInteger(port) || port<1024 || port>65535 ||
      typeof resourceId!=='string' || !/^[A-Za-z0-9_-]{1,80}$/.test(resourceId)) throw invalid();

    const authorities=await readPrivateTlsAuthority(certificateFile);
    if (authorities.length!==1) throw invalid();
    const trusted=new X509Certificate(authorities[0]);
    const requestJson=createPinnedLoopbackJson({ port,trusted,unavailable });
    const connectionId=stableId(['calendar-validation',workspaceId,calendarId,ownerUserId,resourceId]);
    const destination=Object.freeze({ connectionId,resourceId,
      registrationRevision:stableId([connectionId,port,trusted.fingerprint256]) });
    const select=scope=>scope.workspaceId===workspaceId && scope.calendarId===calendarId && scope.actorId===ownerUserId
      ? destination : null;

    return {
      select,
      send(command,beforeWrite,signal) {
        if (select(command)!==destination || !isDeepStrictEqual(command.target,destination)) throw unavailable();
        const { title,start,end,timezone }=command.event;
        const payload=Buffer.from(JSON.stringify({
          publicationId:command.id,attemptId:command.attemptId,workspaceId,eventId:command.eventId,revision:command.revision,
          ...destination,previousReference:command.previousReference,status:command.eventStatus,
          ...(command.eventStatus!=='cancelled' && { title,start,end,timezone })
        }));
        return requestJson({ path:'/validation/calendar/publication',payload,signal,limit:2048,
          headers:{ 'Content-Type':'application/json','Idempotency-Key':command.id } }, async()=>{
          if (!await beforeWrite()) throw unavailable();
        });
      }
    };
  } catch { throw invalid(); }
}
