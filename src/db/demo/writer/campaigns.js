import { canAccessLead } from '../../../auth/permissions.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';

// Rascunhos, ativação e arquivo de campanhas do ensaio de escrita.
export function createWriterCampaigns({ writerPool, workspaceId, campaigns, campaignDispatch, campaignArchive, loadLeadInTransaction, enqueueCampaign }) {
  function withCampaignAccess(assertMember, operation, includeDisplay = false) {
    return withWorkspaceTransaction(writerPool, workspaceId, async tx => {
      const member = await assertMember(tx);
      const cache = new Map();
      const readContact = async (connection, id) => {
        if (!cache.has(id)) cache.set(id, await loadLeadInTransaction(connection, id, {
          includeName: includeDisplay, canRead: lead => canAccessLead(member, lead)
        }));
        return cache.get(id);
      };
      return operation(tx, member, readContact);
    });
  }

  return {
    readCampaignDrafts(assertMember) {
      return withCampaignAccess(assertMember, async (tx, member, readContact) => {
        const result = [];
        for (const item of await campaigns.list(tx, workspaceId, readContact)) result.push(await campaignDispatch.summary(tx, workspaceId, item));
        return [...result, ...await campaignArchive.list(tx, workspaceId, readContact)];
      });
    },
    readCampaignDraft(id, assertMember) {
      return withCampaignAccess(assertMember, async (tx, member, readContact) =>
        campaignDispatch.summary(tx, workspaceId, await campaigns.detail(tx, workspaceId, id, readContact)), true);
    },
    draftCampaign(id, input, assertMember) {
      return withCampaignAccess(assertMember, (tx, member, readContact) => campaigns.draft(tx, workspaceId, member.id, id, input, readContact));
    },
    revokeCampaignDraft(id, assertMember) {
      return withCampaignAccess(assertMember, async (tx, member, readContact) => {
        const draft = await campaigns.revoke(tx, workspaceId, member.id, id, readContact);
        await campaignDispatch.cancel(tx, workspaceId, id);
        return campaignDispatch.summary(tx, workspaceId, draft);
      });
    },
    activateCampaign(id, commandId, assertMember) {
      return withCampaignAccess(assertMember, async (tx, member, readContact) => {
        const candidate = await campaigns.dispatchable(tx, workspaceId, id, readContact);
        return campaignDispatch.activate(tx, workspaceId, member.id, commandId, candidate, enqueueCampaign);
      });
    },
  };
}
