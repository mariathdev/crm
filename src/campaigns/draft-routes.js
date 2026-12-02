import { hasPermission } from '../auth/permissions.js';
import { RequestError, json } from '../http/utils.js';

const campaignPath = '/api/campaigns';
const detailPath = /^\/api\/campaigns\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;
const activationPath = /^\/api\/campaigns\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/activate$/;

export async function handleCampaignDraftRoutes({ runtime, path, method, request, response, readJson, currentMember }) {
  if (!runtime.readCampaignDrafts) return false;
  const id = detailPath.exec(path)?.[1];
  const listing = method === 'GET' && path === campaignPath;
  const detail = method === 'GET' && id;
  const drafting = method === 'POST' && path === campaignPath;
  const activationId = method === 'POST' && activationPath.exec(path)?.[1];
  const revoking = method === 'DELETE' && id;
  if (!listing && !detail && !drafting && !activationId && !revoking) return false;
  response.setHeader('Cache-Control', 'no-store');
  const write = drafting || activationId || revoking;
  const requireMember = async tx => {
    const member = await currentMember(request, tx);
    if (!hasPermission(member, 'campaigns.manage') && (write || !hasPermission(member, 'campaigns.view'))) {
      throw new RequestError(403, 'Seu acesso não permite esta ação de campanha.');
    }
    return member;
  };
  const member = await requireMember();
  if (write) {
    if (drafting || activationId) {
      const [key, ...extra] = request.headersDistinct['idempotency-key'] ?? [];
      if (extra.length) throw new RequestError(400, 'Informe uma única chave de idempotência.');
      const input = await readJson(request, drafting ? 32 * 1024 : 1024);
      if (activationId) {
        if (input?.confirmed !== true || Object.keys(input).length !== 1) {
          throw new RequestError(400, 'Confirme a ativação da campanha de demonstração.');
        }
        json(response, 202, { campaign: await runtime.activateCampaign(activationId, key, requireMember) });
      } else {
        json(response, 201, { campaign: await runtime.draftCampaign(key, input, requireMember) });
      }
    } else {
      json(response, 200, { campaign: await runtime.revokeCampaignDraft(id, requireMember) });
    }
  } else {
    const accessVersion = runtime.leadAccessVersion();
    const value = detail ? { campaign: await runtime.readCampaignDraft(id, requireMember) }
      : { campaigns: await runtime.readCampaignDrafts(requireMember), native: true, canActivate: Boolean(runtime.activateCampaign),
          canManage: hasPermission(member, 'campaigns.manage') };
    await requireMember();
    runtime.assertLeadAccessVersion(accessVersion);
    json(response, 200, value);
  }
  return true;
}
