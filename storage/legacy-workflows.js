import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { validateGraph, validateWorkflowTrigger } from '../workflow.js';
import { isLegacyChannelId, isLegacyWhatsAppAccount, readLegacyChannelRows } from './legacy-channel-source.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectAcceptedLegacyWorkflowSources } from './legacy-inventory.js';
import { legacyLeadCreationIssue } from './legacy-operations-source.js';
import { legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';
import { corroborateWorkflowLogs, corroborateWorkflowReservations, decodeWorkflowReservation } from './workflow-event-evidence.js';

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
export const maxWorkflowDefinitionBytes = 26 * 1024 * 1024;
export const maxWorkflowRunBytes = 30 * 1024 * 1024;
export const legacyWorkflowDefinitionPlanSha256 = manifestSha256 =>
  createHash('sha256').update(JSON.stringify(['follow-leadz.crm.workflow-definitions', 1, manifestSha256])).digest('hex');
export const legacyWorkflowDefinitionFingerprint = (bytes, flags) => createHash('sha256').update(JSON.stringify([
  flags.historicalEnabled, flags.graphState, flags.webhookBinding, flags.triggersPaused, flags.effectsPaused
])).update(bytes).digest('hex');
export const legacyWorkflowRunFingerprint = (bytes, flags) => createHash('sha256').update(JSON.stringify([
  flags.state, flags.disposition, flags.workersPaused, flags.effectsPaused
])).update(bytes).digest('hex');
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

function definitionRows(database, privateFields = false, schema = 'main') {
  const columns = table(database, schema, 'workflows', ['id', 'graph_json', 'enabled', 'created_at', 'updated_at',
    ...(privateFields ? ['name', 'trigger_json'] : [])]);
  const account = columns.has('account') ? (privateFields ? json('account', 480) : bounded('account', 480)) : 'NULL';
  return readBigInts(database.prepare(`SELECT ${bounded('w.id', 144)} AS id, enabled,
    ${json('graph_json', graphLimit)} AS graph, graph_json IS NULL AS draft, ${account} AS account,
    ${bounded('created_at', 160)} AS created_at, ${bounded('updated_at', 160)} AS updated_at,
    count(*) OVER(PARTITION BY w.id COLLATE BINARY) AS id_matches${privateFields
      ? `, ${json('name', 400)} AS name, ${json('trigger_json', 65536)} AS trigger,
        ${columns.has('account') ? 'account IS NULL' : '1'} AS account_missing` : ''}
    FROM ${schema}.workflows w ORDER BY w.id COLLATE BINARY`));
}

function* definitionEvidence(database, decoder, schema) {
  let ordinal = 0;
  for (const row of definitionRows(database, false, schema).iterate()) {
    ordinal += 1;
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
    const report = { ordinal, state: codes.length ? 'requires_review' : enabled ? 'enabled' : 'disabled', codes };
    yield { row, validId, created, enabled, graph, report };
  }
}

function definitions(database, decoder) {
  const byId = new Map(), result = [];
  for (const { row, validId, created, enabled, graph, report } of definitionEvidence(database, decoder, 'main')) {
    result.push(report);
    if (validId) byId.set(row.id, { ordinal: report.ordinal, enabled, created, account: row.account,
      digest: graph?.digest, valid: report.codes.length === 0 });
  }
  return { byId, result };
}

/** Project only agent coordinates from the same validated graph used by the workflow inventory. */
export function* readLegacyWorkflowAgentReferences(database) {
  const decoder = new TextDecoder(database.prepare('PRAGMA workflows.encoding').get().encoding, { fatal: true, ignoreBOM: true });
  for (const { report, graph } of definitionEvidence(database, decoder, 'workflows')) {
    const references = [];
    graph?.nodes.forEach((node, index) => {
      if (node.type === 'ai') references.push({ nodeOrdinal: index + 1, agentId: node.agentId });
    });
    if (references.length || report.codes.includes('workflow_graph_invalid')) yield { ...report, references };
  }
}

function decodeText(bytes, decoder) {
  try { return bytes ? decoder.decode(bytes) : null; }
  catch { return null; }
  finally { bytes?.fill(0); }
}

const privateKeys = ['id', 'name', 'account', 'graph', 'trigger', 'createdAt', 'updatedAt'];

/** Check the private format before use. The dedicated inbound webhook credential is outside this format. */
export function legacyWorkflowDefinitionMetadata(payload, enabled) {
  const { id, name, account, graph, trigger, createdAt, updatedAt } = payload ?? {};
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== privateKeys.length
    || !privateKeys.every(key => Object.hasOwn(payload, key)) || typeof id !== 'string' || !uuid.test(id)
    || typeof name !== 'string' || !name.trim() || name.length > 100 || !name.isWellFormed()
    || (account !== null && (typeof account !== 'string' || account.length > 120 || !account.isWellFormed()))
    || typeof enabled !== 'boolean' || !trigger || typeof trigger !== 'object' || Array.isArray(trigger)) return null;
  const created = time(createdAt), updated = time(updatedAt);
  if (created === null || updated === null || updated < created) return null;
  try {
    if (graph !== null && !isDeepStrictEqual(graph, validateGraph(graph, { strict: enabled }))) return null;
    if (enabled && graph === null) return null;
    const { type, keyword } = validateWorkflowTrigger(trigger);
    if (trigger.type !== type || (trigger.keyword ?? '') !== keyword
      || Object.keys(trigger).some(key => key !== 'type' && key !== 'keyword')) return null;
    return { historicalEnabled: enabled, graphState: graph === null ? 'draft' : 'configured',
      webhookBinding: type === 'webhook' ? 'rotation_required' : 'not_applicable', triggersPaused: true, effectsPaused: true };
  } catch { return null; }
}

