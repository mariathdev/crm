import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateGraph } from '../workflow.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectAcceptedLegacyWorkflowSources } from './legacy-inventory.js';
import { legacyLeadCreationIssue } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$(?!\s)/;
const whatsappAccount = /^[0-9]+@(?:s\.whatsapp\.net|lid)$(?!\s)/;
const closed = new Set(['completed', 'cancelled', 'handed_off', 'failed']);
const active = new Set(['pending', 'processing', 'waiting_input', 'waiting_delay']);
const knownStates = new Set([...closed, ...active, 'uncertain']);
const uncertainLogs = new Set(['uncertain', 'error_branch', 'warning']);
const knownLogs = new Set(['started', 'completed', 'sent', 'waiting', 'success', 'input', 'skipped', 'cancelled', 'failed', ...uncertainLogs]);
const stepLogs = new Set(['sent', 'waiting', 'success', 'skipped', 'failed', 'error_branch']);
const effectNodes = new Set(['message', 'media', 'choice', 'http', 'ai', 'handoff', 'tag', 'stage']);
const runLimit = 200n;
const graphLimit = 24 * 1024 * 1024;
const contextLimit = 4 * 1024 * 1024;
const upstreamCodes = new Set(['LEGACY_PATH_INVALID', 'LEGACY_COPY_CHANGED', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID',
  'LEGACY_IDENTITY_INVALID', 'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH']);

const invalid = (code = 'LEGACY_WORKFLOW_INVALID') => Object.assign(
  new Error('As execuções legadas de automação não puderam ser inventariadas.'), { code });
const bounded = (field, size) => `CASE WHEN typeof(${field})='text' AND length(CAST(${field} AS BLOB))<=${size} THEN ${field} END`;
const json = (field, size) => `CAST(${bounded(field, size)} AS BLOB)`;
const readBigInts = statement => {
  statement.setReadBigInts(true);
  return statement;
};

function table(database, schema, name, required, optional = false) {
  const objects = database.prepare(`SELECT name, type FROM pragma_table_list WHERE schema=? AND lower(name)=?`).all(schema, name);
  if (!objects.length && optional) return null;
  if (objects.length !== 1 || objects[0].name !== name || objects[0].type !== 'table') throw invalid();
  const columns = new Set(database.prepare(`PRAGMA ${schema}.table_info(${name})`).all().map(row => row.name));
  if (required.some(column => !columns.has(column))) throw invalid();
  return columns;
}

function time(value) {
  try { return legacyUtcMillis(value); }
  catch { return null; }
}

function decode(bytes, decoder) {
  try { return bytes ? JSON.parse(decoder.decode(bytes)) : null; }
  catch { return null; }
  finally { bytes?.fill(0); }
}

function graphProof(bytes, decoder, { strict, persisted = false }) {
  const graph = decode(bytes, decoder);
  try {
    const checked = validateGraph(graph, { strict });
    if (!checked || (persisted && !isDeepStrictEqual(graph, checked))) return null;
    return { digest: createHash('sha256').update(JSON.stringify(checked)).digest('hex'), start: checked.start, nodes: checked.nodes };
  } catch { return null; }
}

function definitions(database, decoder) {
  const columns = table(database, 'main', 'workflows', ['id', 'graph_json', 'enabled', 'created_at', 'updated_at']);
  const account = columns.has('account') ? bounded('account', 480) : 'NULL';
  const rows = readBigInts(database.prepare(`SELECT ${bounded('w.id', 144)} AS id, enabled,
    ${json('graph_json', graphLimit)} AS graph, graph_json IS NULL AS draft, ${account} AS account,
    ${bounded('created_at', 160)} AS created_at, ${bounded('updated_at', 160)} AS updated_at,
    count(*) OVER(PARTITION BY w.id COLLATE BINARY) AS id_matches
    FROM main.workflows w ORDER BY w.id COLLATE BINARY`));
  const byId = new Map(), result = [];
  for (const row of rows.iterate()) {
    const ordinal = result.length + 1;
    const validId = uuid.test(row.id ?? '');
    if (row.id_matches > 1n) throw invalid();
    const enabled = row.enabled === 1n;
    const graph = graphProof(row.graph, decoder, { strict: enabled });
    const created = time(row.created_at), updated = time(row.updated_at);
    const codes = [];
    if (!validId) codes.push('workflow_id_invalid');
    if (row.enabled !== 1n && row.enabled !== 0n) codes.push('workflow_state_invalid');
    if (!graph && !(row.draft === 1n && row.enabled === 0n)) codes.push('workflow_graph_invalid');
    if (created === null || updated === null || updated < created) codes.push('workflow_time_invalid');
    result.push({ ordinal, state: codes.length ? 'requires_review' : enabled ? 'enabled' : 'disabled', codes });
    if (validId) byId.set(row.id, { ordinal, enabled, created, account: row.account, digest: graph?.digest, valid: codes.length === 0 });
  }
  return { byId, result };
}

