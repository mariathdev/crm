import { isDeepStrictEqual } from 'node:util';
import { commercialEventCheckpoint, createCommercialEventRepository, importLegacyCommercialEvents } from '../commercial/events.js';
import { commercialTouchCheckpoint, createCommercialTouchRepository, importLegacyCommercialTouches } from '../commercial/touches.js';
import { createHandlingSessionRepository, handlingSessionCheckpoint, importLegacyHandlingSessions } from '../inbox/handling-sessions.js';
import { checkpointProjection, readImportAudit } from '../import/audit.js';
import { createLeadPipelineLinkRepository, importLegacyLeadPipelineLinks, leadPipelineCheckpoint } from '../pipelines/lead-links.js';
import { planLegacyCommercialEvents, readLegacyCommercialEventBatch } from './commercial-events.js';
import { planLegacyInboxPrerequisites, verifyLegacyInboxPrerequisites } from './inbox-import.js';
import { planLegacyPipelines, readLegacyPipelineCatalog } from './pipelines.js';
import { createPipelineCatalogRepository, importLegacyPipelineCatalog, pipelineCatalogCheckpoint } from '../pipelines/catalog.js';
import { createPipelineRulesRepository, importLegacyPipelineRules, pipelineRulesCheckpoint } from '../pipelines/rules.js';
import { isPostgresWorkspaceId } from '../core/postgres.js';

const tables = {
  pipelines: 'pipeline_catalog', stages: 'pipeline_catalog_stages', rules: 'pipeline_routing_rules', links: 'lead_pipeline_links',
  touches: 'commercial_touches', events: 'commercial_events', sessions: 'handling_sessions'
};
const tablesByDomain = {
  'catalogo-funis': ['pipelines', 'stages'], 'regras-funil': ['rules'], 'leads-funil': ['links'],
  'toques-comerciais': ['touches'], 'eventos-comerciais': ['events'], 'sessoes-atendimento': ['sessions']
};
const domains = Object.keys(tablesByDomain);
const knownReasons = new Set([
  'LEGACY_COPY_CHANGED', 'LEGACY_PATH_INVALID', 'LEGACY_JOURNAL_PENDING', 'LEGACY_DATABASE_INVALID', 'LEGACY_IDENTITY_MISSING',
  'LEGACY_IDENTITY_INVALID', 'LEGACY_INVENTORY_MISMATCH', 'LEGACY_INBOX_INVALID', 'LEGACY_PIPELINES_INVALID', 'LEGACY_COMMERCIAL_INVALID',
  'LEGACY_INBOX_DESTINATION_MISMATCH', 'LEGACY_INBOX_AUDIT_REQUIRED', 'LEGACY_INBOX_AUDIT_DESTINATION_MISMATCH',
  'COMMERCIAL_AUDIT_REQUIRED', 'COMMERCIAL_AUDIT_DESTINATION_MISMATCH', 'COMMERCIAL_DESTINATION_MISMATCH',
  'IMPORT_BATCH_CONFLICT', 'IMPORT_BATCH_COUNT', 'IMPORT_PIPELINE_CATALOG_MISMATCH', 'IMPORT_PIPELINE_RULES_MISMATCH',
  'IMPORT_LEAD_LINKS_MISMATCH', 'IMPORT_CONTACTS_MISMATCH', 'IMPORT_COMMERCIAL_TOUCHES_MISMATCH', 'IMPORT_COMMERCIAL_EVENTS_MISMATCH',
  'IMPORT_HANDLING_SESSIONS_MISMATCH', 'RECORD_ENVELOPE_INVALID', 'RECORD_KEY_UNAVAILABLE',
  'EACCES', 'ENOSPC', 'ENOENT', '23503', '23505', '40001', '40P01', '42501', '57014'
]);

function destinationMismatch() {
  return Object.assign(new Error('O destino comercial diverge do manifesto aceito.'), { code: 'COMMERCIAL_DESTINATION_MISMATCH' });
}