function projectDefinitionGraph(graph, enabled) {
  if (graph === null) return null;
  try { return validateGraph(graph, { strict: enabled }); }
  catch { return null; }
}

async function scanPrivateDefinitions(database, count, consume, active, track) {
  const decoder = new TextDecoder(database.prepare('PRAGMA main.encoding').get().encoding, { fatal: true, ignoreBOM: true });
  let ordinal = 0;
  for (const row of definitionRows(database, true).iterate()) {
    if (!active() || row.id_matches > 1n) throw invalid();
    ordinal += 1;
    const enabled = row.enabled === 1n;
    const graph = projectDefinitionGraph(decode(row.graph, decoder), enabled), trigger = decode(row.trigger, decoder);
    const name = decodeText(row.name, decoder), account = decodeText(row.account, decoder);
    const payload = { id: row.id, name, account, graph, trigger, createdAt: row.created_at, updatedAt: row.updated_at };
    const shape = (row.enabled === 0n || row.enabled === 1n) && (graph !== null || row.draft === 1n)
      && (account !== null || row.account_missing === 1n);
    const metadata = shape && legacyWorkflowDefinitionMetadata(payload, enabled);
    const bytes = metadata ? Buffer.from(JSON.stringify(payload)) : null;
    track(bytes);
    try {
      const available = bytes && bytes.length <= maxWorkflowDefinitionBytes;
      await consume(available ? { ordinal, metadata, bytes } : { ordinal, code: 'workflow_definition_requires_review' });
      if (!active()) throw invalid();
    } finally {
      bytes?.fill(0);
      track(null);
    }
  }
  if (ordinal !== count) throw invalid();
}

function workflowSources(databases) {
  const find = name => databases.find(({ file }) => file === name || file.endsWith(`/${name}`));
  return { workflow: find('workflows.sqlite'), inbox: find('inbox.sqlite'), channels: find('channels.sqlite') };
}

