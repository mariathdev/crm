import { isDeepStrictEqual } from 'node:util';
import { legacyUtcMillis } from './legacy-snapshot.js';
import { maxWorkflowEventBytes, prepareLegacyWorkflowEventSource } from './legacy-workflows.js';
import { importWorkflowArchive, withWorkflowArchive, workflowArchiveFailure, workflowArchivePosition } from './workflow-archive.js';
import { decodeWorkflowReservation } from './workflow-event-evidence.js';
import { proveWorkflowRun } from './workflow-runs.js';

const paused = { workersPaused: true, inputsPaused: true, effectsPaused: true };
const runColumns = { runOrdinal: 'run_ordinal', runBatchId: 'run_batch_id', runEnvelopeVersion: 'run_envelope_version',
  runKeyId: 'run_key_id', runArchiveSha256: 'run_archive_sha256' };
const runFields = Object.keys(runColumns);
const noRun = Object.fromEntries(runFields.map(field => [field, null]));
const outcomes = { reservation: ['corroborated', 'reserved', 'requires_review'],
  log: ['run_started', 'observed', 'effect_reported', 'effect_uncertain', 'requires_review'] };
const dispositions = ['wait_corroborated', 'effect_uncertain', 'closed', 'requires_review'];
const assessmentFields = new Set(['ordinal', 'status', 'code', 'kind', 'runOrdinal', 'workflowOrdinal', 'runDisposition', 'inboxObserved']);
const reservationFields = ['event_key', 'created_at'];
const logFields = ['id', 'flow_id', 'run_id', 'node_id', 'type', 'status', 'message', 'created_at'];
const nullableLogFields = new Set(['run_id', 'node_id', 'type']);
const positiveOrdinal = value => Number.isInteger(value) && value >= 1 && value <= 2_147_483_647;
const text = value => typeof value === 'string' && value.isWellFormed();
const exactFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));

function validEvent(payload, flags) {
  if (!exactFields(payload, ['assessment', 'source'])) return false;
  const { assessment, source } = payload;
  const { kind, sourceOrdinal, outcome, runBinding, runOrdinal } = flags;
  if (!Object.keys(paused).every(key => flags[key] === true) || !Object.hasOwn(outcomes, kind)
    || !outcomes[kind].includes(outcome) || !positiveOrdinal(sourceOrdinal)) return false;
  if (!assessment || typeof assessment !== 'object' || Array.isArray(assessment)
    || !Object.keys(assessment).every(key => assessmentFields.has(key)) || assessment.status !== outcome
    || assessment.ordinal !== sourceOrdinal || (Object.hasOwn(assessment, 'code')
      && !(typeof assessment.code === 'string' && /^(?:event|log|inbound)_[a-z_]{1,70}$/.test(assessment.code)))
    || (Object.hasOwn(assessment, 'inboxObserved') && assessment.inboxObserved !== true)
    || (Object.hasOwn(assessment, 'workflowOrdinal') && !positiveOrdinal(assessment.workflowOrdinal))) return false;
  const linked = Object.hasOwn(assessment, 'runOrdinal');
  if (linked && (!positiveOrdinal(assessment.runOrdinal) || !positiveOrdinal(assessment.workflowOrdinal))) return false;
  if (runBinding === 'archived') {
    if (!linked || assessment.runOrdinal !== runOrdinal || runFields.some(key => flags[key] === null)) return false;
  } else if (runBinding !== (linked ? 'source_only' : 'unlinked') || runFields.some(key => flags[key] !== null)) return false;
  if (kind === 'reservation') {
    return exactFields(source, reservationFields) && reservationFields.every(key => text(source[key]))
      && assessment.kind === decodeWorkflowReservation(source.event_key).kind
      && linked === (outcome === 'corroborated')
      && (linked ? dispositions.includes(assessment.runDisposition) : !Object.hasOwn(assessment, 'runDisposition'));
  }
  return exactFields(source, logFields) && logFields.every(key => text(source[key]) || (nullableLogFields.has(key) && source[key] === null))
    && /^-?(?:0|[1-9][0-9]{0,18})$/.test(source.id) && (linked ? source.run_id !== null : true)
    && !['kind', 'runDisposition', 'inboxObserved'].some(key => Object.hasOwn(assessment, key));
}

