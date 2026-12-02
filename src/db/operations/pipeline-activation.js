import { RequestError } from '../../http/utils.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const columns = `a.workspace_id AS "workspaceId", a.sequence::text, a.draft_revision::text AS "draftRevision",
  a.command_id AS "commandId", a.actor_user_id AS "actorId", a.envelope_version AS version,
  a.key_id AS "keyId", a.nonce, a.tag, a.ciphertext`;
const invalid = () => Object.assign(new Error('A ativação diverge dos dados autenticados.'), {
  code: 'PIPELINE_ACTIVATION_INVALID'
});
const conflict = () => new RequestError(409, 'A distribuição mudou. Reabra a revisão antes de confirmar.');

function versionText(value) {
  const version = Number.isSafeInteger(value) ? String(value) : value;
  return typeof version === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(version) ? version : null;
}

function publicVersion(revision) {
  const value = Number(revision);
  return Number.isSafeInteger(value) ? value : revision;
}

function envelopeScope({ workspaceId, sequence, draftRevision, commandId, actorId }) {
  return { workspaceId, purpose: 'operation-pipeline-activation',
    recordId: JSON.stringify([sequence, draftRevision, commandId, actorId]) };
}

export function pipelineActivationView(record) {
  if (!record) return { version: 0, draftVersion: null, updatedAt: null };
  return { version: publicVersion(record.sequence),
    draftVersion: record.draftRevision === null ? null : publicVersion(record.draftRevision), updatedAt: record.updatedAt };
}

export function createOperationPipelineActivation(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);

  async function open(row) {
    const value = await encryption.open(envelopeScope(row), row);
    if (Object.keys(value).length !== 1 || typeof value.updatedAt !== 'string'
      || !Number.isFinite(Date.parse(value.updatedAt))) throw invalid();
    return { ...row, updatedAt: value.updatedAt };
  }

  async function current(tx, workspaceId) {
    const { rows: [row] } = await tx.query(`SELECT ${columns}, EXISTS (
        SELECT 1 FROM crm.operation_pipeline_activations newer WHERE newer.workspace_id=h.workspace_id
          AND newer.sequence>h.current_sequence) AS "outOfDate"
      FROM crm.operation_pipeline_activation_heads h LEFT JOIN crm.operation_pipeline_activations a
        ON a.workspace_id=h.workspace_id AND a.sequence=h.current_sequence WHERE h.workspace_id=$1`, [workspaceId]);
    if (!row) return null;
    if (row.outOfDate || row.sequence === null) throw invalid();
    return open(row);
  }

  return {
    readCurrentInTransaction: current,
    async setInTransaction(tx, workspaceId, actor, input, commandId, verifyDraft) {
      if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(field => !['version', 'draftVersion'].includes(field))
        || typeof commandId !== 'string' || !uuid.test(commandId)) {
        throw new RequestError(400, 'Confira a chave e a revisão da distribuição.');
      }
      const version = versionText(input.version);
      const draftRevision = input.draftVersion === null ? null : versionText(input.draftVersion);
      if (!version || input.draftVersion !== null && (!draftRevision || draftRevision === '0')) {
        throw new RequestError(400, 'Confirme as versões da distribuição e do rascunho.');
      }
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-pipeline-activation', workspaceId])]);
      const before = await current(tx, workspaceId);
      const { rows: [replayed] } = await tx.query(`SELECT ${columns} FROM crm.operation_pipeline_activations a
        WHERE a.workspace_id=$1 AND a.command_id=$2`, [workspaceId, commandId]);
      if (replayed) {
        if (replayed.actorId !== actor.id || replayed.draftRevision !== draftRevision
          || String(BigInt(replayed.sequence) - 1n) !== version) throw conflict();
        return pipelineActivationView(await open(replayed));
      }
      if (version !== (before?.sequence ?? '0')) throw conflict();
      if (draftRevision === null && !before?.draftRevision) throw new RequestError(409, 'A distribuição já está pausada.');
      if (draftRevision !== null) await verifyDraft(draftRevision);
      const next = BigInt(version) + 1n;
      if (next > 9223372036854775807n) throw new RequestError(409, 'A distribuição atingiu o limite de ativações.');
      const row = { workspaceId, sequence: String(next), draftRevision, commandId, actorId: actor.id };
      const updatedAt = new Date().toISOString();
      const sealed = await encryption.seal(envelopeScope(row), { updatedAt });
      if (!before) await tx.query(`INSERT INTO crm.operation_pipeline_activation_heads
        (workspace_id,current_sequence) VALUES ($1,$2)`, [workspaceId, row.sequence]);
      await tx.query(`INSERT INTO crm.operation_pipeline_activations
        (workspace_id,sequence,draft_revision,command_id,actor_user_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [workspaceId, row.sequence, draftRevision, commandId, actor.id, sealed.version, sealed.keyId, sealed.nonce, sealed.tag, sealed.ciphertext]);
      if (before && (await tx.query(`UPDATE crm.operation_pipeline_activation_heads SET current_sequence=$2
        WHERE workspace_id=$1 AND current_sequence=$3`, [workspaceId, row.sequence, before.sequence])).rowCount !== 1) throw invalid();
      return pipelineActivationView({ ...row, updatedAt });
    }
  };
}
