import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { isLegacyActorId } from '../import/memberships.js';
import { postgresRecordId, withWorkspaceTransaction } from '../core/postgres.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const invalid = () => Object.assign(new Error('O histórico de movimentação do contato é inválido.'),
  { code: 'INBOX_STAGE_MOVE_INVALID' });
const stageId = value => typeof value === 'string' && value.length > 0 && value.length <= 100 && value.isWellFormed() && !value.includes('\0');
const operatorId = value => Boolean(value) && isLegacyActorId(value);
const stageColumns = `revision,pipeline_ordinal,catalog_revision,workflow_run_command_id,first_sale_id,
  envelope_version AS version,key_id AS "keyId",nonce,tag`;
const context = (workspaceId, id, revision, ordinal, catalogRevision, workflowCommandId, firstSaleId) => ({
  workspaceId, purpose: 'inbox-contact-stage-move',
  recordId: JSON.stringify([postgresRecordId(id), String(revision), ordinal, catalogRevision === null ? null : String(catalogRevision),
    ...(workflowCommandId ? [workflowCommandId] : []), ...(firstSaleId ? [{ firstSaleId }] : [])])
});

const validValue = value => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e12);

function position({ stageId: stage, outcome, lostReason, value } = {}) {
  if (!stageId(stage) || !['open', 'won', 'lost'].includes(outcome)
    || (lostReason !== null && typeof lostReason !== 'string') || (value !== undefined && !validValue(value))) throw invalid();
  return { stageId: stage, outcome, lostReason, ...(value !== undefined && { value:value === 0 ? 0 : value }) };
}

function placement(input, fallbackPipelineId) {
  const pipelineId = input?.pipelineId ?? fallbackPipelineId;
  const manualPin = input?.manualPin ?? false;
  const hasPipelineTransfers = input?.hasPipelineTransfers ?? false;
  if (!stageId(pipelineId) || typeof manualPin !== 'boolean' || typeof hasPipelineTransfers !== 'boolean') throw invalid();
  return { ...position(input), pipelineId, manualPin, hasPipelineTransfers };
}

function currentPlacement(frozen, { manualPin, ...state }) {
  return { ...frozen, ...state, ...(manualPin && { pinned:true, routingState:'manual', routedRuleId:null }) };
}

