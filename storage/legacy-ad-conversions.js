import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isStoredAdRuleConditions } from '../ads-rule-conditions.js';
import { openLegacyAdRecord } from '../ads-vault.js';
import { planLegacyCommercialEvents } from './legacy-commercial-events.js';
import { inventoryLegacyCopy } from './legacy-inventory.js';
import { planLegacyPipelines } from './legacy-pipelines.js';
import { legacyId, legacyUtcMillis } from './legacy-snapshot.js';
import { isPostgresWorkspaceId } from './postgres.js';

const formatVersion = 1;
const sourceFile = 'ads-conversions.sqlite';
const requiredTables = ['ads_meta', 'ads_connections', 'ads_rules', 'ads_sales', 'ads_deliveries'];
const providers = new Set(['meta', 'google', 'webhook']);
const dispatchByStatus = Object.freeze({
  pending: 'pending_requires_release', sending: 'requires_reconciliation', uncertain: 'requires_reconciliation',
  sent: 'terminal', cancelled: 'terminal', failed: 'requires_operator', blocked: 'requires_operator'
});
const digestPattern = /^[0-9a-f]{64}$/;

export function legacyAdDeliveryState(status) {
  if (!Object.hasOwn(dispatchByStatus, status)) throw invalidConversions('Uma entrega legada tem um estado inválido.');
  return { resumeStatus: status === 'sending' ? 'uncertain' : status, dispatch: dispatchByStatus[status] };
}

function invalidConversions(message) {
  return Object.assign(new Error(message), { code: 'LEGACY_AD_CONVERSIONS_INVALID' });
}

export function legacyAdConversionPlanSha256(commercialPlanSha256) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ad-conversions', formatVersion, commercialPlanSha256])).digest('hex');
}

export function legacyAdSalesPlanSha256(adPlanSha256, batchSize) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ad-sales', formatVersion, adPlanSha256, batchSize])).digest('hex');
}

export function legacyAdDeliveryPlanSha256(salesPlanSha256, batchSize) {
  return createHash('sha256').update(JSON.stringify(['follow-leadz.crm.ad-deliveries', formatVersion, salesPlanSha256, batchSize])).digest('hex');
}

function integerRows(database, sql) {
  const statement = database.prepare(sql);
  statement.setReadBigInts(true);
  return statement.iterate();
}

function counter(value) {
  if ((typeof value === 'string' || typeof value === 'bigint') && String(value) === '0') return '0';
  try { return legacyId(value); }
  catch { throw invalidConversions('A conversão legada contém um contador ou cursor inválido.'); }
}

function positiveId(value) {
  if (typeof value !== 'bigint' || value <= 0n) throw invalidConversions('A venda legada tem um identificador de evento ou lead inválido.');
  return String(value);
}

function boolean(value) {
  if (value !== 0n && value !== 1n) throw invalidConversions('A configuração legada tem um estado de ativação inválido.');
  return value === 1n;
}

function utc(value) {
  try { return new Date(legacyUtcMillis(value)).toISOString(); }
  catch { throw invalidConversions('A conversão legada contém um horário inválido.'); }
}

function readMeta(database, maximumEventId, note) {
  const fields = database.prepare("SELECT key, value FROM main.ads_meta WHERE key IN ('cursor', 'settings')").all();
  const rows = new Map(fields.map(row => [row.key, row.value]));
  if (rows.size !== fields.length) throw invalidConversions('A configuração de conversões tem entradas repetidas.');
  const cursor = rows.has('cursor') ? counter(rows.get('cursor')) : null;
  if (cursor === null) note('cursor_missing', 'cursor');
  else if (BigInt(cursor) > BigInt(maximumEventId)) note('cursor_above_history', 'cursor');
  let enabled = null;
  let automaticRouting = null;
  if (!rows.has('settings')) note('settings_missing', 'settings');
  else {
    let settings;
    try { settings = JSON.parse(rows.get('settings')); }
    catch { throw invalidConversions('As configurações de conversão são inválidas.'); }
    if (typeof settings?.enabled !== 'boolean' || typeof settings.automaticRouting !== 'boolean') {
      throw invalidConversions('As configurações de ativação ou roteamento são inválidas.');
    }
    ({ enabled, automaticRouting } = settings);
  }
  return { cursor, maximumEventId, enabled, automaticRouting };
}