function contactLookup(database, available) {
  if (!available) return { get: () => [], recipientIssue: () => 'run_recipient_route_unrecorded' };
  const columns = table(database, 'inbox', 'leads', ['id', 'channel', 'address']);
  const optedOut = table(database, 'inbox', 'opt_out', ['lead_id'], true)
    ? 'EXISTS(SELECT 1 FROM inbox.opt_out WHERE lead_id=l.id)' : 'NULL';
  const created = columns.has('created_at') ? bounded('l.created_at', 160) : 'NULL';
  const origin = columns.has('created_source') ? bounded('l.created_source', 80) : 'NULL';
  const handoff = columns.has('handoff') ? 'l.handoff' : 'NULL';
  const hasEvents = table(database, 'inbox', 'lead_events', [], true);
  const recordedEvents = hasEvents && ['lead_id', 'type', 'created_at'].every(column => hasEvents.has(column));
  const events = recordedEvents ? 'e.events, e.observed' : 'NULL AS events, NULL AS observed';
  const eventJoin = recordedEvents ? `LEFT JOIN (SELECT lead_id, count(*) AS events, min(${bounded('created_at', 160)}) AS observed
    FROM inbox.lead_events WHERE type COLLATE BINARY='created' GROUP BY lead_id) e ON e.lead_id=l.id` : '';
  const rows = readBigInts(database.prepare(`SELECT l.id, ${bounded('l.channel', 32)} AS channel,
    ${bounded('l.address', 480)} AS address, ${created} AS created_at,
    ${origin} AS origin, ${handoff} AS handoff, ${optedOut} AS opted_out, ${events}
    FROM inbox.leads l ${eventJoin} WHERE typeof(l.id)='integer' AND l.id IN (SELECT lead_id FROM main.workflow_runs)`));
  const index = new Map();
  for (const row of rows.iterate()) {
    if (!index.has(row.id)) index.set(row.id, []);
    index.get(row.id).push(row);
  }
  const knownRoutes = table(database, 'inbox', 'whatsapp_scoped_addresses', ['lead_id', 'scope', 'address'], true);
  const routes = knownRoutes && readBigInts(database.prepare(`SELECT ${bounded('address', 480)} AS address,
    address LIKE '%@s.whatsapp.net' AS preferred FROM inbox.whatsapp_scoped_addresses
    WHERE lead_id=? AND scope COLLATE BINARY=? ORDER BY preferred DESC LIMIT 2`));
  return {
    get: id => index.get(id) ?? [],
    recipientIssue(lead, channelId) {
      if (!whatsappAccount.test(lead.address ?? '')) return 'run_recipient_address_invalid';
      if (lead.address.endsWith('@s.whatsapp.net')) return null;
      if (!routes) return 'run_recipient_route_unrecorded';
      const [first, second] = routes.all(lead.id, channelId);
      if (!first) return 'run_recipient_route_missing';
      if (second && first.preferred === second.preferred) return 'run_recipient_route_ambiguous';
      return whatsappAccount.test(first.address ?? '') ? null : 'run_recipient_address_invalid';
    }
  };
}

function channelLookup(database, available) {
  if (!available) return () => [];
  table(database, 'channels', 'whatsapp_channels', ['id', 'account', 'archived', 'paused', 'created_at', 'updated_at']);
  const rows = readBigInts(database.prepare(`SELECT ${bounded('id', 144)} AS id, ${bounded('account', 480)} AS account,
    archived, paused, ${bounded('created_at', 160)} AS created_at, ${bounded('updated_at', 160)} AS updated_at
    FROM channels.whatsapp_channels`));
  const index = new Map(), ids = new Set();
  for (const row of rows.iterate()) {
    const validId = row.id === 'primary' || uuid.test(row.id ?? '');
    if (validId && ids.has(row.id)) throw invalid();
    if (validId) ids.add(row.id);
    if (!whatsappAccount.test(row.account ?? '')) continue;
    if (!index.has(row.account)) index.set(row.account, []);
    index.get(row.account).push({ ...row, validId });
  }
  return account => index.get(account) ?? [];
}

