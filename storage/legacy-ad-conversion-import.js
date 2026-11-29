import { isDeepStrictEqual } from 'node:util';
import { adConversionConfigCheckpoint, adConversionConfigPosition, createAdConversionConfigRepository, importLegacyAdConversionConfig } from './ad-conversion-config.js';
import { adDeliveryCheckpoint, adDeliveryPosition, createAdConversionDeliveriesRepository, importLegacyAdDeliveries } from './ad-conversion-deliveries.js';
import { adSaleCheckpoint, adSalePosition, createAdConversionSalesRepository, importLegacyAdSales } from './ad-conversion-sales.js';
import { checkpointProjection, readImportAudit } from './import-audit.js';
import { legacyAdDeliveryPlanSha256, legacyAdSalesPlanSha256, planLegacyAdConversions } from './legacy-ad-conversions.js';
import { legacyCommercialPlanSha256 } from './legacy-commercial-events.js';
import { verifyLegacyCommercialPrerequisites } from './legacy-commercial-import.js';
import { planLegacyPipelines } from './legacy-pipelines.js';
import { isPostgresWorkspaceId } from './postgres.js';

const tables = { configs: 'ad_conversion_configs', connections: 'ad_conversion_connections', rules: 'ad_conversion_rules',
  sales: 'ad_conversion_sales', deliveries: 'ad_conversion_deliveries', identityKeys: 'ad_delivery_import_keys' };
const domains = ['config-conversoes', 'vendas-conversoes', 'entregas-conversoes'];
const states = ['pending', 'sending', 'sent', 'blocked', 'failed', 'uncertain', 'cancelled'];
const decisions = ['terminal', 'requires_reconciliation', 'pending_requires_release', 'requires_operator'];
const reasons = new Set([
  'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_INVALID',
  'LEGACY_IDENTITY_MISSING', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_INBOX_INVALID', 'LEGACY_PIPELINES_INVALID', 'LEGACY_COMMERCIAL_INVALID',
  'LEGACY_AD_CONVERSIONS_INVALID', 'LEGACY_AD_KEY_UNAVAILABLE', 'LEGACY_AD_VAULT_INVALID', 'AD_IMPORT_AUDIT_REQUIRED',
  'AD_IMPORT_AUDIT_DESTINATION_MISMATCH', 'AD_IMPORT_DESTINATION_MISMATCH', 'COMMERCIAL_DESTINATION_MISMATCH',
  'COMMERCIAL_AUDIT_REQUIRED', 'COMMERCIAL_AUDIT_DESTINATION_MISMATCH', 'LEGACY_INBOX_DESTINATION_MISMATCH',
  'LEGACY_INBOX_AUDIT_REQUIRED', 'LEGACY_INBOX_AUDIT_DESTINATION_MISMATCH', 'IMPORT_PIPELINE_CATALOG_MISMATCH',
  'IMPORT_COMMERCIAL_EVENTS_MISMATCH', 'IMPORT_COMMERCIAL_TOUCHES_MISMATCH', 'IMPORT_AD_CONVERSION_CONFIG_MISMATCH', 'IMPORT_AD_SALES_MISMATCH',
  'IMPORT_AD_DELIVERIES_MISMATCH', 'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE',
  'EACCES', 'ENOSPC', 'ENOENT', '23503', '23505', '23514', '40001', '40P01', '42501', '57014'
]);

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

function mismatch() {
  return error('AD_IMPORT_DESTINATION_MISMATCH', 'O destino de conversões diverge do manifesto aceito.');
}

async function atPosition(position, operation) {
  try { return await operation(); }
  catch (failure) {
    const commercial = failure?.code === 'LEGACY_COMMERCIAL_IMPORT_FAILED';
    const candidate = commercial ? failure.reason : failure?.code;
    const reason = reasons.has(candidate) ? candidate : 'IMPORT_FAILED';
    if (commercial && isPostgresWorkspaceId(failure.position?.workspaceId)) position = { ...position, workspaceId: failure.position.workspaceId };
    throw Object.assign(error('LEGACY_AD_IMPORT_FAILED', 'A migração de conversões foi interrompida na posição registrada.'), { position, reason });
  }
}

function zeroes(names) {
  return Object.fromEntries(names.map(name => [name, 0]));
}

const tableCounts = Object.entries(tables).map(([kind, table]) => `
  SELECT '${kind}' AS kind, workspace_id, count(*)::text AS total FROM crm.${table} GROUP BY workspace_id`).join(' UNION ALL ');