function ordinalFor(ids, id) {
  if (typeof id !== 'string' || !id || ids.has(id)) throw invalidConversions('A conversão legada contém um identificador ausente ou repetido.');
  const ordinal = ids.size + 1;
  ids.set(id, ordinal);
  return ordinal;
}

function readConnections(database, maximumEventId, note) {
  const ids = new Map();
  const records = Array.from(integerRows(database, `SELECT id, provider, enabled, archived, active_after_event_id
    FROM main.ads_connections ORDER BY id COLLATE BINARY`), row => {
    const ordinal = ordinalFor(ids, row.id);
    const activeAfterEventId = counter(row.active_after_event_id);
    if (!providers.has(row.provider)) throw invalidConversions('Uma conexão de conversão tem um tipo desconhecido.');
    if (BigInt(activeAfterEventId) > BigInt(maximumEventId)) note('activation_above_history', 'connections', ordinal);
    const enabled = boolean(row.enabled);
    const archived = boolean(row.archived);
    if (enabled && archived) note('connection_archived_enabled', 'connections', ordinal);
    return { ordinal, provider: row.provider, enabled, archived, activeAfterEventId };
  });
  return { ids, records };
}

function readRules(database, connections, note) {
  const ids = new Map();
  return Array.from(integerRows(database, `SELECT id, connection_id, enabled, priority
    FROM main.ads_rules ORDER BY priority, id COLLATE BINARY`), row => {
    const ordinal = ordinalFor(ids, row.id);
    const connectionOrdinal = connections.get(row.connection_id) ?? null;
    if (connectionOrdinal === null) note('rule_connection_missing', 'rules', ordinal);
    return { ordinal, connectionOrdinal, enabled: boolean(row.enabled), priority: counter(row.priority) };
  });
}

function readSales(database, catalog, events, cursor, note) {
  const ids = new Map();
  const uniqueness = new Set();
  const leads = new Map(catalog.leadStages.map(lead => [lead.leadId, lead]));
  const pipelines = new Map(catalog.pipelines.map(({ id }, index) => [id, index + 1]));
  const records = Array.from(integerRows(database, `SELECT id, lead_id, pipeline_id, source_event_id, occurred_at
    FROM main.ads_sales ORDER BY id COLLATE BINARY`), row => {
    const ordinal = ordinalFor(ids, row.id);
    const leadId = positiveId(row.lead_id);
    const sourceEventId = positiveId(row.source_event_id);
    const naturalKey = JSON.stringify([leadId, row.pipeline_id]);
    if (uniqueness.has(naturalKey)) throw invalidConversions('Há vendas repetidas para o mesmo lead e funil.');
    uniqueness.add(naturalKey);
    const pipelineOrdinal = pipelines.get(row.pipeline_id) ?? null;
    const at = utc(row.occurred_at);
    const event = events.get(sourceEventId);
    const eventIsWin = event?.type === 'outcome' && event.outcome === 'won';
    const eventMatches = eventIsWin && event.pipelineOrdinal === pipelineOrdinal && event.at === at;
    const lead = leads.get(leadId);
    if (pipelineOrdinal === null) note('sale_pipeline_missing', 'sales', ordinal);
    if (!lead) note('sale_lead_missing', 'sales', ordinal);
    if (!event) note('sale_event_missing', 'sales', ordinal);
    else if (!eventMatches) note('sale_event_mismatch', 'sales', ordinal);
    else if (event.leadId !== leadId) note('sale_event_lead_changed', 'sales', ordinal);
    if (cursor !== null && BigInt(sourceEventId) > BigInt(cursor)) note('sale_beyond_cursor', 'sales', ordinal);
    return { ordinal, leadId, pipelineOrdinal, sourceEventId, at, sourceEventPresent: !!event, historicalEventLeadId: eventMatches ? event.leadId : null,
      currentLeadMatches: lead?.pipelineId === row.pipeline_id && lead?.outcome === 'won',
      matchesHistory: eventMatches && event.leadId === leadId };
  });
  return { ids, records };
}