async function prepareWorkflowSource(directory, inventory, workspaceId, ...tableNames) {
  if (!isPostgresWorkspaceId(workspaceId)) throw invalid();
  const manifest = structuredClone(inventory);
  const { manifestSha256: sourceManifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
  const company = manifest.workspaces.find(({ id }) => id === workspaceId);
  if (!company) throw invalid();
  const sources = workflowSources(company.databases);
  const { workflow } = sources;
  const status = workflow?.status === 'present' ? 'ready' : company.provisioned ? 'absent' : 'unprovisioned';
  const tables = workflow?.tables?.filter(({ name }) => tableNames.includes(name)) ?? [];
  const count = tables.reduce((total, table) => total + Number(table.rows), 0);
  if (!Number.isInteger(count) || count < 0 || count > 2_147_483_647) throw invalid();
  const selection = Object.freeze({ workspaceId, sourceManifestSha256, workflowPlanSha256: legacyWorkflowDefinitionPlanSha256(sourceManifestSha256) });
  return { selection, status: status === 'ready' && !tables.length ? 'unrecorded' : status, count, sources };
}

async function withWorkflowScan(directory, scope, sources, scanner, use) {
  if (typeof use !== 'function') throw invalid();
  return inspectAcceptedLegacyWorkflowSources(directory, scope.selection.workspaceId, sources, async database => {
    let active = true, busy = false, borrowed;
    try {
      return await use(async consume => {
        if (!active || busy || typeof consume !== 'function') throw invalid();
        busy = true;
        try { await scanner(database, scope.count, consume, () => active, bytes => { borrowed = bytes; }); }
        finally { busy = false; }
      });
    } finally {
      active = false;
      borrowed?.fill(0);
    }
  });
}

/** Read private definitions in the inventory's ordinal order and on a single frozen source lease. */
export async function prepareLegacyWorkflowDefinitionSource(directory, inventory, workspaceId) {
  const scope = await prepareWorkflowSource(directory, inventory, workspaceId, 'workflows');
  const { selection, status, count } = scope;
  return { selection, status, count, withDefinitions(use) {
    if (status !== 'ready') throw invalid();
    return withWorkflowScan(directory, scope, { workflow: scope.sources.workflow }, scanPrivateDefinitions, use);
  } };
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
  const rows = readLegacyChannelRows(database, 'channels');
  if (!rows) throw invalid();
  const index = new Map(), ids = new Set();
  for (const row of rows) {
    const validId = isLegacyChannelId(row.id);
    if (validId && ids.has(row.id)) throw invalid();
    if (validId) ids.add(row.id);
    if (!isLegacyWhatsAppAccount(row.account)) continue;
    if (!index.has(row.account)) index.set(row.account, []);
    index.get(row.account).push({ ...row, validId });
  }
  return account => index.get(account) ?? [];
}

function logIndex(database, collect = false) {
  if (!table(database, 'main', 'workflow_logs', ['id', 'run_id', 'flow_id', 'node_id', 'type', 'status', 'created_at'], true)) return null;
  const rows = readBigInts(database.prepare(`SELECT id, ${bounded('run_id', 144)} AS run_id, ${bounded('flow_id', 144)} AS flow_id,
    ${bounded('node_id', 320)} AS node_id, ${bounded('type', 40)} AS type, ${bounded('status', 80)} AS status,
    run_id IS NULL AS detached, type IS NULL AS no_type, node_id IS NULL AS no_node,
    ${bounded('created_at', 160)} AS created_at${collect ? ', count(*) OVER(PARTITION BY id) AS id_matches' : ''}
    FROM main.workflow_logs ORDER BY id`));
  const byRun = new Map(), detached = new Set(), entries = [];
  for (const row of rows.iterate()) {
    if (collect) {
      if (row.id_matches > 1n) throw invalid();
      entries.push({ ordinal: entries.length + 1, runId: row.run_id, flowId: row.flow_id, nodeId: row.node_id, kind: row.type,
        state: row.status, detached: row.detached === 1n, kindMissing: row.no_type === 1n, nodeMissing: row.no_node === 1n,
        at: typeof row.id === 'bigint' && row.id > 0n ? time(row.created_at) : null });
    }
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
  return { byRun, detached, entries };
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

function* runs(database, decoder, flows, sources, logs) {
  const columns = table(database, 'main', 'workflow_runs',
    ['id', 'flow_id', 'lead_id', 'account', 'snapshot', 'node_id', 'status', 'due_at', 'context', 'steps', 'created_at', 'updated_at'], true);
  if (!columns) return;
  const contacts = contactLookup(database, sources.inbox?.status === 'present');
  const channels = channelLookup(database, sources.channels?.status === 'present');
  const rows = readBigInts(database.prepare(`SELECT ${bounded('r.id', 144)} AS id, ${bounded('flow_id', 144)} AS flow_id, lead_id,
    ${bounded('account', 480)} AS account, ${json('snapshot', graphLimit)} AS snapshot, ${bounded('node_id', 320)} AS node_id,
    node_id IS NULL AS no_node, ${bounded('status', 80)} AS status, ${bounded('due_at', 160)} AS due_at, due_at IS NULL AS due_missing,
    ${json('context', contextLimit)} AS context, steps, ${bounded('created_at', 160)} AS created_at, ${bounded('updated_at', 160)} AS updated_at,
    count(*) OVER(PARTITION BY r.id COLLATE BINARY) AS id_matches,
    count(*) OVER(PARTITION BY status COLLATE BINARY IN ('pending','processing','waiting_input','waiting_delay'),
      lead_id, account COLLATE BINARY) AS peers FROM main.workflow_runs r ORDER BY r.id COLLATE BINARY`));
  let ordinal = 0;
  for (const row of rows.iterate()) {
    ordinal += 1;
    const codes = [];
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
    yield { row, graph, context, report: { ordinal, ...(flow && { workflowOrdinal: flow.ordinal }), state, disposition, codes } };
  }
}

function reservationRows(database, decoder) {
  if (!table(database, 'main', 'workflow_events', ['event_key', 'created_at'], true)) return null;
  const rows = readBigInts(database.prepare(`SELECT ${json('e.event_key', 16384)} AS event_key,
    ${bounded('e.created_at', 160)} AS created_at, count(*) OVER(PARTITION BY e.event_key COLLATE BINARY) AS key_matches
    FROM main.workflow_events e ORDER BY e.event_key COLLATE BINARY`));
  const items = [];
  for (const row of rows.iterate()) {
    if (row.key_matches > 1n) throw invalid();
    const timestamp = time(row.created_at);
    const at = timestamp !== null && new Date(timestamp).toISOString() === row.created_at ? timestamp : null;
    items.push({ ordinal: items.length + 1, createdAt: row.created_at, timestamp, at,
      ...decodeWorkflowReservation(decodeText(row.event_key, decoder)) });
  }
  return items;
}

function inboxEventEvidence(database, available) {
  const required = ['lead_id', 'direction', 'external_id', 'created_at', 'account'];
  const columns = available && table(database, 'inbox', 'messages', [], true);
  const recorded = columns && required.every(column => columns.has(column));
  const fields = `m.lead_id, ${bounded('m.created_at', 160)} AS created_at, ${bounded('m.account', 480)} AS account,
    m.account IS NULL AS account_missing, ${bounded('l.channel', 32)} AS channel`;
  const inbound = `FROM inbox.messages m JOIN inbox.leads l ON l.id=m.lead_id
    WHERE typeof(m.lead_id)='integer' AND m.direction COLLATE BINARY='in'`;
  const scoped = recorded && readBigInts(database.prepare(`SELECT ${fields} ${inbound}
    AND m.lead_id=? AND m.external_id COLLATE BINARY=? LIMIT 2`));
  const webhookRows = recorded && columns.has('raw_external_id') && readBigInts(database.prepare(
    `SELECT ${fields}, ${bounded('m.raw_external_id', 16384)} AS event_key ${inbound} AND m.raw_external_id GLOB 'webhook:*'`));
  const webhooks = new Map();
  // Read webhook messages once. The raw external ID has no lookup index in the legacy schema.
  for (const row of webhookRows?.iterate?.() ?? []) {
    if (!row.event_key) continue;
    const entries = webhooks.get(row.event_key) ?? [];
    if (!entries.length) webhooks.set(row.event_key, entries);
    if (entries.length < 2) entries.push(row);
  }
  const scopeMatches = (message, address) => address === 'demo'
    ? message.channel === 'demo' && (message.account_missing === 1n || message.account === 'demo')
    : message.channel === 'whatsapp' && message.account === address;
  return {
    inbound(event) {
      if (!scoped) return 'event_inbox_unrecorded';
      const options = scoped.all(BigInt(event.leadId), event.eventId);
      if (options.length !== 1) return options.length ? 'event_inbox_ambiguous' : 'event_inbox_missing';
      const [message] = options;
      const at = time(message.created_at);
      return scopeMatches(message, event.address) && at !== null && at <= event.at ? null : 'event_inbox_scope_or_time_unverified';
    },
    webhook(event, run) {
      if (!webhookRows) return 'event_webhook_inbox_unrecorded';
      const options = webhooks.get(`webhook:${event.flowId}:${event.eventId}`) ?? [];
      if (options.length !== 1) return options.length ? 'event_webhook_inbox_ambiguous' : 'event_webhook_inbox_missing';
      const [message] = options;
      const at = time(message.created_at);
      return message.lead_id.toString() === run.leadId && scopeMatches(message, run.address)
        && at !== null && at >= event.at && at <= run.at ? null : 'event_webhook_inbox_scope_or_time_unverified';
    }
  };
}

const unverifiedRunOrigins = new Set(['run_id_invalid', 'run_status_invalid', 'run_snapshot_invalid', 'run_time_invalid',
  'run_workflow_missing', 'run_workflow_provenance_invalid', 'run_lead_id_invalid', 'run_lead_missing', 'run_lead_ambiguous',
  'run_lead_creation_ambiguous', 'run_lead_creation_unverified', 'run_lead_newer_than_run', 'run_channel_kind_mismatch',
  'run_channel_missing', 'run_channel_ambiguous', 'run_channel_invalid', 'run_channel_reference_mismatch',
  'run_channel_time_invalid', 'run_channel_updated_after_start']);

function inspect(database, sources, includeEvents) {
  const encoding = database.prepare('PRAGMA main.encoding').get().encoding;
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  const flows = definitions(database, decoder);
  const logs = logIndex(database, includeEvents);
  for (const flowId of logs?.detached ?? []) {
    const flow = flows.byId.get(flowId);
    if (flow) {
      const row = flows.result[flow.ordinal - 1];
      row.state = 'requires_review';
      row.codes.push('workflow_unbound_effect_requires_review');
    }
  }
  const rows = runs(database, decoder, flows.byId, sources, logs);
  if (!includeEvents) {
    return { workflows: flows.result, runs: Array.from(rows, item => item.report),
      runSource: table(database, 'main', 'workflow_runs', [], true) ? 'present' : 'unrecorded' };
  }
  const executions = new Map();
  for (const { report, graph, row } of rows) {
    const key = uuid.test(row.id ?? '') ? row.id : Symbol();
    const at = time(row.created_at);
    executions.set(key, { ordinal: report.ordinal, workflowOrdinal: report.workflowOrdinal,
      state: report.state, disposition: report.disposition, steps: row.steps,
      id: row.id, flowId: row.flow_id, leadId: row.lead_id?.toString(), address: row.account,
      at, timestamp: at, updated: time(row.updated_at), createdAt: row.created_at, start: graph?.start,
      nodes: new Map(graph?.nodes.map(node => [node.id, node.type])),
      originValid: !report.codes.some(code => unverifiedRunOrigins.has(code)) });
  }
  const startEvidence = run => {
    const evidence = logs?.byRun.get(run.id);
    if (!evidence || evidence.wrongFlow || evidence.invalidId || evidence.starters !== 1) return null;
    const { first } = evidence, at = time(first.created_at);
    // A pending run can have its opening logged after the initial write without another row update.
    const onlyOpening = run.state === 'pending' && run.steps === 0n && run.updated === run.at && first === evidence.last;
    return first.flow_id === run.flowId && first.status === 'started' && first.no_type === 1n
      && first.node_id === run.start && at !== null && at >= run.at && (at <= run.updated || onlyOpening) ? at : null;
  };
  const reservations = reservationRows(database, decoder);
  const inbox = inboxEventEvidence(database, sources.inbox?.status === 'present');
  return {
    reservationSource: reservations ? 'present' : 'unrecorded',
    logSource: logs ? 'present' : 'unrecorded',
    reservations: corroborateWorkflowReservations(reservations ?? [], executions, flows.byId, inbox, startEvidence),
    logs: corroborateWorkflowLogs(logs?.entries ?? [], executions, flows.byId, startEvidence)
  };
}

const runFields = ['id', 'flowId', 'leadId', 'account', 'graph', 'nodeId', 'dueAt', 'context', 'steps', 'createdAt', 'updatedAt', 'codes'];
const validRunId = value => typeof value === 'string' && uuid.test(value);
const validRunText = (value, maximum) => typeof value === 'string' && value.length <= maximum && value.isWellFormed();

/** Validate the private run format and the paused classifications authenticated by the envelope. */
export function validLegacyWorkflowRun(payload, state, disposition) {
  if (!payload || typeof payload !== 'object' || Object.keys(payload).length !== runFields.length
    || !runFields.every(field => Object.hasOwn(payload, field)) || !knownStates.has(state)) return false;
  const { id, flowId, leadId, account, graph, nodeId, dueAt, context, steps, createdAt, updatedAt, codes } = payload;
  if (!validRunId(id) || !validRunId(flowId) || typeof leadId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(leadId)
    || BigInt(leadId) > 9223372036854775807n || !validRunText(account, 120)
    || (nodeId !== null && !validRunText(nodeId, 80)) || (dueAt !== null && !validRunText(dueAt, 40))
    || !context || typeof context !== 'object' || Array.isArray(context)
    || !Number.isInteger(steps) || steps < 0 || steps > Number(runLimit) || time(createdAt) === null || time(updatedAt) === null
    || !Array.isArray(codes) || codes.length > 32 || !codes.every(code => typeof code === 'string' && /^run_[a-z_]+$/.test(code))) return false;
  if (disposition === 'wait_corroborated' && (codes.length || !['waiting_delay', 'waiting_input'].includes(state))) return false;
  if (disposition === 'closed' && !closed.has(state)) return false;
  if (['processing', 'uncertain'].includes(state) && disposition !== 'effect_uncertain') return false;
  if (!['wait_corroborated', 'closed', 'effect_uncertain', 'requires_review'].includes(disposition)) return false;
  try { return isDeepStrictEqual(graph, validateGraph(graph, { strict: true })); }
  catch { return false; }
}

async function scanPrivateRuns(database, sources, count, consume, active, track) {
  if (!table(database, 'main', 'workflow_runs', [], true)) {
    if (count !== 0) throw invalid();
    return;
  }
  const decoder = new TextDecoder(database.prepare('PRAGMA main.encoding').get().encoding, { fatal: true, ignoreBOM: true });
  const flows = definitions(database, decoder);
  const definitionDigests = new Map();
  const definitionCount = Number(sources.workflow.tables.find(({ name }) => name === 'workflows')?.rows ?? 0);
  await scanPrivateDefinitions(database, definitionCount, ({ ordinal, bytes, metadata }) => {
    if (bytes) definitionDigests.set(ordinal, legacyWorkflowDefinitionFingerprint(bytes, metadata));
  }, active, track);
  const logs = logIndex(database);
  let seen = 0;
  for (const { row, graph, context, report } of runs(database, decoder, flows.byId, sources, logs)) {
    if (!active()) throw invalid();
    seen += 1;
    const { workflowOrdinal, state, disposition, codes } = report;
    const definitionDigest = definitionDigests.get(workflowOrdinal);
    const metadata = { state, disposition, workersPaused: true, effectsPaused: true };
    const payload = { id: row.id, flowId: row.flow_id, leadId: row.lead_id?.toString(), account: row.account,
      graph: graph && { start: graph.start, nodes: graph.nodes }, nodeId: row.node_id, dueAt: row.due_at, context,
      steps: typeof row.steps === 'bigint' ? Number(row.steps) : null, createdAt: row.created_at, updatedAt: row.updated_at, codes };
    const shape = (row.node_id !== null || row.no_node === 1n) && (row.due_at !== null || row.due_missing === 1n)
      && validLegacyWorkflowRun(payload, state, disposition);
    const bytes = shape && definitionDigest ? Buffer.from(JSON.stringify(payload)) : null;
    track(bytes);
    try {
      const code = !definitionDigest ? 'workflow_run_definition_source_unverified' : 'workflow_run_payload_requires_review';
      await consume(bytes && bytes.length <= maxWorkflowRunBytes
        ? { ...report, metadata, bytes, definitionDigest }
        : { ...report, code });
      if (!active()) throw invalid();
    } finally {
      bytes?.fill(0);
      track(null);
    }
  }
  if (seen !== count) throw invalid();
}

/** Borrow execution bytes and evidence derived from the same frozen definition, inbox and channel snapshots. */
export async function prepareLegacyWorkflowRunSource(directory, inventory, workspaceId) {
  const scope = await prepareWorkflowSource(directory, inventory, workspaceId, 'workflow_runs');
  const { selection, status, count, sources } = scope;
  return { selection, status, count, withRuns(use) {
    if (status !== 'ready' && status !== 'unrecorded') throw invalid();
    const scan = (database, ...args) => scanPrivateRuns(database, sources, ...args);
    return withWorkflowScan(directory, scope, sources, scan, use);
  } };
}

export const maxWorkflowEventBytes = 512 * 1024;

const privateEventFields = {
  reservation: { event_key: 16384, created_at: 160 },
  log: { flow_id: 144, run_id: 144, node_id: 320, type: 40, status: 80, message: 65536, created_at: 160 }
};
const nullableLogFields = new Set(['run_id', 'node_id', 'type']);
const eventTables = { reservation: 'workflow_events', log: 'workflow_logs' };

function* privateEventRows(database, kind, decoder) {
  const fields = Object.entries(privateEventFields[kind]);
  if (!table(database, 'main', eventTables[kind], fields.map(([name]) => name), true)) return;
  const log = kind === 'log';
  const columns = fields.flatMap(([name, size]) => [`${json(name, size)} AS ${name}`, `${name} IS NULL AS ${name}_missing`]);
  if (log) columns.push("CASE WHEN typeof(id)='integer' THEN CAST(id AS TEXT) END AS id");
  const rows = database.prepare(`SELECT ${columns.join(', ')} FROM main.${eventTables[kind]}
    ORDER BY ${log ? 'workflow_logs.id' : 'workflow_events.event_key COLLATE BINARY'}`).iterate();
  for (const row of rows) {
    const source = Object.fromEntries(fields.map(([name]) => [name, decodeText(row[name], decoder)]));
    if (log) source.id = row.id;
    const valid = fields.every(([name]) => source[name] !== null || (nullableLogFields.has(name) && row[`${name}_missing`] === 1));
    yield valid && (!log || row.id !== null) ? source : null;
  }
}

async function scanPrivateWorkflowEvents(database, sources, count, consume, active, track) {
  const evidence = inspect(database, sources, true);
  const groups = { reservation: evidence.reservations, log: evidence.logs };
  const links = new Set([...groups.reservation, ...groups.log].flatMap(item => item.runOrdinal ? [item.runOrdinal] : []));
  const runDigests = new Map();
  if (links.size) {
    const runCount = Number(sources.workflow.tables.find(({ name }) => name === 'workflow_runs')?.rows ?? 0);
    await scanPrivateRuns(database, sources, runCount, ({ ordinal, workflowOrdinal, definitionDigest, metadata, bytes }) => {
      if (bytes && links.has(ordinal)) runDigests.set(ordinal,
        { runDigest: legacyWorkflowRunFingerprint(bytes, metadata), workflowOrdinal, definitionDigest });
    }, active, track);
  }
  const decoder = new TextDecoder(database.prepare('PRAGMA main.encoding').get().encoding, { fatal: true, ignoreBOM: true });
  let ordinal = 0;
  for (const [kind, items] of Object.entries(groups)) {
    let seen = 0;
    for (const source of privateEventRows(database, kind, decoder)) {
      if (!active()) throw invalid();
      const assessment = items[seen++];
      if (!assessment || assessment.ordinal !== seen) throw invalid();
      ordinal += 1;
      const run = runDigests.get(assessment.runOrdinal);
      if (run && run.workflowOrdinal !== assessment.workflowOrdinal) throw invalid();
      const metadata = { kind, sourceOrdinal: seen, outcome: assessment.status,
        runBinding: run ? 'archived' : assessment.runOrdinal ? 'source_only' : 'unlinked',
        workersPaused: true, inputsPaused: true, effectsPaused: true };
      const bytes = source ? Buffer.from(JSON.stringify({ assessment, source })) : null;
      track(bytes);
      try {
        await consume({ ordinal, metadata, assessment, parentProof: run,
          ...(bytes && bytes.length <= maxWorkflowEventBytes ? { bytes } : { code: 'workflow_event_payload_requires_review' }) });
        if (!active()) throw invalid();
      } finally {
        bytes?.fill(0);
        track(null);
      }
    }
    if (seen !== items.length) throw invalid();
  }
  if (ordinal !== count) throw invalid();
}

/** Borrow private reservation and log bytes in their accepted evidence order. */
export async function prepareLegacyWorkflowEventSource(directory, inventory, workspaceId) {
  const scope = await prepareWorkflowSource(directory, inventory, workspaceId, 'workflow_events', 'workflow_logs');
  const { selection, status, count, sources } = scope;
  return { selection, status, count, withEvents(use) {
    if (status !== 'ready' && status !== 'unrecorded') throw invalid();
    const scan = (database, ...args) => scanPrivateWorkflowEvents(database, sources, ...args);
    return withWorkflowScan(directory, scope, sources, scan, use);
  } };
}

/** Inventory execution evidence without opening the workflow engine, transports or session keys. */
async function workflowInventory(directory, acceptedInventory, includeEvents) {
  try {
    const manifest = structuredClone(acceptedInventory);
    const { manifestSha256 } = await reconcileLegacyIdentity(directory, manifest);
    const workspaces = [];
    for (const { id: workspaceId, provisioned, databases } of manifest.workspaces) {
      const sources = workflowSources(databases);
      const status = sources.workflow?.status === 'present' ? 'ready' : provisioned ? 'absent' : 'unprovisioned';
      const empty = includeEvents ? { reservations: [], logs: [], reservationSource: 'absent', logSource: 'absent' }
        : { workflows: [], runs: [], runSource: 'absent' };
      const evidence = status === 'ready' ? await inspectAcceptedLegacyWorkflowSources(directory, workspaceId, sources,
        database => inspect(database, sources, includeEvents)) : empty;
      if (includeEvents) {
        workspaces.push({ workspaceId, status, ...evidence });
        continue;
      }
      const totals = { workflows: evidence.workflows.length, runs: evidence.runs.length, closed: 0,
        effect_uncertain: 0, requires_review: 0, wait_corroborated: 0 };
      for (const { disposition } of evidence.runs) totals[disposition] += 1;
      workspaces.push({ workspaceId, status, ...evidence, totals });
    }
    return { sourceManifestSha256: manifestSha256, workspaces, workersPaused: true, effectsPaused: true,
      ...(includeEvents && { inputsPaused: true }) };
  } catch (error) {
    let code;
    try {
      const candidate = error?.code;
      if (upstreamCodes.has(candidate)) code = candidate;
    } catch { /* Opaque errors stay outside the inventory report. */ }
    throw invalid(code);
  }
}

export function inventoryLegacyWorkflows(directory, acceptedInventory) {
  return workflowInventory(directory, acceptedInventory, false);
}

/** Inventory reserved events and their local evidence without activating any workflow or input. */
export function inventoryLegacyWorkflowEvents(directory, acceptedInventory) {
  return workflowInventory(directory, acceptedInventory, true);
}
