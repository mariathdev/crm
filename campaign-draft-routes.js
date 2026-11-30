import { hasPermission } from './permissions.js';
import { RequestError, json } from './server-utils.js';

const campaignPath = '/api/campaigns';
const detailPath = /^\/api\/campaigns\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

export async function handleCampaignDraftRoutes({ runtime, path, method, request, response, readJson, currentMember }) {
  if (!runtime.readCampaignDrafts) return false;
  const id = detailPath.exec(path)?.[1];
  const listing = method === 'GET' && path === campaignPath;
  const detail = method === 'GET' && id;
  const drafting = method === 'POST' && path === campaignPath;
  const revoking = method === 'DELETE' && id;
  if (!listing && !detail && !drafting && !revoking) return false;
  response.setHeader('Cache-Control', 'no-store');
  const write = drafting || revoking;
  const requireMember = async tx => {
    const member = await currentMember(request, tx);
    if (!hasPermission(member, 'campaigns.manage') && (write || !hasPermission(member, 'campaigns.view'))) {
      throw new RequestError(403, 'Seu acesso não permite esta ação de campanha.');
    }
    return member;
  };
  const member = await requireMember();
  if (write) {
    if (drafting) {
      const [key, ...extra] = request.headersDistinct['idempotency-key'] ?? [];
      if (extra.length) throw new RequestError(400, 'Informe uma única chave de idempotência.');
      const draft = await runtime.draftCampaign(key, await readJson(request, 32 * 1024), requireMember);
      json(response, 201, { campaign: draft });
    } else {
      json(response, 200, { campaign: await runtime.revokeCampaignDraft(id, requireMember) });
    }
  } else {
    const accessVersion = runtime.leadAccessVersion();
    const value = detail ? { campaign: await runtime.readCampaignDraft(id, requireMember) }
      : { campaigns: await runtime.readCampaignDrafts(requireMember), draftOnly: true, canManage: hasPermission(member, 'campaigns.manage') };
    await requireMember();
    runtime.assertLeadAccessVersion(accessVersion);
    json(response, 200, value);
  }
  return true;
}