function readDeliveries(database, sales, connections, meta, note) {
  const badKey = database.prepare(`SELECT 1 FROM main.ads_deliveries GROUP BY event_key
    HAVING typeof(event_key) <> 'text' OR length(event_key) = 0 OR count(*) > 1 LIMIT 1`).get();
  if (badKey) throw invalidConversions('Há uma chave de idempotência vazia ou repetida na fila de conversão.');
  const ids = new Map();
  const referencedSales = new Set();
  const records = Array.from(integerRows(database, `SELECT id, sale_id, connection_id, status, attempts, next_attempt_at, last_attempt_at,
    CASE WHEN typeof(target_key) = 'text' AND length(target_key) > 0 THEN 1 ELSE 0 END AS has_target
    FROM main.ads_deliveries ORDER BY id COLLATE BINARY`), row => {
    const ordinal = ordinalFor(ids, row.id);
    if (referencedSales.has(row.sale_id)) throw invalidConversions('Uma venda tem mais de uma entrega de conversão.');
    referencedSales.add(row.sale_id);
    const state = legacyAdDeliveryState(row.status);
    const attempts = counter(row.attempts);
    const saleOrdinal = sales.ids.get(row.sale_id) ?? null;
    const connectionOrdinal = connections.ids.get(row.connection_id) ?? null;
    const lastAttemptAt = row.last_attempt_at === null ? null : utc(row.last_attempt_at);
    const nextAttemptAt = row.next_attempt_at === null ? null : utc(row.next_attempt_at);
    const hasTarget = boolean(row.has_target);
    if (saleOrdinal === null) note('delivery_sale_missing', 'deliveries', ordinal);
    if (row.connection_id !== null && connectionOrdinal === null) note('delivery_connection_missing', 'deliveries', ordinal);
    if ((!hasTarget || connectionOrdinal === null) && (['pending', 'sending', 'sent', 'uncertain'].includes(row.status) || attempts !== '0')) {
      note('delivery_target_missing', 'deliveries', ordinal);
    }
    const incompleteAttempts = (attempts === '0') !== (lastAttemptAt === null)
      || (['sending', 'sent', 'uncertain'].includes(row.status) && attempts === '0');
    if (incompleteAttempts) {
      note('delivery_attempt_history_incomplete', 'deliveries', ordinal);
    }
    let { dispatch } = state;
    if (row.status === 'pending') {
      const sale = saleOrdinal === null ? null : sales.records[saleOrdinal - 1];
      const connection = connectionOrdinal === null ? null : connections.records[connectionOrdinal - 1];
      const consistent = sale?.matchesHistory && sale.currentLeadMatches && hasTarget && !incompleteAttempts
        && meta.cursor !== null && BigInt(sale.sourceEventId) <= BigInt(meta.cursor);
      if (!consistent || !connection?.enabled || connection.archived || meta.enabled !== true) dispatch = 'requires_operator';
    }
    return { ordinal, saleOrdinal, connectionOrdinal, status: row.status, resumeStatus: state.resumeStatus,
      attempts, nextAttemptAt, lastAttemptAt, dispatch };
  });
  for (const [id, ordinal] of sales.ids) {
    if (!referencedSales.has(id)) note('sale_delivery_missing', 'sales', ordinal);
  }
  return records;
}

function readWorkspace(database, tables, catalog, history) {
  if (requiredTables.some(table => !tables.has(table))) throw invalidConversions('A cópia não contém as tabelas obrigatórias de conversões.');
  const events = new Map();
  let maximum = 0n;
  for (const { records } of history.events) {
    for (const record of records) {
      events.set(record.id, record);
      if (BigInt(record.id) > maximum) maximum = BigInt(record.id);
    }
  }
  const diagnostics = [];
  const note = (code, domain, ordinal) => diagnostics.push(ordinal === undefined ? { code, domain } : { code, domain, ordinal });
  const meta = readMeta(database, String(maximum), note);
  const connections = readConnections(database, meta.maximumEventId, note);
  const rules = readRules(database, connections.ids, note);
  const sales = readSales(database, catalog, events, meta.cursor, note);
  const deliveries = readDeliveries(database, sales, connections, meta, note);
  const deliveryStates = Object.fromEntries(Object.keys(dispatchByStatus).map(status => [status, 0]));
  for (const { status } of deliveries) deliveryStates[status] += 1;
  const totals = { connections: connections.records.length, rules: rules.length, sales: sales.records.length, deliveries: deliveries.length };
  return { status: 'ready', ...meta, totals, deliveryStates, diagnostics, connections: connections.records, rules, sales: sales.records, deliveries };
}

