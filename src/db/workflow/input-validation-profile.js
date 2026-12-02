import { createHash, createHmac, createSecretKey, timingSafeEqual } from 'node:crypto';
import { RequestError } from '../../http/utils.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';
import { readPrivateValidationSettings } from '../core/private-validation-settings.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxClockSkewMs = 5 * 60_000;
const fields = ['actorId', 'connectionId', 'leadId', 'secret', 'version', 'workflowId', 'workspaceId'];
export const unavailableWorkflowInput = () => new RequestError(404, 'Webhook indispon\u00edvel.');

export function workflowInputCommandId(workspaceId, connectionId, eventId) {
  const digest = createHash('sha256').update(JSON.stringify(['workflow-input', workspaceId, connectionId, eventId])).digest('hex');
  return [digest.slice(0, 8), digest.slice(8, 12), '8' + digest.slice(13, 16),
    ((parseInt(digest[16], 16) & 3) | 8).toString(16) + digest.slice(17, 20), digest.slice(20, 32)].join('-');
}

export function isWorkflowInputEvidence(workspaceId, commandId, evidence) {
  return evidence !== null && typeof evidence === 'object' && Object.keys(evidence).length === 2
    && typeof evidence.connectionId === 'string' && uuid.test(evidence.connectionId)
    && typeof evidence.eventId === 'string' && uuid.test(evidence.eventId)
    && workflowInputCommandId(workspaceId, evidence.connectionId, evidence.eventId) === commandId;
}

export async function readWorkflowInputValidationProfile(path) {
  const { actorId, connectionId, leadId, version, workflowId, workspaceId, secret, ...other } =
    await readPrivateValidationSettings(path) ?? {};
  const scope = Object.freeze({ actorId, connectionId, leadId, version, workflowId, workspaceId });
  if (Object.keys({ ...scope, secret, ...other }).sort().join() !== fields.join() || !isPostgresWorkspaceId(workspaceId)
    || [connectionId, workflowId].some(id => typeof id !== 'string' || !uuid.test(id))
    || !(actorId === 'owner' || typeof actorId === 'string' && uuid.test(actorId))
    || !Number.isSafeInteger(leadId) || leadId < 1 || !Number.isSafeInteger(version) || version < 1
    || typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret)) throw unavailableWorkflowInput();

  const bytes = Buffer.from(secret, 'hex');
  const key = createSecretKey(bytes);
  bytes.fill(0);
  return {
    pathname: '/workflow-events/' + connectionId,
    workspaceId,
    scope,
    verify(timestamp, signature, body, now = Date.now()) {
      if (!Array.isArray(timestamp) || timestamp.length !== 1 || !/^\d{13}$/.test(timestamp[0])
        || Math.abs(now - Number(timestamp[0])) > maxClockSkewMs || !Array.isArray(signature)
        || signature.length !== 1 || !/^[a-f0-9]{64}$/.test(signature[0])) throw unavailableWorkflowInput();
      const expected = createHmac('sha256', key)
        .update(JSON.stringify(['crm-workflow-input-v1', connectionId, workspaceId, workflowId, actorId, version, leadId, timestamp[0]]))
        .update('\n').update(body).digest();
      if (!timingSafeEqual(expected, Buffer.from(signature[0], 'hex'))) throw unavailableWorkflowInput();

      // The test sender supplies only the event identifier, with no embedded customer data.
      const event = /^\{"eventId":"([a-f0-9-]{36})"\}$/.exec(body.toString('utf8'));
      if (!event || !uuid.test(event[1]) || event[0].length !== body.length) throw new RequestError(400, 'Informe um evento v\u00e1lido.');
      return { ...scope, eventId: event[1] };
    }
  };
}


export async function readWorkflowInboxValidationProfile(path) {
  const input=await readPrivateValidationSettings(path);
  if (!input || Object.keys(input).sort().join()!=='actorId,flows,workspaceId' ||
    !isPostgresWorkspaceId(input.workspaceId) || !(input.actorId==='owner' || typeof input.actorId==='string' && uuid.test(input.actorId)) ||
    !Array.isArray(input.flows) || input.flows.length<1 || input.flows.length>2) throw unavailableWorkflowInput();
  const types=new Set();
  const ids=new Set();
  const flows=input.flows.map(flow=>{
    if (!flow || Object.keys(flow).sort().join()!=='id,type,version' || typeof flow.id!=='string' || !uuid.test(flow.id) ||
      !['keyword','first'].includes(flow.type) || !Number.isSafeInteger(flow.version) || flow.version<1 ||
      types.has(flow.type) || ids.has(flow.id)) throw unavailableWorkflowInput();
    types.add(flow.type);
    ids.add(flow.id);
    return Object.freeze({id:flow.id,type:flow.type,version:flow.version});
  });
  return Object.freeze({workspaceId:input.workspaceId,actorId:input.actorId,
    flows:Object.freeze(flows.sort((left,right)=>Number(right.type==='keyword')-Number(left.type==='keyword')))});
}
