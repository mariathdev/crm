const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const lead = '[1-9][0-9]{0,15}';
const account = '(?:demo|[0-9]+(?::[0-9]+)?@(?:s\\.whatsapp\\.net|lid))';
const formats = {
  run: new RegExp(`^run:(${uuid}):(${lead}):(${account}):(.+)$`, 's'),
  inbound: new RegExp(`^inbound:(${lead}):(${account}):(.+)$`, 's'),
  webhook: new RegExp(`^webhook:(${uuid}):(.+)$`, 's')
};
const uncertainLogs = new Set(['uncertain', 'warning', 'error_branch']);
const closingLogs = new Set(['completed', 'cancelled', 'failed']);
const external = new Set(['message', 'media', 'choice', 'http', 'ai', 'handoff']);
const sent = new Set(['message', 'media', 'choice']);
const succeeded = new Set(['tag', 'stage', 'condition', 'http', 'handoff']);
const waiting = new Set(['delay', 'ai']);
const maxLead = BigInt(Number.MAX_SAFE_INTEGER);

const coordinate = (...parts) => JSON.stringify(parts);
const boundedLead = value => value !== undefined && BigInt(value) <= maxLead;

export function decodeWorkflowReservation(value) {
  const kind = typeof value === 'string' ? value.slice(0, value.indexOf(':')) : '';
  if (!Object.hasOwn(formats, kind)) return { kind: 'unknown' };
  // Preserve the exact suffix, including ':' within provider IDs or webhook IDs.
  const match = value.isWellFormed() && !value.includes('\0') && formats[kind].exec(value);
  if (!match) return { kind };
  if (kind === 'webhook') {
    const [, flowId, eventId] = match;
    return eventId.trim() === eventId && eventId.length <= 160 ? { kind, flowId, eventId } : { kind };
  }
  if (kind === 'run') {
    const [, flowId, leadId, address, eventId] = match;
    return boundedLead(leadId) ? { kind, flowId, leadId, address, eventId } : { kind };
  }
  const [, leadId, address, eventId] = match;
  return boundedLead(leadId) ? { kind, leadId, address, eventId } : { kind };
}

function add(index, key, item) {
  const entries = index.get(key) ?? [];
  if (!entries.length) index.set(key, entries);
  entries.push(item);
}

const runScope = item => coordinate(item.flowId, item.leadId, item.address);
const runKey = item => coordinate(item.flowId, item.leadId, item.address, item.timestamp);
const triggerKey = item => coordinate(item.flowId, item.eventId);
const technical = (item, status, code, extra) => ({ ordinal: item.ordinal, status, ...(code && { code }), ...extra });

function corroborateRun(reservation, runs, reservations, unknownPeriods, flows, startEvidence) {
  const key = runKey(reservation);
  const candidates = runs.get(key) ?? [];
  const flow = flows.get(reservation.flowId);
  if (!flow?.valid || flow.created === null || flow.created > reservation.at) return { code: 'event_definition_unverified' };
  if (unknownPeriods.has(runScope(reservation)) || reservations.get(key)?.length > 1 || candidates.length > 1) {
    return { code: 'event_run_association_ambiguous' };
  }
  if (!candidates.length) return { code: 'event_run_missing' };
  const [run] = candidates;
  if (!run.originValid) return { code: 'event_run_origin_unverified' };
  if (run.createdAt !== reservation.createdAt) return { code: 'event_run_time_unverified' };
  if (startEvidence(run) === null) return { code: 'event_run_start_unverified' };
  return { run };
}

function webhookIssue(reservation, flow, inbox, matchingRun) {
  if (!flow?.valid || flow.created === null || flow.created > reservation.at) return 'event_definition_unverified';
  if (matchingRun.length > 1) return 'event_webhook_run_ambiguous';
  if (!matchingRun.length) return 'event_webhook_run_unverified';
  const [entry] = matchingRun;
  if (!entry.link.run) return entry.link.code;
  const evidence = inbox.webhook(reservation, entry.link.run);
  if (evidence) return evidence;
  return null;
}

