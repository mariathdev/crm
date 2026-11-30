const conditionFields = new Set(['tag', 'stage', 'pipeline_id']);

function effectFieldsComplete({ type, label, stageId, body }) {
  if (type === 'stage') return Boolean(stageId?.trim());
  if (type === 'message') return typeof body === 'string' && Boolean(body.trim()) && body.isWellFormed();
  return typeof label === 'string' && Boolean(label.trim()) && label.isWellFormed()
    && !/[\u0000-\u001f\u007f]/.test(label);
}

function effectPath(byId, start, covered) {
  const steps = [];
  let tags = 0, stage = false, message = false;
  const visited = new Set();
  for (let id = start; id; ) {
    if (visited.has(id)) return null;
    visited.add(id);
    const node = byId.get(id);
    if (!node) return null;
    covered.add(id);
    if (node.type === 'stop') break;
    if (node.type === 'tag') {
      tags += 1;
      if (tags > 10) return null;
    } else if (node.type === 'stage' && !stage) {
      stage = true;
    } else if (node.type === 'message' && !message && !node.quickId && !node.audioId) {
      message = true;
    } else return null;
    steps.push(node);
    id = node.next;
  }
  return steps.length ? { steps, tagSteps: tags, tags: tags > 0, stage, message } : null;
}

export function localWorkflowPlan(graph) {
  if (!graph?.nodes?.length || graph.nodes.length > 27) return null;
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const first = byId.get(graph.start);
  if (!first || byId.size !== graph.nodes.length) return null;
  const delay = first.type === 'delay' ? first.seconds : null;
  const initial = delay === null ? first : byId.get(first.next);
  const condition = initial?.type === 'condition' ? initial : null;
  if (condition && !conditionFields.has(condition.field)) return null;
  const starts = condition ? [condition.yes, condition.no] : [initial?.id];
  const covered = new Set([first.id]);
  if (condition) covered.add(condition.id);
  const paths = starts.map(start => effectPath(byId, start, covered));
  if (!paths.every(Boolean)) return null;
  if (delay !== null && paths.some(path => path.message)) return null;
  const conditionComplete = !condition || ['exists', 'not_exists'].includes(condition.operator) || Boolean(condition.value?.trim());
  const fieldsComplete = conditionComplete && paths.every(path => path.steps.every(effectFieldsComplete));
  return { paths, condition, delay, fieldsComplete, connected: covered.size === byId.size };
}
