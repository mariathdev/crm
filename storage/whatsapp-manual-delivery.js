import { isCanonicalWhatsAppPhoneAddress } from '../contact-normalization.js';
import { RequestError } from '../server-utils.js';

const unavailable = () => new RequestError(409, 'O canal de WhatsApp está indisponível para este envio.');

/** Bind channel resolution, authorization and transport to the same company. */
export function createWhatsAppManualDelivery({ workspaceId, configuration, adapterFor }) {
  async function resolve(tx, lead, requestedChannelId) {
    if (lead?.channel !== 'whatsapp' || !isCanonicalWhatsAppPhoneAddress(lead.address)) throw unavailable();
    const channelId = requestedChannelId ?? (await configuration.list(tx, workspaceId, { includeArchived: false }))?.defaultChannelId;
    if (!channelId) throw unavailable();
    await configuration.requireAvailable(tx, workspaceId, channelId);
    const account = adapterFor(workspaceId, channelId)?.account();
    if (!account) throw unavailable();
    return { channelId, account, whatsappRecipient: lead.address };
  }

  async function findDestination({ tx, workspaceId: authorizedWorkspace, lead, channelId }) {
    if (workspaceId !== authorizedWorkspace || !channelId || lead?.channel !== 'whatsapp') return null;
    try {
      const delivery = await resolve(tx, lead, channelId);
      return { channelId: delivery.channelId, accountId: delivery.account, ready: true };
    } catch (error) {
      if (error instanceof RequestError && error.status === 409) return null;
      throw error;
    }
  }

  async function send({ workspaceId: authorizedWorkspace, leadId, channelId, accountId, whatsappRecipient, body, media }) {
    if (workspaceId !== authorizedWorkspace || media || !isCanonicalWhatsAppPhoneAddress(whatsappRecipient)) throw unavailable();
    const adapter = adapterFor(workspaceId, channelId);
    if (!adapter || adapter.account() !== accountId) throw unavailable();
    const proof = await adapter.sendBoundText({ accountId, whatsappRecipient, body });
    if (proof?.accountId !== accountId || proof.whatsappRecipient !== whatsappRecipient) throw unavailable();
    return { accepted: true, leadId, channelId, accountId, whatsappRecipient, providerReference: proof.providerReference };
  }

  return { resolve, findDestination, send };
}