function logIndex(database) {
  if (!table(database, 'main', 'workflow_logs', ['id', 'run_id', 'flow_id', 'node_id', 'type', 'status', 'created_at'], true)) return null;
  const rows = readBigInts(database.prepare(`SELECT id, ${bounded('run_id', 144)} AS run_id, ${bounded('flow_id', 144)} AS flow_id,
    ${bounded('node_id', 320)} AS node_id, ${bounded('type', 40)} AS type, ${bounded('status', 80)} AS status,
    run_id IS NULL AS detached, type IS NULL AS no_type,
    ${bounded('created_at', 160)} AS created_at FROM main.workflow_logs ORDER BY id`));
  const byRun = new Map(), detached = new Set();
  for (const row of rows.iterate()) {
    if (row.detached === 1n && uuid.test(row.flow_id ?? '') && uncertainLogs.has(row.status)) detached.add(row.flow_id);
    if (!uuid.test(row.run_id ?? '')) continue;
    const prior = byRun.get(row.run_id);
    const wrongFlow = Boolean(prior && (prior.wrongFlow || prior.last.flow_id !== row.flow_id));
    const uncertain = Boolean(prior?.uncertain || uncertainLogs.has(row.status));
    const invalidId = typeof row.id !== 'bigint' || row.id < 1n || Boolean(prior && (prior.invalidId || prior.last.id >= row.id));
    const unrecognized = Boolean(prior?.unrecognized || !knownLogs.has(row.status));
    const starters = (prior?.starters ?? 0) + Number(row.status === 'started');
    const steps = (prior?.steps ?? 0n) + BigInt(stepLogs.has(row.status));
    const assisted = Boolean(prior?.assisted || row.type === 'ai' || row.type === 'handoff');
    byRun.set(row.run_id, { first: prior?.first ?? row, last: row, wrongFlow, uncertain, invalidId, unrecognized, starters, steps, assisted });
  }
  return { byRun, detached };
}

function contactAndChannelIssues(run, context, created, contacts, channels, continuation) {
  if (typeof run.lead_id !== 'bigint' || run.lead_id < 1n || run.lead_id > BigInt(Number.MAX_SAFE_INTEGER)) return ['run_lead_id_invalid'];
  const options = contacts.get(run.lead_id);
  if (options.length !== 1) return [options.length ? 'run_lead_ambiguous' : 'run_lead_missing'];
  const [lead] = options, codes = [];
  const leadCreated = time(lead.created_at);
  const creationIssue = legacyLeadCreationIssue(lead.events, lead.origin, lead.created_at, lead.observed);
  if (creationIssue) codes.push(`run_${creationIssue}`);
  if (leadCreated !== null && created !== null && leadCreated > created) codes.push('run_lead_newer_than_run');
  if (continuation && lead.opted_out !== 0n) codes.push(lead.opted_out === 1n ? 'run_lead_opted_out' : 'run_lead_opt_out_unrecorded');
  if (continuation && lead.handoff !== 0n) codes.push(lead.handoff === 1n ? 'run_lead_handoff' : 'run_lead_handoff_unrecorded');
  const channel = context?.channelId;
  if (lead.channel === 'demo' && run.account === 'demo') {
    if (channel != null && channel !== 'demo') codes.push('run_channel_reference_mismatch');
    return codes;
  }
  if (lead.channel !== 'whatsapp' || !whatsappAccount.test(run.account ?? '')) return [...codes, 'run_channel_kind_mismatch'];
  const matching = channels(run.account);
  if (matching.length !== 1) return [...codes, matching.length ? 'run_channel_ambiguous' : 'run_channel_missing'];
  const [bound] = matching;
  if (!bound.validId) return [...codes, 'run_channel_invalid'];
  if (channel != null && channel !== bound.id) codes.push('run_channel_reference_mismatch');
  if (continuation && (bound.archived !== 0n || bound.paused !== 0n)) codes.push('run_channel_unavailable');
  const channelCreated = time(bound.created_at), changed = time(bound.updated_at);
  if (channelCreated === null || changed === null || channelCreated > changed) codes.push('run_channel_time_invalid');
  else if (created !== null && changed > created) codes.push('run_channel_updated_after_start');
  const routeIssue = contacts.recipientIssue(lead, bound.id);
  if (routeIssue) codes.push(routeIssue);
  return codes;
}

