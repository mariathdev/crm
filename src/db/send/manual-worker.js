import { isCanonicalWhatsAppPhoneAddress } from '../../leads/contacts.js';
import { canAccessLead, hasPermission } from '../../auth/permissions.js';

/** Read the current membership, resource and destination under the caller's transaction. */
export function createManualSendAuthorization({ findActor, findLead, findDestination, isSuppressed, capability = 'inbox.reply' }) {
  if (![findActor, findLead, findDestination, isSuppressed].every(read => typeof read === 'function')) {
    throw new TypeError('Informe os leitores de autorização para o envio manual.');
  }

  return async ({ tx, workspaceId, actorId, leadId, channelId, accountId, whatsappRecipient }) => {
    const scope = { tx, workspaceId };
    const actor = await findActor({ ...scope, actorId });
    if (actor?.id !== actorId || actor.active !== true) return 'membership_inactive';
    if (!hasPermission(actor, capability)) return 'reply_denied';
    const lead = await findLead({ ...scope, leadId, actor });
    if (String(lead?.id) !== leadId || !canAccessLead(actor, lead)) return 'lead_out_of_scope';

    if (lead.channel === 'whatsapp'
      ? !isCanonicalWhatsAppPhoneAddress(whatsappRecipient) || lead.address !== whatsappRecipient
      : whatsappRecipient !== undefined) return 'destination_unavailable';

    const destination = await findDestination({ ...scope, lead, leadId, channelId, accountId });
    if (destination?.channelId !== channelId || destination.accountId !== accountId || destination.ready !== true) {
      return 'destination_unavailable';
    }
    if (await isSuppressed({ ...scope, lead, leadId, channelId, accountId }) !== false) return 'suppressed';
    return null;
  };
}

/** A started attempt records the only call this worker can make for the intent. */
export function createManualSendWorker({ repository, authorize, send, onReconciled }) {
  if (typeof authorize !== 'function' || typeof send !== 'function') {
    throw new TypeError('Informe a autorização e o transporte para o executor.');
  }

  return async function runManualSend(workspaceId, reservation) {
    if (await repository.reconcileExpired(workspaceId)) onReconciled?.();
    const claim = await repository.reserveNext(workspaceId, reservation);
    if (!claim) return null;

    const attempt = await repository.startAttempt(workspaceId, claim, authorize);
    if (!attempt || attempt.state === 'blocked') return attempt;
    const { jobId, attemptId, job } = attempt;
    const identity = { jobId, attemptId, leaseId: claim.leaseId };
    const recordUncertain = async () => {
      const marked = await repository.markUncertain(workspaceId, identity);
      const state = marked ? 'uncertain' : await repository.attemptState(workspaceId, identity);
      return state ? { jobId, attemptId, state } : null;
    };

    try {
      const receipt = await send({ ...job, workspaceId, attemptId });
      if (await repository.confirmReceipt(workspaceId, identity, receipt)) return { jobId, attemptId, state: 'confirmed' };
    } catch {
      return recordUncertain();
    }
    return recordUncertain();
  };
}
