import { RequestError } from '../server-utils.js';
import { isLegacyActorId } from './import-memberships.js';
import { postgresRecordId, withWorkspaceTransaction } from './postgres.js';
import { createRecordEncryption } from './record-encryption.js';

const invalid = () => Object.assign(new Error('O histórico de movimentação do contato é inválido.'),
  { code: 'INBOX_STAGE_MOVE_INVALID' });
const stageId = value => typeof value === 'string' && value.length > 0 && value.length <= 100 && value.isWellFormed() && !value.includes('\0');
const operatorId = value => Boolean(value) && isLegacyActorId(value);
const context = (workspaceId, id, revision, ordinal, catalogRevision) => ({ workspaceId, purpose: 'inbox-contact-stage-move',
  recordId: JSON.stringify([postgresRecordId(id), String(revision), ordinal, catalogRevision === null ? null : String(catalogRevision)]) });

function position({ stageId: stage, outcome, lostReason } = {}) {
  if (!stageId(stage) || !['open', 'won', 'lost'].includes(outcome)
    || (lostReason !== null && typeof lostReason !== 'string')) throw invalid();
  return { stageId: stage, outcome, lostReason };
}

export function createInboxContactStageMoves({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  async function latest(tx, workspaceId, id) {
    const { rows: [row] } = await tx.query(`SELECT revision,pipeline_ordinal,catalog_revision,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_stage_moves WHERE workspace_id=$1 AND contact_id=$2 ORDER BY revision DESC LIMIT 1`,
    [workspaceId, postgresRecordId(id)]);
    if (!row) return null;
    const { pipelineId, before, after, actorId, at } = await encryption.open(
      context(workspaceId, id, row.revision, row.pipeline_ordinal, row.catalog_revision), row);
    const previous = position(before);
    const current = position(after);
    if (!stageId(pipelineId) || !operatorId(actorId) || !Number.isSafeInteger(at)
      || previous.stageId === current.stageId) throw invalid();
    return { pipelineId, position: current, revision: Number(row.revision) };
  }

  async function read(tx, workspaceId, frozen, catalog) {
    if (!frozen) return null;
    const current = await latest(tx, workspaceId, frozen.leadId);
    if (!current) return frozen;
    if (current.pipelineId !== frozen.pipelineId || !catalog?.stages.some(stage =>
      stage.id === current.position.stageId && stage.pipelineId === current.pipelineId)) throw invalid();
    return { ...frozen, ...current.position };
  }

  return {
    read,
    async move(tx, workspaceId, frozen, destination, actorId, catalog, revisions) {
      if (!stageId(destination)) throw new RequestError(400, 'Informe uma etapa válida.');
      const stage = catalog?.stages.find(item => item.id === destination);
      if (!frozen || !stage || stage.pipelineId !== frozen.pipelineId) {
        throw new RequestError(400, 'A etapa precisa pertencer ao funil deste lead.');
      }
      const id = postgresRecordId(frozen.leadId);
      await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, id]);
      const current = await latest(tx, workspaceId, id);
      if ((current && current.pipelineId !== frozen.pipelineId) || !operatorId(actorId)) throw invalid();
      const before = current?.position ?? position(frozen);
      if (before.stageId === destination) return { ...frozen, ...before };
      // Legacy stage moves preserve a lost outcome in a neutral stage and reopen a won outcome.
      const outcome = stage.outcome ?? (before.outcome === 'won' ? 'open' : before.outcome);
      const lostReason = stage.outcome === null && outcome === 'lost' ? before.lostReason : null;
      const after = position({ stageId: destination, outcome, lostReason });
      const revision = (current?.revision ?? 0) + 1;
      const ordinal = catalog.pipelines.findIndex(item => item.id === frozen.pipelineId) + 1;
      const catalogRevision = revisions?.get(frozen.pipelineId)?.revision ?? null;
      const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(context(workspaceId, id, revision, ordinal, catalogRevision),
        { pipelineId: frozen.pipelineId, actorId, at: Date.now(), before, after });
      await tx.query(`INSERT INTO crm.inbox_contact_stage_moves
        (workspace_id,contact_id,revision,pipeline_ordinal,catalog_revision,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [workspaceId, id, revision, ordinal, catalogRevision, version, keyId, nonce, tag, ciphertext]);
      return { ...frozen, ...after };
    },
    hasMoves(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_stage_moves WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    }
  };
}
