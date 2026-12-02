import { createHash } from 'node:crypto';
import { checkedRoutingRules } from '../../pipelines/routing.js';
import { RequestError } from '../../http/utils.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const fields = new Set(['id', 'name', 'enabled', 'priority', 'pipelineId', 'stageId', 'conditions']);
const conditionFields = new Set(['field', 'operator', 'value', 'caseSensitive']);
const source = `FROM crm.operation_pipeline_routing_drafts d
  JOIN crm.operation_pipeline_routing_revisions r ON r.workspace_id=d.workspace_id`;
const columns = `d.workspace_id AS "workspaceId", d.catalog_batch_id AS "catalogBatchId", r.revision::text,
  r.command_id AS "commandId", r.actor_user_id AS "actorId", r.envelope_version AS version,
  r.key_id AS "keyId", r.nonce, r.tag, r.ciphertext`;
const invalid = () => Object.assign(new Error('A distribuição diverge da revisão autenticada.'), {
  code: 'PIPELINE_ROUTING_DRAFT_INVALID'
});
const badInput = () => new RequestError(400, 'Confira os campos e a versão do rascunho de distribuição.');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function envelopeScope({ workspaceId, catalogBatchId, revision, commandId, actorId }) {
  return { workspaceId, purpose: 'operation-pipeline-routing',
    recordId: JSON.stringify([catalogBatchId, revision, commandId, actorId]) };
}

function validateInput(input, commandId) {
  if (typeof commandId !== 'string' || !uuid.test(commandId) || !isObject(input)
    || Object.keys(input).some(key => !['rules', 'version'].includes(key))
    || !Array.isArray(input.rules) || input.rules.length > 100
    || !(Number.isSafeInteger(input.version) && input.version >= 0
      || typeof input.version === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(input.version))) throw badInput();
  for (const rule of input.rules) {
    if (!isObject(rule) || Object.keys(rule).some(key => !fields.has(key))
      || typeof rule.id !== 'string' || !rule.id || !Array.isArray(rule.conditions) || rule.conditions.length > 20
      || rule.priority !== undefined && (!Number.isSafeInteger(rule.priority) || rule.priority < 0)
      || rule.conditions.some(condition => !isObject(condition) || Object.keys(condition).some(key => !conditionFields.has(key)))) {
      throw badInput();
    }
  }
}

function normalizeRules(rules, destinations) {
  const normalized = checkedRoutingRules(rules, destinations);
  const acceptable = value => value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value);
  if (normalized.some(rule => !acceptable(rule.name) || rule.conditions.some(condition => !acceptable(condition.value)))) {
    throw new RequestError(400, 'Use texto válido nos nomes e condições da distribuição.');
  }
  return normalized;
}

function revisionView(row, data) {
  const version = Number(row.revision);
  return { rules: data.rules, updatedAt: data.updatedAt, version: Number.isSafeInteger(version) ? version : row.revision };
}

export function createOperationPipelineRouting(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function current(tx, workspaceId) {
    const { rows: [row] } = await tx.query(`SELECT ${columns}, EXISTS (
      SELECT 1 FROM crm.operation_pipeline_routing_revisions later WHERE later.workspace_id=d.workspace_id
        AND later.revision>d.current_revision) AS "outOfDate"
      FROM crm.operation_pipeline_routing_drafts d LEFT JOIN crm.operation_pipeline_routing_revisions r
        ON r.workspace_id=d.workspace_id AND r.revision=d.current_revision WHERE d.workspace_id=$1`, [workspaceId]);
    if (row && (row.outOfDate || row.revision === null)) throw invalid();
    return row;
  }

  async function open(row, catalogBatchId) {
    if (row.catalogBatchId !== catalogBatchId) throw invalid();
    const value = await encryption.open(envelopeScope(row), row);
    if (Object.keys(value).length !== 3 || !Array.isArray(value.rules) || value.rules.length > 100
      || !/^[a-f0-9]{64}$/.test(value.fingerprint ?? '') || !Number.isFinite(Date.parse(value.updatedAt))) throw invalid();
    return value;
  }

  return {
    async readInTransaction(tx, workspaceId, catalogBatchId) {
      const row = await current(tx, workspaceId);
      return row ? revisionView(row, await open(row, catalogBatchId)) : null;
    },
    async readRevisionInTransaction(tx, workspaceId, catalogBatchId, revision) {
      const { rows: [row] } = await tx.query(`SELECT ${columns} ${source}
        WHERE d.workspace_id=$1 AND r.revision=$2`, [workspaceId, revision]);
      if (!row) throw invalid();
      return revisionView(row, await open(row, catalogBatchId));
    },
    async saveInTransaction(tx, workspaceId, actor, input, commandId, { catalogBatchId, destinations }) {
      validateInput(input, commandId);
      const fingerprint = createHash('sha256').update(JSON.stringify([String(input.version), input.rules])).digest('hex');
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-pipeline-routing', workspaceId])]);
      const previous = await current(tx, workspaceId);
      if (previous) await open(previous, catalogBatchId);
      const { rows: [replayed] } = await tx.query(`SELECT ${columns} ${source}
        WHERE d.workspace_id=$1 AND r.command_id=$2`, [workspaceId, commandId]);
      if (replayed) {
        if (replayed.actorId !== actor.id) throw new RequestError(409, 'Esta chave já pertence a outra edição de distribuição.');
        const saved = await open(replayed, catalogBatchId);
        if (saved.fingerprint !== fingerprint) throw new RequestError(409, 'Esta chave já pertence a outra edição de distribuição.');
        return revisionView(replayed, saved);
      }
      if (String(input.version) !== (previous?.revision ?? '0')) {
        throw new RequestError(409, 'A distribuição mudou. Reabra o rascunho antes de salvar.');
      }
      const next = BigInt(previous?.revision ?? 0) + 1n;
      if (next > 9223372036854775807n) throw new RequestError(409, 'A distribuição atingiu o limite de revisões.');
      const row = { workspaceId, catalogBatchId, revision: String(next), commandId, actorId: actor.id };
      const value = { rules: normalizeRules(input.rules, destinations), updatedAt: new Date().toISOString(), fingerprint };
      if (Buffer.byteLength(JSON.stringify(value)) > 262144) throw new RequestError(413, 'Reduza o tamanho do rascunho de distribuição.');
      const sealed = await encryption.seal(envelopeScope(row), value);
      if (!previous) await tx.query(`INSERT INTO crm.operation_pipeline_routing_drafts
        (workspace_id,catalog_batch_id,current_revision) VALUES ($1,$2,$3)`, [workspaceId, catalogBatchId, row.revision]);
      await tx.query(`INSERT INTO crm.operation_pipeline_routing_revisions
        (workspace_id,revision,command_id,actor_user_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [workspaceId, row.revision, commandId, actor.id, sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
      if (previous && (await tx.query(`UPDATE crm.operation_pipeline_routing_drafts SET current_revision=$2
        WHERE workspace_id=$1 AND current_revision=$3`, [workspaceId, row.revision, previous.revision])).rowCount !== 1) throw invalid();
      return revisionView(row, value);
    }
  };
}