async function inspectAdConversions(directory, expectedInventory, { catalogPlanSha256, commercialPlanSha256, historyBatchSize = 100 } = {}, inspect) {
  if ([catalogPlanSha256, commercialPlanSha256].some(digest => typeof digest !== 'string' || !digestPattern.test(digest))) {
    throw new TypeError('Informe os planos aceitos do catálogo e do histórico comercial.');
  }
  const manifest = structuredClone(expectedInventory);
  const catalog = await planLegacyPipelines(directory, manifest);
  const history = await planLegacyCommercialEvents(directory, manifest, { catalogPlanSha256, batchSize: historyBatchSize });
  if (catalog.planSha256 !== catalogPlanSha256 || history.planSha256 !== commercialPlanSha256 || catalog.manifestSha256 !== history.manifestSha256) {
    throw invalidConversions('As conversões divergem dos planos aceitos do histórico comercial.');
  }
  const catalogByWorkspace = new Map(catalog.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  const historyByWorkspace = new Map(history.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  const workspaces = new Map();
  const checked = await inventoryLegacyCopy(directory, ({ database, tables, file, workspaceId }) => {
    if (workspaceId && (file === sourceFile || file.endsWith(`/${sourceFile}`))) {
      const workspaceCatalog = catalogByWorkspace.get(workspaceId);
      const workspaceHistory = historyByWorkspace.get(workspaceId);
      if (workspaceCatalog?.status !== 'ready' || workspaceHistory?.status !== 'ready') {
        throw invalidConversions('As conversões não têm histórico comercial na mesma empresa.');
      }
      const workspace = readWorkspace(database, tables, workspaceCatalog, workspaceHistory);
      workspaces.set(workspaceId, workspace);
      inspect?.(workspaceId, database, workspace);
    }
  });
  if (!isDeepStrictEqual(checked, manifest)) throw invalidConversions('A cópia de conversões diverge do manifesto aceito.');
  const result = manifest.workspaces.map(({ id, provisioned, databases }) => {
    if (!provisioned) return { workspaceId: id, status: 'unprovisioned' };
    const workspace = workspaces.get(id);
    if (!workspace) return { workspaceId: id, status: 'absent' };
    const source = databases.find(({ file }) => file === sourceFile || file.endsWith(`/${sourceFile}`));
    const counts = new Map(source.tables.map(({ name, rows }) => [name, rows]));
    if (Object.entries(workspace.totals).some(([name, count]) => counts.get(`ads_${name}`) !== String(count))) {
      throw invalidConversions('As contagens de conversões divergem do manifesto aceito.');
    }
    return { workspaceId: id, ...workspace };
  });
  return { formatVersion, manifestSha256: history.manifestSha256, catalogPlanSha256, commercialPlanSha256,
    historyBatchSize, planSha256: legacyAdConversionPlanSha256(commercialPlanSha256), workspaces: result };
}

/** Reconcile offline without opening the application service or reading the legacy vault. */
export function planLegacyAdConversions(directory, expectedInventory, options) {
  return inspectAdConversions(directory, expectedInventory, options);
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function selectedConfig(database, workspace) {
  const settings = database.prepare("SELECT value FROM main.ads_meta WHERE key='settings'").get();
  const currency = settings ? JSON.parse(settings.value).currency : null;
  if (settings && (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency))) {
    throw invalidConversions('A configuração de conversões contém uma moeda inválida.');
  }
  const connections = database.prepare('SELECT id, name, config, created_at, updated_at FROM main.ads_connections ORDER BY id COLLATE BINARY').all()
    .map(({ id, name, config, created_at, updated_at }, index) => {
      utc(created_at);
      utc(updated_at);
      return { ...workspace.connections[index], id, name, encoded: config, createdAt: created_at, updatedAt: updated_at };
    });
  const rules = database.prepare(`SELECT id, name, connection_id, conditions FROM main.ads_rules ORDER BY priority, id COLLATE BINARY`).all()
    .map(({ id, name, connection_id: connectionId, conditions: raw }, index) => {
      const rule = workspace.rules[index];
      if (rule.connectionOrdinal === null || connections[rule.connectionOrdinal - 1]?.id !== connectionId) {
        throw invalidConversions('A regra de conversões não tem destino conciliado na sua empresa.');
      }
      let conditions;
      try { conditions = JSON.parse(raw); }
      catch { throw invalidConversions('As condições de conversão são inválidas.'); }
      if (!isStoredAdRuleConditions(conditions)) throw invalidConversions('As condições de conversão são inválidas.');
      return { ...rule, id, name, connectionId, conditions };
    });
  const { cursor, maximumEventId, enabled, automaticRouting } = workspace;
  return { present: true, cursor, maximumEventId, enabled, automaticRouting, currency, dispatchPaused: true, connections, rules };
}

async function withLegacyAdKey(getLegacyKey, scope, operation) {
  let provided;
  try { provided = await getLegacyKey?.(scope); }
  catch { /* Leave errors from credentials providers outside migration reports. */ }
  if (!Buffer.isBuffer(provided) || provided.length !== 32) {
    throw Object.assign(new Error('Chave legada de conversões indisponível para a empresa.'), { code: 'LEGACY_AD_KEY_UNAVAILABLE' });
  }
  const key = Buffer.from(provided);
  try { return await operation(key); }
  finally { key.fill(0); }
}

function openConnections(connections, getLegacyKey, scope) {
  if (!connections.length) return [];
  return withLegacyAdKey(getLegacyKey, scope, key => connections.map(({ encoded, ...row }) => {
    const configuration = openLegacyAdRecord(key, encoded);
    if (!isObject(configuration) || configuration.provider !== row.provider
      || (!row.archived && (configuration.name !== row.name || configuration.enabled !== row.enabled))) {
      throw invalidConversions('O envelope legado diverge da configuração da conexão.');
    }
    return { ...row, configuration };
  }));
}

async function selectAdWorkspace(directory, expectedInventory, chosen, project) {
  const { workspaceId, adPlanSha256 } = chosen;
  if (!isPostgresWorkspaceId(workspaceId) || typeof adPlanSha256 !== 'string' || !digestPattern.test(adPlanSha256)) {
    throw new TypeError('Informe a empresa e o plano aceito de conversões.');
  }
  let selected;
  const plan = await inspectAdConversions(directory, expectedInventory, chosen, (id, database, workspace) => {
    if (id === workspaceId) selected = project(database, workspace);
  });
  const workspace = plan.workspaces.find(item => item.workspaceId === workspaceId);
  if (plan.planSha256 !== adPlanSha256 || !workspace || workspace.status === 'unprovisioned') {
    throw invalidConversions('A empresa ou a configuração diverge do plano aceito de conversões.');
  }
  return { workspaceId, sourceManifestSha256: plan.manifestSha256, selected };
}

/** Select one workspace from the accepted copy, using a workspace-scoped legacy key only after verification. */
export async function readLegacyAdConversionConfig(directory, expectedInventory, selection, { getLegacyKey } = {}) {
  const { workspaceId, sourceManifestSha256, selected } = await selectAdWorkspace(directory, expectedInventory, { ...selection }, selectedConfig);
  if (!selected) {
    return { sourceManifestSha256, config: { present: false, cursor: null, maximumEventId: null, enabled: null,
      automaticRouting: null, currency: null, dispatchPaused: true, connections: [], rules: [] } };
  }
  const connections = await openConnections(selected.connections, getLegacyKey, { workspaceId, sourceManifestSha256 });
  return { sourceManifestSha256, config: { ...selected, connections } };
}

function selectedSales(database, workspace, offset, limit) {
  const expected = workspace.sales.slice(offset, offset + limit);
  const statement = database.prepare(`SELECT id, lead_id, pipeline_id, source_event_id, occurred_at, created_at, snapshot
    FROM main.ads_sales ORDER BY id COLLATE BINARY LIMIT ? OFFSET ?`);
  statement.setReadBigInts(true);
  const rows = statement.all(limit, offset);
  if (!expected.length || rows.length !== expected.length) throw invalidConversions('A página de vendas não consta no plano aceito.');
  return rows.map((row, index) => {
    const coordinates = expected[index];
    utc(row.created_at);
    if (coordinates.leadId !== positiveId(row.lead_id) || coordinates.sourceEventId !== positiveId(row.source_event_id)
      || coordinates.at !== utc(row.occurred_at)) throw invalidConversions('A venda diverge da página aceita.');
    return { ...coordinates, id: row.id, pipelineId: row.pipeline_id, sourceOccurredAt: row.occurred_at, createdAt: row.created_at, encoded: row.snapshot };
  });
}

/** Open only the selected page of sales from the verified legacy workspace. */
export async function readLegacyAdSaleBatch(directory, expectedInventory, selection, { getLegacyKey } = {}) {
  const chosen = { ...selection };
  const { adPlanSha256, batchNumber, batchSize = 100, salesPlanSha256 } = chosen;
  if (!Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100 || typeof salesPlanSha256 !== 'string' || !digestPattern.test(salesPlanSha256)) {
    throw new TypeError('Informe a página e o plano de vendas de conversões.');
  }
  if (legacyAdSalesPlanSha256(adPlanSha256, batchSize) !== salesPlanSha256) throw invalidConversions('O plano de vendas está divergente.');
  const { workspaceId, sourceManifestSha256, selected } = await selectAdWorkspace(directory, expectedInventory, chosen,
    (database, workspace) => selectedSales(database, workspace, (batchNumber - 1) * batchSize, batchSize));
  if (!selected) throw invalidConversions('A empresa não tem página de vendas no plano aceito.');
  const sales = await withLegacyAdKey(getLegacyKey, { workspaceId, sourceManifestSha256 }, key => selected.map(({ encoded, ...row }) => {
    const snapshot = openLegacyAdRecord(key, encoded);
    if (!isObject(snapshot)) throw invalidConversions('O instantâneo legado de venda é inválido.');
    return { ...row, snapshot };
  }));
  return { sourceManifestSha256, sales };
}

function selectedDeliveries(database, workspace, offset, limit) {
  const expected = workspace.deliveries.slice(offset, offset + limit);
  const statement = database.prepare(`SELECT id, sale_id, connection_id, target_key, event_key, status, attempts, error_code, message,
    provider_id, created_at, updated_at, next_attempt_at, last_attempt_at
    FROM main.ads_deliveries ORDER BY id COLLATE BINARY LIMIT ? OFFSET ?`);
  statement.setReadBigInts(true);
  const rows = statement.all(limit, offset);
  if (!expected.length || rows.length !== expected.length) throw invalidConversions('A página de entregas não consta no plano aceito.');
  return rows.map((row, index) => {
    const planned = expected[index];
    utc(row.created_at);
    utc(row.updated_at);
    const { status, attempts, next_attempt_at: sourceNextAttemptAt, last_attempt_at: sourceLastAttemptAt } = row;
    if (status !== planned.status || counter(attempts) !== planned.attempts
      || (sourceNextAttemptAt === null ? null : utc(sourceNextAttemptAt)) !== planned.nextAttemptAt
      || (sourceLastAttemptAt === null ? null : utc(sourceLastAttemptAt)) !== planned.lastAttemptAt) {
      throw invalidConversions('A entrega diverge da página aceita.');
    }
    return { ...planned, id: row.id, saleId: row.sale_id, connectionId: row.connection_id, targetKey: row.target_key,
      eventKey: row.event_key, errorCode: row.error_code, message: row.message, providerId: row.provider_id,
      createdAt: row.created_at, updatedAt: row.updated_at, sourceNextAttemptAt, sourceLastAttemptAt };
  });
}

/** Read one confirmed page, without opening the service or consulting the legacy vault. */
export async function readLegacyAdDeliveryBatch(directory, expectedInventory, selection) {
  const chosen = { ...selection };
  const { adPlanSha256, salesPlanSha256, salesBatchSize = 100, deliveriesPlanSha256, batchSize = 100, batchNumber } = chosen;
  if (![salesBatchSize, batchSize].every(value => Number.isInteger(value) && value >= 1 && value <= 100)
    || !Number.isInteger(batchNumber) || batchNumber < 1 || batchNumber > 2_147_483_647
    || [salesPlanSha256, deliveriesPlanSha256].some(value => typeof value !== 'string' || !digestPattern.test(value))) {
    throw new TypeError('Informe a página e os planos de vendas e entregas.');
  }
  if (legacyAdSalesPlanSha256(adPlanSha256, salesBatchSize) !== salesPlanSha256
    || legacyAdDeliveryPlanSha256(salesPlanSha256, batchSize) !== deliveriesPlanSha256) throw invalidConversions('O plano de entregas está divergente.');
  const { sourceManifestSha256, selected } = await selectAdWorkspace(directory, expectedInventory, chosen,
    (database, projection) => selectedDeliveries(database, projection, (batchNumber - 1) * batchSize, batchSize));
  if (!selected) throw invalidConversions('A empresa não tem página de entregas no plano aceito.');
  return { sourceManifestSha256, deliveries: selected };
}