async function auditDestination({ pool, auditPool }, workspaceIds) {
  const audit = await readImportAudit(pool, auditPool, workspaceIds[0], `jsonb_build_object(
    'counts', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, kind, total)) FROM (${tableCounts}) AS counts), '[]'::jsonb),
    'checkpoints', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, domain, batch_number,
      transform_version, pg_catalog.encode(manifest_sha256,'hex'), record_count) ORDER BY batch_id)
      FROM crm.import_batches WHERE domain = ANY($2::text[])), '[]'::jsonb),
    'deliveryGroups', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, original_status, dispatch, requires_review, total)) FROM (
      SELECT workspace_id, original_status, dispatch, requires_review, count(*)::text AS total FROM crm.ad_conversion_deliveries
      GROUP BY workspace_id, original_status, dispatch, requires_review) AS groups), '[]'::jsonb),
    'allPaused', NOT EXISTS(SELECT FROM crm.ad_conversion_configs WHERE NOT dispatch_paused)
      AND NOT EXISTS (SELECT FROM crm.ad_conversion_deliveries WHERE NOT dispatch_paused)
  )`, [domains]);
  if (!audit?.backup) throw error('AD_IMPORT_AUDIT_REQUIRED', 'A conciliação de conversões requer o papel de backup.');
  if (!audit.same_database) throw error('AD_IMPORT_AUDIT_DESTINATION_MISMATCH', 'A auditoria e a carga de conversões apontam para bases distintas.');
  if (!audit.workspaces.allPaused) throw mismatch();
  const found = new Map(workspaceIds.map(id => [id, { counts: zeroes(Object.keys(tables)), checkpoints: [],
    deliveryStates: zeroes(states), continuation: zeroes(decisions), deliveryReviewCount: 0 }]));
  function scope(workspaceId) {
    const value = found.get(workspaceId);
    if (!value) throw mismatch();
    return value;
  }
  for (const [workspaceId, kind, count] of audit.workspaces.counts) scope(workspaceId).counts[kind] = Number(count);
  for (const [workspaceId, ...checkpoint] of audit.workspaces.checkpoints) scope(workspaceId).checkpoints.push(checkpoint);
  for (const [workspaceId, status, dispatch, requiresReview, rawCount] of audit.workspaces.deliveryGroups) {
    const workspace = scope(workspaceId);
    if (!states.includes(status) || !decisions.includes(dispatch)) throw mismatch();
    const count = Number(rawCount);
    workspace.deliveryStates[status] += count;
    workspace.continuation[dispatch] += count;
    if (requiresReview) workspace.deliveryReviewCount += count;
  }
  return found;
}

function verifyPartial(actual, task) {
  const expectedBatches = new Map(task.checkpoints.map(checkpoint => [checkpoint[0], checkpoint]));
  const totals = zeroes(domains);
  for (const checkpoint of actual.checkpoints) {
    const [id, domain, , , , count] = checkpoint;
    if (!isDeepStrictEqual(expectedBatches.get(id), checkpoint)) throw mismatch();
    totals[domain] += count;
  }
  const configured = totals['config-conversoes'] > 0;
  const { configs, connections, rules } = task.counts;
  if (!isDeepStrictEqual(actual.counts, { configs: configured ? configs : 0, connections: configured ? connections : 0, rules: configured ? rules : 0,
    sales: totals['vendas-conversoes'], deliveries: totals['entregas-conversoes'], identityKeys: totals['entregas-conversoes'] > 0 ? 1 : 0 })
    || states.some(state => actual.deliveryStates[state] > task.deliveryStates[state])) throw mismatch();
}

function importTasks(plan, directory, manifest, ports, base) {
  const configRepo = createAdConversionConfigRepository(ports);
  const salesRepo = createAdConversionSalesRepository(ports);
  const deliveriesRepo = createAdConversionDeliveriesRepository(ports);
  return plan.workspaces.map(workspace => {
    const { workspaceId, status } = workspace;
    const counts = { configs: status === 'unprovisioned' ? 0 : 1, connections: workspace.totals?.connections ?? 0,
      rules: workspace.totals?.rules ?? 0, sales: workspace.totals?.sales ?? 0, deliveries: workspace.totals?.deliveries ?? 0 };
    counts.identityKeys = counts.deliveries > 0 ? 1 : 0;
    const operations = [];
    const selection = { ...base, workspaceId };
    function add(stage, metadata, operation) {
      operations.push({ position: { workspaceId, stage, batchNumber: metadata.batchNumber }, checkpoint: checkpointProjection(metadata), operation });
    }
    if (counts.configs) {
      const scope = adConversionConfigPosition(workspaceId, selection);
      add('config', adConversionConfigCheckpoint(scope, 1 + counts.connections + counts.rules),
        () => importLegacyAdConversionConfig(configRepo, directory, manifest, selection, ports.legacyCustody));
    }
    for (const [kind, batchSize, repository, readPosition, checkpointFor, apply] of [
      ['sales', base.salesBatchSize, salesRepo, adSalePosition, adSaleCheckpoint, importLegacyAdSales],
      ['deliveries', base.deliveryBatchSize, deliveriesRepo, adDeliveryPosition, adDeliveryCheckpoint, importLegacyAdDeliveries]
    ]) {
      for (let offset = 0; offset < counts[kind]; offset += batchSize) {
        const chosen = { ...selection, batchNumber: offset / batchSize + 1, batchSize };
        add(kind, checkpointFor(readPosition(workspaceId, chosen), Math.min(batchSize, counts[kind] - offset)),
          () => apply(repository, directory, manifest, chosen, ports.legacyCustody));
      }
    }
    const checkpoints = operations.map(item => item.checkpoint).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return { workspaceId, status, counts, operations, checkpoints, deliveryStates: workspace.deliveryStates ?? zeroes(states),
      diagnostics: workspace.diagnostics?.length ?? 0, replayed: 0 };
  });
}