async function atPosition(position, operation) {
  try { return await operation(); }
  catch (error) {
    const inboxFailure = error?.code === 'LEGACY_INBOX_IMPORT_FAILED';
    const candidate = inboxFailure ? error.reason : error?.code;
    const reason = knownReasons.has(candidate) ? candidate : 'IMPORT_FAILED';
    const workspaceId = inboxFailure && error.position?.workspaceId;
    if (isPostgresWorkspaceId(workspaceId)) position = { ...position, workspaceId };
    throw Object.assign(new Error('A migração comercial foi interrompida na posição registrada.'),
      { code: 'LEGACY_COMMERCIAL_IMPORT_FAILED', position, reason });
  }
}

const countsSql = Object.entries(tables).map(([kind, table]) => `
  SELECT '${kind}' AS kind, workspace_id, count(*)::text AS total FROM crm.${table} GROUP BY workspace_id`).join(' UNION ALL ');

async function auditDestination(pool, auditPool, workspaceIds) {
  const audit = await readImportAudit(pool, auditPool, workspaceIds[0], `jsonb_build_object(
    'counts', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, kind, total)) FROM (${countsSql}) AS counts), '[]'::jsonb),
    'checkpoints', COALESCE((SELECT jsonb_agg(jsonb_build_array(workspace_id, batch_id::text, domain, batch_number,
      transform_version, pg_catalog.encode(manifest_sha256, 'hex'), record_count) ORDER BY batch_id)
      FROM crm.import_batches WHERE domain = ANY($2::text[])), '[]'::jsonb)
  )`, [domains]);
  if (!audit?.backup) throw Object.assign(new Error('A conciliação requer o papel de backup.'), { code: 'COMMERCIAL_AUDIT_REQUIRED' });
  if (!audit.same_database) throw Object.assign(new Error('A auditoria e a carga apontam para bases distintas.'), { code: 'COMMERCIAL_AUDIT_DESTINATION_MISMATCH' });
  const found = new Map(workspaceIds.map(id => [id, { counts: Object.fromEntries(Object.keys(tables).map(kind => [kind, '0'])), checkpoints: [] }]));
  for (const [workspaceId, kind, count] of audit.workspaces.counts) {
    if (!found.has(workspaceId)) throw destinationMismatch();
    found.get(workspaceId).counts[kind] = count;
  }
  for (const [workspaceId, ...checkpoint] of audit.workspaces.checkpoints) {
    if (!found.has(workspaceId)) throw destinationMismatch();
    found.get(workspaceId).checkpoints.push(checkpoint);
  }
  return found;
}

function expectedCounts(catalog, inbox, history) {
  return {
    pipelines: catalog.pipelines?.length ?? 0, stages: catalog.stages?.length ?? 0, rules: catalog.rules?.length ?? 0,
    links: Number(inbox.leadCount), touches: Number(history.totals?.touches ?? 0),
    events: Number(history.totals?.events ?? 0), sessions: Number(history.totals?.sessions ?? 0)
  };
}

function verifyPartial({ counts, checkpoints }, expected) {
  const byId = new Map(expected.map(checkpoint => [checkpoint[0], checkpoint]));
  const totals = new Map(domains.map(domain => [domain, 0n]));
  for (const checkpoint of checkpoints) {
    const [id, domain, , , , count] = checkpoint;
    if (!isDeepStrictEqual(byId.get(id), checkpoint)) throw destinationMismatch();
    totals.set(domain, totals.get(domain) + BigInt(count));
  }
  for (const domain of domains) {
    const written = tablesByDomain[domain].reduce((total, kind) => total + BigInt(counts[kind]), 0n);
    if (written !== totals.get(domain)) throw destinationMismatch();
  }
}

