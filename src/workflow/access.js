import { hasPermission } from '../auth/permissions.js';

export class WorkflowAccessError extends Error {
  constructor() {
    super('Seu acesso não permite criar ou alterar as configurações de integrações deste fluxo.');
    this.status = 403;
    this.code = 'permission_denied';
  }
}
const clone = value => structuredClone(value);
const deny = () => { throw new WorkflowAccessError(); };
const layoutAndConnections = ['x', 'y', 'next', 'error'];

/** Return an independent API view; integration request data can contain credentials in every field. */
export function visibleWorkflow(user, flow) {
  const result = clone(flow);
  if (hasPermission(user, 'integrations.manage')) return result;
  if (!Array.isArray(result?.graph?.nodes)) return result;
  for (const node of result.graph.nodes) {
    if (node?.type !== 'http') continue;
    node.url = '';
    node.headers = {};
    node.body = '';
    node.credentialsHidden = true;
  }
  return result;
}

function containsRequestData(node) {
  if (node.url !== undefined && node.url !== '') return true;
  if (node.body !== undefined && node.body !== '') return true;
  return node.headers !== undefined && (!node.headers || typeof node.headers !== 'object' || Array.isArray(node.headers) || Object.keys(node.headers).length !== 0);
}

/** Restore protected HTTP configuration before graph validation, allowing a redacted form to save safely.
 * Route authorization separately requires automations.manage for creation and updates.
 */
export function prepareWorkflowInput(user, input, existingFlow) {
  if (hasPermission(user, 'integrations.manage')) return input;
  const result = clone(input);
  if (!Array.isArray(result?.graph?.nodes)) return result;
  const previousNodes = new Map((Array.isArray(existingFlow?.graph?.nodes) ? existingFlow.graph.nodes : []).map(node => [node?.id, node]));
  result.graph.nodes = result.graph.nodes.map(node => {
    if (node?.type !== 'http') return node;
    const previous = previousNodes.get(node.id);
    // An ID belonging to another kind of block does not authorize creating an integration.
    if (previous?.type !== 'http' || containsRequestData(node)) deny();
    const preserved = clone(previous);
    delete preserved.credentialsHidden;
    for (const field of layoutAndConnections) if (Object.hasOwn(node, field)) preserved[field] = clone(node[field]);
    return preserved;
  });
  return result;
}
