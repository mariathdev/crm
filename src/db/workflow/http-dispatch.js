import { withWorkspaceTransaction } from '../core/postgres.js';

const leaseSeconds = 30;

function confirmedReference(reply, command) {
  if (reply?.accepted !== true || ['id', 'workspaceId', 'attemptId', 'connectionId', 'registrationRevision', 'signal']
    .some(field => reply[field] !== command[field])) return null;
  return typeof reply.reference === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(reply.reference) ? reply.reference : null;
}

export function createWorkflowHttpDispatch({ pool, outbox, timeoutMs = 8000 }) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) {
    throw new TypeError('Prazo de publicação de automação inválido.');
  }
  const transaction = (workspaceId, operation) => withWorkspaceTransaction(pool, workspaceId, operation);
  return async function dispatch(workspaceId, authorize, send) {
    const reservation = await transaction(workspaceId, tx => outbox.claim(tx, workspaceId, authorize));
    if (!reservation) return null;
    const { id, attemptId, target, state } = reservation;
    if (state === 'cancelled') return { id, state };
    const command = Object.freeze({ id, workspaceId, attemptId, ...target });
    const controller = new AbortController();
    let checked = false, approved = false, denied = false, timer, reference = null;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { resolve(null); controller.abort(); }, timeoutMs);
    });
    const authorizeTransport = async () => {
      if (checked || controller.signal.aborted) return false;
      checked = true;
      const allowed = await transaction(workspaceId, tx => outbox.maySend(tx, workspaceId, reservation, authorize, leaseSeconds));
      if (controller.signal.aborted) return false;
      approved = allowed;
      denied = !allowed;
      return approved;
    };
    try {
      const reply = await Promise.race([send(command, authorizeTransport, controller.signal), deadline]);
      if (approved && !controller.signal.aborted) reference = confirmedReference(reply, command);
    } catch { /* O receptor pode concluir o efeito antes de perder a resposta. */ }
    finally { clearTimeout(timer); }
    const outcome = reference ? 'confirmed' : denied ? 'cancelled' : 'uncertain';
    const changed = await transaction(workspaceId, tx => outbox.finish(tx, workspaceId, reservation, outcome, reference));
    return changed ? { id, state: outcome } : null;
  };
}