async function prepareCommercial({ pool, keyProvider }, directory, acceptedInventory, {
  batchSize = 100, pageSize = 80, historyBatchSize = 100
} = {}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100 || !Number.isInteger(historyBatchSize)
    || historyBatchSize < 1 || historyBatchSize > 100 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 80) {
    throw new TypeError('Informe tamanhos válidos para os lotes e páginas da migração.');
  }
  const { manifest, prerequisites, catalogPlan, historyPlan } = await atPosition({ stage: 'source' }, async () => {
    const manifest = structuredClone(acceptedInventory);
    const prerequisites = await planLegacyInboxPrerequisites(directory, manifest, { batchSize, pageSize });
    const catalogPlan = await planLegacyPipelines(directory, manifest);
    const historyPlan = await planLegacyCommercialEvents(directory, manifest, { catalogPlanSha256: catalogPlan.planSha256, batchSize: historyBatchSize });
    if (prerequisites.plan.manifestSha256 !== catalogPlan.manifestSha256 || historyPlan.manifestSha256 !== catalogPlan.manifestSha256) {
      throw destinationMismatch();
    }
    return { manifest, prerequisites, catalogPlan, historyPlan };
  });
  const { manifestSha256, planSha256: catalogPlanSha256 } = catalogPlan;
  const { planSha256: commercialPlanSha256 } = historyPlan;
  const { planSha256: inboxPlanSha256, workspaces } = prerequisites.plan;
  const options = { pool, keyProvider };
  const catalogs = createPipelineCatalogRepository(options);
  const rules = createPipelineRulesRepository(options);
  const links = createLeadPipelineLinkRepository(options);
  const historyLoaders = [
    ['touches', importLegacyCommercialTouches, createCommercialTouchRepository(options), commercialTouchCheckpoint],
    ['events', importLegacyCommercialEvents, createCommercialEventRepository(options), commercialEventCheckpoint],
    ['sessions', importLegacyHandlingSessions, createHandlingSessionRepository(options), handlingSessionCheckpoint]
  ];
  const catalogsByWorkspace = new Map(catalogPlan.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  const historyByWorkspace = new Map(historyPlan.workspaces.map(workspace => [workspace.workspaceId, workspace]));
  const tasks = workspaces.map(inbox => {
    const { workspaceId, status, batches } = inbox;
    const catalog = catalogsByWorkspace.get(workspaceId);
    const history = historyByWorkspace.get(workspaceId);
    const base = { workspaceId, catalogPlanSha256, sourceManifestSha256: manifestSha256 };
    const counts = expectedCounts(catalog, inbox, history);
    const operations = [];
    function add(stage, checkpoint, operation, verify) {
      operations.push({ position: { workspaceId, stage, batchNumber: checkpoint.batchNumber }, checkpoint: checkpointProjection(checkpoint), operation, verify });
    }
    if (status === 'ready') {
      const selectedCatalog = { workspaceId, planSha256: catalogPlanSha256 };
      add('catalog', pipelineCatalogCheckpoint(workspaceId, catalogPlanSha256, counts.pipelines + counts.stages),
        () => importLegacyPipelineCatalog(catalogs, directory, manifest, selectedCatalog), async () => {
          const source = await readLegacyPipelineCatalog(directory, manifest, selectedCatalog);
          await catalogs.verifyCatalog(workspaceId, catalogPlanSha256, source);
        });
      add('rules', pipelineRulesCheckpoint(workspaceId, catalogPlanSha256, counts.rules),
        () => importLegacyPipelineRules(rules, directory, manifest, selectedCatalog));
      for (const { batchNumber, leadIds } of batches) {
        const selection = { ...base, planSha256: inboxPlanSha256, batchSize, batchNumber };
        add('links', leadPipelineCheckpoint(workspaceId, selection, leadIds.length), async () =>
          (await importLegacyLeadPipelineLinks(links, directory, manifest, selection)).checkpoint);
      }
      for (const [kind, importPage, repository, checkpointFor] of historyLoaders) {
        for (const { batchNumber, records } of history[kind]) {
          const selection = { ...base, commercialPlanSha256, batchSize: historyBatchSize, batchNumber };
          const verify = kind === 'events' ? async () => {
            const { events } = await readLegacyCommercialEventBatch(directory, manifest, selection);
            if (!isDeepStrictEqual(await repository.readBatch(workspaceId, selection), events)) throw destinationMismatch();
          } : undefined;
          add(kind, checkpointFor(workspaceId, commercialPlanSha256, batchNumber, records.length),
            () => importPage(repository, directory, manifest, selection), verify);
        }
      }
    }
    const checkpoints = operations.map(item => item.checkpoint).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const expected = { counts: Object.fromEntries(Object.entries(counts).map(([kind, count]) => [kind, String(count)])), checkpoints };
    return { expected, operations, report: { workspaceId, status, totals: { ...counts, checkpoints: checkpoints.length },
      archivedLinks: Number(catalog.archivedLeadCount ?? 0), reversedSessions: Number(history.reversedSessions ?? 0), replayed: 0 } };
  });
  return { tasks, prerequisites, manifestSha256, inboxPlanSha256, catalogPlanSha256, commercialPlanSha256, batchSize, pageSize, historyBatchSize };
}

