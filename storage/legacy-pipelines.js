import { createHash } from 'node:crypto';
import { checkedRoutingRules, defaultPipelineStages, initialPipeline } from '../pipeline-routing.js';
import { reconcileLegacyIdentity } from './legacy-identity.js';
import { inspectLegacyInboxBatch, readSelectedLegacyContacts } from './legacy-inbox-batches.js';
import { legacyId } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const formatVersion = 1;
const ruleIdPattern = /^[A-Za-z0-9_-]{1,100}$/;

export function legacyPipelinePlanSha256(manifestSha256) {
  return createHash('sha256')
    .update(JSON.stringify(['follow-leadz.crm.pipelines', formatVersion, manifestSha256])).digest('hex');
}

function invalidPipelines(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_PIPELINES_INVALID' });
}

function readIntegers(database, sql, parameters = []) {
  const select = database.prepare(sql);
  select.setReadBigInts(true);
  return select.iterate(...parameters);
}

function isPipelineId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 100 && !value.includes('\0');
}

function isFlag(value) {
  return value === 0n || value === 1n;
}

function isPosition(value) {
  return typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER);
}

function hasTable(database, tables, name) {
  if (tables.has(name)) return true;
  // An absent historical table and a view or virtual table with the same name have different meanings.
  const object = database.prepare(`SELECT 1 FROM main.sqlite_schema
    WHERE lower(name) = ? AND type IN ('table', 'view')`).get(name);
  if (object) throw invalidPipelines('A cópia tem um objeto incompatível com o esquema do funil.');
  return false;
}

function readPipelines(database, tables) {
  const pipelines = new Map();
  if (!hasTable(database, tables, 'pipelines')) return pipelines;
  for (const row of readIntegers(database, 'SELECT id, is_default, active FROM main.pipelines ORDER BY is_default DESC, created_at, id')) {
    if (!isPipelineId(row.id) || pipelines.has(row.id) || !isFlag(row.is_default) || !isFlag(row.active)) {
      throw invalidPipelines('A cópia tem um funil inválido ou repetido.');
    }
    pipelines.set(row.id, { id: row.id, active: Boolean(row.active), isDefault: Boolean(row.is_default) });
  }
  return pipelines;
}

function readStages(database, tables, pipelines) {
  const stages = new Map();
  if (!hasTable(database, tables, 'pipeline_stages')) return stages;
  const columns = new Set(database.prepare('PRAGMA main.table_info(pipeline_stages)').all().map(row => row.name));
  const pipeline = columns.has('pipeline_id') ? 'pipeline_id' : "'default'";
  const outcome = columns.has('outcome') ? 'outcome' : "CASE WHEN id = 'ganho' THEN 'won' ELSE NULL END";
  const lastPositions = new Map();
  for (const row of readIntegers(database, `SELECT id, ${pipeline} AS pipelineId, position,
    ${outcome} AS outcome
    FROM main.pipeline_stages ORDER BY pipelineId, position, id`)) {
    if (!isPipelineId(row.id) || stages.has(row.id) || !pipelines.has(row.pipelineId)
      || !isPosition(row.position) || ![null, 'won', 'lost'].includes(row.outcome)) {
      throw invalidPipelines('A cópia tem uma etapa inválida, repetida ou sem funil correspondente.');
    }
    if (lastPositions.get(row.pipelineId) === row.position) {
      throw invalidPipelines('A cópia tem duas etapas na mesma posição do funil.');
    }
    lastPositions.set(row.pipelineId, row.position);
    stages.set(row.id, { id: row.id, pipelineId: row.pipelineId, position: Number(row.position), outcome: row.outcome });
  }
  return stages;
}