function publicEvidence(ordinal, flags, { assessment }) {
  const { ordinal: sourceOrdinal, ...classified } = assessment;
  return { ordinal, sourceOrdinal, kind: flags.kind, assessment: classified, runBinding: flags.runBinding, ...paused };
}

function eventRun(parent) {
  const run = parent.evidence;
  return { flags: parent.flags, assertUnchanged: parent.assertUnchanged,
    verifyPayload({ assessment, source }) {
      if (assessment.workflowOrdinal !== run.definitionOrdinal) throw workflowArchiveFailure();
      let recordedAt;
      try { recordedAt = legacyUtcMillis(source.created_at); }
      catch { throw workflowArchiveFailure(); }
      const startedAt = legacyUtcMillis(run.createdAt);
      if (Object.hasOwn(source, 'run_id')) {
        if (source.run_id !== run.id || source.flow_id !== run.flowId || recordedAt < startedAt) throw workflowArchiveFailure();
        return;
      }
      const reservation = decodeWorkflowReservation(source.event_key);
      if (reservation.flowId !== run.flowId || assessment.runDisposition !== run.disposition
        || new Date(recordedAt).toISOString() !== source.created_at || recordedAt > startedAt
        || (reservation.kind === 'run' && (reservation.leadId !== run.leadId
          || reservation.address !== run.address || source.created_at !== run.createdAt))) throw workflowArchiveFailure();
    } };
}

const archive = {
  table: 'workflow_event_evidence', domain: 'evidencias-automacao', purpose: 'workflow-event-evidence', stage: 'event',
  scan: 'withEvents', maxBytes: maxWorkflowEventBytes, paused,
  columns: { kind: 'kind', sourceOrdinal: 'source_ordinal', outcome: 'outcome', runBinding: 'run_binding', ...runColumns,
    workersPaused: 'workers_paused', inputsPaused: 'inputs_paused', effectsPaused: 'effects_paused' },
  validate: validEvent, report: publicEvidence, emptyParent: noRun,
  pending: ({ ordinal, metadata, assessment }, code) => ({ ...publicEvidence(ordinal, { ...metadata,
    runBinding: assessment.runOrdinal ? 'source_only' : 'unlinked' }, { assessment }), code }),
  parentRequired: ({ metadata }) => metadata.runBinding === 'archived',
  missingParentCode: 'workflow_run_archive_missing',
  planParent(pool, encryption) {
    const runs = new Map();
    return async (scope, { assessment, parentProof }) => {
      const ordinal = assessment.runOrdinal;
      if (!runs.has(ordinal)) {
        const parent = await proveWorkflowRun(pool, encryption, { ...scope, ordinal }, parentProof);
        runs.set(ordinal, parent && eventRun(parent));
      }
      return runs.get(ordinal);
    };
  },
  async readParent(pool, encryption, scope, row) {
    if (row.runBinding !== 'archived') return null;
    const parent = await proveWorkflowRun(pool, encryption, { ...scope, ordinal: row.runOrdinal });
    if (!parent || !isDeepStrictEqual(runFields.map(key => parent.flags[key]), runFields.map(key => row[key]))) throw workflowArchiveFailure();
    return eventRun(parent);
  }
};

export function workflowEventPosition(selection) {
  return workflowArchivePosition(archive.purpose, selection);
}

/** Archive reservations and observations with all workflow entry points paused. */
export function importLegacyWorkflowEvents(ports, directory, inventory, options) {
  return importWorkflowArchive(archive, ports, () => prepareLegacyWorkflowEventSource(directory, inventory, options?.workspaceId));
}

/** Borrow an event and, when linked, authenticate the exact archived execution. */
export function withArchivedWorkflowEvent(ports, selection, use) {
  return withWorkflowArchive(archive, ports, selection, use);
}