/** Corroborate local associations while keeping unaffirmed processing reserved. */
export function corroborateWorkflowReservations(reservations, runEvidence, flows, inbox, startEvidence) {
  const byRun = new Map(), byReservation = new Map(), byWebhook = new Map();
  const unknownPeriods = new Set();
  for (const run of runEvidence.values()) {
    if (run.timestamp === null) unknownPeriods.add(runScope(run));
    else add(byRun, runKey(run), run);
  }
  for (const item of reservations) {
    if (item.kind !== 'run' || !item.eventId) continue;
    if (item.timestamp === null) unknownPeriods.add(runScope(item));
    else add(byReservation, runKey(item), item);
  }
  const linked = new Map();
  for (const item of reservations) {
    if (item.kind !== 'run' || !item.eventId) continue;
    const link = item.at === null ? { code: 'event_time_invalid' }
      : corroborateRun(item, byRun, byReservation, unknownPeriods, flows, startEvidence);
    linked.set(item.ordinal, link);
    // Retain unresolved candidates too. An earlier or unverified candidate cannot make another unique.
    add(byWebhook, triggerKey(item), { item, link });
  }
  return reservations.map(item => {
    const result = (status, code, extra) => ({ ...technical(item, status, code, extra), kind: item.kind });
    if (!item.eventId) return result('requires_review', 'event_key_unrecognized');
    if (item.at === null) return result('requires_review', 'event_time_invalid');
    if (item.kind === 'inbound') {
      const issue = inbox.inbound(item);
      return issue ? result('requires_review', issue) : result('reserved', 'inbound_processing_unverified', { inboxObserved: true });
    }
    if (item.kind === 'run') {
      const { run, code } = linked.get(item.ordinal);
      if (!run) return result('requires_review', code);
      return result('corroborated', null, { runOrdinal: run.ordinal, workflowOrdinal: run.workflowOrdinal, runDisposition: run.disposition });
    }
    const matchingRun = byWebhook.get(triggerKey(item)) ?? [];
    const issue = webhookIssue(item, flows.get(item.flowId), inbox, matchingRun);
    if (issue) return result('requires_review', issue);
    const [{ link: { run } }] = matchingRun;
    return result('corroborated', null, { runOrdinal: run.ordinal, workflowOrdinal: run.workflowOrdinal,
      runDisposition: run.disposition, inboxObserved: true });
  });
}

function acceptsLog(status, kind) {
  if (status === 'sent') return sent.has(kind);
  if (status === 'success') return succeeded.has(kind);
  if (status === 'error_branch') return kind === 'http';
  if (status === 'waiting') return waiting.has(kind);
  if (status === 'input') return kind === 'choice';
  if (status === 'skipped') return kind === 'ai';
  return closingLogs.has(status);
}

/** Classify local observations recorded by the legacy engine. */
export function corroborateWorkflowLogs(logs, runs, flows, startEvidence) {
  return logs.map(log => {
    const result = (status, code, extra) => technical(log, status, code, extra);
    const uncertain = uncertainLogs.has(log.state);
    const review = (code, extra) => result(uncertain ? 'effect_uncertain' : 'requires_review', code, extra);
    const flow = flows.get(log.flowId);
    if (!flow?.valid || log.at === null || flow.created > log.at) return review('log_definition_or_time_unverified');
    if (log.detached) {
      return uncertain
        ? result('effect_uncertain', 'log_effect_without_run', { workflowOrdinal: flow.ordinal })
        : result('requires_review', 'log_run_missing');
    }
    const run = runs.get(log.runId);
    if (!run || run.flowId !== log.flowId || !run.originValid || log.at < run.at) return review('log_run_unverified');
    const linked = { workflowOrdinal: flow.ordinal, runOrdinal: run.ordinal };
    const started = startEvidence(run);
    if (started === null) return review('log_run_start_unverified');
    if (log.at < started) return review('log_time_precedes_start', linked);
    if (log.state === 'sent' && run.state === 'completed' && log.at > run.updated) {
      return review('log_send_time_follows_completion', linked);
    }
    if (log.state === 'started') return result('run_started', null, linked);
    const kind = run.nodes.get(log.nodeId);
    if (uncertain) return result('effect_uncertain', 'log_effect_unconfirmed', linked);
    if (log.nodeMissing && log.kindMissing && closingLogs.has(log.state)) return result('observed', null, linked);
    if (!kind || log.kind !== kind || !acceptsLog(log.state, kind)) return result('requires_review', 'log_step_unverified', linked);
    if (external.has(kind) && ['sent', 'success', 'failed'].includes(log.state)) {
      return result('effect_reported', 'log_provider_confirmation_unverified', linked);
    }
    return result('observed', null, linked);
  });
}