function readRules(database, tables, targets, stages) {
  if (!hasTable(database, tables, 'pipeline_routing_rules')) return [];
  const rules = [];
  for (const row of readIntegers(database, `SELECT id, name, enabled, priority, pipeline_id AS pipelineId,
    stage_id AS stageId, conditions FROM main.pipeline_routing_rules ORDER BY priority, id`)) {
    if (typeof row.id !== 'string' || !ruleIdPattern.test(row.id) || !isFlag(row.enabled)
      || !isPosition(row.priority) || typeof row.conditions !== 'string' || stages.get(row.stageId)?.pipelineId !== row.pipelineId) {
      throw invalidPipelines('A cópia tem uma regra inválida ou com destino incompatível.');
    }
    rules.push({
      id: row.id, enabled: Boolean(row.enabled), priority: Number(row.priority), pipelineId: row.pipelineId,
      stageId: row.stageId, name: row.name, conditions: row.conditions
    });
  }
  try {
    const parsed = rules.map(rule => ({ ...rule, conditions: JSON.parse(rule.conditions) }));
    checkedRoutingRules(parsed, [...targets.values()]);
    return parsed;
  } catch {
    throw invalidPipelines('A cópia tem regras repetidas, condições inválidas ou destino arquivado para regra ativa.');
  }
}

function readLeadStages(database, stages, leadIds) {
  const columns = new Set(database.prepare('PRAGMA main.table_info(leads)').all().map(row => row.name));
  const pipeline = columns.has('pipeline_id') ? 'pipeline_id' : "'default'";
  const outcome = columns.has('outcome') ? 'outcome' : "CASE WHEN stage = 'ganho' THEN 'won' ELSE 'open' END";
  const pinned = columns.has('pipeline_pinned') ? 'pipeline_pinned' : '0';
  const routingState = columns.has('pipeline_routing_state') ? 'pipeline_routing_state' : "'legacy'";
  const routedRule = columns.has('routed_rule_id') ? 'routed_rule_id' : 'NULL';
  const filter = leadIds ? `WHERE id IN (${leadIds.map(() => '?').join(', ')})` : '';
  const leads = [];
  let previousId;
  for (const row of readIntegers(database, `SELECT id, ${pipeline} AS pipelineId, stage AS stageId,
    ${outcome} AS outcome, ${pinned} AS pinned, ${routingState} AS routingState, ${routedRule} AS routedRuleId
    FROM main.leads ${filter} ORDER BY id`, leadIds?.map(id => BigInt(id)))) {
    if (typeof row.id !== 'bigint' || row.id < 1n || row.id === previousId
      || stages.get(row.stageId)?.pipelineId !== row.pipelineId
      || !['open', 'won', 'lost'].includes(row.outcome) || !isFlag(row.pinned)
      || !['legacy', 'pending', 'manual', 'attributed'].includes(row.routingState)
      || (row.routedRuleId !== null && (typeof row.routedRuleId !== 'string' || !ruleIdPattern.test(row.routedRuleId)))) {
      throw invalidPipelines('A cópia tem um lead inválido, repetido ou com etapa de outro funil.');
    }
    previousId = row.id;
    // The active rule list can be replaced after a lead was routed. Its stored ID is historical.
    leads.push({
      leadId: legacyId(row.id), pipelineId: row.pipelineId, stageId: row.stageId, outcome: row.outcome,
      pinned: Boolean(row.pinned), routingState: row.routingState, routedRuleId: row.routedRuleId
    });
  }
  return leads;
}