function waitIssue(run, state, graph, context, evidence, created, updated) {
  if (!evidence) return 'run_wait_evidence_missing';
  const { first, last, starters } = evidence;
  const started = time(first.created_at), logged = time(last.created_at);
  if (starters !== 1 || first.status !== 'started' || first.no_type !== 1n || first.node_id !== graph?.start
    || started === null || started < created || started > updated || logged === null || started > logged) {
    return 'run_start_evidence_unverified';
  }
  const node = graph?.nodes.find(item => item.id === last.node_id);
  if (evidence.assisted) return 'run_ai_wait_requires_review';
  if (!node || run.steps === 0n) return 'run_wait_evidence_incompatible';
  if (evidence.steps !== run.steps) return 'run_wait_history_incomplete';
  if (state === 'waiting_input') {
    if (context?._aiAwaitingReply === true) return 'run_ai_wait_requires_review';
    return node.type === 'choice' && last.type === 'choice' && last.status === 'sent' && run.node_id === node.id
      && run.due_missing === 1n && logged <= updated ? null : 'run_wait_evidence_incompatible';
  }
  const due = time(run.due_at);
  if (node.type === 'ai' || graph.nodes.some(item => item.id === run.node_id && item.type === 'ai' && context?._aiNode === item.id)) {
    return 'run_ai_wait_requires_review';
  }
  return node.type === 'delay' && last.type === 'delay' && last.status === 'waiting'
    && (run.no_node === 1n ? node.next === null : run.node_id !== null && run.node_id === node.next)
    && due !== null && due > updated && due - node.seconds * 1000 >= started
    && due - updated <= node.seconds * 1000 && logged >= updated
    ? null : 'run_wait_evidence_incompatible';
}

function runs(database, decoder, flows, sources, logs) {
  const columns = table(database, 'main', 'workflow_runs',
    ['id', 'flow_id', 'lead_id', 'account', 'snapshot', 'node_id', 'status', 'due_at', 'context', 'steps', 'created_at', 'updated_at'], true);
  if (!columns) return null;
  const contacts = contactLookup(database, sources.inbox?.status === 'present');
  const channels = channelLookup(database, sources.channels?.status === 'present');
  const rows = readBigInts(database.prepare(`SELECT ${bounded('r.id', 144)} AS id, ${bounded('flow_id', 144)} AS flow_id, lead_id,
    ${bounded('account', 480)} AS account, ${json('snapshot', graphLimit)} AS snapshot, ${bounded('node_id', 320)} AS node_id,
    node_id IS NULL AS no_node, ${bounded('status', 80)} AS status, ${bounded('due_at', 160)} AS due_at, due_at IS NULL AS due_missing,
    ${json('context', contextLimit)} AS context, steps, ${bounded('created_at', 160)} AS created_at, ${bounded('updated_at', 160)} AS updated_at,
    count(*) OVER(PARTITION BY r.id COLLATE BINARY) AS id_matches,
    count(*) OVER(PARTITION BY status COLLATE BINARY IN ('pending','processing','waiting_input','waiting_delay'),
      lead_id, account COLLATE BINARY) AS peers FROM main.workflow_runs r ORDER BY r.id COLLATE BINARY`));
  const result = [];
  for (const row of rows.iterate()) {
    const ordinal = result.length + 1, codes = [];
    const state = knownStates.has(row.status) ? row.status : 'unknown';
    const graph = graphProof(row.snapshot, decoder, { strict: true, persisted: true });
    const context = decode(row.context, decoder);
    const flow = flows.get(row.flow_id), evidence = logs?.byRun.get(row.id);
    const created = time(row.created_at), updated = time(row.updated_at);
    if (row.id_matches > 1n) throw invalid();
    if (!uuid.test(row.id ?? '')) codes.push('run_id_invalid');
    if (state === 'unknown') codes.push('run_status_invalid');
    if (!graph) codes.push('run_snapshot_invalid');
    if (row.no_node === 0n && !graph?.nodes.some(node => node.id === row.node_id)) codes.push('run_node_missing');
    if (!context || typeof context !== 'object' || Array.isArray(context)) codes.push('run_context_invalid');
    if (created === null || updated === null || updated < created) codes.push('run_time_invalid');
    if (typeof row.steps !== 'bigint' || row.steps < 0n || row.steps > runLimit) codes.push('run_steps_invalid');
    if (!flow) codes.push('run_workflow_missing');
    else if (!flow.valid || (created !== null && flow.created > created)) codes.push('run_workflow_provenance_invalid');
    else if (graph && flow.digest !== graph.digest) codes.push('run_definition_changed');
    if (evidence && (evidence.wrongFlow || evidence.invalidId || evidence.last.flow_id !== row.flow_id)) codes.push('run_log_provenance_invalid');
    if (evidence?.unrecognized) codes.push('run_log_state_unrecognized');
    const currentNode = graph?.nodes.find(node => node.id === row.node_id);
    // The worker could be awaiting an effect when cancelLead changed the row to cancelled.
    const cancelledDuringEffect = state === 'cancelled' && row.steps > 0n && effectNodes.has(currentNode?.type)
      && (currentNode.type === 'ai' || !evidence || evidence.steps < row.steps || evidence.wrongFlow || evidence.invalidId || evidence.unrecognized);
    const uncertain = state === 'processing' || state === 'uncertain' || evidence?.uncertain
      || cancelledDuringEffect || context?._aiInterrupted === true || context?._humanRequested === true || Boolean(context?._aiResult);
    let disposition = uncertain ? 'effect_uncertain' : closed.has(state) ? 'closed' : 'requires_review';
    if (uncertain) codes.push(cancelledDuringEffect ? 'run_cancelled_effect_unconfirmed' : 'run_effect_requires_reconciliation');
    const continuation = active.has(state) || state === 'uncertain';
    codes.push(...contactAndChannelIssues(row, context, created, contacts, channels, continuation));
    if (continuation) {
      if (flow && !flow.enabled) codes.push('run_workflow_disabled');
      if (logs?.detached.has(row.flow_id)) codes.push('run_workflow_unbound_effect_requires_review');
      if (flow && (flow.account === null || (flow.account && row.account !== 'demo' && flow.account !== row.account))) {
        codes.push('run_workflow_channel_unverified');
      }
      if (active.has(state) && row.peers > 1n) codes.push('run_parallel_active');
      if (context?._handoffContinuation === true) codes.push('run_handoff_continuation_requires_review');
      if (state === 'pending') codes.push('run_pending_requires_review');
      if (state === 'waiting_delay' || state === 'waiting_input') {
        const issue = waitIssue(row, state, graph, context, evidence, created, updated);
        if (issue) codes.push(issue);
        if (!codes.length) disposition = 'wait_corroborated';
      }
    }
    result.push({ ordinal, ...(flow && { workflowOrdinal: flow.ordinal }), state, disposition, codes });
  }
  return result;
}