export function createInboxContactStageMoves({ pool, keyProvider }) {
  const encryption = createRecordEncryption(keyProvider);
  async function decodeRevision(workspaceId, id, row) {
    const { pipelineId, before, after, actorId, at, change } = await encryption.open(
      context(workspaceId, id, row.revision, row.pipeline_ordinal, row.catalog_revision, row.workflow_run_command_id, row.first_sale_id), row);
    const previous = placement(before, pipelineId);
    const current = placement(after, pipelineId);
    if (pipelineId !== current.pipelineId || !operatorId(actorId) || !Number.isSafeInteger(at) || isDeepStrictEqual(previous, current)) throw invalid();
    if (row.first_sale_id && (current.outcome !== 'won' || (previous.pipelineId === pipelineId && previous.outcome === 'won'))) throw invalid();
    if (change === 'pipeline') {
      if (!current.manualPin || current.hasPipelineTransfers !== (previous.hasPipelineTransfers || previous.pipelineId !== current.pipelineId)) {
        throw invalid();
      }
    } else {
      const stageChanged = change === undefined && previous.stageId !== current.stageId;
      const outcomeChanged = change === 'outcome' && current.value !== undefined;
      if ((!stageChanged && !outcomeChanged) || previous.pipelineId !== current.pipelineId
        || previous.manualPin !== current.manualPin || previous.hasPipelineTransfers !== current.hasPipelineTransfers) throw invalid();
    }
    return { previous, position:current, revision:Number(row.revision), ordinal:row.pipeline_ordinal, actorId, at };
  }

  async function latest(tx, workspaceId, id) {
    const { rows: [row] } = await tx.query(`SELECT ${stageColumns},ciphertext
      FROM crm.inbox_contact_stage_moves WHERE workspace_id=$1 AND contact_id=$2 ORDER BY revision DESC LIMIT 1`,
    [workspaceId, postgresRecordId(id)]);
    return row ? decodeRevision(workspaceId, id, row) : null;
  }

  async function previouslyWon(tx, workspaceId, id, ordinal, currentRevision) {
    if (!currentRevision) return false;
    const { rows:[anchor] } = await tx.query(`SELECT ${stageColumns},ciphertext
      FROM crm.inbox_contact_stage_moves WHERE workspace_id=$1 AND contact_id=$2 AND pipeline_ordinal=$3 AND revision=(
        SELECT stage_revision FROM crm.inbox_contact_first_sales WHERE workspace_id=$1 AND contact_id=$2 AND pipeline_ordinal=$3
      )`, [workspaceId,id,ordinal]);
    if (anchor) {
      const known = await decodeRevision(workspaceId,id,anchor);
      if (!anchor.first_sale_id || known.position.outcome !== 'won') throw invalid();
      return true;
    }
    const { rows:[history] } = await tx.query(`SELECT count(*) AS count FROM crm.inbox_contact_stage_moves
      WHERE workspace_id=$1 AND contact_id=$2`, [workspaceId,id]);
    if (Number(history.count) !== currentRevision) throw invalid();
    const pageSize = 50;
    let after = 0;
    while (after < currentRevision) {
      const { rows } = await tx.query(`SELECT ${stageColumns},ciphertext FROM crm.inbox_contact_stage_moves
        WHERE workspace_id=$1 AND contact_id=$2 AND pipeline_ordinal=$3 AND revision>$4 ORDER BY revision LIMIT $5`,
      [workspaceId, id, ordinal, after, pageSize]);
      for (const row of rows) {
        const step = await decodeRevision(workspaceId,id,row);
        if (step.position.outcome === 'won' || (step.previous.pipelineId === step.position.pipelineId
          && step.previous.outcome === 'won')) return true;
      }
      if (rows.length < pageSize) return false;
      after = Number(rows.at(-1).revision);
    }
    return false;
  }

  function reconcilePlacement(current, frozen, catalog) {
    const position = current?.position;
    if (current && ((!position.manualPin && position.pipelineId !== frozen.pipelineId)
      || catalog?.pipelines[current.ordinal - 1]?.id !== position.pipelineId
      || !catalog.stages.some(stage => stage.id === position.stageId && stage.pipelineId === position.pipelineId))) throw invalid();
    return placement({ ...frozen, ...position });
  }

  async function read(tx, workspaceId, frozen, catalog) {
    if (!frozen) return null;
    const current = await latest(tx, workspaceId, frozen.leadId);
    return current ? currentPlacement(frozen, reconcilePlacement(current, frozen, catalog)) : frozen;
  }

  async function changePosition(tx, workspaceId, frozen, actorId, catalog, revisions, at, next,
    { change, workflowCommandId = null, recordFirstSale } = {}) {
    const id = postgresRecordId(frozen.leadId);
    await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR UPDATE', [workspaceId, id]);
    const current = await latest(tx, workspaceId, id);
    if (!operatorId(actorId)) throw invalid();
    const before = reconcilePlacement(current, frozen, catalog);
    const after = placement(next(before));
    const result = (position, revision) => ({ ...currentPlacement(frozen, position), ...(workflowCommandId && {stageRevision:revision}) });
    if (isDeepStrictEqual(before, after)) return result(before, null);
    const revision = (current?.revision ?? 0) + 1;
    const ordinal = catalog.pipelines.findIndex(item => item.id === after.pipelineId) + 1;
    const catalogRevision = revisions?.get(after.pipelineId)?.revision ?? null;
    let firstSaleId = null;
    const wonNow = after.outcome === 'won' && (before.outcome !== 'won' || before.pipelineId !== after.pipelineId);
    const startedWon = frozen.outcome === 'won' && frozen.pipelineId === after.pipelineId;
    if (recordFirstSale && wonNow && !startedWon && !await previouslyWon(tx, workspaceId, id, ordinal, current?.revision ?? 0)) {
      firstSaleId = await recordFirstSale(tx, workspaceId, id, { ...after, ordinal, revision, at });
    }
    const { version, keyId, nonce, tag, ciphertext } = await encryption.seal(
      context(workspaceId, id, revision, ordinal, catalogRevision, workflowCommandId, firstSaleId),
      { pipelineId:after.pipelineId, actorId, at, before, after, ...(change && { change }) });
    await tx.query(`INSERT INTO crm.inbox_contact_stage_moves
      (workspace_id,contact_id,revision,pipeline_ordinal,catalog_revision,envelope_version,key_id,nonce,tag,ciphertext,workflow_run_command_id,first_sale_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [workspaceId, id, revision, ordinal, catalogRevision, version, keyId, nonce, tag, ciphertext, workflowCommandId, firstSaleId]);
    return result(after, String(revision));
  }

  return {
    read,
    async reportTransitions(tx, workspaceId, frozen, catalog, budget) {
      const id = postgresRecordId(frozen.leadId);
      const maximumRevisions = 100;
      const { rows } = await tx.query(`WITH sample AS MATERIALIZED (
          SELECT revision,pg_catalog.octet_length(ciphertext) AS bytes
          FROM crm.inbox_contact_stage_moves WHERE workspace_id=$1 AND contact_id=$2 ORDER BY revision LIMIT $3+1
        ), room AS (SELECT count(*)<=$3 AND sum(bytes)<=$4 AS allowed FROM sample)
        SELECT entry.revision,entry.pipeline_ordinal,entry.catalog_revision,entry.workflow_run_command_id,entry.first_sale_id,entry.envelope_version AS version,
          entry.key_id AS "keyId",entry.nonce,entry.tag,room.allowed,sample.bytes,
          CASE WHEN room.allowed THEN entry.ciphertext END AS ciphertext
        FROM sample CROSS JOIN room JOIN crm.inbox_contact_stage_moves entry
          ON entry.workspace_id=$1 AND entry.contact_id=$2 AND entry.revision=sample.revision ORDER BY sample.revision`,
      [workspaceId, id, maximumRevisions, Math.min(budget.bytes, 1024 * 1024)]);
      if (rows[0] && !rows[0].allowed) throw new RequestError(422, 'O histórico comercial excede o limite deste relatório.');
      budget.bytes -= rows.reduce((total, row) => total + row.bytes, 0);
      let state = placement(frozen);
      const events = [];
      for (const row of rows) {
        const step = await decodeRevision(workspaceId, id, row);
        if (step.revision !== events.length + 1 || !isDeepStrictEqual({ ...state, value:state.value ?? null },
          { ...step.previous, value:step.previous.value ?? null })) throw invalid();
        const current = reconcilePlacement(step, frozen, catalog);
        const from = { pipelineId:state.pipelineId, stageId:state.stageId, outcome:state.outcome, value:state.value ?? null };
        const to = { pipelineId:current.pipelineId, stageId:current.stageId, outcome:current.outcome, value:current.value ?? null };
        events.push({ from, to, actorId:step.actorId, at:new Date(step.at).toISOString() });
        state = current;
      }
      return events;
    },
    async readFirstSaleActor(tx, workspaceId, { saleId, contactId, pipelineOrdinal, stageRevision }, { pipelineId, occurredAt, value }) {
      const { rows: [row] } = await tx.query(`SELECT ${stageColumns},ciphertext FROM crm.inbox_contact_stage_moves
        WHERE workspace_id=$1 AND contact_id=$2 AND pipeline_ordinal=$3 AND revision=$4 AND first_sale_id=$5`,
      [workspaceId, contactId, pipelineOrdinal, stageRevision, saleId]);
      if (!row) throw invalid();
      const { actorId, at, position: recorded } = await decodeRevision(workspaceId, contactId, row);
      if (recorded.pipelineId !== pipelineId || recorded.outcome !== 'won' || (recorded.value ?? null) !== value
        || new Date(at).toISOString() !== occurredAt) throw invalid();
      return actorId;
    },
    async move(tx, workspaceId, frozen, destination, actorId, catalog, revisions, at = Date.now(), workflowCommandId, recordFirstSale) {
      if (!stageId(destination)) throw new RequestError(400, 'Informe uma etapa válida.');
      const stage = catalog?.stages.find(item => item.id === destination);
      if (!frozen || !stage) {
        throw new RequestError(400, 'A etapa precisa pertencer ao funil deste lead.');
      }
      return changePosition(tx, workspaceId, frozen, actorId, catalog, revisions, at, before => {
        if (stage.pipelineId !== before.pipelineId) throw new RequestError(400, 'A etapa precisa pertencer ao funil deste lead.');
        if (before.stageId === destination) return before;
        const outcome = stage.outcome ?? (before.outcome === 'won' ? 'open' : before.outcome);
        const lostReason = stage.outcome === null && outcome === 'lost' ? before.lostReason : null;
        return { ...before, stageId:destination, outcome, lostReason };
      }, { workflowCommandId, recordFirstSale });
    },
    async setOutcome(tx, workspaceId, frozen, input, actorId, catalog, revisions, at = Date.now(), recordFirstSale) {
      if (!frozen || !catalog) throw new RequestError(409, 'O contato precisa de um funil antes de registrar o resultado.');
      const { status, reason, value } = input;
      return changePosition(tx, workspaceId, frozen, actorId, catalog, revisions, at, before => {
        const stages = catalog.stages.filter(stage => stage.pipelineId === before.pipelineId).sort((left, right) => left.position - right.position);
        const current = stages.find(stage => stage.id === before.stageId);
        if (!current) throw invalid();
        const target = status !== 'open' ? stages.find(stage => stage.outcome === status)
          : current.outcome === 'won' || current.outcome === 'lost' ? stages.find(stage => stage.outcome === null) : null;
        return { ...before, stageId:target && current.outcome !== status ? target.id : before.stageId, outcome:status,
          lostReason:status === 'lost' ? reason : null, value:value === undefined ? before.value ?? null : value };
      }, { change:'outcome', recordFirstSale });
    },
    async transfer(tx, workspaceId, frozen, { pipelineId, stageId:destination }, actorId, catalog, revisions, at = Date.now(), recordFirstSale) {
      if (!frozen || !catalog) throw new RequestError(409, 'Concilie o vínculo comercial do contato antes de transferir.');
      const target = catalog.pipelines.find(pipeline => pipeline.id === pipelineId && pipeline.active);
      if (!target) throw new RequestError(400, 'Escolha um funil ativo.');
      const stages = catalog.stages.filter(stage => stage.pipelineId === pipelineId).sort((left, right) => left.position - right.position);
      const stage = destination ? stages.find(item => item.id === destination) : stages[0];
      if (!stage) throw new RequestError(400, 'A etapa de destino precisa pertencer ao funil escolhido.');
      return changePosition(tx, workspaceId, frozen, actorId, catalog, revisions, at, before => {
        const changed = before.pipelineId !== pipelineId;
        return { ...before, pipelineId, stageId:stage.id, manualPin:true,
          hasPipelineTransfers:before.hasPipelineTransfers || changed,
          outcome:changed ? stage.outcome ?? 'open' : before.outcome, lostReason:changed ? null : before.lostReason };
      }, { change:'pipeline', recordFirstSale });
    },
    hasMoves(workspaceId) {
      return withWorkspaceTransaction(pool, workspaceId, async tx =>
        (await tx.query('SELECT 1 FROM crm.inbox_contact_stage_moves WHERE workspace_id=$1 LIMIT 1', [workspaceId])).rowCount > 0);
    }
  };
}