function readWorkspace(database, tables) {
  const pipelines = readPipelines(database, tables);
  const sourcePipelineCount = pipelines.size;
  if (!sourcePipelineCount) pipelines.set('default', { id: 'default', active: true, isDefault: true, synthesized: true });
  const defaults = [...pipelines.values()].filter(pipeline => pipeline.isDefault);
  if (defaults.length !== 1 || !defaults[0].active || !pipelines.has('default')) {
    throw invalidPipelines('A cópia precisa de um funil padrão ativo e do funil original.');
  }
  const stages = readStages(database, tables, pipelines);
  const sourceStageCount = stages.size;
  const targets = new Map([...pipelines].map(([id, pipeline]) => [id, { ...pipeline, stages: [] }]));
  if (![...stages.values()].some(stage => stage.pipelineId === 'default')) {
    for (const [position, [id]] of defaultPipelineStages.entries()) {
      if (stages.has(id)) throw invalidPipelines('Uma etapa do funil original pertence a outro funil.');
      stages.set(id, { id, pipelineId: 'default', position, outcome: id === 'ganho' ? 'won' : null, synthesized: true });
    }
  }
  for (const stage of stages.values()) targets.get(stage.pipelineId).stages.push([stage.id]);
  if ([...targets.values()].some(target => target.stages.length === 0)) {
    throw invalidPipelines('A cópia tem um funil sem etapas.');
  }
  const rules = readRules(database, tables, targets, stages);
  const leadStages = readLeadStages(database, stages);
  const archivedLeadCount = leadStages.reduce((count, lead) => count + Number(!pipelines.get(lead.pipelineId).active), 0);
  const projection = {
    defaultPipelineId: defaults[0].id,
    sourceCounts: {
      pipelines: String(sourcePipelineCount), pipeline_stages: String(sourceStageCount),
      pipeline_routing_rules: String(rules.length), leads: String(leadStages.length)
    },
    archivedLeadCount: String(archivedLeadCount),
    pipelines: [...pipelines.values()], stages: [...stages.values()],
    rules: rules.map(({ conditions, name, ...rule }) => rule), leadStages
  };
  return { projection, rules };
}

async function inspectLegacyPipelines(directory, expectedInventory, inspectWorkspace) {
  const manifest = structuredClone(expectedInventory);
  const projections = new Map();
  const { manifestSha256 } = await reconcileLegacyIdentity(directory, manifest, {
    inspectInbox(database, workspaceId, tables) {
      const { projection, rules } = readWorkspace(database, tables);
      projections.set(workspaceId, projection);
      inspectWorkspace?.(database, workspaceId, projection, rules, tables);
    }
  });
  const workspaces = manifest.workspaces.map(({ id, provisioned, databases }) => {
    if (!provisioned) return { workspaceId: id, status: 'unprovisioned' };
    const projection = projections.get(id);
    const source = databases.find(database => database.file.endsWith('inbox.sqlite'));
    const counts = new Map(source.tables.map(({ name, rows }) => [name, rows]));
    if (Object.entries(projection.sourceCounts).some(([name, count]) => count !== (counts.get(name) ?? '0'))) {
      throw invalidPipelines('As contagens do funil divergem do inventário da caixa de entrada.');
    }
    return { workspaceId: id, status: 'ready', ...projection };
  });
  const planSha256 = legacyPipelinePlanSha256(manifestSha256);
  return { formatVersion, manifestSha256, planSha256, workspaces };
}

/** Produz a projeção técnica do funil dentro da conferência da mesma cópia aceita para a caixa. */
export function planLegacyPipelines(directory, expectedInventory) {
  return inspectLegacyPipelines(directory, expectedInventory);
}

/** Executa uma inspeção técnica do histórico dentro da conferência da cópia de funis. */
export function inspectLegacyCommercialWorkspaces(directory, expectedInventory, inspect) {
  return inspectLegacyPipelines(directory, expectedInventory, (database, workspaceId, projection, _rules, tables) => {
    inspect(database, workspaceId, projection, tables);
  });
}

function readCatalog(database, { pipelines, stages }) {
  const pipelineDetails = new Map();
  if (pipelines.some(pipeline => !pipeline.synthesized)) {
    for (const { id, ...details } of database.prepare(`SELECT id, name, description, color,
      created_at AS createdAt, updated_at AS updatedAt FROM main.pipelines`).iterate()) pipelineDetails.set(id, details);
  }
  const stageNames = new Map();
  if (stages.some(stage => !stage.synthesized)) {
    for (const { id, name } of database.prepare('SELECT id, name FROM main.pipeline_stages').iterate()) stageNames.set(id, name);
  }
  const defaultNames = new Map(defaultPipelineStages);
  return {
    pipelines: pipelines.map(pipeline => ({
      ...pipeline,
      ...(pipeline.synthesized ? { ...initialPipeline, createdAt: null, updatedAt: null } : pipelineDetails.get(pipeline.id))
    })),
    stages: stages.map(stage => ({ ...stage, name: stage.synthesized ? defaultNames.get(stage.id) : stageNames.get(stage.id) }))
  };
}