async function commercialDestination({ pool, auditPool }, prepared) {
  const workspaceIds = prepared.tasks.map(({ report }) => report.workspaceId);
  return atPosition({ stage: 'destination' }, () => auditDestination(pool, auditPool, workspaceIds));
}

async function compareDestination(tasks, found, stage) {
  for (const { report: { workspaceId }, expected } of tasks) {
    await atPosition({ workspaceId, stage }, () => {
      if (!isDeepStrictEqual(found.get(workspaceId), expected)) throw destinationMismatch();
    });
  }
}

/** Reconcile prerequisite checkpoints and authenticate the catalogue and events without writing. */
export async function verifyLegacyCommercialPrerequisites(ports, directory, inventory, options) {
  const prepared = await prepareCommercial(ports, directory, inventory, options);
  await compareDestination(prepared.tasks, await commercialDestination(ports, prepared), 'preflight');
  await atPosition({ stage: 'inbox' }, () => verifyLegacyInboxPrerequisites(ports.pool, ports.auditPool, prepared.prerequisites));
  for (const { operations } of prepared.tasks) {
    for (const { position, verify } of operations) {
      if (verify) await atPosition(position, verify);
    }
  }
  const { manifestSha256, catalogPlanSha256, commercialPlanSha256, historyBatchSize } = prepared;
  return { manifestSha256, catalogPlanSha256, commercialPlanSha256, historyBatchSize };
}

/** Carga offline para uma cópia congelada e um destino isolado já usado pela migração da caixa. */
export async function importLegacyCommercial(ports, directory, acceptedInventory, options) {
  const prepared = await prepareCommercial(ports, directory, acceptedInventory, options);
  const { tasks, prerequisites, ...settings } = prepared;
  const initial = await commercialDestination(ports, prepared);
  await atPosition({ stage: 'inbox' }, () => verifyLegacyInboxPrerequisites(ports.pool, ports.auditPool, prerequisites));
  // Check all companies before the first write, including those with an existing partial run or no provisioned inbox.
  for (const { report: { workspaceId }, expected } of tasks) {
    await atPosition({ workspaceId, stage: 'preflight' }, () => verifyPartial(initial.get(workspaceId), expected.checkpoints));
  }
  for (const task of tasks) {
    for (const { position, checkpoint, operation } of task.operations) {
      await atPosition(position, async () => {
        const result = await operation();
        if (!isDeepStrictEqual(checkpointProjection(result), checkpoint)) throw destinationMismatch();
        if (result.replayed) task.report.replayed += 1;
      });
    }
  }
  // Cada porta confere IDs, vínculos e conteúdo. A auditoria global rejeita linhas ou lotes além desses registros.
  await compareDestination(tasks, await commercialDestination(ports, prepared), 'reconcile');
  return { ...settings, workspaces: tasks.map(task => task.report) };
}