/** Imports an accepted Ads installation into an isolated database without enabling workers. */
export async function importLegacyAdConversions(ports, directory, acceptedInventory, {
  inboxBatchSize = 100, inboxPageSize = 80, historyBatchSize = 100, salesBatchSize = 100, deliveryBatchSize = 100
} = {}) {
  if (![inboxBatchSize, historyBatchSize, salesBatchSize, deliveryBatchSize].every(value => Number.isInteger(value) && value >= 1 && value <= 100)
    || !Number.isInteger(inboxPageSize) || inboxPageSize < 1 || inboxPageSize > 80) throw new TypeError('Informe os tamanhos válidos da carga de conversões.');
  const { manifest, plan } = await atPosition({ stage: 'source' }, async () => {
    const manifest = structuredClone(acceptedInventory);
    const { planSha256: catalogPlanSha256 } = await planLegacyPipelines(directory, manifest);
    const commercialPlanSha256 = legacyCommercialPlanSha256(catalogPlanSha256, historyBatchSize);
    return { manifest, plan: await planLegacyAdConversions(directory, manifest, { catalogPlanSha256, commercialPlanSha256, historyBatchSize }) };
  });
  const { manifestSha256, catalogPlanSha256, commercialPlanSha256, planSha256: adPlanSha256 } = plan;
  const salesPlanSha256 = legacyAdSalesPlanSha256(adPlanSha256, salesBatchSize);
  const deliveriesPlanSha256 = legacyAdDeliveryPlanSha256(salesPlanSha256, deliveryBatchSize);
  const tasks = importTasks(plan, directory, manifest, ports, { sourceManifestSha256: manifestSha256, catalogPlanSha256, commercialPlanSha256,
    adPlanSha256, historyBatchSize, salesPlanSha256, salesBatchSize, deliveriesPlanSha256, deliveryBatchSize });
  const workspaceIds = tasks.map(task => task.workspaceId);
  const audit = () => atPosition({ stage: 'destination' }, () => auditDestination(ports, workspaceIds));
  const initial = await audit();
  for (const task of tasks) await atPosition({ workspaceId: task.workspaceId, stage: 'preflight' }, () => verifyPartial(initial.get(task.workspaceId), task));
  await atPosition({ stage: 'commercial' }, async () => {
    const verified = await verifyLegacyCommercialPrerequisites(ports, directory, manifest, { batchSize: inboxBatchSize, pageSize: inboxPageSize, historyBatchSize });
    if (!isDeepStrictEqual(verified, { manifestSha256, catalogPlanSha256, commercialPlanSha256, historyBatchSize })) throw mismatch();
  });
  for (const task of tasks) {
    for (const { position, checkpoint, operation } of task.operations) await atPosition(position, async () => {
      const result = await operation();
      if (!isDeepStrictEqual(checkpointProjection(result), checkpoint)) throw mismatch();
      if (result.replayed) task.replayed += 1;
    });
  }

  const final = await audit();
  const workspaces = [];
  for (const task of tasks) {
    const { workspaceId, status, counts, checkpoints, deliveryStates, diagnostics, replayed } = task;
    const actual = final.get(workspaceId);
    await atPosition({ workspaceId, stage: 'reconcile' }, () => {
      if (!isDeepStrictEqual(actual.counts, counts) || !isDeepStrictEqual(actual.checkpoints, checkpoints)
        || !isDeepStrictEqual(actual.deliveryStates, deliveryStates)) throw mismatch();
    });
    workspaces.push({ workspaceId, status, totals: { ...counts, checkpoints: checkpoints.length }, deliveryStates, continuation: actual.continuation,
      deliveryReviewCount: actual.deliveryReviewCount, diagnosticCount: diagnostics, replayed });
  }
  return { manifestSha256, catalogPlanSha256, commercialPlanSha256, adPlanSha256, salesPlanSha256, deliveriesPlanSha256, dispatchPaused: true, workspaces };
}