async function readPipelineSelection(directory, expectedInventory, { workspaceId, planSha256 } = {}, read) {
  if (!isPostgresWorkspaceId(workspaceId) || typeof planSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(planSha256)) {
    throw new TypeError('Informe a empresa e o plano aceito do catálogo de funis.');
  }
  let selected;
  const plan = await inspectLegacyPipelines(directory, expectedInventory, (database, currentWorkspace, projection, rules) => {
    if (workspaceId === currentWorkspace) selected = read(database, projection, rules);
  });
  if (!selected || plan.planSha256 !== planSha256) throw invalidPipelines('O catálogo diverge do plano aceito de funis.');
  return { selected, manifestSha256: plan.manifestSha256 };
}

/** Lê o conteúdo somente para a empresa escolhida no plano aceito, após conferir a cópia inteira. */
export async function readLegacyPipelineCatalog(directory, expectedInventory, selection) {
  const { selected } = await readPipelineSelection(directory, expectedInventory, selection, readCatalog);
  return selected;
}

export async function readLegacyPipelineRouting(directory, expectedInventory, selection) {
  const { selected } = await readPipelineSelection(directory, expectedInventory, selection, (database, projection, rules) => ({
    catalog: readCatalog(database, projection), rules
  }));
  return selected;
}

function readLeadDetails(database, leadIds) {
  const columns = new Set(database.prepare('PRAGMA main.table_info(leads)').all().map(row => row.name));
  const fields = [
    ['lost_reason', 'lostReason'], ['value', 'value'], ['pipeline_source', 'pipelineSource'],
    ['pipeline_channel_id', 'pipelineChannelId'], ['pipeline_email_account_id', 'pipelineEmailAccountId']
  ].map(([column, alias]) => `${columns.has(column) ? column : 'NULL'} AS ${alias}`);
  return [...readIntegers(database, `SELECT ${fields.join(', ')} FROM main.leads
    WHERE id IN (${leadIds.map(() => '?').join(', ')}) ORDER BY id`, leadIds.map(id => BigInt(id)))].map(row => ({
    ...row, value: typeof row.value === 'bigint' ? Number(row.value) : row.value
  }));
}

/** Os dois planos são validados contra a mesma cópia e a leitura de conteúdo se limita ao lote escolhido. */
export async function readLegacyLeadPipelineBatch(directory, expectedInventory, selection) {
  const chosen = { ...selection };
  const { workspaceId, catalogPlanSha256 } = chosen;
  const inventory = structuredClone(expectedInventory);
  const { selected: catalog, manifestSha256: sourceManifestSha256 } = await readPipelineSelection(
    directory, inventory, { workspaceId, planSha256: catalogPlanSha256 }, readCatalog);
  const stages = new Map(catalog.stages.map(stage => [stage.id, stage]));
  const batch = await inspectLegacyInboxBatch(directory, inventory, chosen, (database, { leadIds }) => {
    const leads = readLeadStages(database, stages, leadIds);
    const details = readLeadDetails(database, leadIds);
    if (leads.length !== leadIds.length || details.length !== leadIds.length
      || leads.some((lead, index) => lead.leadId !== leadIds[index])) {
      throw invalidPipelines('Os vínculos de funil divergem do lote de leads aceito.');
    }
    return { catalog, contacts: readSelectedLegacyContacts(database, leadIds), links: leads.map((lead, index) => ({ ...lead, ...details[index] })) };
  });
  return { ...batch, sourceManifestSha256 };
}