function inspect(database, sources) {
  const encoding = database.prepare('PRAGMA main.encoding').get().encoding;
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  const flows = definitions(database, decoder);
  const logs = logIndex(database);
  for (const flowId of logs?.detached ?? []) {
    const flow = flows.byId.get(flowId);
    if (flow) {
      const row = flows.result[flow.ordinal - 1];
      row.state = 'requires_review';
      row.codes.push('workflow_unbound_effect_requires_review');
    }
  }
  const executions = runs(database, decoder, flows.byId, sources, logs);
  return { workflows: flows.result, runs: executions ?? [], runSource: executions ? 'present' : 'unrecorded' };
}

/** Inventory execution evidence without opening the workflow engine, transports or session keys. */
export async function inventoryLegacyWorkflows(directory, acceptedInventory) {
  try {
    const manifest = structuredClone(acceptedInventory);
    const { manifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
    const workspaces = [];
    for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
      const find = name => databases.find(({ file }) => file === name || file.endsWith(`/${name}`));
      const sources = { workflow: find('workflows.sqlite'), inbox: find('inbox.sqlite'), channels: find('channels.sqlite') };
      const status = sources.workflow?.status === 'present' ? 'ready' : provisioned ? 'absent' : 'unprovisioned';
      const evidence = status === 'ready' ? await inspectAcceptedLegacyWorkflowSources(directory, workspaceId, sources,
        database => inspect(database, sources)) : { workflows: [], runs: [], runSource: 'absent' };
      const totals = { workflows: evidence.workflows.length, runs: evidence.runs.length, closed: 0,
        effect_uncertain: 0, requires_review: 0, wait_corroborated: 0 };
      for (const { disposition } of evidence.runs) totals[disposition] += 1;
      workspaces.push({ workspaceId, status, ...evidence, totals });
    }
    return { sourceManifestSha256: manifestSha256, workspaces, workersPaused: true, effectsPaused: true };
  } catch (error) {
    let code;
    try {
      const candidate = error?.code;
      if (upstreamCodes.has(candidate)) code = candidate;
    } catch { /* Opaque errors stay outside the inventory report. */ }
    throw invalid(code);
  }
}
