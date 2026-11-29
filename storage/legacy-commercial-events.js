import { createHash } from 'node:crypto';
import { trafficKeys } from '../lead-tools.js';
import { inspectLegacyCommercialWorkspaces } from './legacy-pipelines.js';
import { legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const batchKinds = ['events', 'touches', 'sessions'];
const sourceTables = ['lead_events', 'lead_touches', 'handling_sessions'];
const eventTypes = new Set(['created', 'pipeline', 'stage', 'routing', 'outcome', 'contact', 'handoff', 'attribution', 'assignment']);
const formatVersion = 1;
export const commercialTouchFields = Object.freeze([...trafficKeys, 'channel_id', 'event_id']);

export function legacyCommercialPlanSha256(catalogPlanSha256, batchSize) {
  return createHash('sha256').update(JSON.stringify([
    'follow-leadz.crm.commercial-events', formatVersion, catalogPlanSha256, batchSize
  ])).digest('hex');
}

function invalidHistory(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_COMMERCIAL_INVALID' });
}

function tableExists(database, tables, name) {
  if (tables.has(name)) return true;
  if (database.prepare("SELECT 1 FROM main.sqlite_schema WHERE lower(name) = ? AND type IN ('table', 'view')").get(name)) {
    throw invalidHistory('A cópia tem um objeto incompatível com o esquema do histórico comercial.');
  }
  return false;
}

function readRows(database, table, fields, optional = {}, ids) {
  const columns = new Set(database.prepare(`PRAGMA main.table_info(${table})`).all().map(row => row.name));
  const expressions = Object.entries(optional).map(([column, fallback]) => columns.has(column) ? column : `${fallback} AS ${column}`);
  const where = ids ? ` WHERE id IN (${ids.map(() => '?').join(', ')})` : '';
  const query = database.prepare(`SELECT id, lead_id, ${[...fields, ...expressions].join(', ')} FROM main.${table}${where}`);
  query.setReadBigInts(true);
  return query.iterate(...(ids ?? []));
}

function selectedRows(database, table, fields, optional, records) {
  const rows = readRows(database, table, fields, optional, records.map(({ id }) => BigInt(id)));
  return new Map(Array.from(rows, row => [String(row.id), row]));
}

function utcTime(value) {
  try { return legacyUtcMillis(value); }
  catch { throw invalidHistory('O histórico comercial contém um horário inválido.'); }
}

function collect(rows, leadIds, project) {
  const ids = new Set();
  const records = [];
  for (const row of rows) {
    if (typeof row.id !== 'bigint' || row.id < 1n || ids.has(row.id)) {
      throw invalidHistory('O histórico comercial contém um ID inválido ou repetido na empresa.');
    }
    if (typeof row.lead_id !== 'bigint' || !leadIds.has(String(row.lead_id))) {
      throw invalidHistory('Um registro histórico não tem um lead na mesma empresa.');
    }
    ids.add(row.id);
    records.push(project(row));
  }
  // UTC first. Preserve the 64-bit original ID for ties and for conversion cursors.
  records.sort((left, right) => left.time - right.time || (left.sourceId < right.sourceId ? -1 : left.sourceId > right.sourceId ? 1 : 0));
  return records.map(({ time, sourceId, leadId, ...item }) => ({ id: String(sourceId), leadId, at: new Date(time).toISOString(), ...item }));
}

function readTouches(database, leadIds, byExternalId) {
  return collect(readRows(database, 'lead_touches', ['occurred_at'], { event_id: 'NULL' }), leadIds, row => {
    const { event_id: externalId } = row;
    const leadId = String(row.lead_id);
    const time = utcTime(row.occurred_at);
    if (externalId !== null) {
      if (typeof externalId !== 'string') throw invalidHistory('Uma atribuição tem um identificador de origem inválido.');
      const key = JSON.stringify([leadId, externalId]);
      if (byExternalId.has(key)) throw invalidHistory('Uma atribuição de origem está repetida para o mesmo lead.');
      byExternalId.set(key, { id: String(row.id), time });
    }
    return { sourceId: row.id, leadId, time };
  });
}

function references(row, details, pipelines, stages) {
  const { type, pipeline_id: pipelineId, from_stage: from, to_stage: to } = row;
  const { fromPipelineId, toPipelineId, pipelineTransfer } = details;
  if (!pipelines.has(pipelineId)) throw invalidHistory('Um evento aponta para um funil ausente na empresa.');
  let previousPipeline = pipelineId;
  let previousPipelineOrdinal = null;

  if (pipelineTransfer !== undefined && typeof pipelineTransfer !== 'boolean') {
    throw invalidHistory('Um evento tem estado de transferência inválido.');
  }
  if (pipelineTransfer === true) {
    // Outcome on transfer belongs to the destination. The old pipeline is kept as context only.
    if (type !== 'outcome' || fromPipelineId === pipelineId || !pipelines.has(fromPipelineId)
      || (toPipelineId !== undefined && toPipelineId !== pipelineId)) {
      throw invalidHistory('Um resultado de transferência tem referências históricas inválidas.');
    }
    previousPipelineOrdinal = pipelines.get(fromPipelineId);
  } else if (fromPipelineId !== undefined || toPipelineId !== undefined) {
    if (!['stage', 'pipeline', 'routing'].includes(type) || !pipelines.has(fromPipelineId) || toPipelineId !== pipelineId) {
      throw invalidHistory('Uma transferência aponta para funis incompatíveis.');
    }
    previousPipeline = fromPipelineId;
    previousPipelineOrdinal = pipelines.get(fromPipelineId);
  }
  if ((type === 'pipeline' || type === 'routing') && previousPipelineOrdinal === null) {
    throw invalidHistory('Uma transferência está sem origem ou destino no histórico.');
  }
  if (previousPipelineOrdinal !== null && (from === null || to === null)) {
    throw invalidHistory('Uma transferência está sem referência de etapa no histórico.');
  }
  if (type === 'created' && details.pipelineId !== undefined && details.pipelineId !== pipelineId) {
    throw invalidHistory('O funil de criação diverge do histórico comercial.');
  }
  function stageOrdinal(stageId, expectedPipeline) {
    if (stageId === null) return null;
    const stage = stages.get(stageId);
    if (!stage || stage.pipelineId !== expectedPipeline) throw invalidHistory('Uma etapa histórica pertence a outro funil ou empresa.');
    return stage.ordinal;
  }
  return { pipelineOrdinal: pipelines.get(pipelineId), previousPipelineOrdinal,
    fromStageOrdinal: stageOrdinal(from, previousPipeline), toStageOrdinal: stageOrdinal(to, pipelineId) };
}

export function commercialEventCatalog({ pipelines, stages }) {
  return {
    pipelines: new Map(pipelines.map(({ id }, index) => [id, index + 1])),
    stages: new Map(stages.map(({ id, pipelineId }, index) => [id, { pipelineId, ordinal: index + 1 }]))
  };
}

function parsedDetails(value) {
  let details;
  try { details = typeof value === 'string' ? JSON.parse(value) : null; }
  catch { throw invalidHistory('O histórico comercial contém detalhes inválidos.'); }
  if (!details || typeof details !== 'object' || Array.isArray(details)) throw invalidHistory('O histórico comercial contém detalhes inválidos.');
  return details;
}

export function commercialEventReferences({ type, pipelineId, fromStage, toStage, details }, catalog) {
  return references({ type, pipeline_id: pipelineId, from_stage: fromStage, to_stage: toStage }, parsedDetails(details),
    catalog.pipelines, catalog.stages);
}

export function isCommercialEventOutcome(type, outcome) {
  return eventTypes.has(type) && (type === 'outcome' ? ['open', 'won', 'lost'].includes(outcome) : outcome === null);
}

function readEvents(database, leadIds, pipelines, stages, byExternalId) {
  const rows = readRows(database, 'lead_events', ['type', 'created_at'], {
    pipeline_id: "'default'", details: "'{}'", from_stage: 'NULL', to_stage: 'NULL', outcome: 'NULL'
  });
  const timeMatches = new Map();
  const records = collect(rows, leadIds, row => {
    const { type, outcome } = row;
    if (!isCommercialEventOutcome(type, outcome)) {
      throw invalidHistory('O histórico comercial contém tipo ou resultado inválido.');
    }
    const details = parsedDetails(row.details);

    const leadId = String(row.lead_id);
    const time = utcTime(row.created_at);
    let survivingTouch = null;
    let matchesTime = false;
    if (type === 'attribution' && details.eventId !== undefined && details.eventId !== null) {
      const touch = byExternalId.get(JSON.stringify([leadId, details.eventId]));
      if (typeof details.eventId !== 'string' || !touch) throw invalidHistory('A atribuição histórica não corresponde a um toque do mesmo lead.');
      survivingTouch = touch.id;
      matchesTime = time === touch.time;
      if (matchesTime) timeMatches.set(touch.id, (timeMatches.get(touch.id) ?? 0) + 1);
    }
    return { sourceId: row.id, leadId, time, type, outcome, ...references(row, details, pipelines, stages), survivingTouch, matchesTime };
  });
  // Merging leads keeps their events but deduplicates touches by external ID. A surviving touch is not always an exact match.
  return records.map(({ survivingTouch, matchesTime, ...record }) => {
    const exact = matchesTime && timeMatches.get(survivingTouch) === 1;
    return { ...record, touchId: exact ? survivingTouch : null, canonicalTouchId: exact ? null : survivingTouch };
  });
}

const sessionDefaults = { ended_at: 'NULL', pipeline_id: "'default'" };

function readSessions(database, leadIds, pipelines) {
  let reversedSessions = 0;
  const rows = readRows(database, 'handling_sessions', ['started_at'], sessionDefaults);
  const sessions = collect(rows, leadIds, row => {
    const pipelineOrdinal = pipelines.get(row.pipeline_id);
    if (!pipelineOrdinal) throw invalidHistory('Uma sessão de atendimento aponta para outro funil ou empresa.');
    const time = utcTime(row.started_at);
    const end = row.ended_at === null ? null : utcTime(row.ended_at);
    // The legacy metrics clamp a reversed interval to zero. Keep the original times for reconciliation.
    if (end !== null && end < time) reversedSessions += 1;
    return { sourceId: row.id, leadId: String(row.lead_id), time, endedAt: end === null ? null : new Date(end).toISOString(), pipelineOrdinal };
  });
  return { sessions, reversedSessions };
}

function projectHistory(database, tables, catalog) {
  const leadIds = new Set(catalog.leadStages.map(lead => lead.leadId));
  const { pipelines, stages } = commercialEventCatalog(catalog);
  const byExternalId = new Map();
  const touches = tableExists(database, tables, 'lead_touches') ? readTouches(database, leadIds, byExternalId) : [];
  const events = tableExists(database, tables, 'lead_events') ? readEvents(database, leadIds, pipelines, stages, byExternalId) : [];
  const handling = tableExists(database, tables, 'handling_sessions') ? readSessions(database, leadIds, pipelines) : { sessions: [], reversedSessions: 0 };
  return { events, touches, ...handling };
}

function pages(entries, batchSize) {
  const result = [];
  for (let offset = 0; offset < entries.length; offset += batchSize) {
    result.push({ batchNumber: result.length + 1, records: entries.slice(offset, offset + batchSize) });
  }
  return result;
}

async function inspectHistoryPlan(directory, expectedInventory, { catalogPlanSha256, batchSize = 100 } = {}, inspect) {
  if (typeof catalogPlanSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(catalogPlanSha256)
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new TypeError('Informe o plano de funis e um tamanho de lote de 1 a 100.');

  const manifest = structuredClone(expectedInventory);
  const projected = new Map();
  const catalog = await inspectLegacyCommercialWorkspaces(directory, manifest, (database, workspaceId, projection, tables) => {
    const history = projectHistory(database, tables, projection);
    projected.set(workspaceId, history);
    inspect?.(database, workspaceId, history);
  });
  if (catalog.planSha256 !== catalogPlanSha256) throw invalidHistory('O histórico diverge do plano aceito de funis.');
  const workspaces = manifest.workspaces.map(({ id, provisioned, databases }) => {
    if (!provisioned) return { workspaceId: id, status: 'unprovisioned' };
    const history = projected.get(id);
    const inbox = databases.find(source => source.file.endsWith('inbox.sqlite'));
    const counts = new Map(inbox.tables.map(({ name, rows }) => [name, rows]));
    const totals = {};
    const batches = {};
    for (const [index, kind] of batchKinds.entries()) {
      totals[kind] = String(history[kind].length);
      if (totals[kind] !== (counts.get(sourceTables[index]) ?? '0')) throw invalidHistory('A contagem do histórico comercial diverge do manifesto.');
      batches[kind] = pages(history[kind], batchSize);
    }
    return { workspaceId: id, status: 'ready', totals, reversedSessions: String(history.reversedSessions), ...batches };
  });
  const planSha256 = legacyCommercialPlanSha256(catalogPlanSha256, batchSize);
  return { formatVersion, manifestSha256: catalog.manifestSha256, catalogPlanSha256, batchSize, planSha256, workspaces };
}

/** Confere o histórico com o catálogo e o manifesto. A saída contém somente coordenadas e contagens. */
export function planLegacyCommercialEvents(directory, expectedInventory, options) {
  return inspectHistoryPlan(directory, expectedInventory, options);
}

function selectedTouches(database, records) {
  const optional = Object.fromEntries(commercialTouchFields.map(field => [field, 'NULL']));
  const rows = selectedRows(database, 'lead_touches', ['occurred_at'], optional, records);
  return records.map(({ id, leadId, at }) => {
    const { lead_id, occurred_at, id: _id, ...signals } = rows.get(id) ?? {};
    if (String(lead_id) !== leadId || utcTime(occurred_at) !== Date.parse(at)
      || Object.values(signals).some(value => value !== null && typeof value !== 'string')) {
      throw invalidHistory('O conteúdo do toque diverge da posição no plano aceito.');
    }
    return { id, leadId, at, sourceOccurredAt: occurred_at, signals };
  });
}

/** Lê sinais somente para a página escolhida e só os devolve após conferir toda a cópia. */
export async function readLegacyCommercialTouchBatch(directory, expectedInventory, {
  workspaceId, catalogPlanSha256, commercialPlanSha256, batchNumber, batchSize = 100
} = {}) {
  const result = await selectedCommercialBatch(directory, expectedInventory,
    { workspaceId, catalogPlanSha256, commercialPlanSha256, batchNumber, batchSize }, 'touches', selectedTouches);
  return { touches: result.records, sourceManifestSha256: result.sourceManifestSha256 };
}

async function selectedCommercialBatch(directory, expectedInventory, {
  workspaceId, catalogPlanSha256, commercialPlanSha256, batchNumber, batchSize = 100
}, kind, select) {
  if (!isPostgresWorkspaceId(workspaceId) || !Number.isSafeInteger(batchNumber) || batchNumber < 1
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100
    || typeof commercialPlanSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(commercialPlanSha256)) {
    throw new TypeError('Informe a empresa e a posição no plano aceito do histórico comercial.');
  }
  let records;
  const start = (batchNumber - 1) * batchSize;
  const plan = await inspectHistoryPlan(directory, expectedInventory, { catalogPlanSha256, batchSize }, (database, workspace, history) => {
    if (workspace !== workspaceId || start >= history[kind].length) return;
    records = select(database, history[kind].slice(start, start + batchSize));
  });
  if (!records || plan.planSha256 !== commercialPlanSha256) throw invalidHistory('O lote diverge do plano aceito do histórico comercial.');
  return { records, sourceManifestSha256: plan.manifestSha256 };
}

function selectedEvents(database, records) {
  const optional = { pipeline_id: "'default'", from_stage: 'NULL', to_stage: 'NULL', user_id: 'NULL', user_name: 'NULL',
    channel_id: 'NULL', details: "'{}'" };
  const rows = selectedRows(database, 'lead_events', ['created_at'], optional, records);
  return records.map(record => {
    const { lead_id, created_at, pipeline_id, from_stage, to_stage, user_id, user_name, channel_id, details } = rows.get(record.id) ?? {};
    if (String(lead_id) !== record.leadId || utcTime(created_at) !== Date.parse(record.at)
      || [user_id, user_name, channel_id].some(value => value !== null && typeof value !== 'string')) {
      throw invalidHistory('O conteúdo do evento diverge da posição no plano aceito.');
    }
    return { ...record, sourceOccurredAt: created_at, pipelineId: pipeline_id, fromStage: from_stage, toStage: to_stage,
      userId: user_id, userName: user_name, channelId: channel_id, details };
  });
}

/** Devolve uma página de eventos somente depois de conferir o manifesto e a posição. */
export async function readLegacyCommercialEventBatch(directory, expectedInventory, selection) {
  const { records, sourceManifestSha256 } = await selectedCommercialBatch(directory, expectedInventory, { ...selection }, 'events', selectedEvents);
  return { events: records, sourceManifestSha256 };
}

function selectedSessions(database, records) {
  const optional = { ...sessionDefaults, user_id: 'NULL', user_name: 'NULL', channel_id: 'NULL' };
  const rows = selectedRows(database, 'handling_sessions', ['started_at'], optional, records);
  return records.map(record => {
    const { lead_id, started_at, ended_at, pipeline_id, user_id, user_name, channel_id } = rows.get(record.id) ?? {};
    if (String(lead_id) !== record.leadId || utcTime(started_at) !== Date.parse(record.at)
      || (ended_at === null ? null : new Date(utcTime(ended_at)).toISOString()) !== record.endedAt
      || [user_id, user_name, channel_id].some(value => value !== null && typeof value !== 'string')) {
      throw invalidHistory('O conteúdo da sessão de atendimento diverge da posição no plano aceito.');
    }
    return { ...record, sourceStartedAt: started_at, sourceEndedAt: ended_at, pipelineId: pipeline_id,
      userId: user_id, userName: user_name, channelId: channel_id };
  });
}

/** Devolve a página escolhida com os horários originais e a atribuição histórica. */
export async function readLegacyHandlingSessionBatch(directory, expectedInventory, selection) {
  const { records, sourceManifestSha256 } = await selectedCommercialBatch(directory, expectedInventory, { ...selection }, 'sessions', selectedSessions);
  return { sessions: records, sourceManifestSha256 };
}
