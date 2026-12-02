import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { utcTimestamp } from '../legacy/snapshot.js';
import { withBatchRecordEncryption } from '../core/record-encryption.js';

const purpose = 'workflow-run-directory';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const lead = /^[1-9][0-9]{0,18}$/;
const fields = ['id', 'leadId', 'createdAt', 'updatedAt'];
const flags = `r.ordinal, r.definition_ordinal AS "definitionOrdinal", r.state, r.disposition,
  r.definition_archive_sha256 AS "definitionArchiveSha256", r.workers_paused AS "workersPaused",
  r.effects_paused AS "effectsPaused", r.envelope_version AS "runEnvelopeVersion",
  r.key_id AS "runKeyId", r.archive_sha256 AS "runArchiveSha256"`;
const columns = `d.envelope_version AS version, d.key_id AS "keyId", d.nonce, d.tag, d.ciphertext`;
const join = `FROM crm.workflow_runs r LEFT JOIN crm.workflow_run_directory d
  ON d.workspace_id = r.workspace_id AND d.source_manifest_sha256 = r.source_manifest_sha256 AND d.ordinal = r.ordinal`;
const scopeParameters = scope => [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'),
  Buffer.from(scope.workflowPlanSha256, 'hex')];

function invalid() {
  return Object.assign(new Error('O histórico de automações diverge dos dados autenticados.'), { code: 'WORKFLOW_RUN_DIRECTORY_INVALID' });
}

function context(scope, row) {
  return { workspaceId: scope.workspaceId, purpose, recordId: JSON.stringify([
    scope.sourceManifestSha256, scope.workflowPlanSha256, row.ordinal ?? scope.ordinal, row.definitionOrdinal,
    row.definitionArchiveSha256, row.state, row.disposition, row.workersPaused, row.effectsPaused,
    row.runEnvelopeVersion, row.runKeyId, row.runArchiveSha256
  ]) };
}

function validate(value) {
  if (!value || Object.keys(value).length !== fields.length || fields.some(field => typeof value[field] !== 'string')
    || !uuid.test(value.id) || !lead.test(value.leadId) || BigInt(value.leadId) > 9223372036854775807n
    || [value.createdAt, value.updatedAt].some(date => utcTimestamp(date) !== date)) throw invalid();
  return value;
}

function project({ id, leadId, createdAt, updatedAt }) {
  return validate({ id, leadId, createdAt: utcTimestamp(createdAt), updatedAt: utcTimestamp(updatedAt) });
}

export async function sealWorkflowRunDirectory(encryption, scope, row, payload) {
  const values = project(payload);
  const area = context(scope, row);
  const envelope = await encryption.seal(area, values);
  if (!isDeepStrictEqual(await encryption.open(area, envelope), values)) throw invalid();
  return { ...envelope, runEnvelopeVersion: row.runEnvelopeVersion, runKeyId: row.runKeyId, runArchiveSha256: row.runArchiveSha256 };
}

export async function verifyWorkflowRunDirectory(encryption, scope, row, payload) {
  if (!row || !isDeepStrictEqual(validate(await encryption.open(context(scope, row), row)), project(payload))) throw invalid();
}

export async function recordWorkflowRunDirectory(tx, scope, envelope) {
  const { version, keyId, nonce, tag, ciphertext, runEnvelopeVersion, runKeyId, runArchiveSha256 } = envelope;
  return (await tx.query(`INSERT INTO crm.workflow_run_directory
    (workspace_id, source_manifest_sha256, ordinal, run_envelope_version, run_key_id, run_archive_sha256,
      envelope_version, key_id, nonce, tag, ciphertext)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
  [scope.workspaceId, Buffer.from(scope.sourceManifestSha256, 'hex'), scope.ordinal, runEnvelopeVersion, runKeyId, runArchiveSha256,
    version, keyId, nonce, tag, ciphertext])).rowCount === 1;
}

export async function selectWorkflowRunDirectory(tx, scope) {
  const { rows: [row] } = await tx.query(`SELECT ${flags}, ${columns} ${join}
    WHERE r.workspace_id=$1 AND r.source_manifest_sha256=$2 AND r.workflow_plan_sha256=$3 AND r.ordinal=$4`,
  [...scopeParameters(scope), scope.ordinal]);
  return row?.version ? row : null;
}

export async function readWorkflowRunPage(tx, keyProvider, scope, { definitionOrdinal, after, canReadLead }) {
  const windowSize = 50;
  const { rows } = await tx.query(`SELECT ${flags}, ${columns} ${join}
    WHERE r.workspace_id=$1 AND r.source_manifest_sha256=$2 AND r.workflow_plan_sha256=$3
      AND r.definition_ordinal=$4 AND r.ordinal>$5
    ORDER BY r.ordinal LIMIT $6`, [...scopeParameters(scope), definitionOrdinal, after, windowSize + 1]);
  return withBatchRecordEncryption(keyProvider, async encryption => {
    const runs = [];
    const access = new Map();
    const window = rows.slice(0, windowSize);
    for (const row of window) {
      if (row.version === null) throw new RequestError(409, 'O histórico de automações ainda está pendente de migração.');
      const { id, leadId, createdAt, updatedAt } = validate(await encryption.open(context(scope, row), row));
      if (!access.has(leadId)) access.set(leadId, await canReadLead(leadId));
      if (!access.get(leadId)) continue;
      runs.push({ id, createdAt, updatedAt, state: row.state, disposition: row.disposition });
    }
    return { runs, nextAfter: rows.length > windowSize ? window.at(-1).ordinal : null };
  });
}
