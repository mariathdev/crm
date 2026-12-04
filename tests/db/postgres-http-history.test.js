import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import pg from 'pg';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { createAuth } from '../../src/auth/index.js';
import { hashAuthToken, readAuthCookie } from '../../src/auth/session.js';
import { openCrm } from '../../src/crm.js';
import { createEmailService } from '../../src/email/service.js';
import { createOperations } from '../../src/operations/index.js';
import { eventsToIcs, parseIcs } from '../../src/calendar/connectors.js';
import { createWorkflowEngine } from '../../src/workflow/index.js';
import { importLegacyWorkflowDefinitions } from '../../src/db/workflow/definitions.js';
import { importLegacyWorkflowRuns } from '../../src/db/workflow/runs.js';
import { importLegacyWhatsAppChannels } from '../../src/db/whatsapp/channels.js';
import { importLegacySavedReplies, readArchivedSavedReplyPage } from '../../src/db/operations/saved-reply-archives.js';
import { createCalendarSettingsRepository } from '../../src/db/calendar/settings.js';
import { createCalendarEventRepository } from '../../src/db/calendar/events.js';
import { legacyCalendarEventsPlanSha256, planLegacyCalendars } from '../../src/db/legacy/calendars.js';
import { createMeetingTranscriptRepository } from '../../src/db/meetings/transcripts.js';
import { legacyMeetingTranscriptPlanSha256 } from '../../src/db/legacy/meeting-transcripts.js';
import { createCompanyProfileRepository } from '../../src/db/company/profiles.js';
import { createCompanyMaterialRepository } from '../../src/db/company/materials.js';
import { createCompanyArchive } from '../../src/db/company/archive.js';
import { createOperationCompanyProfile } from '../../src/db/operations/company-profile.js';
import { createOperationWorkflowDrafts } from '../../src/db/operations/workflow-drafts.js';
import { planLegacyCompanyProfile } from '../../src/db/legacy/company-profile.js';
import { createOperationTaskRepository } from '../../src/db/operations/tasks.js';
import { createOperationAlertRepository } from '../../src/db/operations/alerts.js';
import { legacyOperationAlertPlanSha256, planLegacyOperationTasks } from '../../src/db/legacy/operation-tasks.js';
import { createEmailMailboxRepository } from '../../src/db/email/mailboxes.js';
import { createArchivedEmailReader, createEmailMessageRepository } from '../../src/db/email/messages.js';
import { createEmailAttachmentRepository } from '../../src/db/email/attachments.js';
import { importLegacyMemberships } from '../../src/db/import/memberships.js';
import { planLegacyEmail } from '../../src/db/legacy/email.js';
import { reconcileLegacyIdentity } from '../../src/db/legacy/identity.js';
import { inventoryLegacyCopy } from '../../src/db/legacy/inventory.js';
import { createContactMessageRepository } from '../../src/db/contacts/messages.js';
import { createInboxContactAuthority } from '../../src/db/inbox/contact-authority.js';
import { createInboxContactDisplay } from '../../src/db/inbox/contact-display.js';
import { firstSaleScope } from '../../src/db/inbox/contact-first-sales.js';
import { createDurableManualSend } from '../../src/db/send/durable-manual.js';
import { createManualSendAuthorization } from '../../src/db/send/manual-worker.js';
import { createSendIntentRepository } from '../../src/db/send/intents.js';
import { createOperationWorkflowLocalWaits } from '../../src/db/operations/workflow-local-waits.js';
import { createRecordEncryption } from '../../src/db/core/record-encryption.js';
import { withLegacyHistorySnapshot } from '../../src/db/legacy/history.js';
import { importLegacyHistory } from '../../src/db/legacy/history-import.js';
import { createFilesystemAttachmentStore, createMessageAttachmentRepository } from '../../src/db/inbox/message-attachments.js';
import { createPipelineCatalogRepository } from '../../src/db/pipelines/catalog.js';
import { createPipelineRulesRepository } from '../../src/db/pipelines/rules.js';
import { createLeadPipelineLinkRepository } from '../../src/db/pipelines/lead-links.js';
import { applyImportBatch } from '../../src/db/import/batches.js';
import { legacyContactBatchMetadata } from '../../src/db/legacy/contact-import.js';
import { legacyInboxPlanSha256 } from '../../src/db/legacy/inbox-batches.js';
import { legacyPipelinePlanSha256 } from '../../src/db/legacy/pipelines.js';
import { withPostgresTransaction, withWorkspaceTransaction } from '../../src/db/core/postgres.js';

const pgPassword = process.env.CRM_TEST_PG_PASSWORD;
const childFixture = process.env.CRM_TEST_HTTP_HISTORY_FIXTURE;
const workspaceModule = new URL('../../src/workspace/runtime.js', import.meta.url).href;
// O servidor cria os runtimes por empresa em workspace/hub.js; o gancho substitui o runtime nesse importador.
const runtimeImporter = new URL('../../src/workspace/hub.js', import.meta.url).href;
const serverModule = new URL('../../src/server.js', import.meta.url);
const ownerEmail = 'dono-dat10@example.test';
const readerEmail = 'restrito-dat10@example.test';
const leadsOnlyEmail = 'leads-dat10@example.test';
const schedulerEmail = 'agenda-dat10@example.test';
const disabledMemberEmail = 'desativado-dat10@example.test';
const timestamp = '2026-11-28T15:30:09.001Z';

function fixturePool(port = 5432, database = 'crm_http_fixture') {
  assert.match(pgPassword, /^[0-9a-f]{64}$/);
  return new pg.Pool({
    host: 'postgres-fixture', port, database, user: 'crm_runtime', password: pgPassword,
    max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
}

async function until(check, timeout = 5000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(30);
  }
  throw new Error('A condição da prova HTTP não foi atingida no prazo.');
}

function fixtureKeys(secret, directory) {
  const keyFor = ({ workspaceId, purpose }) => createHmac('sha256', Buffer.from(secret, 'base64url')).update(`${workspaceId}/${purpose}`).digest();
  return {
    async getActiveKey(scope) {
      return { id: 'http-fixture-v1', key: keyFor(scope) };
    },
    async getKey(scope) {
      if (existsSync(join(directory, 'key-offline'))) return undefined;
      const blocked = join(directory, 'hold-read');
      if (existsSync(blocked)) {
        writeFileSync(join(directory, 'read-started'), '');
        await until(() => !existsSync(blocked));
      }
      return scope.keyId === 'http-fixture-v1' ? keyFor(scope) : undefined;
    }
  };
}

async function stores(pool, { secret, directory }) {
  const keyProvider = fixtureKeys(secret, directory);
  const objects = join(directory, 'objects');
  mkdirSync(objects, { mode: 0o700, recursive: true });
  const store = await createFilesystemAttachmentStore(objects);
  return {
    repository: createContactMessageRepository({ pool, keyProvider }),
    attachments: createMessageAttachmentRepository({ pool, keyProvider, store })
  };
}

function asLeadMessage(message) {
  const { id, contactId, direction, body, externalId, metadata } = message;
  const row = {
    id: Number(id), lead_id: Number(contactId), external_id: externalId, direction, body,
    created_at: metadata.sourceCreatedAt, audio_id: metadata.legacyAttachmentId ? Number(metadata.legacyAttachmentId) : null,
    account: metadata.account, pipeline_id: metadata.pipelineId, raw_external_id: metadata.rawExternalId,
    channel_id: metadata.channelId, sender_user_id: metadata.senderUserId, sender_user_name: metadata.senderUserName,
    sender_kind: metadata.senderKind, received_kind: metadata.receivedKind
  };
  if (row.audio_id) row.attachment = { kind: metadata.attachmentKind, name: metadata.attachmentName, mime: metadata.attachmentMime };
  return row;
}

function recordDemoReply(repository, directory) {
  return async ({ tx, workspaceId, message }) => {
    try {
      const createdAt = new Date().toISOString();
      const saved = await repository.appendMessageInTransaction(tx, workspaceId, message.leadId, {
        direction: 'out', body: message.body, externalId: message.providerReference, createdAt,
        metadata: { sourceCreatedAt: createdAt, senderUserId: message.actorId, senderKind: 'human',
          channelId: message.channelId, account: message.accountId }
      });
      if (existsSync(join(directory, 'fail-confirmation'))) throw new Error('Interrupção sintética da confirmação.');
      return saved;
    } catch (error) {
      writeFileSync(join(directory, 'confirmation-error'), String(error.code ?? error.name));
      throw error;
    }
  };
}

function asExportMessage(row) {
  return {
    id: row.id, data: row.created_at, direcao: row.direction, autor: row.sender_user_name,
    tipo_autor: row.sender_kind, conta: row.account, canal_id: row.channel_id, texto: row.body,
    anexos: row.attachment ? [{ nome: row.attachment.name, tipo: row.attachment.kind, mime: row.attachment.mime }] : []
  };
}

if (process.env.CRM_TEST_REJECT_SQLITE === '1') {
  process.getBuiltinModule('node:sqlite').DatabaseSync = class UnexpectedSqliteAccess {
    constructor() {
      throw new Error('O processo PostgreSQL acessou SQLite durante o runtime.');
    }
  };
  syncBuiltinESMExports();
  if (process.env.CRM_TEST_FAIL_DRAFT_CONFIRMATION === '1') {
    const display = new URL('../../src/db/inbox/contact-display.js', import.meta.url).href;
    const source = `import { createInboxContactDisplay as base } from ${JSON.stringify(display + '?original')};
      export function createInboxContactDisplay(options) {
        const repository = base(options);
        return { ...repository, async consumeDraft(...args) {
          await repository.consumeDraft(...args);
          throw new Error('Falha sintética antes da confirmação da transação.');
        } };
      }`;
    const fixture = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context);
      return result.url === display ? next(fixture, context) : result;
    } });
  }
  if (process.env.CRM_TEST_CAMPAIGN_FAILURE === '1') {
    const dispatch = new URL('../../src/db/operations/campaign-dispatch.js', import.meta.url).href;
    const source = `import { createOperationCampaignDispatch as base } from ${JSON.stringify(dispatch + '?original')};
      import { unlinkSync } from 'node:fs';
      import { join } from 'node:path';
      export function createOperationCampaignDispatch(options) {
        const repository = base(options);
        return { ...repository, async linkMessage(...args) {
          await repository.linkMessage(...args);
          try { unlinkSync(join(process.env.DATA_DIR, 'fail-campaign-confirmation')); }
          catch (error) { if (error.code === 'ENOENT') return; throw error; }
          throw new Error('Interrupção sintética antes da confirmação da campanha.');
        } };
      }`;
    const fixture = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context);
      return result.url === dispatch ? next(fixture, context) : result;
    } });
  }
  if (process.env.CRM_TEST_WORKSPACE_SEED !== undefined) {
    const catalog = new URL('../../src/db/pipelines/catalog.js', import.meta.url).href;
    const original = JSON.stringify(catalog + '?original');
    const source = `export * from ${original};
      import { createPipelineCatalogRepository as base } from ${original};
      export function createPipelineCatalogRepository(options) {
        const repository = base(options);
        return { ...repository,
          async seedWorkspaceInTransaction(...args) {
            const result = await repository.seedWorkspaceInTransaction(...args);
            if (process.env.CRM_TEST_WORKSPACE_SEED === 'fail-write') throw new Error('Falha sintética durante o provisionamento.');
            return result;
          },
          async assertWorkspaceSeedInTransaction(tx, workspace) {
            const connection = process.env.CRM_TEST_WORKSPACE_SEED === 'missing-checkpoint'
              ? { query: (sql, values) => sql.includes('FROM crm.import_batches') ? { rows: [] } : tx.query(sql, values) }
              : tx;
            return repository.assertWorkspaceSeedInTransaction(connection, workspace);
          } };
      }`;
    const fixture = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
    registerHooks({ resolve(specifier, context, next) {
      const result = next(specifier, context);
      return result.url === catalog ? next(fixture, context) : result;
    } });
  }
} else if (childFixture) {
  const configuration = JSON.parse(childFixture);
  const online = fixturePool();
  const offline = fixturePool(55432);
  const pool = { connect() {
    return (existsSync(join(configuration.directory, 'database-offline')) ? offline : online).connect();
  } };
  const { repository, attachments } = await stores(pool, configuration);

  globalThis.crmFixtureUsePostgres = function usePostgres(runtime, workspaceId) {
    const scoped = configuration.workspaces[workspaceId];
    if (!scoped) throw new Error('Empresa fora da prova HTTP cifrada.');
    const media = new Map(scoped.media.map(item => [Number(item.legacyAttachmentId), item]));
    runtime.crm.page = async (contactId, before) => {
      const page = await repository.page(workspaceId, contactId, before || undefined);
      return { ...page, messages: page.messages.map(asLeadMessage) };
    };
    runtime.crm.chatHistory = async contactId => {
      const pages = [];
      let before;
      let page;
      do {
        page = await runtime.crm.page(contactId, before);
        pages.unshift(page.messages.map(asExportMessage));
        before = page.messages[0]?.id;
      } while (page.hasMore);
      return pages.flat();
    };
    runtime.crm.attachment = async mediaId => {
      const mapping = media.get(mediaId);
      if (!mapping) return null;
      const value = await attachments.get(workspaceId, { id: mapping.id, messageId: mapping.messageId });
      return value && { kind: mapping.kind, name: value.name, mime: value.mime, bytes: value.bytes };
    };
    if (configuration.durable) {
      const offline = () => existsSync(join(configuration.directory, 'destination-offline'));
      const delivery = runtime.deliveryFor;
      runtime.deliveryFor = (...args) => {
        if (offline()) throw Object.assign(new Error('Destino indisponível na prova.'), { status: 409 });
        return delivery(...args);
      };
      const authorize = createManualSendAuthorization({
        findActor: ({ actorId }) => runtime.team().find(actor => actor.id === actorId),
        async findLead({ tx, leadId }) {
          const { rowCount } = await tx.query('SELECT 1 FROM crm.contacts WHERE workspace_id=$1 AND id=$2 FOR SHARE', [workspaceId, leadId]);
          return rowCount ? runtime.crm.get(Number(leadId)) : null;
        },
        findDestination({ leadId }) {
          return { channelId: 'demo', accountId: 'demo', ready: !offline() && runtime.crm.get(Number(leadId))?.channel === 'demo' };
        },
        isSuppressed: ({ leadId }) => runtime.crm.optedOut(Number(leadId))
      });
      runtime.durableManualSend = createDurableManualSend({
        workspaceId, pool, keyProvider: fixtureKeys(configuration.secret, configuration.directory), authorize,
        recordConfirmation: recordDemoReply(repository, configuration.directory),
        send({ jobId, leadId, channelId, accountId }) {
          const receipt = { accepted: true, leadId, channelId, accountId, providerReference: 'demo-' + randomUUID() };
          appendFileSync(join(configuration.directory, 'demo-transport.jsonl'), JSON.stringify({ jobId, workspaceId, receipt }) + '\n');
          return receipt;
        }
      }).accept;
    }
    return runtime;
  };

  const source = `import { createWorkspaceRuntime as original } from ${JSON.stringify(workspaceModule)};
    export const createWorkspaceRuntime = options => globalThis.crmFixtureUsePostgres(original(options), options.workspaceId);`;
  const fixtureModule = 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
  registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      return context.parentURL === runtimeImporter && result.url === workspaceModule ? next(fixtureModule, context) : result;
    }
  });
} else {
  test('o CRM autentica o acesso e serve histórico e anexos cifrados pelo PostgreSQL', {
    // A prova encadeia importação, corte, dump, restauro e novas consultas no mesmo banco descartável.
    // Medições de 2026-12-04: as três primeiras fases somam ~6 s; o escritor configurado leva 187-245 s, dos quais
    // ~125 s em 51 partidas de servidor e ~31 s em 44 comandos de importação. Com a CPU ocupada por outro trabalho o
    // total passou de 340 s sem travar. Cada fase tem limite próprio (60 s e 420 s) e informa a etapa ao estourar;
    // o limite do teste é a soma deles.
    skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.',
    timeout: 600_000
  }, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'crm-pg-http-'));
    const pool = fixturePool();
    let closingPool;
    const closePool = () => closingPool ??= pool.end();
    const password = randomBytes(24).toString('base64url');
    const configuration = { secret: randomBytes(32).toString('base64url'), directory, workspaces: {} };
    const dataDirectory = join(directory, 'data');
    const { repository, attachments } = await stores(pool, configuration);
    // As fases compartilham o mesmo banco e dependem do estado da anterior. Como subtestes, cada uma tem limite e
    // duração próprios; se falhar ou estourar, informa a última etapa registrada e as seguintes são puladas em vez de
    // rodar sobre um estado quebrado.
    let broken = false;
    const phase = (name, budget, run) => t.test(name, { timeout: budget, skip: broken && 'Uma fase anterior falhou.' }, async context => {
      let current = 'início', since = Date.now(), done = false;
      const step = label => { current = label; since = Date.now(); };
      const report = reason => console.log(`Fase interrompida (${reason}): ${name} › ${current}, há ${Math.round((Date.now() - since) / 1000)} s.`);
      context.signal.addEventListener('abort', () => { if (done) return; broken = true; report(`limite de ${budget / 1000} s`); }, { once: true });
      try { await run(step); } catch (error) { broken = true; report('falha'); throw error; } finally { done = true; }
    });
    let workspaces;
    try {
      await phase('importa o histórico legado das duas empresas', 60_000, async () => {
        const auth = createAuth({ directory: dataDirectory, ownerEmail });
        const request = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
        try {
          const token = new URL(auth.bootstrapUrl).hash.slice('#setup='.length);
          const owner = await auth.setup({ email: ownerEmail, password, token }, request);
          const authorized = { ...request, headers: { cookie: cookieHeader(owner.cookies) } };
          auth.createTeamMember({ email: readerEmail, name: 'Atendente restrito', password, jobRole: 'sdr',
            permissions: ['inbox.view', 'leads.view'] }, authorized);
          auth.createTeamMember({ email: leadsOnlyEmail, name: 'Atendente comercial', password, jobRole: 'sdr',
            permissions: ['leads.view', 'leads.view_all'] }, authorized);
          auth.createTeamMember({ email: schedulerEmail, name: 'Atendente agenda', password, jobRole: 'sdr',
            permissions: ['inbox.view', 'inbox.reply', 'leads.view', 'leads.view_all'] }, authorized);
          const inactive = auth.createTeamMember({ email: disabledMemberEmail, name: 'Atendente desativado', password, jobRole: 'sdr',
            permissions: ['leads.view'] }, authorized);
          auth.updateTeamMember(inactive.member.id, { active: false }, authorized);
          const second = auth.createWorkspace({ name: 'Segunda empresa sintética' }, authorized).workspace.id;
          workspaces = ['default', second].map(id => ({ id, directory: auth.workspaceDirectory(id) }));
        } finally { auth.close(); }

        for (const [index, workspace] of workspaces.entries()) {
          const filename = join(workspace.directory, 'inbox.sqlite');
          mkdirSync(workspace.directory, { recursive: true });
          const crm = openCrm(filename, { externalAutomations: true });
          let contactId;
          try {
            const label = `Empresa ${index + 1}`;
            const contact = crm.receive({ channel: 'email', address: 'import-http@example.test', name: label, body: `${label} · Entrada`,
              externalId: 'entrada-curta', createdAt: timestamp, channelId: 'demo', suppressAutomation: true });
            contactId = contact.id;
            crm.assignLead(contactId, { id: 'owner', name: 'Dono sintético' });
            for (let i = 0; i < 84; i += 1) {
              const media = i === 16 ? { kind: 'document', name: 'Cotação & dados.pdf', mime: 'application/pdf', bytes: Buffer.from(`%PDF-${label}`) }
                : i === 17 ? Buffer.from(`OggS-áudio-${label}`) : null;
              crm.recordOutbound(contactId, `envio-${i}`, `${label} · Ação ${i}`, false, media, 'demo', {
                channelId: 'demo', createdAt: timestamp, userId: 'owner', userName: 'Dono sintético', senderKind: 'human'
              });
            }
            const demo = crm.receive({ channel: 'demo', address: 'durable-demo', name: label, body: 'Entrada sintética',
              externalId: 'entrada-demo', createdAt: timestamp, suppressAutomation: true });
            assert.equal(demo.id, 2);
            crm.assignLead(demo.id, { id: 'owner', name: 'Dono sintético' });
            const demoMedia = crm.receive({ channel: 'demo', address: 'durable-demo-media', name: label, body: 'Entrada com mídia',
              externalId: 'entrada-midia', createdAt: timestamp, suppressAutomation: true });
            assert.equal(demoMedia.id, 3);
            crm.assignLead(demoMedia.id, { id: 'owner', name: 'Dono sintético' });
            crm.recordOutbound(demoMedia.id, 'documento-demo', 'Documento sintético', false,
              { kind: 'document', name: 'Amostra.pdf', mime: 'application/pdf', bytes: Buffer.from('%PDF-demo-' + label) },
              'demo', { channelId: 'demo', createdAt: timestamp, userId: 'owner', senderKind: 'human' });
            const archivedWhatsApp = crm.receive({ channel: 'whatsapp', address: '551155550200@s.whatsapp.net',
              name: 'WhatsApp arquivado ' + label, body: 'Entrada WhatsApp arquivada ' + label,
              externalId: 'entrada-whatsapp-arquivada', createdAt: timestamp, suppressAutomation: true });
            assert.equal(archivedWhatsApp.id, 4);
            crm.assignLead(archivedWhatsApp.id, { id: 'owner', name: 'Dono sintético' });
            for (let message = 1; message <= 82; message += 1) {
              crm.recordOutbound(archivedWhatsApp.id, 'historico-whatsapp-' + message, archivedWhatsAppBody(message), false,
                null, 'numero-arquivado', { channelId: 'numero-arquivado', createdAt: new Date(Date.parse(timestamp) + 1000 * message).toISOString(),
                  userId: 'owner', userName: 'Dono sintético', senderKind: 'human' });
            }
            crm.recordOutbound(archivedWhatsApp.id, 'documento-whatsapp', 'Documento WhatsApp arquivado', false,
              { kind: 'document', name: 'WhatsApp.pdf', mime: 'application/pdf', bytes: Buffer.from('%PDF-whatsapp-' + label) },
              'numero-arquivado', { channelId: 'numero-arquivado', createdAt: new Date(Date.parse(timestamp) + 90000).toISOString(),
                userId: 'owner', senderKind: 'human' });
          } finally { crm.close(); }
          const source = { filename, workspaceId: workspace.id, contactId };
          const manifest = await withLegacyHistorySnapshot(source, snapshot => snapshot.listMessages().messages
            .map(message => message.attachment).filter(item => item.status === 'ready'));
          configuration.workspaces[workspace.id] = { contactId, media: manifest.result };
          const expected = { status: 'imported', contactId: String(contactId), messages: 85, media: 2 };
          if (index === 0) {
            const interrupted = { ...attachments, async create() { throw new Error('Interrupção sintética de mídia.'); } };
            await assert.rejects(importLegacyHistory({ repository, attachments: interrupted }, source), /Interrupção sintética/);
            assert.equal(await repository.countMessages(workspace.id, contactId), 18);
            assert.equal(await attachments.countForContact(workspace.id, contactId), 0);
          }
          assert.deepEqual(await importLegacyHistory({ repository, attachments }, source), expected);
          const latest = await withWorkspaceTransaction(pool, workspace.id, tx =>
            repository.latestMessageInTransaction(tx, workspace.id, contactId, { includeHistory: true }));
          assert.equal(latest.body, `Empresa ${index + 1} · Ação 83`);
          await importLegacyHistory({ repository, attachments }, { ...source, contactId: 2 });
          await importLegacyHistory({ repository, attachments }, { ...source, contactId: 3 });
          await importLegacyHistory({ repository, attachments }, { ...source, contactId: 4 });
          if (index === 0) {
            assert.deepEqual(await importLegacyHistory({ repository, attachments }, source), expected);
            await repository.addMessage(workspace.id, contactId, {
              id: '99990', direction: 'in', createdAt: timestamp, body: 'Somente no destino', externalId: 'extra'
            });
            await assert.rejects(importLegacyHistory({ repository, attachments }, source), /ausentes da cópia legada/);
            await withWorkspaceTransaction(pool, workspace.id, tx => tx.query('DELETE FROM crm.messages WHERE id=$1', ['99990']));
          }
        }
      });

      await phase('serve o mesmo histórico pelo legado e pelo PostgreSQL, com escopo e identidade', 60_000, async () => {
        const legacy = await withServer(dataDirectory, null, async api => collect(api, password, workspaces));
        await withServer(dataDirectory, configuration, async api => {
          assert.equal((await api('/health/postgres')).status,503);
          assert.deepEqual(await collect(api, password, workspaces), legacy);
          const restricted = await api('/api/auth/login', { email: readerEmail, password });
          assert.equal((await api('/api/leads/1', undefined, restricted.cookie)).status, 404);
          assert.equal((await api('/api/media/1', undefined, restricted.cookie)).status, 404);

          const owner = await api('/api/auth/login', { email: ownerEmail, password });
          writeFileSync(join(directory, 'key-offline'), '');
          assert.equal((await api('/api/leads/1', undefined, owner.cookie)).status, 500);
          assert.equal((await api('/api/media/1', undefined, owner.cookie)).status, 500);
          rmSync(join(directory, 'key-offline'));
          writeFileSync(join(directory, 'database-offline'), '');
          assert.equal((await api('/api/leads/1', undefined, owner.cookie)).status, 500);
          rmSync(join(directory, 'database-offline'));

          const hold = join(directory, 'hold-read');
          writeFileSync(hold, '');
          const pending = api('/api/leads/1', undefined, owner.cookie);
          try {
            await until(() => existsSync(join(directory, 'read-started')));
            const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, owner.cookie);
            assert.equal(switched.status, 200);
          } finally { rmSync(hold); }
          const afterSwitch = await pending;
          assert.equal(afterSwitch.status, 401);
          assert.equal(afterSwitch.body.includes('Empresa 1'), false);

          const secondLogin = await api('/api/auth/login', { email: ownerEmail, password });
          const connected = await api('/api/auth/connect', { email: readerEmail, password }, secondLogin.cookie);
          assert.equal(connected.status, 200);
          rmSync(join(directory, 'read-started'));
          writeFileSync(hold, '');
          const pendingIdentity = api('/api/media/1', undefined, connected.cookie);
          try {
            await until(() => existsSync(join(directory, 'read-started')));
            const target = JSON.parse(restricted.body).user.id;
            const switched = await api('/api/auth/switch-user', { userId: target }, connected.cookie);
            assert.equal(switched.status, 200);
            assert.equal((await api('/api/media/1', undefined, switched.cookie)).status, 404);
          } finally { rmSync(hold); }
          assert.equal((await pendingIdentity).status, 401);

          await repository.addMessage('default', 1, {
            id: '99991', direction: 'in', createdAt: timestamp, body: 'x'.repeat(4 * 1024 * 1024), externalId: 'large-fixture',
            metadata: { sourceCreatedAt: timestamp }
          });
          try {
            const capped = await api('/api/leads/1', undefined, (await api('/api/auth/login', { email: ownerEmail, password })).cookie);
            assert.equal(capped.status, 422);
            assert.equal(capped.body.length < 200, true);
          } finally {
            await withWorkspaceTransaction(pool, 'default', tx => tx.query('DELETE FROM crm.messages WHERE id=$1', ['99991']));
          }
        });
        for (const workspace of workspaces) {
          await withWorkspaceTransaction(pool, workspace.id, async tx => {
            const count = await tx.query('SELECT count(*)::int AS messages FROM crm.messages WHERE contact_id=1');
            assert.equal(count.rows[0].messages, 85);
          });
        }
      });
      await phase('faz o corte durável para o PostgreSQL', 60_000,
        () => exerciseDurableCutover({ dataDirectory, configuration, pool, repository, password, workspaces }));
      await phase('opera o escritor configurado, restaura a cópia e volta a consultar', 420_000,
        step => exerciseConfiguredWriter({ dataDirectory, configuration, pool, closePool, repository, password, workspaces, step }));
    } finally {
      await closePool();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  test('recusa abrir o escritor com a restrição anterior de mensagens programadas', {
    skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.'
  }, async () => {
    const {openDemoPostgresWriter}=await import('../../src/db/demo/postgres-writer.js');
    const directory=mkdtempSync(join(tmpdir(),'crm-wait-schema-'));
    try {
      writeFileSync(join(directory,'postgres-demo-writer.json'),JSON.stringify({
        host:'postgres-fixture',port:5432,database:'crm_workflow_pre_096_fixture',password:pgPassword,
        keyId:'http-fixture-v1',secret:randomBytes(32).toString('base64url')
      }),{mode:0o600,flag:'wx'});
      await assert.rejects(async () => {
        const writer=await openDemoPostgresWriter({directory,setting:'1',bindAddress:'127.0.0.1',whatsappEnabled:false,ownerEmail});
        await writer.close();
      }, {code:'POSTGRES_MIGRATION_REQUIRED'});
    } finally { rmSync(directory,{recursive:true,force:true}); }
  });
  test('importa uma chave WebAuthn cadastrada no SQLite e autentica com ela no PostgreSQL', {
    skip: !pgPassword && 'Requer o PostgreSQL interno do verificador Compose.', timeout: 45000
  }, exerciseImportedWebAuthn);
}

async function exerciseImportedWebAuthn() {
  const directory = mkdtempSync(join(tmpdir(), 'crm-pg-webauthn-import-'));
  const database = 'crm_webauthn_import_fixture';
  const pool = fixturePool(5432, database);
  const dataDirectory = join(directory, 'data');
  const source = join(dataDirectory, 'auth.sqlite');
  const origin = 'https://crm.example.test';
  const headers = { Host: new URL(origin).host, 'X-Forwarded-Proto': 'https', Origin: origin };
  const password = randomBytes(24).toString('base64url');
  const unenrolledEmail = 'sem-chave@example.test';
  const viewerEmail = 'leitor-nova-empresa@example.test';
  const secret = randomBytes(32).toString('base64url');
  const device = syntheticWebAuthnDevice(origin, { rsa: true });
  const login = api => api('/api/auth/login', { email: ownerEmail, password }, undefined, headers);
  const finish = (api, challenge, cookie, counter) => api('/api/auth/mfa/finish',
    { id: challenge.id, credential: device(challenge, { counter }) }, cookie, headers);
  const digest = () => createHash('sha256').update(readFileSync(source)).digest('hex');
  const inspect = operation => {
    const sqlite = new DatabaseSync(source);
    try { return operation(sqlite); }
    finally { sqlite.close(); }
  };
  const importKeys = (requestedOrigin = origin) => runConfiguredRollback(dataDirectory, '--import-demo-auth-identity', requestedOrigin);

  try {
    const auth = createAuth({ directory: dataDirectory, ownerEmail });
    try {
      const token = new URL(auth.bootstrapUrl).hash.slice('#setup='.length);
      const request = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
      const owner = await auth.setup({ email: ownerEmail, password, token }, request);
      auth.createTeamMember({ email: unenrolledEmail, name: 'Gestor sem chave', password, jobRole: 'gerente',
        permissions: ['team.manage'] }, { ...request, headers: { cookie: cookieHeader(owner.cookies) } });
      auth.createTeamMember({ email: viewerEmail, name: 'Leitor', password, jobRole: 'atendente',
        permissions: ['leads.view'] }, { ...request, headers: { cookie: cookieHeader(owner.cookies) } });
    } finally { auth.close(); }

    let previousCookie;
    await withServer(dataDirectory, null, async api => {
      const pending = await login(api);
      assert.equal(pending.status, 202, pending.body);
      const enrollment = JSON.parse(pending.body).mfa;
      assert.equal(enrollment.type, 'register');
      const registered = await finish(api, enrollment, pending.cookie, 0);
      assert.equal(registered.status, 200, registered.body);
      const next = await login(api);
      const signedIn = await finish(api, JSON.parse(next.body).mfa, next.cookie, 7);
      assert.equal(signedIn.status, 200, signedIn.body);
      previousCookie = signedIn.cookie;
    }, { mfaOrigin: origin });

    const original = inspect(sqlite => sqlite.prepare('SELECT * FROM auth_mfa_credentials').get());
    assert.equal(original.counter, 7);
    const frozen = digest();
    writeFileSync(join(dataDirectory, 'postgres-demo-writer.json'), JSON.stringify({
      host: 'postgres-fixture', port: 5432, database, password: pgPassword, secret, keyId: 'http-fixture-v1'
    }), { mode: 0o600, flag: 'wx' });
    await assert.rejects(withServer(dataDirectory, null, () => assert.fail('A carga de chaves é obrigatória.'), {
      demoWriter: true, mfaOrigin: origin
    }), /CRM encerrou durante a inicialização/);
    for (const invalid of ['', 'https://different.example.test']) {
      const rejected = await importKeys(invalid);
      assert.equal(rejected.code, 1);
      assert.ok(rejected.stderr.includes('DEMO_IDENTITY_SOURCE_INVALID'));
      assert.equal((await pool.query('SELECT 1 FROM crm.auth_workspace_catalog')).rowCount, 0);
      assert.equal((await pool.query('SELECT 1 FROM crm.auth_webauthn_policy')).rowCount, 0);
      assert.equal(digest(), frozen);
    }
    const unusableKey = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1]]));
    const setPublicKey = bytes => inspect(sqlite => sqlite.prepare('UPDATE auth_mfa_credentials SET public_key=? WHERE id=?').run(bytes, original.id));
    try {
      const unusableRsa = isoCBOR.encode(new Map([[1, 3], [3, -257], [-1, Buffer.from([1])], [-2, Buffer.from([1])]]));
      for (const bytes of [unusableKey, unusableRsa, Buffer.concat([original.public_key, Buffer.from([0x00])])]) {
        setPublicKey(bytes);
        const rejected = await importKeys();
        assert.equal(rejected.code, 1);
        assert.ok(rejected.stderr.includes('DEMO_IDENTITY_SOURCE_INVALID'));
        assert.equal((await pool.query('SELECT 1 FROM crm.auth_webauthn_policy')).rowCount, 0);
      }
    } finally { setPublicKey(original.public_key); }
    const acceptedSource = digest();
    for (const replayed of [false, true]) {
      const result = await importKeys();
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { users: 3, workspaces: 1, memberships: 3, webAuthnCredentials: 1,
        webAuthnReplayed: replayed, replayed });
      assert.equal(digest(), acceptedSource);
    }
    let switchedCookie, nativeWorkspace;
    renameSync(source, source + '.hold');
    try {
      await withServer(dataDirectory, null, async api => {
        assert.equal((await api('/api/auth/me', undefined, previousCookie, headers)).status, 401);
        const missing = await api('/api/auth/login', { email: unenrolledEmail, password }, undefined, headers);
        assert.equal(missing.status, 409, missing.body);
        assert.equal(JSON.parse(missing.body).code, 'mfa_credentials_unavailable');
        const pending = await login(api);
        assert.equal(pending.status, 202, pending.body);
        const assertion = JSON.parse(pending.body).mfa;
        assert.equal(assertion.type, 'authenticate');
        assert.deepEqual(assertion.publicKey.allowCredentials.map(credential => credential.id), [original.id]);
        assert.equal((await finish(api, assertion, pending.cookie, 7)).status, 400);
        const next = await login(api);
        const accepted = await finish(api, JSON.parse(next.body).mfa, next.cookie, 8);
        assert.equal(accepted.status, 200, accepted.body);
        const viewer = await api('/api/auth/login', { email: viewerEmail, password }, undefined, headers);
        assert.equal(viewer.status, 200, viewer.body);
        const viewerAccounts = await api('/api/accounts', undefined, viewer.cookie, headers);
        assert.equal(JSON.parse(viewerAccounts.body).canCreate, false);
        assert.equal((await api('/api/accounts', { name: 'Conta do leitor' }, viewer.cookie, headers)).status, 409);
        const workspaceName = 'Nova conta no PostgreSQL';
        const created = await api('/api/accounts', { name: '  ' + workspaceName + '  ' }, accepted.cookie, headers);
        assert.equal(created.status, 201, created.body);
        nativeWorkspace = JSON.parse(created.body).workspace;
        assert.equal(nativeWorkspace.name, workspaceName);
        assert.equal(JSON.parse((await api('/api/auth/me', undefined, accepted.cookie, headers)).body).user.workspaceId, 'default');
        assert.equal((await api('/api/accounts/switch', { workspaceId: nativeWorkspace.id }, viewer.cookie, headers)).status, 403);
        const opened = await api('/api/accounts/switch', { workspaceId: nativeWorkspace.id }, accepted.cookie, headers);
        assert.equal(opened.status, 200, opened.body);
        const board = await api('/api/board', undefined, opened.cookie, headers);
        assert.equal(board.status, 200, board.body);
        assert.deepEqual(JSON.parse(board.body).stages.map(([id]) => id), ['novo', 'qualificacao', 'proposta', 'ganho']);
        assert.deepEqual(JSON.parse(board.body).leads, []);
        const team = JSON.parse((await api('/api/team', undefined, opened.cookie, headers)).body);
        assert.deepEqual(team.members.map(row => [row.id, row.protectedOwner]), [['owner', true]]);
        const originalWorkspace = await api('/api/accounts/switch', { workspaceId: 'default' }, opened.cookie, headers);
        assert.equal(originalWorkspace.status, 200, originalWorkspace.body);
        switchedCookie = originalWorkspace.cookie;
        await withWorkspaceTransaction(pool, nativeWorkspace.id, async tx => {
          const { rows: [row] } = await tx.query('SELECT ciphertext FROM crm.auth_workspace_creations');
          assert.ok(row && !row.ciphertext.includes(workspaceName));
        });
        await withWorkspaceTransaction(pool, 'default', async tx => {
          assert.equal((await tx.query('SELECT * FROM crm.auth_workspace_creations')).rowCount, 0);
        });
      }, { demoWriter: true, mfaOrigin: origin });
      await withServer(dataDirectory, null, async api => {
        assert.equal((await api('/api/auth/me', undefined, switchedCookie, headers)).status, 200);
        const accounts = await api('/api/accounts', undefined, switchedCookie, headers);
        assert.ok(JSON.parse(accounts.body).workspaces.some(row => row.id === nativeWorkspace.id && row.name === nativeWorkspace.name));
        assert.equal(existsSync(source), false);
      }, { demoWriter: true, mfaOrigin: origin });
    } finally { renameSync(source + '.hold', source); }

    const replay = await importKeys();
    assert.equal(replay.code, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).webAuthnReplayed, true);
    assert.equal(digest(), acceptedSource);
    const hash = hashAuthToken(original.id);
    const encryption = createRecordEncryption(fixtureKeys(secret, directory));
    const actual = await withPostgresTransaction(pool, async tx => {
      await tx.query("SELECT pg_catalog.set_config('crm.auth_actor', 'owner', true)");
      const { rows: [row] } = await tx.query(`SELECT sign_count,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
        FROM crm.auth_webauthn_credentials WHERE credential_hash=$1`, [hash]);
      assert.equal(row.sign_count, '8');
      return encryption.open({ workspaceId: 'default', purpose: 'auth-webauthn-credential',
        recordId: JSON.stringify(['owner', hash]) }, row);
    });
    assert.equal(actual.reference, original.reference);
    assert.equal(actual.origin, origin);
    assert.deepEqual(Buffer.from(actual.public_key, 'base64url'), Buffer.from(original.public_key));
    assert.equal(actual.createdAt, original.created_at);
    assert.ok(actual.lastUsedAt >= original.last_used_at);

    let managed;
    renameSync(source, source + '.hold');
    try {
      managed = await exerciseWebAuthnManagement({ dataDirectory, pool, origin, password, original, device,
        signedCookie: switchedCookie, workspaceId: nativeWorkspace.id });
    } finally { renameSync(source + '.hold', source); }
    assert.equal(digest(), acceptedSource);
    const modifiedDestination = await importKeys();
    assert.equal(modifiedDestination.code, 1);
    assert.ok(modifiedDestination.stderr.includes('DEMO_WEBAUTHN_IMPORT_MISMATCH'));

    inspect(sqlite => sqlite.prepare('UPDATE auth_mfa_credentials SET counter=9 WHERE id=?').run(original.id));
    const changed = await importKeys();
    assert.equal(changed.code, 1);
    assert.ok(changed.stderr.includes('IMPORT_BATCH_CONFLICT'));
    inspect(sqlite => sqlite.exec('DELETE FROM auth_mfa_credentials; DELETE FROM auth_mfa_policy;'));
    const stripped = await importKeys();
    assert.equal(stripped.code, 1);
    assert.ok(stripped.stderr.includes('DEMO_WEBAUTHN_IMPORT_MISMATCH'));
    renameSync(source, source + '.hold');
    try {
      await exerciseWebAuthnRecovery({ dataDirectory, pool, origin, password, ...managed });
    } finally { renameSync(source + '.hold', source); }
  } finally {
    await pool.end();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function exerciseWebAuthnManagement({ dataDirectory, pool, origin, password, original, device, signedCookie, workspaceId }) {
  const reserve = syntheticWebAuthnDevice(origin);
  const headers = { Host: new URL(origin).host, 'X-Forwarded-Proto': 'https', Origin: origin };
  const options = { demoWriter: true, mfaOrigin: origin };
  const post = (api, path, data, cookie) => api('/api/auth/' + path, data, cookie, headers);
  const keys = (api, cookie) => api('/api/auth/mfa/credentials', undefined, cookie, headers);
  const finish = (api, pending, authenticate, counter) => {
    const challenge = JSON.parse(pending.body).mfa;
    return post(api, 'mfa/finish', { id: challenge.id, credential: authenticate(challenge, { counter }) }, pending.cookie);
  };
  const login = api => post(api, 'login', { email: ownerEmail, password });
  let reserveReference, activeCookie;
  await withServer(dataDirectory, null, async api => {
    const connected = await api('/api/auth/connected', undefined, signedCookie, headers);
    assert.equal(connected.status, 200, connected.body);
    const sessionDirectory = JSON.parse(connected.body);
    assert.equal(sessionDirectory.currentUserId, 'owner');
    assert.equal(sessionDirectory.canConnect, false);
    assert.equal(sessionDirectory.mfaAvailable, true);
    const workspaces = await api('/api/accounts', undefined, signedCookie, headers);
    assert.equal(workspaces.status, 200, workspaces.body);
    assert.deepEqual(JSON.parse(workspaces.body).workspaces.map(row => row.id), ['default', workspaceId]);
    assert.equal(JSON.parse(workspaces.body).canCreate, true);
    const listed = await keys(api, signedCookie);
    assert.equal(listed.status, 200, listed.body);
    assert.deepEqual(JSON.parse(listed.body).credentials.map(key => key.id), [original.reference]);
    assert.equal((await post(api, 'mfa/revoke', { id: original.reference, password }, signedCookie)).status, 409);
    assert.equal((await post(api, 'mfa/register', { password: randomBytes(24).toString('base64url') }, signedCookie)).status, 401);
    const begin = await post(api, 'mfa/register', { password, id: 'campo-ignorado'.repeat(400) }, signedCookie);
    assert.equal(begin.status, 202, begin.body);
    assert.equal(JSON.parse(begin.body).mfa.type, 'authenticate');
    const second = await finish(api, begin, device, 9);
    assert.equal(second.status, 202, second.body);
    assert.equal(JSON.parse(second.body).mfa.type, 'register');
    const added = await finish(api, second, reserve, 0);
    assert.equal(added.status, 200, added.body);
    const { credentials } = JSON.parse(added.body);
    assert.equal(credentials.length, 2);
    reserveReference = credentials.find(key => key.id !== original.reference).id;
    assert.ok(credentials.every(key => Object.keys(key).sort().join(',') === 'createdAt,id,lastUsedAt'));
    assert.equal((await finish(api, second, reserve, 0)).status, 400);
  }, options);
  await withServer(dataDirectory, null, async api => {
    const secondSession = await finish(api, await login(api), reserve, 1);
    assert.equal(secondSession.status, 200, secondSession.body);
    const pendingBackup = await post(api, 'mfa/register', { password }, secondSession.cookie);
    assert.equal(pendingBackup.status, 202, pendingBackup.body);
    const request = await post(api, 'mfa/revoke', { id: original.reference, password }, signedCookie);
    assert.equal(request.status, 202, request.body);
    const revoked = await finish(api, request, reserve, 2);
    assert.equal(revoked.status, 200, revoked.body);
    assert.deepEqual(JSON.parse(revoked.body), { revoked: true });
    for (const previous of [signedCookie, secondSession.cookie]) {
      assert.equal((await api('/api/auth/me', undefined, previous, headers)).status, 401);
    }
    assert.equal((await api('/api/auth/connected', undefined, secondSession.cookie, headers)).status, 401);
    assert.equal((await finish(api, pendingBackup, reserve, 3)).status, 400);
    assert.equal((await finish(api, await login(api), device, 10)).status, 400);
    const renewed = await finish(api, await login(api), reserve, 3);
    assert.equal(renewed.status, 200, renewed.body);
    activeCookie = renewed.cookie;
    assert.deepEqual(JSON.parse((await keys(api, renewed.cookie)).body).credentials.map(key => key.id), [reserveReference]);
    assert.equal((await post(api, 'mfa/revoke', { id: reserveReference, password }, renewed.cookie)).status, 409);
    await assert.rejects(withPostgresTransaction(pool, async tx => {
      await tx.query("SELECT pg_catalog.set_config('crm.auth_actor', 'owner', true)");
      await tx.query('UPDATE crm.auth_webauthn_credentials SET revoked_at=NULL WHERE credential_hash=$1', [hashAuthToken(original.id)]);
    }), { code: '23514' });
    assert.equal(existsSync(join(dataDirectory, 'auth.sqlite')), false);
  }, options);
  return { reserve, activeCookie };
}

async function exerciseWebAuthnRecovery({ dataDirectory, pool, origin, password, reserve, activeCookie }) {
  const delivery = join(dataDirectory, 'setup-private', 'first-access.txt');
  const options = { demoWriter: true, mfaOrigin: origin };
  const headers = { Host: new URL(origin).host, 'X-Forwarded-Proto': 'https', Origin: origin };
  const nextPassword = randomBytes(24).toString('base64url');
  const setup = (api, token, extraHeaders = headers) => api('/api/auth/setup', { email: ownerEmail, password: nextPassword, token }, undefined, extraHeaders);
  const login = (api, value) => api('/api/auth/login', { email: ownerEmail, password: value }, undefined, headers);
  const finish = (api, pending, counter, verified) => {
    const challenge = JSON.parse(pending.body).mfa;
    assert.equal(challenge.type, 'authenticate');
    return api('/api/auth/mfa/finish', { id: challenge.id, credential: reserve(challenge, { counter, verified }) }, pending.cookie, headers);
  };
  async function prepare() {
    const command = await runConfiguredRollback(dataDirectory, '--confirm', origin, new URL('../../src/auth/reset.mjs', import.meta.url));
    assert.equal(command.code, 0, command.stderr);
    assert.deepEqual(JSON.parse(command.stdout), { recoveryPrepared: true });
    const url = new URL(readFileSync(delivery, 'utf8').trim());
    assert.equal(url.origin, origin);
    const token = new URLSearchParams(url.hash.slice(1)).get('recovery');
    assert.ok(/^[a-zA-Z0-9_-]{43}$/.test(token));
    return token;
  }
  const first = await prepare();
  let stale;
  await withServer(dataDirectory, null, async api => {
    assert.equal((await api('/api/auth/me', undefined, activeCookie, headers)).status, 200);
    stale = await setup(api, first);
    assert.equal(stale.status, 202, stale.body);
    const busy = await runConfiguredRollback(dataDirectory, '--confirm', origin, new URL('../../src/auth/reset.mjs', import.meta.url));
    assert.equal(busy.code, 1);
    assert.ok(existsSync(delivery));
  }, options);
  const current = await prepare();
  let recoveredCookie;
  await withServer(dataDirectory, null, async api => {
    assert.ok(existsSync(delivery));
    assert.equal((await setup(api, current, { ...headers, Origin: 'https://other.example.test' })).status, 403);
    assert.equal((await setup(api, first)).status, 400);
    assert.equal((await finish(api, stale, 4)).status, 400);
    assert.equal((await login(api, nextPassword)).status, 401);
    const pending = await setup(api, current);
    assert.equal(pending.status, 202, pending.body);
    assert.equal((await finish(api, pending, 4, false)).status, 400);
    assert.ok(existsSync(delivery));
    const previousLogin = await login(api, password);
    assert.equal(previousLogin.status, 202, previousLogin.body);
    const fresh = await setup(api, current);
    assert.equal(fresh.status, 202, fresh.body);
    const recovered = await finish(api, fresh, 4);
    assert.equal(recovered.status, 200, recovered.body);
    assert.equal(JSON.parse(recovered.body).user.id, 'owner');
    recoveredCookie = recovered.cookie;
    assert.equal(existsSync(delivery), false);
    assert.equal((await api('/api/auth/me', undefined, activeCookie, headers)).status, 401);
    assert.equal((await finish(api, previousLogin, 5)).status, 400);
    assert.equal((await finish(api, fresh, 5)).status, 400);
    assert.equal((await setup(api, current)).status, 400);
    assert.equal((await login(api, password)).status, 401);
    assert.equal(existsSync(join(dataDirectory, 'auth.sqlite')), false);
  }, options);
  await withServer(dataDirectory, null, async api => {
    assert.equal((await api('/api/auth/me', undefined, recoveredCookie, headers)).status, 200);
    const pending = await login(api, nextPassword);
    assert.equal(pending.status, 202, pending.body);
    assert.equal((await finish(api, pending, 5)).status, 200);
    await withPostgresTransaction(pool, async tx => {
      await tx.query("SELECT pg_catalog.set_config('crm.auth_actor', 'owner', true)");
      assert.equal((await tx.query('SELECT password_revision FROM crm.auth_identity')).rows[0].password_revision, '2');
      assert.equal((await tx.query("UPDATE crm.auth_identity SET password_revision=3 WHERE id='owner'")).rowCount, 0);
    });
  }, options);
}

async function exerciseConfiguredWriter({ dataDirectory, configuration, pool, closePool, repository, password, workspaces, step = () => {} }) {
  const marker = join(dataDirectory, 'postgres-demo-writer.json');
  const disabled = () => assert.fail('Um segundo escritor não pode aceitar requisições.');
  const bootFailure = /CRM encerrou durante a inicialização/;
  const key = { 'Idempotency-Key': randomUUID() };
  const draft = ['Mensagem escrita com configuração nativa A', '[Áudio] Voz de confirmação.wav'];
  const waveform = Buffer.alloc(1644);
  waveform.write('RIFF');
  waveform.writeUInt32LE(waveform.length - 8, 4);
  waveform.write('WAVEfmt ', 8);
  waveform.writeUInt32LE(16, 16);
  waveform.writeUInt16LE(1, 20);
  waveform.writeUInt16LE(1, 22);
  waveform.writeUInt32LE(8000, 24);
  waveform.writeUInt32LE(16000, 28);
  waveform.writeUInt16LE(2, 32);
  waveform.writeUInt16LE(16, 34);
  waveform.write('data', 36);
  waveform.writeUInt32LE(waveform.length - 44, 40);
  const pdf = '%PDF-confirmado-empresa-1';
  const payloads = [
    { body: draft[0], upload: { name: 'Documento confirmado.pdf', mode: 'document',
      mime: 'application/pdf', data: Buffer.from(pdf).toString('base64') } },
    { body: '   ', upload: { name: 'Voz de confirmação.wav', mode: 'audio',
      mime: 'audio/wav', data: waveform.toString('base64') } }
  ];
  const receipts = [];
  const restoredIds = [];
  const restoredMediaIds = [];
  const restoredMediaBytes = [];
  const schedulePath = '/api/leads/2/scheduled';
  const scheduledBody = 'Mensagem agendada que deve sobreviver ao reinício';
  const postgresOnlyBody = 'Resposta enviada com o inbox SQLite indisponível';
  const blockedBody = 'Mensagem agendada por um ator cujo acesso foi desativado';
  const scheduleKey = { 'Idempotency-Key': randomUUID() };
  const legacyBody = 'Agendamento legado com anexo';
  const legacyAttachment = '%PDF-documento-agendado-na-origem';
  const cancelledAttachment = '%PDF-documento-agendado-no-destino';
  const historicalCampaign = 'Campanha histórica protegida 105';
  const historicalCampaignBody = 'Mensagem da campanha histórica 105';
  const campaignManifestFile = join(dataDirectory, 'accepted-campaign-source.json');
  const campaignArchiveProofFile = join(dataDirectory, 'campaign-archive-proof.json');
  const importCampaign = ['--import-demo-campaigns', '--campaign-source-manifest=' + campaignManifestFile];
  const captureCampaignManifest = () => {
    const accepted = workspaces.map(({ id, directory }) => {
      const filename = join(directory, 'inbox.sqlite');
      const frozen = new DatabaseSync(filename);
      try {
        assert.equal(frozen.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
      } finally { frozen.close(); }
      assert.equal(existsSync(filename + '-shm'), false, 'A origem do ensaio deve estar fechada.');
      const source = readFileSync(filename);
      return { id, provisioned: true, databases: [{
        file: id === 'default' ? 'inbox.sqlite' : 'workspaces/' + id + '/inbox.sqlite', status: 'present',
        bytes: String(source.length), sha256: createHash('sha256').update(source).digest('hex')
      }] };
    });
    writeFileSync(campaignManifestFile, JSON.stringify({ formatVersion: 1, workspaces: accepted }), { mode: 0o600 });
  };
  const legacyIds = [];
  let scheduled, blocked, ownerCookie, schedulerCookie, scheduleInput, cancelledScheduleId, peerNativeId;
  const sourceDigests = () => workspaces.map(({ directory }) =>
    createHash('sha256').update(readFileSync(join(directory, 'inbox.sqlite'))).digest('hex'));
  step('escritor sem configuração não aceita partida');
  await withServer(dataDirectory, null, async api => {
    writeFileSync(marker, JSON.stringify({ host: 'postgres-fixture', port: 5432, database: 'crm_http_fixture', password: pgPassword,
      secret: configuration.secret, keyId: 'http-fixture-v1', objectDirectory: join(configuration.directory, 'objects'),
      webAuthnEnrollment: 'synthetic' }), { mode: 0o600, flag: 'wx' });
    await assert.rejects(withServer(dataDirectory, null, disabled, { demoWriter: true }), bootFailure);
    assert.equal((await api('/api/auth/status')).status, 200);
  });
  const legacyAuthFile = join(dataDirectory, 'auth.sqlite');
  const originalAuth = createHash('sha256').update(readFileSync(legacyAuthFile)).digest('hex');
  step('importa identidades de acesso');
  for (const replayed of [false, true]) {
    const report = await runConfiguredRollback(dataDirectory, '--import-demo-auth-identity');
    assert.equal(report.code, 0, report.stderr);
    assert.deepEqual(JSON.parse(report.stdout), { users: 5, workspaces: 2, memberships: 6, replayed });
    assert.equal(createHash('sha256').update(readFileSync(legacyAuthFile)).digest('hex'), originalAuth);
  }
  for (const [index, workspace] of workspaces.entries()) {
    const crm = openCrm(join(workspace.directory, 'inbox.sqlite'), { externalAutomations: true });
    try {
      const media = index ? null : { kind: 'document', name: 'Agendamento.pdf', mime: 'application/pdf', bytes: Buffer.from(legacyAttachment) };
      const scheduled = crm.addSchedule(2, new Date(Date.now() + (index ? 3600000 : 12000)).toISOString(),
        legacyBody, media, 'demo', { userId: 'owner', channelId: 'demo' });
      legacyIds.push(scheduled.id);
      crm.startCampaign('demo', historicalCampaign + ' ' + index, [2], [
        { body: historicalCampaignBody + ' ' + index, audio_id: null, delay: 0 },
        { body: 'Segunda etapa histórica', audio_id: null, delay: 120 }
      ], 60, 3600, Date.now() + 86_400_000);
    } finally { crm.close(); }
  }
  const defaultInbox = join(workspaces[0].directory, 'inbox.sqlite');
  const editDefault = operation => {
    const database = new DatabaseSync(defaultInbox);
    try { return operation(database); }
    finally { database.close(); }
  };
  const protectedDraft = 'Rascunho sintético protegido do lead';
  const protectedLabel = 'Acompanhamento sintético';
  const alternateLabel = protectedLabel.toUpperCase();
  const historicalMediaId = Number.MAX_SAFE_INTEGER - 50_000;
  const pastSchedule = 'Agendamento terminal do legado';
  let pastScheduleId;
  editDefault(db => {
    db.prepare('INSERT INTO opt_out(lead_id) VALUES(3)').run();
    db.prepare('UPDATE leads SET draft=? WHERE id=2').run(protectedDraft);
    db.prepare('INSERT INTO lead_labels (lead_id,label_key,label) VALUES (2,?,?)').run('acompanhamento sintetico', protectedLabel);
    db.prepare('INSERT INTO lead_labels (lead_id,label_key,label) VALUES (2,?,?)').run('legado-duplicado', alternateLabel);
    db.prepare('UPDATE leads SET handoff=1,draft=? WHERE id=3').run('Rascunho sintético retirado pela intervenção');
    db.prepare('INSERT INTO audio_clips (id,bytes) VALUES (?,?)').run(historicalMediaId, Buffer.from('Reserva sintética'));
    const past = db.prepare("INSERT INTO scheduled_messages (lead_id,due_at,body,account,status) VALUES (2,?,?,'demo','sent')")
      .run(timestamp, pastSchedule);
    pastScheduleId = Number(past.lastInsertRowid);
  });
  const authoritySource = sourceDigests();
  step('importa a autoridade do inbox e indexa mídias');
  for (const [imported, replayed] of [[8, 0], [0, 8]]) {
    const report = await runConfiguredRollback(dataDirectory, '--import-demo-inbox-authority');
    assert.equal(report.code, 0, report.stderr);
    assert.deepEqual(JSON.parse(report.stdout), { workspaces: 2, imported, replayed });
    assert.deepEqual(sourceDigests(), authoritySource);
  }
  await withWorkspaceTransaction(pool, 'default', async tx => {
    const stored = await tx.query('SELECT ciphertext FROM crm.inbox_contact_display WHERE contact_id=2');
    assert.equal(stored.rowCount, 1);
    assert.ok(!stored.rows[0].ciphertext.includes(protectedDraft));
    assert.ok(!stored.rows[0].ciphertext.includes(protectedLabel));
  });
  await assert.rejects(withServer(dataDirectory, null, disabled, { demoWriter: true }), bootFailure);
  renameSync(defaultInbox, defaultInbox + '.hold');
  try {
    const missing = await runConfiguredRollback(dataDirectory, '--index-demo-inbox-media');
    assert.equal(missing.code, 1);
    assert.ok(missing.stderr.includes('INBOX_MEDIA_INVENTORY_MISMATCH'));
  } finally { renameSync(defaultInbox + '.hold', defaultInbox); }
  for (const [indexed, replayed] of [[8, 0], [0, 8]]) {
    const report = await runConfiguredRollback(dataDirectory, '--index-demo-inbox-media');
    assert.equal(report.code, 0, report.stderr);
    assert.deepEqual(JSON.parse(report.stdout), { workspaces: 2, indexed, replayed, unindexed: 0 });
    assert.deepEqual(sourceDigests(), authoritySource);
  }
  for (const [index, workspace] of workspaces.entries()) {
    await withWorkspaceTransaction(pool, workspace.id, async tx => {
      const { rows } = await tx.query('SELECT media_id FROM crm.inbox_legacy_media_ids');
      assert.deepEqual(rows.map(row => row.media_id), index === 0 ? [String(historicalMediaId)] : []);
    });
  }
  editDefault(db => db.prepare('INSERT INTO audio_clips (id,bytes) VALUES (?,?)')
    .run(historicalMediaId + 1, Buffer.from('Reserva divergente')));
  try {
    const drift = await runConfiguredRollback(dataDirectory, '--index-demo-inbox-media');
    assert.equal(drift.code, 1);
    assert.ok(drift.stderr.includes('IMPORT_BATCH_CONFLICT'));
  } finally {
    editDefault(db => db.prepare('DELETE FROM audio_clips WHERE id=?').run(historicalMediaId + 1));
  }
  const accounts = createAuth({ directory: dataDirectory, ownerEmail });
  try {
    const readerId = accounts.team('default').find(item => item.email === readerEmail).id;
    editDefault(db => {
      db.prepare('UPDATE leads SET assigned_user_id=? WHERE id=2').run(readerId);
      db.prepare('DELETE FROM opt_out WHERE lead_id=3').run();
    });
  } finally { accounts.close(); }
  const sourceAddress = editDefault(db => db.prepare('SELECT address FROM leads WHERE id=2').get().address);
  step('importa campanhas e agendamentos');
  await captureCampaignManifest();
  editDefault(db => db.prepare('UPDATE leads SET address=? WHERE id=2').run('contato-de-uma-copia-divergente'));
  try {
    const staleCampaignManifest = await runConfiguredRollback(dataDirectory, importCampaign);
    assert.equal(staleCampaignManifest.code, 1);
    assert.match(staleCampaignManifest.stderr, /LEGACY_COPY_CHANGED/);
    await captureCampaignManifest();
    const rejectedArchive = await runConfiguredRollback(dataDirectory, importCampaign);
    assert.equal(rejectedArchive.code, 1);
    assert.match(rejectedArchive.stderr, /CAMPAIGN_ARCHIVE_MISMATCH/);
    const rejectedHistory = await runConfiguredRollback(dataDirectory, '--import-demo-schedules');
    assert.equal(rejectedHistory.code, 1);
    assert.ok(rejectedHistory.stderr.includes('INBOX_SCHEDULE_HISTORY_MISMATCH'));
    await withWorkspaceTransaction(pool, 'default', async tx => {
      assert.equal((await tx.query('SELECT 1 FROM crm.inbox_schedule_history')).rowCount, 0);
      assert.equal((await tx.query('SELECT 1 FROM crm.campaign_archives')).rowCount, 0);
    });
  } finally { editDefault(db => db.prepare('UPDATE leads SET address=? WHERE id=2').run(sourceAddress)); }
  await captureCampaignManifest();
  const beforeCampaignImport = sourceDigests();
  let firstProof;
  for (const replayedWorkspaces of [0, 2]) {
    const archive = await runConfiguredRollback(dataDirectory, importCampaign);
    assert.equal(archive.code, 0, archive.stderr);
    const { proof, ...counts } = JSON.parse(archive.stdout);
    assert.deepEqual(counts, { workspaces: 2, campaigns: 2, steps: 4, replayedWorkspaces });
    assert.deepEqual(proof.map(item => [item.id, item.records]), workspaces.map(item => [item.id, 3]));
    assert.ok(proof.every(item => /^[a-f0-9]{64}$/.test(item.manifest)));
    if (firstProof) assert.deepEqual(proof, firstProof);
    firstProof = proof;
    assert.deepEqual(sourceDigests(), beforeCampaignImport);
  }
  writeFileSync(campaignArchiveProofFile, JSON.stringify({ proof: firstProof }), { mode: 0o600, flag: 'wx' });
  for (const workspace of workspaces) {
    await withWorkspaceTransaction(pool, workspace.id, async tx => {
      const { rows } = await tx.query(`SELECT archive.ciphertext, steps.ciphertext AS step
        FROM crm.campaign_archives archive JOIN crm.campaign_archive_steps steps USING (workspace_id,campaign_id,batch_id)`);
      assert.equal(rows.length, 2);
      assert.ok(rows.every(row => !row.ciphertext.includes(historicalCampaign) && !row.step.includes(historicalCampaignBody)));
      assert.equal((await tx.query("SELECT 1 FROM crm.send_intents WHERE kind='campaign-message'")).rowCount, 0);
    });
  }
  const invalidRestoredIntent = randomUUID();
  editDefault(db => db.prepare('INSERT INTO recovered_manual_sends (intent_id,schedule_id) VALUES (?,?)')
    .run(invalidRestoredIntent, legacyIds[0]));
  try {
    const rejectedRestored = await runConfiguredRollback(dataDirectory, '--import-demo-schedules');
    assert.equal(rejectedRestored.code, 1);
    assert.ok(rejectedRestored.stderr.includes('INBOX_SCHEDULE_HISTORY_MISMATCH'));
  } finally {
    editDefault(db => db.prepare('DELETE FROM recovered_manual_sends WHERE intent_id=?').run(invalidRestoredIntent));
  }
  const frozenEmail = 'origem@contato.example.test';
  editDefault(db => db.prepare('UPDATE leads SET email=? WHERE id=2').run(frozenEmail));
  const frozen = sourceDigests();
  const keyProvider = fixtureKeys(configuration.secret, configuration.directory);
  const catalog = createPipelineCatalogRepository({ pool, keyProvider });
  const pipelineName = 'Etapa presente somente no PostgreSQL';
  const syntheticCatalog = {
    pipelines: [
      { id: 'default', name: 'Funil arquivado', description: '', color: '#2463F4',
        createdAt: timestamp, updatedAt: timestamp, active: false, isDefault: false },
      { id: 'postgres-default', name: 'Funil PostgreSQL', description: '', color: '#2463F4',
        createdAt: timestamp, updatedAt: timestamp, active: true, isDefault: true },
      { id: 'postgres-followup', name: 'Acompanhamento comercial', description: '', color: '#2463F4',
        createdAt: timestamp, updatedAt: timestamp, active: true, isDefault: false }
    ],
    stages: [
      { id: 'archived-stage', pipelineId: 'default', name: 'Etapa arquivada', position: 1, outcome: null },
      { id: 'pgsql-test-stage', pipelineId: 'postgres-default', name: pipelineName, position: 1, outcome: null },
      { id: 'followup-start', pipelineId: 'postgres-followup', name: 'Em acompanhamento', position: 1, outcome: null },
      { id: 'followup-won', pipelineId: 'postgres-followup', name: 'Ganho no acompanhamento', position: 2, outcome: 'won' }
    ]
  };
  const catalogPlanSha256 = legacyPipelinePlanSha256(frozen[0]);
  const planSha256 = legacyInboxPlanSha256(frozen[0], 100);
  step('importa catálogo de funis, regras e vínculos');
  await catalog.applyCatalogImport('default', catalogPlanSha256, syntheticCatalog);
  const routing = [
    { id: 'campanha-prioritaria', name: 'Campanha sintética prioritária', enabled: true, priority: 1,
      pipelineId: 'postgres-followup', stageId: 'followup-won',
      conditions: [{ field: 'utm_campaign', operator: 'equals', value: 'campanha-prioritaria-fixture', caseSensitive: true },
        { field: 'channel', operator: 'equals', value: 'email', caseSensitive: false }] },
    { id: 'email-geral', name: 'Canal de e-mail geral', enabled: true, priority: 2,
      pipelineId: 'postgres-default', stageId: 'pgsql-test-stage',
      conditions: [{ field: 'channel', operator: 'equals', value: 'email', caseSensitive: false }] }
  ];
  await createPipelineRulesRepository({ pool, keyProvider }).applyRulesImport('default', catalogPlanSha256,
    { catalog: syntheticCatalog, rules: routing });
  const contactName = 'Nome presente somente no PostgreSQL';
  const { id: contactId, ...contact } = await repository.getContact('default', 2);
  const frozenContact = { ...contact, name: contactName, email: frozenEmail };
  const lookup = createContactMessageRepository({ pool, keyProvider, readLookupKeyIds: () => ['http-fixture-v1'] });
  const encryption = createRecordEncryption(fixtureKeys(configuration.secret, configuration.directory));
  const envelope = await encryption.seal({ workspaceId: 'default', purpose: 'contact', recordId: contactId }, frozenContact);
  await withWorkspaceTransaction(pool, 'default', tx => tx.query(`UPDATE crm.contacts SET envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7
    WHERE workspace_id=$1 AND id=$2`, ['default', contactId, envelope.version, envelope.keyId, envelope.nonce, envelope.tag, envelope.ciphertext]));
  await lookup.reindexContactIdentifiers('default', contactId);
  // History was already imported before this fixture added the commercial snapshot.
  const frozenContactBatch = legacyContactBatchMetadata('default', planSha256, 1, 1);
  await applyImportBatch(pool, 'default', frozenContactBatch, async tx =>
    (await tx.query('SELECT id FROM crm.contacts WHERE workspace_id=$1 AND id=$2', ['default', contactId])).rowCount);
  await createLeadPipelineLinkRepository({ pool, keyProvider }).applyLinkImport('default',
    { planSha256, catalogPlanSha256, sourceManifestSha256: frozen[0], batchSize: 100, batchNumber: 1 }, {
      catalog: syntheticCatalog,
      contacts: [{ id: contactId, ...frozenContact }],
      links: [{ leadId: contactId, pipelineId: 'postgres-default', stageId: 'pgsql-test-stage', outcome: 'open', pinned: false,
        routingState: 'legacy', routedRuleId: null, lostReason: null, value: 100,
        pipelineSource: null, pipelineChannelId: null, pipelineEmailAccountId: null }]
    });
  for (const [imported, replayed] of [[2, 0], [0, 2]]) {
    const report = await runConfiguredRollback(dataDirectory, '--import-demo-schedules');
    assert.equal(report.code, 0, report.stderr);
    assert.deepEqual(JSON.parse(report.stdout), { workspaces: 2, imported, replayed, requiresReview: 0 });
    assert.deepEqual(sourceDigests(), frozen);
    const { rows: [{ intent_id: legacyIntent }] } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(
      'SELECT intent_id FROM crm.manual_scheduled_sends WHERE workspace_id=$1 AND legacy_schedule_id=$2', ['default', legacyIds[0]]));
    const staged = join(configuration.directory, 'objects', 'outgoing', 'default.' + legacyIntent + '.enc');
    assert.ok(existsSync(staged));
    assert.ok(!readFileSync(staged).includes(Buffer.from(legacyAttachment)));
    if (imported) rmSync(staged);
  }
  await withWorkspaceTransaction(pool, 'default', async tx => {
    const { rows: [row] } = await tx.query('SELECT ciphertext FROM crm.inbox_schedule_history WHERE schedule_id=$1', [pastScheduleId]);
    assert.ok(row);
    assert.ok(!row.ciphertext.includes(pastSchedule));
  });
  renameSync(defaultInbox, defaultInbox + '.hold');
  try {
    const preserved = await runConfiguredRollback(dataDirectory, '--import-demo-schedules');
    assert.equal(preserved.code, 0, preserved.stderr);
    assert.deepEqual(JSON.parse(preserved.stdout), { workspaces: 2, imported: 0, replayed: 1, requiresReview: 0 });
  } finally { renameSync(defaultInbox + '.hold', defaultInbox); }
  await assert.rejects(withServer(dataDirectory, null, disabled), bootFailure);
  await repository.addMessage('default', 1, { id: '12000', direction: 'in', createdAt: timestamp,
    body: 'Sequência temporária do ensaio', externalId: 'fixture-gap' });
  const identity = createAuth({ directory: dataDirectory, ownerEmail });
  const loginRequest = { socket: { remoteAddress: '127.0.0.1' } };
  let legacyOwnerCookie, schedulerId;
  try {
    legacyOwnerCookie = cookieHeader(identity.login({ email: ownerEmail, password }, loginRequest).cookies);
    schedulerId = identity.team('default').find(item => item.email === schedulerEmail).id;
  } finally { identity.close(); }
  function schedulerEnvelope() {
    return withWorkspaceTransaction(pool, 'default', async tx => {
      const { rows: [row] } = await tx.query(`SELECT envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
        FROM crm.auth_workspace_membership WHERE workspace_id=$1 AND user_id=$2`, ['default', schedulerId]);
      return row;
    });
  }
  async function replaceSchedulerEnvelope({ version, keyId, nonce, tag, ciphertext }) {
    const result = await withWorkspaceTransaction(pool, 'default', tx => tx.query(
      `UPDATE crm.auth_workspace_membership SET envelope_version=$3,key_id=$4,nonce=$5,tag=$6,ciphertext=$7
       WHERE workspace_id=$1 AND user_id=$2`, ['default', schedulerId, version, keyId, nonce, tag, ciphertext]));
    assert.equal(result.rowCount, 1);
  }
  const originalScheduler = await schedulerEnvelope();
  const patchScheduler = (api, cookie, data) => api('/api/team/' + schedulerId, data, cookie, {}, 'PATCH');
  const sourceIdentityDigest = () => createHash('sha256').update(readFileSync(legacyAuthFile)).digest('hex');
  const frozenIdentity = sourceIdentityDigest();
  async function withoutLegacyAuth(run) {
    renameSync(legacyAuthFile, legacyAuthFile + '.hold');
    try { return await run(); }
    finally { renameSync(legacyAuthFile + '.hold', legacyAuthFile); }
  }
  const sessionRow = cookie => withPostgresTransaction(pool, async tx => {
    const hash = hashAuthToken(readAuthCookie({ headers: { cookie } }));
    await tx.query("SELECT pg_catalog.set_config('crm.session_hash', $1, true)", [hash]);
    const { rows: [row] } = await tx.query('SELECT token_hash, expires_at, ciphertext FROM crm.auth_sessions');
    assert.ok(!row || row.token_hash === hash);
    return row;
  });
  const sqliteSessionCount = () => {
    const database = new DatabaseSync(join(dataDirectory, 'auth.sqlite'), { readOnly: true });
    try { return database.prepare('SELECT count(*) AS total FROM auth_sessions').get().total; }
    finally { database.close(); }
  };
  const legacySessionCount = sqliteSessionCount();
  step('agenda, revoga e envia pelo escritor');
  await withServer(dataDirectory, null, async api => {
    await assert.rejects(withServer(dataDirectory, null, disabled, { demoWriter: true }), bootFailure);
    assert.equal((await api('/api/auth/me', undefined, legacyOwnerCookie)).status, 401);
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    const restricted = await api('/api/auth/login', { email: readerEmail, password });
    assert.equal(owner.status, 200, owner.body);
    assert.equal(restricted.status, 200, restricted.body);
    assert.equal(sqliteSessionCount(), legacySessionCount);
    const storedSession = await sessionRow(owner.cookie);
    assert.ok(storedSession.ciphertext.length > 0 && !storedSession.ciphertext.includes(Buffer.from('default')));
    assert.equal((await pool.query('SELECT count(*)::integer AS total FROM crm.auth_sessions')).rows[0].total, 0);
    await assert.rejects(pool.query('SELECT crm.reset_auth_sessions()'), { code: '42501' });
    assert.equal((await api('/api/auth/me', undefined, owner.cookie)).status, 200);
    assert.equal((await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, restricted.cookie)).status, 403);
    const otherWorkspaces = await api('/api/accounts', undefined, restricted.cookie);
    assert.equal(otherWorkspaces.status, 200, otherWorkspaces.body);
    assert.deepEqual(JSON.parse(otherWorkspaces.body).workspaces.map(workspace => workspace.id), ['default']);
    assert.equal((await api('/api/team', undefined, restricted.cookie)).status, 403);
    assert.equal((await patchScheduler(api, restricted.cookie, { active: false })).status, 403);
    assert.equal((await api('/api/team/owner', { active: false }, owner.cookie, {}, 'PATCH')).status, 409);
    assert.equal((await patchScheduler(api, owner.cookie, { active: 'false' })).status, 400);
    assert.equal((await pool.query('SELECT count(*)::integer AS total FROM crm.auth_identity')).rows[0].total, 0);
    for (const [email, status] of [['rate-prova@example.test', 401], [disabledMemberEmail, 403]]) {
      const attempts = await Promise.all(Array.from({ length: 10 }, () => api('/api/auth/login', { email, password })));
      assert.ok(attempts.every(row => row.status === status));
      assert.equal((await api('/api/auth/login', { email: ' ' + email.toUpperCase() + ' ', password })).status, 429);
    }
    let cookie = owner.cookie;
    assert.equal((await api(schedulePath, { body: 'Agendamento sem data' }, cookie)).status, 400);
    assert.equal((await api('/capture/default/blocked-probe', undefined, cookie)).status, 409);
    assert.equal((await api('/api/leads/1', { body: 'Destino fora do ensaio' }, cookie, { 'Idempotency-Key': randomUUID() })).status, 409);
    assert.equal((await api('/api/leads/2', undefined, restricted.cookie)).status, 404);
    assert.equal((await api('/api/leads/3', { body: 'Envio suprimido pelo PostgreSQL' }, cookie, { 'Idempotency-Key': randomUUID() })).status, 403);
    for (const [index, workspace] of workspaces.entries()) {
      if (index) {
        const switchAccount = () => api('/api/accounts/switch', { workspaceId: workspace.id }, cookie);
        const switches = await Promise.all([switchAccount(), switchAccount()]);
        assert.deepEqual(switches.map(row => row.status).sort(), [200, 401]);
        const switched = switches.find(row => row.status === 200);
        assert.equal((await api('/api/auth/me', undefined, cookie)).status, 401);
        assert.equal((await api('/api/auth/logout', {}, cookie)).status, 409);
        assert.equal(await sessionRow(cookie), undefined);
        assert.equal((await sessionRow(switched.cookie)).expires_at, storedSession.expires_at);
        assert.equal((await patchScheduler(api, switched.cookie, { active: false })).status, 404);
        const peerTeam = await api('/api/team', undefined, switched.cookie);
        assert.equal(peerTeam.status, 200, peerTeam.body);
        assert.deepEqual(JSON.parse(peerTeam.body).members.map(member => member.id), ['owner']);
        cookie = switched.cookie;
      }
      const response = await api('/api/leads/2', payloads[index], cookie, key);
      assert.equal(response.status, 201, response.body);
      receipts.push(JSON.parse(response.body).externalId);
      const repeated = await api('/api/leads/2', payloads[index], cookie, key);
      assert.equal(repeated.status, 201, repeated.body);
      assert.equal(JSON.parse(repeated.body).externalId, receipts[index]);
      const opened = await api('/api/leads/2', undefined, cookie);
      assert.equal(opened.status, 200, opened.body);
      assert.equal(JSON.parse(opened.body).lead.name, index ? 'Empresa 2' : contactName);
      const history = JSON.parse(opened.body).messages;
      const linked = JSON.parse(opened.body).schedules.filter(row => row.id === legacyIds[index]);
      assert.equal(linked.length, 1);
      if (index) {
        assert.equal((await api(schedulePath + '/' + legacyIds[index], undefined, cookie, {}, 'DELETE')).status, 200);
        const peerNativePath = '/api/leads/3/scheduled';
        const planned = await api(peerNativePath, { body: 'Agendamento cancelado no lead da segunda empresa',
          dueAt: new Date(Date.now() + 3600000).toISOString() }, cookie, { 'Idempotency-Key': randomUUID() });
        assert.equal(planned.status, 201, planned.body);
        peerNativeId = JSON.parse(planned.body).id;
        assert.equal((await api(peerNativePath + '/' + peerNativeId, undefined, cookie, {}, 'DELETE')).status, 200);
      }
      const confirmed = history.filter(row => row.body === draft[index]);
      assert.equal(confirmed.length, 1);
      assert.equal(confirmed[0].attachment.name, payloads[index].upload.name);
      restoredMediaIds.push(confirmed[0].audio_id);
      const uploaded = await api('/api/media/' + confirmed[0].audio_id, undefined, cookie);
      assert.equal(uploaded.status, 200);
      if (index) assert.equal(uploaded.bytes.toString('ascii', 0, 4), 'OggS');
      else assert.equal(uploaded.body, pdf);
      restoredMediaBytes.push(uploaded.bytes);
      const mediaHistory = await api('/api/leads/3', undefined, cookie);
      assert.equal(mediaHistory.status, 200, mediaHistory.body);
      const { audio_id: mediaId, id: messageId } = JSON.parse(mediaHistory.body).messages.find(row => row.attachment?.kind === 'document');
      const media = await api('/api/media/' + mediaId, undefined, cookie);
      assert.equal(media.status, 200);
      assert.equal(media.body, '%PDF-demo-Empresa ' + (index + 1));
      if (!index) {
        assert.equal((await api('/api/media/' + confirmed[0].audio_id, undefined, restricted.cookie)).status, 404);
        const edited = { ...payloads[index], upload: { ...payloads[index].upload, data: Buffer.from(pdf + '-alterado').toString('base64') } };
        assert.equal((await api('/api/leads/2', edited, cookie, key)).status, 409);
        assert.equal((await api('/api/media/' + mediaId, undefined, restricted.cookie)).status, 404);
        assert.equal((await api('/api/media/1', undefined, cookie)).status, 404);
        const { rows: [{ object_version: version }] } = await withWorkspaceTransaction(pool, workspace.id, tx => tx.query(
          'SELECT object_version FROM crm.message_attachments WHERE workspace_id=$1 AND message_id=$2', [workspace.id, messageId]));
        const object = join(configuration.directory, 'objects', workspace.id + '.' + version + '.enc');
        renameSync(object, object + '.hold');
        try {
          const unavailable = await api('/api/media/' + mediaId, undefined, cookie);
          assert.equal(unavailable.status, 500);
          assert.ok(!unavailable.body.includes('%PDF-demo-'));
        } finally { renameSync(object + '.hold', object); }
      }
    }
    const defaultOwner = await api('/api/auth/login', { email: ownerEmail, password });
    ownerCookie = defaultOwner.cookie;
    const scheduler = await api('/api/auth/login', { email: schedulerEmail, password });
    assert.equal(scheduler.status, 200);
    schedulerCookie = scheduler.cookie;
    const cancelledKey = { 'Idempotency-Key': randomUUID() };
    const toCancel = { body: 'Agendamento cancelado no destino', dueAt: new Date(Date.now() + 3600000).toISOString(),
      upload: { name: 'Documento cancelado.pdf', mode: 'document', mime: 'application/pdf', data: Buffer.from(cancelledAttachment).toString('base64') } };
    const planned = await api(schedulePath, toCancel, ownerCookie, cancelledKey);
    assert.equal(planned.status, 201, planned.body);
    const job = JSON.parse(planned.body);
    cancelledScheduleId = job.id;
    assert.equal(job.status, 'pending');
    const staleLease = randomUUID();
    await withWorkspaceTransaction(pool, 'default', tx => tx.query(`UPDATE crm.send_intents
      SET state='reserved',lease_id=$2,lease_expires_at=pg_catalog.statement_timestamp()+INTERVAL '30 seconds'
      WHERE workspace_id=$1 AND id=$3`, ['default', staleLease, job.id]));
    const cancel = (session, path = schedulePath) => api(path + '/' + job.id, undefined, session, {}, 'DELETE');
    assert.equal((await cancel(restricted.cookie)).status, 403);
    assert.equal((await cancel(ownerCookie, '/api/leads/3/scheduled')).status, 409);
    assert.equal((await cancel(ownerCookie)).status, 200);
    const discardedReservation = createSendIntentRepository({ pool, keyProvider: fixtureKeys(configuration.secret, configuration.directory) });
    assert.equal(await discardedReservation.startAttempt('default', { jobId: job.id, leaseId: staleLease },
      () => assert.fail('Uma reserva cancelada não deve revalidar um envio.')), null);
    assert.equal(JSON.parse((await api(schedulePath, toCancel, ownerCookie, cancelledKey)).body).status, 'cancelled');
    assert.equal((await api(schedulePath, { ...toCancel, dueAt: new Date(Date.now() + 7200000).toISOString() },
      ownerCookie, cancelledKey)).status, 409);
    scheduleInput = { body: scheduledBody, dueAt: new Date(Date.now() + 7500).toISOString() };
    scheduled = await api(schedulePath, scheduleInput, ownerCookie, scheduleKey);
    blocked = await api(schedulePath, { ...scheduleInput, body: blockedBody }, scheduler.cookie, { 'Idempotency-Key': randomUUID() });
    assert.equal(scheduled.status, 201, scheduled.body);
    assert.equal(blocked.status, 201, blocked.body);
    assert.equal(JSON.parse(scheduled.body).status, 'pending');
    assert.equal(JSON.parse(blocked.body).status, 'pending');
    const revoked = await patchScheduler(api, ownerCookie, { active: false });
    assert.equal(revoked.status, 200, revoked.body);
    assert.equal(JSON.parse(revoked.body).member.permissionRevision, 2);
    assert.equal((await api('/api/auth/me', undefined, schedulerCookie)).status, 401);
    assert.equal((await pool.query('SELECT 1 FROM crm.auth_membership_history')).rowCount, 0);
    await assert.rejects(withWorkspaceTransaction(pool, 'default', tx => tx.query('DELETE FROM crm.auth_membership_history')), { code: '42501' });
    const logout = await api('/api/auth/logout', {}, cookie);
    assert.equal(logout.status, 200, logout.body);
    assert.equal(await sessionRow(cookie), undefined);
    assert.equal((await api('/api/auth/me', undefined, cookie)).status, 401);
    // Contrato de /api/auth/connected: sessão encerrada continua 401; sem cookie válido em formato (ausente ou
    // malformado) a resposta é 200 vazia, sem cache e sem cookie, igual ao modo legado.
    assert.equal((await api('/api/auth/connected', undefined, cookie)).status, 401);
    for (const anonymous of [undefined, 'follow_leadz_session=abc', 'follow_leadz_session=' + 'a'.repeat(44), 'outro=valor']) {
      const response = await api('/api/auth/connected', undefined, anonymous);
      assert.equal(response.status, 200, response.body);
      assert.deepEqual(JSON.parse(response.body), { currentUserId: null, accounts: [] });
      assert.match(response.headers.get('cache-control'), /no-store/);
      assert.deepEqual(response.headers.getSetCookie(), []);
    }
    const terminated = await pool.query("SELECT pg_catalog.pg_terminate_backend(pid) AS stopped FROM pg_catalog.pg_stat_activity WHERE application_name='follow-leadz-demo-writer' AND datname=pg_catalog.current_database()");
    assert.deepEqual(terminated.rows, [{ stopped: true }]);
    await until(() => api('/api/auth/status').then(() => false, () => true));
  }, { demoWriter: true });
  assert.deepEqual(sourceDigests(), frozen);
  step('reversão com pendências e sessões revogadas');
  const failedWithPending = await runConfiguredRollback(dataDirectory);
  assert.equal(failedWithPending.code, 1);
  assert.ok(failedWithPending.stderr.includes('DEMO_ROLLBACK_PENDING'));
  assert.deepEqual(sourceDigests(), frozen);
  assert.equal(sourceIdentityDigest(), frozenIdentity);
  const revokedScheduler = await schedulerEnvelope();
  await replaceSchedulerEnvelope(originalScheduler);
  try {
    const divergentIdentity = await runConfiguredRollback(dataDirectory);
    assert.equal(divergentIdentity.code, 1);
    assert.ok(divergentIdentity.stderr.includes('DEMO_IDENTITY_MISMATCH'));
    assert.deepEqual(sourceDigests(), frozen);
    assert.equal(sourceIdentityDigest(), frozenIdentity);
  } finally { await replaceSchedulerEnvelope(revokedScheduler); }
  const intents = createSendIntentRepository({ pool, keyProvider: fixtureKeys(configuration.secret, configuration.directory),
    recordConfirmation: async () => assert.fail('A associação sem autorização foi executada.') });
  const unmarked = await intents.enqueue('default', { kind: 'manual-message', commandId: randomUUID(), availableAt: timestamp,
    actorId: 'owner', leadId: '2', channelId: 'demo', accountId: 'demo', body: 'O executor agendado deve ignorar esta intenção' },
  (tx, jobId) => intents.linkScheduleInTransaction(tx, 'default', '3', jobId));
  await withWorkspaceTransaction(pool, 'default', tx => tx.query('DELETE FROM crm.messages WHERE id=$1', ['12000']));
  await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
    assert.equal((await api('/api/auth/me', undefined, ownerCookie)).status, 200);
    assert.ok(await sessionRow(schedulerCookie));
    assert.equal((await api('/api/auth/me', undefined, schedulerCookie)).status, 401);
    const replay = await api('/api/leads/2', payloads[0], ownerCookie, key);
    assert.equal(replay.status, 201);
    assert.equal(JSON.parse(replay.body).externalId, receipts[0]);
    const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, ownerCookie);
    const replayVoice = await api('/api/leads/2', payloads[1], switched.cookie, key);
    assert.equal(replayVoice.status, 201, replayVoice.body);
    assert.equal(JSON.parse(replayVoice.body).externalId, receipts[1]);
    const newVoice = await api('/api/leads/2', payloads[1], switched.cookie, { 'Idempotency-Key': randomUUID() });
    assert.equal(newVoice.status, 422, newVoice.body);
    const defaultOwner = await api('/api/auth/login', { email: ownerEmail, password });
    const scheduledId = JSON.parse(scheduled.body).id, blockedId = JSON.parse(blocked.body).id;
    await until(async () => {
      const result = await api('/api/leads/2', undefined, defaultOwner.cookie);
      assert.equal(result.status, 200, result.body);
      const { schedules } = JSON.parse(result.body);
      return schedules.find(row => row.id === scheduledId)?.status === 'sent' && schedules.find(row => row.id === blockedId)?.status === 'blocked'
        && schedules.find(row => row.id === legacyIds[0])?.status === 'sent';
    }, 18000);
    const scheduledReplay = await api(schedulePath, scheduleInput, defaultOwner.cookie, scheduleKey);
    assert.equal(scheduledReplay.status, 201, scheduledReplay.body);
    assert.equal(JSON.parse(scheduledReplay.body).status, 'sent');
    assert.equal(JSON.parse(scheduledReplay.body).id, scheduledId);
    assert.equal((await api(schedulePath + '/' + scheduledId, undefined, defaultOwner.cookie, {}, 'DELETE')).status, 409);
    const opened = JSON.parse((await api('/api/leads/2', undefined, defaultOwner.cookie)).body);
    assert.equal(opened.messages.filter(row => row.body === scheduledBody).length, 1);
    assert.equal(opened.messages.filter(row => row.body === blockedBody).length, 0);
    const legacySent = opened.messages.filter(row => row.body === legacyBody);
    assert.equal(legacySent.length, 1);
    assert.equal((await api('/api/media/' + legacySent[0].audio_id, undefined, defaultOwner.cookie)).body, legacyAttachment);
    assert.equal(opened.schedules.find(row => row.id === blockedId)?.blocked_reason, 'membership_inactive');
    const { rows } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(
      'SELECT state,blocked_reason FROM crm.send_intents WHERE workspace_id=$1 AND id=$2', ['default', unmarked.jobId]));
    assert.deepEqual(rows, [{ state: 'blocked', blocked_reason: 'schedule_unverified' }]);
    const unaffected = await api('/api/leads/3', undefined, defaultOwner.cookie);
    assert.equal(unaffected.status, 200, unaffected.body);
    assert.ok(!JSON.parse(unaffected.body).schedules.some(row => row.id === unmarked.jobId));
    assert.equal((await api('/api/leads/3/scheduled/' + unmarked.jobId, undefined, defaultOwner.cookie, {}, 'DELETE')).status, 409);
    const enabled = await patchScheduler(api, defaultOwner.cookie, { active: true, jobRole: 'comercial', permissions: ['leads.view'] });
    assert.equal(enabled.status, 200, enabled.body);
    assert.equal(JSON.parse(enabled.body).member.permissionRevision, 3);
    assert.equal((await api('/api/auth/me', undefined, schedulerCookie)).status, 401);
    const freshScheduler = await api('/api/auth/login', { email: schedulerEmail, password });
    assert.equal(freshScheduler.status, 200, freshScheduler.body);
    assert.equal((await api('/api/auth/me', undefined, freshScheduler.cookie)).status, 200);
    const edits = await Promise.all([
      patchScheduler(api, defaultOwner.cookie, { active: false }),
      patchScheduler(api, defaultOwner.cookie, { name: 'Atendente revisado' })
    ]);
    assert.deepEqual(edits.map(edit => edit.status), [200, 200]);
    assert.deepEqual(edits.map(edit => JSON.parse(edit.body).member.permissionRevision).sort(), [4, 5]);
    assert.equal((await api('/api/auth/me', undefined, freshScheduler.cookie)).status, 401);
    const { rows: events } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(
      'SELECT revision, ciphertext FROM crm.auth_membership_history WHERE user_id=$1 ORDER BY revision', [schedulerId]));
    assert.deepEqual(events.map(row => row.revision), ['2', '3', '4', '5']);
    assert.ok(events.every(row => !row.ciphertext.includes(Buffer.from('Atendente revisado'))));
    assert.equal(existsSync(legacyAuthFile), false);
  }, { demoWriter: true, ffmpegPath: join(dataDirectory, 'ffmpeg-unavailable') }));
  const latestScheduler = await schedulerEnvelope();
  await replaceSchedulerEnvelope(originalScheduler);
  try {
    await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
      assert.equal((await api('/api/auth/me', undefined, schedulerCookie)).status, 500);
      assert.equal((await api('/api/auth/login', { email: schedulerEmail, password })).status, 500);
    }, { demoWriter: true }));
  } finally { await replaceSchedulerEnvelope(latestScheduler); }
  renameSync(defaultInbox, defaultInbox + '.hold');
  try {
    await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
      const readiness=await api('/health/postgres');
      assert.equal(readiness.status,204);
      assert.equal(readiness.body,'');
      assert.equal((await api('/health/postgres',undefined,undefined,{Host:'app.example.test'})).status,404);
      assert.equal((await api('/health/postgres',undefined,undefined,{'X-Forwarded-Proto':'https'})).status,404);
      const owner = await api('/api/auth/login', { email: ownerEmail, password });
      const reader = await api('/api/auth/login', { email: readerEmail, password });
      assert.equal((await api('/api/leads/2', undefined, reader.cookie)).status, 404);
      const command = { 'Idempotency-Key': randomUUID() };
      const written = await api('/api/leads/2', { body: postgresOnlyBody }, owner.cookie, command);
      assert.equal(written.status, 201, written.body);
      const repeated = await api('/api/leads/2', { body: postgresOnlyBody }, owner.cookie, command);
      assert.equal(repeated.body, written.body);
      const response = await api('/api/leads/2', undefined, owner.cookie);
      assert.equal(response.status, 200, response.body);
      const { lead, messages } = JSON.parse(response.body);
      assert.equal(lead.name, contactName);
      assert.equal(lead.draft, protectedDraft);
      assert.deepEqual(lead.labels, [protectedLabel, alternateLabel]);
      const historical = JSON.parse(response.body).schedules.find(row => row.id === pastScheduleId);
      assert.equal(historical?.body, pastSchedule);
      assert.equal(historical.status, 'sent');
      assert.equal(historical.historical, true);
      assert.deepEqual(lead.pipelineStages, [['pgsql-test-stage', pipelineName]]);
      assert.equal(messages.filter(row => row.body === postgresOnlyBody).length, 1);
      const board = await api('/api/board', undefined, owner.cookie);
      assert.equal(board.status, 200, board.body);
      const view = JSON.parse(board.body);
      assert.deepEqual(view.leads.map(row => row.id).sort(), [1, 2, 3, 4]);
      assert.deepEqual(view.stages, [['pgsql-test-stage', pipelineName]]);
      assert.equal(view.defaultPipelineId, 'postgres-default');
      assert.equal(view.selectedPipelineId, 'postgres-default');
      assert.equal(view.pipelines[0].leadCount, 4);
      assert.equal(view.leads[0].name, contactName);
      assert.equal(view.leads[0].draft, protectedDraft);
      assert.deepEqual(view.leads[0].labels, [protectedLabel, alternateLabel]);
      const mediaLead = view.leads.find(row => row.id === 3);
      assert.equal(mediaLead.handoff, true);
      assert.equal(view.leads[0].stage, 'pgsql-test-stage');
      assert.equal(view.leads[0].value, 100);
      assert.equal(mediaLead.stage, null);
      assert.equal(view.leads[0].last_message, postgresOnlyBody);
      const leadsOnly = await api('/api/auth/login', { email: leadsOnlyEmail, password });
      assert.equal(leadsOnly.status, 200, leadsOnly.body);
      const leadsOnlyBoard = await api('/api/board', undefined, leadsOnly.cookie);
      assert.equal(leadsOnlyBoard.status, 200, leadsOnlyBoard.body);
      const leadsOnlyRows = JSON.parse(leadsOnlyBoard.body).leads;
      assert.deepEqual(leadsOnlyRows.map(row => row.id).sort(), [1, 2, 3, 4]);
      assert.ok(leadsOnlyRows.every(row => ['last_message', 'last_activity', 'draft'].every(field => !Object.hasOwn(row, field))));
      const leadsOnlyContact = await api('/api/leads/2', undefined, leadsOnly.cookie);
      assert.equal(leadsOnlyContact.status, 200, leadsOnlyContact.body);
      assert.equal(Object.hasOwn(JSON.parse(leadsOnlyContact.body).lead, 'draft'), false);
      const restrictedBoard = await api('/api/board', undefined, reader.cookie);
      assert.equal(restrictedBoard.status, 200, restrictedBoard.body);
      assert.deepEqual(JSON.parse(restrictedBoard.body).leads, []);
      assert.equal((await api('/api/board?pipelineId=inexistente', undefined, owner.cookie)).status, 404);
      assert.equal((await api('/api/media/' + restoredMediaIds[0], undefined, owner.cookie)).body, pdf);
      const imported = await api('/api/leads/3', undefined, owner.cookie);
      assert.equal(imported.status, 200, imported.body);
      const legacyMediaId = JSON.parse(imported.body).messages.find(row => row.attachment?.kind === 'document').audio_id;
      const historic = await api('/api/media/' + legacyMediaId, undefined, owner.cookie);
      assert.equal(historic.status, 200, historic.body);
      assert.equal(historic.body, '%PDF-demo-Empresa 1');
      assert.equal((await api('/api/media/' + legacyMediaId, undefined, reader.cookie)).status, 404);
      await exerciseArchivedChannelAccess(api, { pool, owner, reader, leadsOnly });
      const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, owner.cookie);
      assert.equal(switched.status, 200, switched.body);
      const otherBoard = await api('/api/board', undefined, switched.cookie);
      assert.equal(otherBoard.status, 200, otherBoard.body);
      assert.deepEqual(JSON.parse(otherBoard.body).leads.map(row => row.name).sort(),
        ['Empresa 2', 'Empresa 2', 'Empresa 2', 'WhatsApp arquivado Empresa 2']);
      assert.ok(!otherBoard.body.includes(contactName));
      assert.equal(existsSync(defaultInbox), false);
      assert.equal(existsSync(legacyAuthFile), false);
    }, { demoWriter: true }));
  } finally { renameSync(defaultInbox + '.hold', defaultInbox); }
  step('reversão por empresa e arquivos ausentes');
  for (const [index, workspace] of workspaces.entries()) {
    const page = await repository.page(workspace.id, 2);
    const rows = page.messages.filter(message => message.externalId === receipts[index] && message.direction === 'out');
    assert.equal(rows.length, 1);
    restoredIds.push(Number(rows[0].id));
  }
  assert.ok([12001, 12002].includes(restoredIds[0]), 'O agendamento legado pode concluir antes do envio manual.');
  const peer = workspaces[1].id;
  const tornPool = { async connect() {
    const client = await pool.connect();
    return { release: discard => client.release(discard), async query(sql, args) {
      const result = await client.query(sql, args);
      if (sql.includes('LEFT JOIN crm.manual_scheduled_sends')) {
        for (const row of result.rows) if (row.legacy_schedule_id) {
          row.legacy_schedule_id = null;
          row.contact_id = null;
        }
      }
      return result;
    } };
  } };
  const torn = createSendIntentRepository({ pool: tornPool, keyProvider: fixtureKeys(configuration.secret, configuration.directory) });
  await assert.rejects(torn.schedulesForRollback(peer), { code: 'DEMO_ROLLBACK_MISMATCH' });
  const setState = (state, reason) => withWorkspaceTransaction(pool, peer, tx => tx.query(
    'UPDATE crm.send_intents SET state=$3,uncertain_reason=$4 WHERE workspace_id=$1 AND command_id=$2',
    [peer, key['Idempotency-Key'], state, reason]));
  assert.equal((await setState('uncertain', 'transport_unconfirmed')).rowCount, 1);
  try {
    const blocked = await runConfiguredRollback(dataDirectory);
    assert.equal(blocked.code, 1);
    assert.ok(blocked.stderr.includes('DEMO_ROLLBACK_PENDING'));
    assert.deepEqual(sourceDigests(), frozen);
  } finally {
    await setState('confirmed', null);
  }
  const { rows: [{ object_version: peerVersion }] } = await withWorkspaceTransaction(pool, peer, tx => tx.query(
    'SELECT object_version FROM crm.message_attachments WHERE workspace_id=$1 AND message_id=$2', [peer, restoredIds[1]]));
  const peerObject = join(configuration.directory, 'objects', peer + '.' + peerVersion + '.enc');
  renameSync(peerObject, peerObject + '.hold');
  try {
    const blocked = await runConfiguredRollback(dataDirectory);
    assert.equal(blocked.code, 1);
    assert.ok(blocked.stderr.includes('ATTACHMENT_OBJECT_MISSING'));
    assert.deepEqual(sourceDigests(), frozen);
  } finally { renameSync(peerObject + '.hold', peerObject); }
  const cancelledObject = join(configuration.directory, 'objects', 'outgoing', 'default.' + cancelledScheduleId + '.enc');
  renameSync(cancelledObject, cancelledObject + '.hold');
  try {
    const blocked = await runConfiguredRollback(dataDirectory);
    assert.equal(blocked.code, 1);
    assert.ok(blocked.stderr.includes('ATTACHMENT_OBJECT_MISSING'));
    assert.deepEqual(sourceDigests(), frozen);
  } finally { renameSync(cancelledObject + '.hold', cancelledObject); }
  const peerFile = join(workspaces[1].directory, 'inbox.sqlite');
  const conflictingId = restoredIds[1];
  const editPeer = operation => {
    const database = new DatabaseSync(peerFile);
    try { operation(database); }
    finally { database.close(); }
  };
  editPeer(database => database.prepare("INSERT INTO messages (id,lead_id,external_id,direction,body) VALUES (?,1,'fixture-conflict','in','Outro registro')").run(conflictingId));
  try {
    const withConflict = sourceDigests();
    const blocked = await runConfiguredRollback(dataDirectory);
    assert.equal(blocked.code, 1);
    assert.ok(blocked.stderr.includes('DEMO_ROLLBACK_MISMATCH'));
    assert.deepEqual(sourceDigests(), withConflict);
  } finally {
    editPeer(database => database.prepare("DELETE FROM messages WHERE id=? AND external_id='fixture-conflict'").run(conflictingId));
  }
  editPeer(database => database.prepare('UPDATE scheduled_messages SET body=? WHERE id=?').run('Agendamento alterado na cópia', legacyIds[1]));
  try {
    const withConflict = sourceDigests();
    const blocked = await runConfiguredRollback(dataDirectory);
    assert.equal(blocked.code, 1);
    assert.ok(blocked.stderr.includes('DEMO_ROLLBACK_MISMATCH'));
    assert.deepEqual(sourceDigests(), withConflict);
  } finally {
    editPeer(database => database.prepare('UPDATE scheduled_messages SET body=? WHERE id=?').run(legacyBody, legacyIds[1]));
  }
  editPeer(database => database.prepare("UPDATE leads SET channel='email' WHERE id=3").run());
  try {
    const withConflict = sourceDigests();
    const blocked = await runConfiguredRollback(dataDirectory);
    assert.equal(blocked.code, 1);
    assert.ok(blocked.stderr.includes('DEMO_ROLLBACK_MISMATCH'));
    assert.deepEqual(sourceDigests(), withConflict);
  } finally {
    editPeer(database => database.prepare("UPDATE leads SET channel='demo' WHERE id=3").run());
  }
  for (const restored of [5, 0]) {
    const report = await runConfiguredRollback(dataDirectory);
    assert.equal(report.code, 0, report.stderr);
    assert.deepEqual(JSON.parse(report.stdout), { workspaces: 2, restored, ...(restored && { restoredSchedules: 6, restoredMemberships: 1 }) });
    assert.ok(existsSync(marker));
  }
  let passwordOnlyCookie;
  step('servidores restaurados e confirmação de rascunho');
  await withServer(dataDirectory, null, async api => {
    assert.equal((await api('/api/auth/me', undefined, schedulerCookie)).status, 401);
    assert.equal(await sessionRow(schedulerCookie), undefined);
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    passwordOnlyCookie = owner.cookie;
    const result = await api('/api/leads/2', undefined, owner.cookie);
    const schedules = JSON.parse(result.body).schedules.filter(row => row.body === scheduledBody);
    assert.deepEqual(schedules.map(({ id }) => id), [JSON.parse(scheduled.body).id]);
  }, { demoWriter: true });
  const writerConfiguration = readFileSync(marker);
  rmSync(marker);
  await withServer(dataDirectory, null, async api => {
    assert.equal((await api('/api/auth/me', undefined, legacyOwnerCookie)).status, 401);
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    assert.equal((await api('/api/auth/login', { email: schedulerEmail, password })).status, 403);
    const team = await api('/api/team', undefined, owner.cookie);
    const scheduler = JSON.parse(team.body).members.find(member => member.id === schedulerId);
    assert.equal(scheduler.active, false);
    assert.equal(scheduler.permissionRevision, 5);
    assert.equal(scheduler.jobRole, 'comercial');
    assert.equal(scheduler.name, 'Atendente revisado');
    assert.deepEqual(scheduler.permissions, ['leads.view']);
    let cookie = owner.cookie;
    for (const [index, workspace] of workspaces.entries()) {
      if (index) cookie = (await api('/api/accounts/switch', { workspaceId: workspace.id }, cookie)).cookie;
      const opened = await api('/api/leads/2', undefined, cookie);
      assert.equal(opened.status, 200, opened.body);
      const history = JSON.parse(opened.body).messages;
      const linked = JSON.parse(opened.body).schedules.filter(row => row.id === legacyIds[index]);
      assert.equal(linked.length, 1);
      assert.equal(linked[0].status, index ? 'cancelled' : 'sent');
      const legacySent = history.filter(row => row.body === legacyBody);
      assert.equal(legacySent.length, index ? 0 : 1);
      if (!index) assert.equal((await api('/api/media/' + legacySent[0].audio_id, undefined, cookie)).body, legacyAttachment);
      assert.deepEqual(history.filter(row => row.body === draft[index]).map(({ id, audio_id }) => [id, audio_id]),
        [[restoredIds[index], restoredMediaIds[index]]]);
      const uploaded = await api('/api/media/' + restoredMediaIds[index], undefined, cookie);
      assert.equal(uploaded.status, 200);
      assert.deepEqual(uploaded.bytes, restoredMediaBytes[index]);
      if (!index) {
        assert.equal(history.filter(row => row.body === scheduledBody).length, 1);
        assert.equal(history.filter(row => row.body === postgresOnlyBody).length, 1);
        const schedules = JSON.parse(opened.body).schedules;
        assert.equal(schedules.find(row => row.id === JSON.parse(scheduled.body).id)?.status, 'sent');
        assert.equal(schedules.find(row => row.id === JSON.parse(blocked.body).id)?.status, 'blocked');
        const cancelled = schedules.find(row => row.id === cancelledScheduleId);
        assert.equal(cancelled?.status, 'cancelled');
        assert.equal((await api('/api/media/' + cancelled.audio_id, undefined, cookie)).body, cancelledAttachment);
      } else {
        const lead = JSON.parse((await api('/api/leads/3', undefined, cookie)).body);
        assert.equal(lead.schedules.find(row => row.id === peerNativeId)?.status, 'cancelled');
      }
    }
  });
  writeFileSync(marker, writerConfiguration, { mode: 0o600, flag: 'wx' });
  await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    assert.equal(owner.status, 200, owner.body);
    assert.equal((await api('/api/accounts', { name: 'Conta revertida por falha de catálogo' }, owner.cookie)).status, 500);
    const accountList = await api('/api/accounts', undefined, owner.cookie);
    assert.deepEqual(JSON.parse(accountList.body).workspaces.map(row => row.id), workspaces.map(row => row.id));
    assert.equal((await pool.query('SELECT 1 FROM crm.auth_workspace_catalog')).rowCount, workspaces.length);
  }, { demoWriter: true, workspaceSeedFixture: 'fail-write', showStartupError: true }));
  let provisioned;
  await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    const created = await api('/api/accounts', { name: 'Empresa criada no escritor' }, owner.cookie);
    assert.equal(created.status, 201, created.body);
    provisioned = JSON.parse(created.body).workspace;
  }, { demoWriter: true }));
  await assert.rejects(withServer(dataDirectory, null, disabled, {
    demoWriter: true, workspaceSeedFixture: 'missing-checkpoint'
  }), bootFailure);
  const blockedWorkspaceReturn = await runConfiguredRollback(dataDirectory);
  assert.equal(blockedWorkspaceReturn.code, 1);
  assert.ok(blockedWorkspaceReturn.stderr.includes('DEMO_WORKSPACE_RETURN_UNAVAILABLE'));
  const sourceBeforeStageEdit = sourceDigests();
  renameSync(defaultInbox, defaultInbox + '.hold');
  try {
    await withoutLegacyAuth(() => exercisePipelineStageHistory({ dataDirectory, pool, password,
      leadsOnlyEmail, workspaceId: workspaces[1].id, catalog, catalogPlanSha256, syntheticCatalog, routing }));
  } finally { renameSync(defaultInbox + '.hold', defaultInbox); }
  const blockedPipelineReturn = await runConfiguredRollback(dataDirectory);
  assert.equal(blockedPipelineReturn.code, 1);
  assert.ok(blockedPipelineReturn.stderr.includes('DEMO_STAGE_MOVE_RETURN_UNAVAILABLE'));
  assert.deepEqual(sourceDigests(), sourceBeforeStageEdit);
  await withoutLegacyAuth(() => exerciseDraftConfirmation({ dataDirectory, password, pool, draft: protectedDraft }));
  const collidingMessage = historicalMediaId - 2 ** 52;
  await repository.addMessage('default', 2, { id: collidingMessage - 1, direction: 'in',
    externalId: randomUUID(), body: 'Histórico sintético anterior à colisão', createdAt: new Date().toISOString() });
  renameSync(defaultInbox, defaultInbox + '.hold');
  try {
    const invalidDatabase = 'O escritor PostgreSQL não abre este arquivo.';
    writeFileSync(defaultInbox, invalidDatabase, { flag: 'wx', mode: 0o600 });
    await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
      const owner = await api('/api/auth/login', { email: ownerEmail, password });
      assert.equal(owner.status, 200, owner.body);
      const view = await api('/api/leads/2', undefined, owner.cookie);
      assert.equal(view.status, 200, view.body);
      assert.ok(JSON.parse(view.body).schedules.some(row => row.id === pastScheduleId && row.status === 'sent'));
      const editLabel = (action, value, cookie = owner.cookie) => api('/api/leads/2', { label: { action, value } }, cookie, {}, 'PATCH');
      const allowed = await Promise.all(['Cliente A', 'Cliente B'].map(name => editLabel('add', name)));
      assert.equal(allowed[0].status, 200, allowed[0].body);
      assert.equal(allowed[1].status, 200, allowed[1].body);
      const duplicate = await editLabel('add', 'CLIENTE A');
      assert.equal(duplicate.status, 200, duplicate.body);
      assert.deepEqual(JSON.parse(duplicate.body).labels, [protectedLabel, alternateLabel, 'Cliente A', 'Cliente B']);
      const removed = await editLabel('remove', protectedLabel.toUpperCase());
      assert.equal(removed.status, 200, removed.body);
      assert.deepEqual(JSON.parse(removed.body).labels, ['Cliente A', 'Cliente B']);
      assert.equal((await editLabel('remove', protectedLabel)).status, 200);
      const reader = await api('/api/auth/login', { email: leadsOnlyEmail, password });
      assert.equal((await editLabel('add', 'Alteração recusada', reader.cookie)).status, 403);
      const intents = createSendIntentRepository({ pool, keyProvider: fixtureKeys(configuration.secret, configuration.directory),
        recordConfirmation: () => assert.fail('A tentativa expirada não deve ser confirmada.') });
      await exercisePostgresInboxEvents(api, { owner, reader, password, peer: workspaces[1].id, editLabel, intents });
      const board = await api('/api/board', undefined, owner.cookie);
      assert.deepEqual(JSON.parse(board.body).leads.find(lead => lead.id === 2).labels, ['Cliente A', 'Cliente B']);
      await withWorkspaceTransaction(pool, 'default', async tx => {
        const { rows } = await tx.query('SELECT revision,ciphertext FROM crm.inbox_contact_label_history ORDER BY revision');
        assert.deepEqual(rows.map(row => row.revision), ['1', '2', '3', '4', '5']);
        assert.ok(rows.every(row => !row.ciphertext.includes('Cliente A')));
      });
      await withWorkspaceTransaction(pool, workspaces[1].id, async tx => {
        assert.equal((await tx.query('SELECT * FROM crm.inbox_contact_label_history')).rowCount, 0);
      });
      const profile = (input, cookie = owner.cookie) => api('/api/leads/2', { profile: input }, cookie, {}, 'PATCH');
      const emailBefore = 'anterior@contato.example.test', emailAfter = 'atual@contato.example.test';
      const updatedName = 'Contato renomeado no PostgreSQL';
      const indexed = value => lookup.findContactIdsByIdentifier('default', { kind: 'email', value, allowedContactIds: ['2'] });
      assert.deepEqual((await indexed(frozenEmail)).contactIds, ['2']);
      assert.equal((await profile({ email: 'invalido' })).status, 400);
      const reactivatedReader = await api('/api/auth/login', { email: leadsOnlyEmail, password });
      assert.equal((await profile({ name: 'Operação recusada' }, reactivatedReader.cookie)).status, 403);
      await exerciseContactAssignments(api, { pool, owner, reader: reactivatedReader, password, peer: workspaces[1].id });
      assert.equal((await profile({ email: emailBefore })).status, 200);
      assert.deepEqual((await indexed(frozenEmail)).contactIds, []);
      assert.deepEqual((await indexed(emailBefore)).contactIds, ['2']);
      const refreshed = await profile({ name: updatedName, email: emailAfter.toUpperCase() });
      assert.equal(refreshed.status, 200, refreshed.body);
      assert.equal(JSON.parse(refreshed.body).name, updatedName);
      assert.equal(JSON.parse(refreshed.body).email, emailAfter);
      assert.deepEqual((await indexed(emailAfter)).contactIds, ['2']);
      assert.deepEqual((await indexed(emailBefore)).contactIds, []);
      assert.equal((await profile({ name: updatedName, email: emailAfter })).status, 200);
      assert.equal((await profile({ email: null })).status, 200);
      assert.deepEqual((await indexed(emailAfter)).contactIds, []);
      const reread = JSON.parse((await api('/api/leads/2', undefined, owner.cookie)).body).lead;
      assert.equal(reread.name, updatedName);
      assert.equal(reread.email, null);
      const replayedContact = await lookup.applyContactImportBatch('default', {
        batch: frozenContactBatch, contacts: [{ id: contactId, ...frozenContact }]
      });
      assert.equal(replayedContact.replayed, true);
      await withWorkspaceTransaction(pool, 'default', async tx => {
        const { rows } = await tx.query('SELECT ciphertext FROM crm.inbox_contact_profile_history');
        assert.equal(rows.length, 3);
        assert.ok(rows.every(row => !row.ciphertext.includes(updatedName) && !row.ciphertext.includes(emailAfter)));
      });
      const commandId = randomUUID();
      const input = { ...payloads[0], body: 'Envio sintético com ID de mídia ocupado' };
      for (const attempt of [1, 2]) {
        const response = await api('/api/leads/2', input, owner.cookie, { 'Idempotency-Key': commandId });
        assert.equal(response.status, 502, response.body);
      }
      await withWorkspaceTransaction(pool, 'default', async tx => {
        const { rows } = await tx.query(`SELECT intent.state,count(attempt.id)::integer AS attempts
          FROM crm.send_intents intent LEFT JOIN crm.send_attempts attempt
          ON attempt.workspace_id=intent.workspace_id AND attempt.intent_id=intent.id
          WHERE intent.command_id=$1 GROUP BY intent.state`, [commandId]);
        assert.deepEqual(rows, [{ state: 'uncertain', attempts: 1 }]);
        assert.equal((await tx.query('SELECT 1 FROM crm.messages WHERE id=$1', [collidingMessage])).rowCount, 0);
        assert.equal((await tx.query('SELECT 1 FROM crm.inbox_media_refs WHERE media_id=$1', [historicalMediaId])).rowCount, 0);
      });
    }, { demoWriter: true }));
    assert.equal(readFileSync(defaultInbox, 'utf8'), invalidDatabase);
  } finally {
    rmSync(defaultInbox, { force: true });
    renameSync(defaultInbox + '.hold', defaultInbox);
  }
  await withWorkspaceTransaction(pool, 'default', async tx => {
    await assert.rejects(repository.readContactInTransaction(tx, 'default', 4, { maximumBytes: 1 }), { status: 422 });
    await assert.rejects(repository.boundedHistoryPageInTransaction(tx, 'default', 4, undefined, 1), { status: 422 });
  });
  await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
    const login = email => api('/api/auth/login', { email, password });
    const [owner, reader, leadsOnly] = await Promise.all([ownerEmail, readerEmail, leadsOnlyEmail].map(login));
    await exercisePostgresContactExport(api, { owner, reader, leadsOnly, password });
  }, { demoWriter: true }));
  step('inbox nativo, captura, exportação e e-mail');
  const inboundProof = await withoutLegacyAuth(() => exerciseNativeDemoInbox({ dataDirectory, pool, password, peer: provisioned.id }));
  const captureProof = await withoutLegacyAuth(() => exercisePostgresContactCapture({ dataDirectory, pool, password, peer: provisioned.id }));
  await withoutLegacyAuth(() => exerciseLargeContactExport({ dataDirectory, pool, password, repository, keyProvider, workspaceId: provisioned.id }));
  const emailArchive = await prepareHttpEmailArchive({ dataDirectory, pool, keyProvider, password });
  const emailSource = join(emailArchive.sourceDirectory, 'email.sqlite');
  const tasksSource = join(emailArchive.sourceDirectory, 'operations.sqlite');
  const workflowSource = join(emailArchive.sourceDirectory, 'workflows.sqlite');
  const savedReplySource = join(emailArchive.sourceDirectory, 'inbox.sqlite');
  const channelSource = join(emailArchive.sourceDirectory, 'channels.sqlite');
  renameSync(emailSource, emailSource + '.hold');
  try {
    renameSync(tasksSource, tasksSource + '.hold');
    renameSync(workflowSource, workflowSource + '.hold');
    renameSync(savedReplySource, savedReplySource + '.hold');
    renameSync(channelSource, channelSource+'.hold');
    await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
      const owner = await api('/api/auth/login', { email: ownerEmail, password });
      await verifyHttpEmailArchive(api, owner.cookie, emailArchive);
      await verifyOfflineWhatsAppChannels(api,owner.cookie,emailArchive.whatsapp);
      emailArchive.linkedContactId = await exerciseArchivedEmailLink(api, owner.cookie, password, emailArchive, captureProof.id, inboundProof.id);
      await verifyHttpTaskArchive(api, owner.cookie, emailArchive.task);
      await verifyHttpCalendarArchive(api, owner.cookie, emailArchive.calendar);
      await verifyHttpCompanyArchive(api, owner.cookie, emailArchive.company);
      await verifyHttpWorkflowArchive(api, owner.cookie, emailArchive);
      await verifyHttpSavedReplies(api, owner.cookie, emailArchive.savedReplies);
      const wrongCompany = await api('/api/quick-replies/'+emailArchive.savedReplies.file.id+'/attachment',undefined,owner.cookie,
        {'X-Workspace-Id':provisioned.id,'X-User-Id':'owner'});
      assert.equal(wrongCompany.status,409,wrongCompany.body);
      const denied = await api('/api/auth/login', { email: readerEmail, password });
      const leadOnly = await api('/api/auth/login', { email: leadsOnlyEmail, password });
      assert.equal((await api('/api/channels',undefined,leadOnly.cookie)).status,403);
      assert.equal((await api('/api/channels',{name:'Canal sem permissão'},leadOnly.cookie,
        {'Idempotency-Key':randomUUID()})).status,403);
      const peerSession=await api('/api/auth/login',{email:ownerEmail,password});
      const inPeer=await api('/api/accounts/switch',{workspaceId:provisioned.id},peerSession.cookie);
      assert.equal(inPeer.status,200,inPeer.body);
      const emptyChannels=await api('/api/channels',undefined,inPeer.cookie);
      assert.equal(emptyChannels.status,200,emptyChannels.body);
      assert.deepEqual(JSON.parse(emptyChannels.body).channels,[]);
      assert.equal((await api('/api/quick-replies',undefined,leadOnly.cookie)).status,403);
      assert.equal((await api('/api/quick-replies/'+emailArchive.savedReplies.file.id+'/attachment',undefined,leadOnly.cookie)).status,403);
      assert.equal((await api('/api/tasks', undefined, denied.cookie)).status, 403);
      assert.equal((await api('/api/workflows', undefined, denied.cookie)).status, 403);
      assert.equal((await api('/api/workflows?drafts=1', undefined, denied.cookie)).status, 403);
      assert.equal((await api('/api/workflows/'+emailArchive.workflowWithRun.id+'/logs?ordinal=1',
        undefined, denied.cookie)).status, 403);
      assert.equal((await api('/api/workflows/'+emailArchive.workflow.id+'/test', {}, denied.cookie)).status, 403);
      const privateEvent = await api('/api/calendar-events/' + emailArchive.calendar.event.id, undefined, denied.cookie);
      assert.ok([403, 404].includes(privateEvent.status), privateEvent.body);
      assert.equal((await api('/api/company-profile', undefined, denied.cookie)).status, 403);
      assert.equal((await api('/api/company-files/'+emailArchive.company.file.id+'/download', undefined, denied.cookie)).status,403);
    }, { demoWriter: true }));
  } finally {
    renameSync(emailSource + '.hold', emailSource);
    if (existsSync(tasksSource + '.hold')) renameSync(tasksSource + '.hold', tasksSource);
    if (existsSync(workflowSource + '.hold')) renameSync(workflowSource + '.hold', workflowSource);
    if (existsSync(savedReplySource + '.hold')) renameSync(savedReplySource + '.hold', savedReplySource);
    if (existsSync(channelSource+'.hold')) renameSync(channelSource+'.hold',channelSource);
  }
  await withWorkspaceTransaction(pool, 'default', async tx => {
    assert.equal((await tx.query('SELECT 1 FROM crm.email_messages WHERE operational_lead_link IS NOT NULL')).rowCount, 0);
    await tx.query("SELECT pg_catalog.set_config('crm.email_operational_links', '1', true)");
    assert.equal((await tx.query(`SELECT 1 FROM crm.email_messages m JOIN crm.email_archived_lead_links link
      ON link.workspace_id=m.workspace_id AND link.message_batch_id=m.batch_id AND link.link_id=m.operational_lead_link
      WHERE link.contact_id=$1`, [captureProof.id])).rowCount, 1);
  });
  await verifyEmailExportBoundaries(pool,keyProvider,emailArchive,captureProof.id);
  emailArchive.createdContact = await withoutLegacyAuth(()=>withServer(dataDirectory,null,api=>
    exerciseArchivedEmailCreation(api,password,emailArchive),{demoWriter:true}));
  await withWorkspaceTransaction(pool,'default',async tx=>{
    const {rows:[indexed]}=await tx.query(`SELECT profile_revision, effective_digest, origin_digest
      FROM crm.inbox_canonical_contact_emails WHERE contact_id=$1`,[emailArchive.createdContact.leadId]);
    assert.ok(Number(indexed.profile_revision)>0 && indexed.effective_digest.length===32 && indexed.origin_digest.length===32);
    assert.notDeepEqual(indexed.effective_digest,indexed.origin_digest);
    assert.equal((await tx.query(`UPDATE crm.inbox_canonical_contact_emails SET effective_digest=NULL WHERE contact_id=$1`,
      [emailArchive.createdContact.leadId])).rowCount,0);
  });
  const blockedInboundReturn = await runConfiguredRollback(dataDirectory);
  assert.equal(blockedInboundReturn.code, 1);
  assert.ok(blockedInboundReturn.stderr.includes('DEMO_INBOUND_RETURN_UNAVAILABLE'));
  const companyWrite=await withoutLegacyAuth(()=>withServer(dataDirectory,null,api=>
    exerciseNativeCompanyProfile(api,pool,keyProvider,password,emailArchive.company,provisioned.id),{demoWriter:true}));
  const blockedCompanyReturn=await runConfiguredRollback(dataDirectory);
  assert.equal(blockedCompanyReturn.code,1);
  assert.match(blockedCompanyReturn.stderr,/DEMO_COMPANY_RETURN_UNAVAILABLE/);
  const materialWrites=await withoutLegacyAuth(()=>withServer(dataDirectory,null,api=>
    exerciseNativeCompanyMaterials(api,password,emailArchive.company,companyWrite,provisioned.id),{demoWriter:true}));
  step('agenda, tarefas, respostas salvas e fluxos');
  const calendarWrites = await withoutLegacyAuth(() => withServer(dataDirectory, null, async api =>
    exerciseNativeCalendarWrites(api, pool, password, emailArchive.calendar, provisioned.id), { demoWriter: true }));
  const blockedCalendarReturn = await runConfiguredRollback(dataDirectory);
  assert.equal(blockedCalendarReturn.code, 1);
  assert.match(blockedCalendarReturn.stderr, /DEMO_CALENDAR_RETURN_UNAVAILABLE/);
  const eventWrites = await withoutLegacyAuth(() => withServer(dataDirectory, null, async api =>
    exerciseNativeEventWrites(api, pool, password, provisioned.id), { demoWriter: true }));
  const icsWrites = await withoutLegacyAuth(() => withServer(dataDirectory, null, api =>
    exerciseNativeIcsImports(api,pool,password,provisioned.id), { demoWriter:true }));
  const taskWrites = await withoutLegacyAuth(() => withServer(dataDirectory, null, async api =>
    exerciseNativeTaskWrites(api, pool, password, emailArchive.task), { demoWriter: true }));
  const blockedTaskReturn = await runConfiguredRollback(dataDirectory);
  assert.equal(blockedTaskReturn.code, 1);
  assert.match(blockedTaskReturn.stderr, /DEMO_TASK_RETURN_UNAVAILABLE/);
  const savedReplyWrites = await withoutLegacyAuth(() => withServer(dataDirectory,null,async api => {
    const owner = await api('/api/auth/login',{email:ownerEmail,password});
    const reader = await api('/api/auth/login',{email:readerEmail,password});
    assert.equal((await api('/api/quick-replies',{title:'Acesso negado',body:'Texto'},reader.cookie,
      {'Idempotency-Key':randomUUID()})).status,403);
    return exerciseNativeSavedReplies(api,owner.cookie,emailArchive.savedReplies);
  },{demoWriter:true,ffmpegPath:join(dataDirectory,'ffmpeg-unavailable')}));
  await withoutLegacyAuth(() => withServer(dataDirectory,null,async api => {
    const owner=await api('/api/auth/login',{email:ownerEmail,password});
    const {commandId,input,created}=savedReplyWrites.audio;
    const retry=await api('/api/quick-replies',input,owner.cookie,{'Idempotency-Key':commandId});
    assert.equal(retry.status,201,retry.body);
    assert.deepEqual(JSON.parse(retry.body),created);
    const changed=await api('/api/quick-replies',{...input,audio:'QUJDRA=='},owner.cookie,{'Idempotency-Key':commandId});
    assert.equal(changed.status,409,changed.body);
    const removed=await api('/api/quick-replies/'+created.id,undefined,owner.cookie,{'Idempotency-Key':randomUUID()},'DELETE');
    assert.equal(removed.status,200,removed.body);
    savedReplyWrites.removed.push(created.id);
    await verifyNativeSavedReplies(api,owner.cookie,savedReplyWrites);
  },{demoWriter:true,ffmpegPath:'/bin/false'}));
  const blockedLibraryReturn=await runConfiguredRollback(dataDirectory);
  assert.equal(blockedLibraryReturn.code,1);
  assert.match(blockedLibraryReturn.stderr,/DEMO_SAVED_REPLY_RETURN_UNAVAILABLE/);
  let workflowDraftWrites;
  renameSync(workflowSource, workflowSource + '.hold');
  try {
    workflowDraftWrites = await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
      const owner = await api('/api/auth/login', { email: ownerEmail, password });
      const changes = await exerciseWorkflowDrafts(api, owner.cookie);
      await verifySavedReplySimulation(api, owner.cookie, changes.saved.id, emailArchive.savedReplies.text);
      await verifySavedReplySimulation(api, owner.cookie, changes.saved.id, savedReplyWrites.text);
      const localRun = await exerciseLocalWorkflowRun(api, owner.cookie, password, inboundProof.id, captureProof.id, changes.saved);
      const stageRun=await exerciseLocalStageRun(api,owner.cookie,password,pool);
      const conditionalRun=await exerciseConditionalWorkflow(api,owner.cookie,password);
      const messageRun=await exerciseLocalWorkflowMessage(api,owner.cookie,password);
      const libraryRun=await exerciseSavedWorkflowText(api,owner.cookie,savedReplyWrites,emailArchive.savedReplies.text);
      const waits=await prepareLocalWorkflowWaits(api,owner.cookie,password,stageRun);
      return { ...changes, localRun,stageRun,conditionalRun,messageRun,libraryRun,waits };
    }, { demoWriter: true }));
  } finally { renameSync(workflowSource + '.hold', workflowSource); }
  await withoutLegacyAuth(()=>verifyWorkflowWaitRestart({dataDirectory,pool,password,fixture:workflowDraftWrites.waits}));
  const archiveBeforeReturn = readFileSync(workflowSource);
  const blockedDraftReturn = await runConfiguredRollback(dataDirectory, '--revert-demo-postgres');
  assert.equal(blockedDraftReturn.code, 1);
  assert.match(blockedDraftReturn.stderr, /DEMO_WORKFLOW_DRAFT_RETURN_UNAVAILABLE/);
  assert.deepEqual(readFileSync(workflowSource), archiveBeforeReturn);
  const routingPeer = workspaces[1].id;
  const peerPipelineIds = new Set(['default', 'postgres-followup']);
  step('roteamento, primeiras vendas e campanhas');
  await catalog.applyCatalogImport(routingPeer, legacyPipelinePlanSha256(frozen[1]), {
    pipelines: syntheticCatalog.pipelines.filter(pipeline => peerPipelineIds.has(pipeline.id))
      .map(pipeline => ({ ...pipeline, isDefault: pipeline.active })),
    stages: syntheticCatalog.stages.filter(stage => peerPipelineIds.has(stage.pipelineId))
  });
  const routingDraft = await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    assert.equal(owner.status, 200, owner.body);
    const draft = await exerciseRoutingDraft(api, owner.cookie, password, routing, provisioned.id);
    const activation = await exerciseRoutingActivation(api, owner.cookie, password, draft, routingPeer, emailArchive.creation,
      savedReplyWrites.text.id);
    return { ...draft, activation };
  }, { demoWriter: true }));
  const blockedRoutingReturn = await runConfiguredRollback(dataDirectory, '--revert-demo-postgres');
  assert.equal(blockedRoutingReturn.code, 1);
  assert.match(blockedRoutingReturn.stderr, /DEMO_PIPELINE_ROUTING_RETURN_UNAVAILABLE/);
  const firstSaleLead = await withoutLegacyAuth(() => withServer(dataDirectory, null, api =>
    exerciseNativeFirstSales(api, pool, password, keyProvider, routingPeer), { demoWriter:true }));
  const campaignProof = await withoutLegacyAuth(() => withServer(dataDirectory, null, api =>
    exerciseNativeCampaigns(api, pool, password, routingPeer), { demoWriter:true }));
  const campaignDispatchProof = await withoutLegacyAuth(() => withServer(dataDirectory, null, api =>
    exerciseCampaignDispatch(api, pool, password, routingPeer, dataDirectory), { demoWriter: true, campaignFailure: true }));
  const publicationProof = await withoutLegacyAuth(() => withServer(dataDirectory, null, async api => {
    assert.equal((await api('/health/postgres')).status, 204);
    const written = [];
    for (const { id: workspaceId } of workspaces) {
      const login = await api('/api/auth/login', { email: ownerEmail, password, workspaceId });
      assert.equal(login.status, 200, login.body);
      const address = 'retorno-publicacao-' + workspaceId.slice(-12);
      const source = await api('/api/demo/inbound', { name: 'Contato de retorno ' + (written.length + 1), address, body: 'Recebida após o corte.' }, login.cookie);
      assert.equal(source.status, 201, source.body);
      const { id } = JSON.parse(source.body);
      const body = 'Retorno pós-corte da empresa ' + workspaceId;
      const sent = await api('/api/leads/' + id, { body }, login.cookie, { 'Idempotency-Key': randomUUID() });
      assert.equal(sent.status, 201, sent.body);
      const conversation = await api('/api/leads/' + id, undefined, login.cookie);
      assert.equal(conversation.status, 200);
      const { messages } = JSON.parse(conversation.body);
      assert.ok(messages.some(message => message.body === body));
      written.push({ workspaceId, id, body, address });
    }
    return written;
  }, { demoWriter: true }));
  const blockedCampaignReturn = await runConfiguredRollback(dataDirectory);
  assert.equal(blockedCampaignReturn.code, 1);
  assert.match(blockedCampaignReturn.stderr, /DEMO_CAMPAIGN_RETURN_UNAVAILABLE/);
  const origin = 'https://crm.example.test';
  step('WebAuthn e reversão final');
  const activeFactor = await withoutLegacyAuth(() =>
    exercisePostgresWebAuthn({ dataDirectory, pool, password, origin, passwordOnlyCookie, peer: workspaces[1].id }));
  await assert.rejects(withServer(dataDirectory, null, disabled, { demoWriter: true }), bootFailure);
  await assert.rejects(withServer(dataDirectory, null, disabled, { demoWriter: true, mfaOrigin: 'https://other.example.test' }), bootFailure);
  const blockedReturn = await runConfiguredRollback(dataDirectory, '--revert-demo-postgres', origin);
  assert.equal(blockedReturn.code, 1);
  assert.ok(blockedReturn.stderr.includes('DEMO_WEBAUTHN_RETURN_UNAVAILABLE'));
  step('restauro integral do escritor');
  if (process.env.CRM_TEST_RUNTIME_RESTORE === '1') {
    const intents = createSendIntentRepository({ pool, keyProvider, recordConfirmation() {
      throw new Error('A origem do ensaio está parada.');
    } });
    const heldBody = 'Agendamento vencido pausado no retorno PostgreSQL.';
    const heldContact = String(publicationProof[0].id);
    const { jobId: heldJobId } = await intents.enqueue('default', { kind: 'manual-message', commandId: randomUUID(),
      actorId: 'owner', leadId: heldContact, availableAt: '1970-01-01T00:00:00.000Z', accountId: 'demo', channelId: 'demo',
      body: heldBody, scheduled: true }, (tx, id) => intents.linkScheduleInTransaction(tx, 'default', heldContact, id));
    const { path: waitPath, id: workflowId, input: { version } } = workflowDraftWrites.waits.entries.accepted;
    const heldWait = { commandId: randomUUID(), id: workflowId, revision: String(version), leadId: heldContact, actorId: 'owner' };
    await withWorkspaceTransaction(pool, 'default', async tx => {
      const { rows: [lock] } = await tx.query(
        "SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0)) AS acquired");
      assert.equal(lock.acquired, true);
      await createOperationWorkflowLocalWaits(keyProvider).enqueue(tx, 'default',
        heldWait, { tags: true, stage: false, seconds: 6 }, Date.now() - 10_000);
    });
    const waitStatusPath = waitPath + '?' + new URLSearchParams({ leadId: heldContact, version });
    await exerciseRuntimeRestore({ dataDirectory, writerConfiguration, pool, closePool, workspaces, password, origin, provisioned, ...activeFactor,
      mediaId: restoredMediaIds[0], mediaBytes: restoredMediaBytes[0], pastScheduleId, draft: protectedDraft,
      inboundProof, captureProof, emailArchive, taskWrites, calendarWrites, eventWrites, materialWrites, workflowDraftWrites, savedReplyWrites,
      routing, routingDraft, firstSaleLead, icsWrites, campaignProof, campaignDispatchProof, campaignArchiveProofFile, firstProof, publicationProof,
      heldJobId, heldBody, heldWait, waitStatusPath, keyProvider });
  }
}

async function prepareHttpEmailArchive({ dataDirectory, pool, keyProvider, password }) {
  const sourceDirectory = mkdtempSync(join(dataDirectory, 'archive-source-'));
  const sourceAuth = createAuth({ directory: sourceDirectory, ownerEmail });
  try {
    const token = new URLSearchParams(new URL(sourceAuth.bootstrapUrl).hash.slice(1)).get('setup');
    await sourceAuth.setup({ email: ownerEmail, password, token }, { headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  } finally { sourceAuth.close(); }
  openCrm(join(sourceDirectory, 'inbox.sqlite')).close();
  const whatsapp={
    primary:{id:'primary',name:'WhatsApp histórico comercial sintético',number:'5511987600195'},
    archived:{id:randomUUID(),name:'WhatsApp histórico arquivado sintético',number:'5511987600295'},
    local:{id:randomUUID(),name:'WhatsApp histórico com conta local',number:null}
  };
  const localWaAccount='77115533000095@lid';
  const channelFixture=new DatabaseSync(join(sourceDirectory,'channels.sqlite'));
  try{
    channelFixture.exec(`CREATE TABLE whatsapp_channels(id TEXT PRIMARY KEY,name TEXT NOT NULL,account TEXT,
      archived INTEGER NOT NULL,paused INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE channel_settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      INSERT INTO channel_settings VALUES ('default','primary');`);
    const insert=channelFixture.prepare('INSERT INTO whatsapp_channels VALUES (?,?,?,?,?,?,?)');
    const stamp='2027-02-01T16:00:00.000Z';
    insert.run(whatsapp.primary.id,whatsapp.primary.name,whatsapp.primary.number+'@s.whatsapp.net',0,1,stamp,stamp);
    insert.run(whatsapp.archived.id,whatsapp.archived.name,whatsapp.archived.number+'@s.whatsapp.net',1,1,stamp,stamp);
    insert.run(whatsapp.local.id,whatsapp.local.name,localWaAccount,0,1,stamp,stamp);
  }finally{channelFixture.close();}
  const address = 'caixa-arquivada-http@example.test';
  const subject = 'E-mail sintético arquivado pelo PostgreSQL';
  const text = 'Conteúdo confirmado com o arquivo SQLite indisponível.';
  const filename = 'Exemplo de anexo.txt', fileText = 'Anexo sintético restaurado pelo PostgreSQL.';
  const raw = await new MailComposer({ from: 'cadastro-postgres@example.test', to: address, subject, text,
    attachments: [{ filename, content: fileText, contentType: 'text/plain' }] }).compile().build();
  const creation = { name:'Contato criado do arquivo sintético', email:'criacao-do-arquivo@example.test' };
  creation.existingEmail='reaproveitar@ｃｏｍéｒｃｉｏ.test'.normalize('NFD');
  creation.existingAscii='reaproveitar@xn--comrcio-dya.test';
  const incompleteSubject = 'Arquivo de e-mail com referência ausente';
  const createSubject = 'E-mail que origina contato novo';
  const reuseSubject = 'E-mail que reutiliza contato existente';
  const ambiguousSubject = 'E-mail com várias fichas de contato';
  const formerSubject = 'E-mail ao endereço histórico de um contato revisado';
  const fixedPipelineSubject = 'E-mail arquivado com seleção explícita de funil';
  creation.fixedPipelineEmail = 'criacao-funil-fixo-093@example.test';
  const messages = new Map([['http-fixture-archive',raw]]);
  for(const [id,to,subject] of [
    ['http-fixture-incomplete','cadastro-postgres@example.test',incompleteSubject],
    ['http-fixture-create',creation.email,createSubject],
    ['http-fixture-reuse',creation.existingAscii,reuseSubject],
    ['http-fixture-ambiguous','cadastro-postgres@example.test',ambiguousSubject],
    ['http-fixture-former',creation.email,formerSubject],
    ['http-fixture-fixed-pipeline',creation.fixedPipelineEmail,fixedPipelineSubject]
  ]){
    messages.set(id,await new MailComposer({ from:address,to,subject,text:'Dados sintéticos da prova de e-mail.' }).compile().build());
  }
  const service = createEmailService({ directory: sourceDirectory, workspaceId: 'default', crm: {},
    nativeAdapter: () => ({ async list() { return { items:[...messages.keys()].map(id=>({id})) }; },
      async raw(id) { return messages.get(id); } }) });
  let account, id, incompleteId, attachmentId;
  try {
    account = await service.createNativeAccount({ provider: 'microsoft', email: address, oauthAccountId: randomUUID(), shared: true }, { id: 'owner' });
    assert.equal((await service.syncAccount(account.id)).imported, messages.size);
    [{ id }] = service.listMessages({ accountId: account.id, direction:'in', unmatched:true }).messages;
    const outgoing = service.listMessages({ accountId:account.id, direction:'out', unmatched:true }).messages;
    incompleteId=outgoing.find(message=>message.subject===incompleteSubject).id;
    creation.id=outgoing.find(message=>message.subject===createSubject).id;
    creation.reuseId=outgoing.find(message=>message.subject===reuseSubject).id;
    creation.ambiguousId=outgoing.find(message=>message.subject===ambiguousSubject).id;
    creation.formerId=outgoing.find(message=>message.subject===formerSubject).id;
    creation.fixedPipelineId=outgoing.find(message=>message.subject===fixedPipelineSubject).id;
    [{ id: attachmentId }] = service.getMessage(id).attachments;
  } finally { service.close(); }
  const emailFixture = new DatabaseSync(join(sourceDirectory,'email.sqlite'));
  try { emailFixture.prepare('UPDATE email_messages SET attachment_count=1 WHERE id=?').run(incompleteId); }
  finally { emailFixture.close(); }
  const archiveOwner = { id: 'owner', name: 'Responsável do ensaio', permissions: ['tasks.manage'] };
  let operationTime = Date.parse('2027-02-01T16:00:00.000Z');
  const operations = createOperations({ directory: sourceDirectory, team: [archiveOwner], now: () => operationTime });
  let task, calendar, company;
  try {
    calendar = operations.createCalendar({ name: 'Agenda sintética restaurada pelo PostgreSQL' }, archiveOwner);
    const sourceEvent={title:'Compromisso sintético restaurado pelo PostgreSQL',
      start:'2027-02-02T16:00:00.000Z',end:'2027-02-02T17:00:00.000Z',attendees:[{email:'pessoa-agenda@example.test'}],
      description:'Conteúdo do compromisso sintético de migração.',icsUid:'externo-agenda-fixture@example.test'};
    const imported=operations.importIcs(calendar.id,eventsToIcs([sourceEvent]),archiveOwner);
    assert.equal(imported.imported,1,imported.errors.join(', '));
    [calendar.event]=imported.events;
    const transcript = operations.beginTranscriptSession(calendar.event.id, archiveOwner, {
      title: 'Transcrição sintética da agenda', requestId: randomUUID(), provider: 'manual'
    });
    for (let sequence=0;sequence<129;sequence++) operations.addTranscriptChunk(transcript.id, {
      sequence, text: 'Trecho sintético da reunião restaurado no PostgreSQL. ' + sequence, provider: 'manual'
    });
    calendar.transcript = operations.finishTranscriptSession(transcript.id);
    const companyText='Material sintético de inteligência migrado para o PostgreSQL.';
    company={text:companyText,profile:operations.updateCompany({name:'Empresa sintética de validação',
      website:'https://empresa.example.test/',guidelines:'Orientações da empresa para a prova de restauro.',shareWithAgents:true},archiveOwner)};
    company.file=await operations.addCompanyFile({name:'Diretrizes da empresa.txt',mime:'text/plain',kind:'document',
      data:Buffer.from(companyText).toString('base64')},archiveOwner);
    company.logoBytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/F3sAAAAASUVORK5CYII=','base64');
    company.logo=await operations.addCompanyFile({name:'Marca sintética.png',mime:'image/png',kind:'logo',
      data:company.logoBytes.toString('base64')},archiveOwner);
    task = operations.createTask({ title: 'Retorno comercial arquivado', description: 'Tarefa sintética migrada com o e-mail.',
      dueAt: '2027-02-01T17:00:00.000Z' }, archiveOwner);
    task.archivedSecond = operations.createTask({ title: 'Tarefa arquivada para reabrir', status: 'cancelled', suggestionKey: 'arquivo:reabrir',
      dueAt: '2027-03-01T17:00:00.000Z' }, archiveOwner);
    operationTime += 2 * 60 * 60 * 1000;
    assert.equal(operations.checkDue().created, 1);
    [task.archiveAlert] = operations.notifications(archiveOwner);
  } finally { operations.close(); }
  const incomingMarker = 'Dados privados da execução sintética arquivada.';
  const crm = openCrm(join(sourceDirectory, 'inbox.sqlite'));
  const sampleBytes = Buffer.from('Bytes privados de uma mensagem salva sintética.');
  const savedReplies = {
    text:crm.addQuickReply('Resposta salva sintética da migração','A resposta foi preservada após o corte.'),
    file:crm.addQuickReply('Documento da biblioteca sintética','Arquivo preenchido para o ensaio.',
      {bytes:sampleBytes,name:'Material da resposta.csv',kind:'document',mime:'text/csv'}),
    sampleBytes,medium:{id:10,title:'Mensagem histórica na segunda dezena',body:'Ordem numérica preservada.'},
    large:{id:'9223372036854775807',title:'Mensagem histórica com ID amplo',body:'Referência inteira preservada.'}
  };
  const historical = new DatabaseSync(join(sourceDirectory,'inbox.sqlite'));
  try {
    const insert=historical.prepare('INSERT INTO quick_replies(id,title,body) VALUES (?,?,?)');
    for(const {id,title,body} of [savedReplies.medium,savedReplies.large])insert.run(BigInt(id),title,body);
  } finally { historical.close(); }
  const engine = createWorkflowEngine({ directory: sourceDirectory, getLead: id => crm.get(id),
    send: () => assert.fail(), fetcher: () => assert.fail() });
  let workflow, workflowWithRun, archivedRun;
  try {
    workflow = engine.create({ name: 'Automação sintética arquivada', enabled: true, trigger: { type: 'webhook' },
      graph: { start: 'callback', nodes: [
        { id: 'callback', type: 'http', url: 'https://automacao.example.com/fixture',
          headers: { Authorization: 'synthetic-workflow-archive-only' }, body: '{}', next: 'fim' },
        { id: 'fim', type: 'stop' }
      ] } });
    workflowWithRun = engine.create({ name: 'Fluxo manual sintético para auditoria', enabled: true, trigger: { type: 'manual' },
      graph: { start: 'fim', nodes: [{ id: 'fim', type: 'stop' }] } });
    const lead = crm.captureLead({ channel: 'demo', address: 'contato-execucao-sintetica', name: 'Contato da execução' });
    archivedRun = await engine.run(workflowWithRun.id, lead.id, { incoming: incomingMarker, eventId: randomUUID() });
    assert.equal(archivedRun.status, 'completed');
  } finally { engine.close(); crm.close(); }
  const manifest = await inventoryLegacyCopy(sourceDirectory);
  const identity = await reconcileLegacyIdentity(sourceDirectory, manifest);
  const plan = await planLegacyEmail(sourceDirectory, manifest);
  await importLegacyMemberships(pool, identity, 'default');
  const replies = await importLegacySavedReplies({pool,keyProvider},sourceDirectory,manifest,'default');
  assert.deepEqual(replies,{workspaceId:'default',archived:4,replayed:0,pending:[]});
  const replayed = await importLegacySavedReplies({pool,keyProvider},sourceDirectory,manifest,'default');
  assert.deepEqual(replayed,{...replies,replayed:4});
  const page=await withWorkspaceTransaction(pool,'default',tx=>readArchivedSavedReplyPage(tx,keyProvider,'default'));
  assert.deepEqual(page.replies.map(reply=>reply.id),
    [savedReplies.text.id,savedReplies.file.id,savedReplies.medium.id,savedReplies.large.id]);
  const backupPassword = process.env.CRM_TEST_PG_BACKUP_PASSWORD;
  assert.match(backupPassword, /^[0-9a-f]{64}$/);
  const auditPool = new pg.Pool({ host: 'postgres-fixture', database: 'crm_http_fixture', user: 'crm_backup',
    password: backupPassword, max: 1, connectionTimeoutMillis: 5000 });
  try {
    const report = await importLegacyWorkflowDefinitions({ pool, auditPool, keyProvider }, sourceDirectory, manifest,
      { workspaceId: 'default' });
    assert.equal(report.triggersPaused, true);
    assert.equal(report.effectsPaused, true);
    const runs = await importLegacyWorkflowRuns({ pool, auditPool, keyProvider }, sourceDirectory, manifest, { workspaceId: 'default' });
    assert.equal(runs.archived.length, 1);
    assert.equal(runs.workersPaused, true);
    const channels=await importLegacyWhatsAppChannels({pool,auditPool,keyProvider},sourceDirectory,manifest,{workspaceId:'default'});
    assert.equal(channels.catalog.archived.length,3);
    assert.equal(channels.selection.archived[0].state,'recorded');
  } finally { await auditPool.end(); }
  const selected = { workspaceId: 'default', ordinal: 1, sourceManifestSha256: plan.manifestSha256, emailPlanSha256: plan.planSha256 };
  const custody = readFileSync(join(sourceDirectory, 'email-vault.key'));
  try {
    const mailbox = await createEmailMailboxRepository({ pool, keyProvider }).importMailbox(sourceDirectory, manifest, selected,
      { getLegacyEmailKey: () => custody });
    assert.ok(mailbox.checkpoint);
  } finally { custody.fill(0); }
  for(let ordinal=1;ordinal<=messages.size;ordinal++) {
    assert.ok((await createEmailMessageRepository({ pool, keyProvider }).importMessage(sourceDirectory,manifest,{...selected,ordinal})).checkpoint);
  }
  assert.ok((await createEmailAttachmentRepository({ pool, keyProvider }).importAttachment(sourceDirectory, manifest, selected)).checkpoint);
  const taskPlan = await planLegacyOperationTasks(sourceDirectory, manifest);
  const taskCustody = readFileSync(join(sourceDirectory, 'operations-vault.key'));
  try {
    const taskScope = {
      workspaceId: 'default', sourceManifestSha256: taskPlan.manifestSha256, tasksPlanSha256: taskPlan.planSha256, batchNumber: 1
    };
    const taskKeys = { getLegacyKey: () => taskCustody };
    const checkpoint = await createOperationTaskRepository({ pool, keyProvider }).importBatch(sourceDirectory, manifest, taskScope, taskKeys);
    assert.equal(checkpoint.expectedCount, 2);
    const alertCheckpoint = await createOperationAlertRepository({ pool, keyProvider }).importBatch(sourceDirectory, manifest, {
      ...taskScope, alertsPlanSha256: legacyOperationAlertPlanSha256(taskPlan.planSha256)
    }, taskKeys);
    assert.equal(alertCheckpoint.expectedCount, 1);
    const calendarPlan = await planLegacyCalendars(sourceDirectory, manifest);
    const calendarScope = { workspaceId: 'default', sourceManifestSha256: calendarPlan.manifestSha256,
      calendarPlanSha256: calendarPlan.planSha256, batchNumber: 1 };
    assert.equal((await createCalendarSettingsRepository({ pool, keyProvider })
      .importBatch(sourceDirectory, manifest, calendarScope, taskKeys)).expectedCount, 1);
    const eventsPlanSha256 = legacyCalendarEventsPlanSha256(calendarPlan.planSha256);
    assert.equal((await createCalendarEventRepository({ pool, keyProvider }).importBatch(sourceDirectory, manifest, {
      ...calendarScope, eventsPlanSha256
    }, taskKeys)).expectedCount, 1);
    const transcriptPlanSha256 = legacyMeetingTranscriptPlanSha256(calendarPlan.manifestSha256, eventsPlanSha256, 16);
    const transcripts = createMeetingTranscriptRepository({ pool, keyProvider });
    assert.equal((await transcripts.importBatch(sourceDirectory, manifest, {
      ...calendarScope, transcriptPlanSha256, type: 'session'
    }, taskKeys)).expectedCount, 1);
    for (let index=0;index<calendar.transcript.chunks.length;index+=16) {
      assert.equal((await transcripts.importBatch(sourceDirectory, manifest, {
        ...calendarScope, batchNumber: index/16+1, transcriptPlanSha256, type: 'chunk'
      }, taskKeys)).expectedCount, Math.min(16,calendar.transcript.chunks.length-index));
    }
    const companyPlan=await planLegacyCompanyProfile(sourceDirectory,manifest);
    const companyScope={workspaceId:'default',sourceManifestSha256:companyPlan.manifestSha256,companyProfilePlanSha256:companyPlan.planSha256};
    assert.ok((await createCompanyProfileRepository({pool,keyProvider})
      .importProfile(sourceDirectory,manifest,companyScope,taskKeys)).checkpoint);
    const companyMaterials=createCompanyMaterialRepository({pool,keyProvider});
    for(const ordinal of [1,2])assert.ok((await companyMaterials.importMaterial(
      sourceDirectory,manifest,{...companyScope,ordinal},taskKeys)).checkpoint);
    const logoOrdinal=companyPlan.workspaces.find(workspace=>workspace.workspaceId==='default').profile.logoOrdinal;
    assert.ok(logoOrdinal);
    await withWorkspaceTransaction(pool,'default',tx=>tx.query(`INSERT INTO crm.company_logo_links
      (workspace_id,source_manifest_sha256,material_ordinal) VALUES ($1,$2,$3)`,
    ['default',Buffer.from(companyPlan.manifestSha256,'hex'),logoOrdinal]));
  } finally { taskCustody.fill(0); }
  return { id, incompleteId, creation, whatsapp, accountId: account.id, address, subject, text, sourceDirectory, attachmentId, filename, fileText,
    task, calendar, company, workflow, workflowWithRun, archivedRun, incomingMarker, savedReplies };
}

async function verifyEmailExportBoundaries(pool,keyProvider,{incompleteId,filename},leadId) {
  const archive=createArchivedEmailReader(keyProvider);
  const member={id:'owner',permissions:['email.view','email.manage']};
  const canRead=id=>String(id)===String(leadId);
  const workspaceId='default';
  await assert.rejects(withWorkspaceTransaction(pool,workspaceId,tx=>archive.readInTransaction(tx,workspaceId,member,{},canRead,{
    operational:true, exportMaximumBytes:1, loadAttachments:()=>assert.fail('O orçamento deve recusar a abertura do histórico.')
  })),{status:422});
  await assert.rejects(withWorkspaceTransaction(pool,workspaceId,async tx=>{
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer', 0))");
    const detail=await archive.readInTransaction(tx,workspaceId,member,{id:incompleteId},canRead,
      {operational:true,includeLinkCoordinates:true});
    await archive.linkInTransaction(tx,workspaceId,member,{batchId:detail.message.archiveBatchId,contactId:String(leadId)});
    await archive.readInTransaction(tx,workspaceId,member,{},canRead,{operational:true,exportMaximumBytes:1024*1024,
      loadAttachments:parent=>({files:parent.attachmentCount?[{name:filename,mime:'text/plain'}]:[],pending:false})});
  }),{status:409,message:'Concilie as referências de anexos antes de exportar o e-mail.'});
}

async function verifyHttpSavedReplies(api,cookie,{text,file,sampleBytes,medium,large}) {
  const response=await api('/api/quick-replies',undefined,cookie);
  assert.equal(response.status,200,response.body);
  const {replies,nextAfter,archiveOnly}=JSON.parse(response.body);
  assert.equal(archiveOnly,true);
  assert.equal(nextAfter,null);
  assert.deepEqual(replies.map(({id,title,body})=>({id,title,body})),[text,file,medium,large].map(({id,title,body})=>({id,title,body})));
  assert.equal(replies[0].attachment,null);
  assert.equal(replies[1].attachment.name,file.attachment.name);
  assert.equal(replies[1].attachment.url,'/api/quick-replies/'+file.id+'/attachment');
  assert.doesNotMatch(response.body,/sha256|keyId|Bytes privados/);
  const downloaded=await api(replies[1].attachment.url,undefined,cookie);
  assert.equal(downloaded.status,200);
  assert.deepEqual(downloaded.bytes,sampleBytes);
  assert.match(downloaded.headers.get('content-disposition'),/^attachment;/);
  assert.equal(downloaded.headers.get('content-type'),'application/octet-stream');
  assert.equal(downloaded.headers.get('cache-control'),'no-store');
  assert.equal((await api('/api/quick-replies/'+text.id+'/attachment',undefined,cookie)).status,404);
  const after=await api('/api/quick-replies?after='+text.id,undefined,cookie);
  assert.deepEqual(JSON.parse(after.body).replies.map(reply=>reply.id),[file.id,medium.id,large.id]);
  assert.equal((await api('/api/quick-replies?after=9223372036854775808',undefined,cookie)).status,400);
}

async function verifySavedReplySimulation(api,cookie,draftId,reply) {
  const path='/api/workflows/'+draftId+'/test';
  const data={graph:{start:'reply',nodes:[{id:'reply',type:'message',quickId:reply.id}]}};
  const response=await api(path,data,cookie);
  assert.equal(response.status,200,response.body);
  assert.equal(JSON.parse(response.body).steps[0].message,reply.body);
}

async function exerciseNativeSavedReplies(api,cookie, archive) {
  const input={title:'Mensagem salva nativa cifrada',body:'Texto nativo privado da biblioteca.'};
  const create=(value, key=randomUUID())=>api('/api/quick-replies',value,cookie,{'Idempotency-Key':key});
  const key=randomUUID();
  const [a,b]=await Promise.all([create(input,key),create(input,key)]);
  assert.equal(a.status,201,a.body);
  assert.equal(b.status,201,b.body);
  const text=JSON.parse(a.body);
  assert.deepEqual(JSON.parse(b.body),text);
  assert.equal((await create({...input,body:'Outro comando'},key)).status,409);
  const bytes=Buffer.from('CSV privado da escrita PostgreSQL.');
  const fileInput={title:'Novo documento nativo da biblioteca',body:'Material novo.',upload:{
    name:'Anexo nativo da biblioteca.csv',mime:'text/csv',mode:'document',data:bytes.toString('base64')
  }};
  const fileKey=randomUUID(), created=await create(fileInput,fileKey);
  assert.equal(created.status,201,created.body);
  const file=JSON.parse(created.body);
  assert.ok(file.id>text.id&&text.id>archive.file.id);
  const contents=await api(file.attachment.url,undefined,cookie);
  assert.equal(contents.status,200);
  assert.deepEqual(contents.bytes,bytes);
  for (const id of [file.id,archive.file.id]) {
    const retire=()=>api('/api/quick-replies/'+id,undefined,cookie,headers,'DELETE');
    const headers={'Idempotency-Key':randomUUID()};
    for(const result of [await retire(),await retire()])assert.equal(result.status,200,result.body);
  }
  assert.equal((await create(fileInput,fileKey)).status,404);
  const proof={text,removed:[file.id,archive.file.id],archiveText:archive.text,medium:archive.medium,large:archive.large};
  await verifyNativeSavedReplies(api,cookie,proof);
  const packet=Buffer.alloc(47);
  packet.write('OggS');
  packet[5]=4;packet.writeBigInt64LE(960n,6);
  packet[26]=1;packet[27]=19;packet.write('OpusHead',28);packet[37]=1;
  const audio={title:'Áudio sintético para prova de reenvio',audio:packet.toString('base64')}, commandId=randomUUID();
  const initial=await create(audio,commandId);
  assert.equal(initial.status,201,initial.body);
  proof.audio={input:audio,commandId,created:JSON.parse(initial.body)};
  return proof;
}

async function verifyNativeSavedReplies(api,cookie,{text,removed,archiveText,medium,large}) {
  const response=await api('/api/quick-replies',undefined,cookie);
  assert.equal(response.status,200,response.body);
  const {replies,writable}=JSON.parse(response.body);
  assert.equal(writable,true);
  assert.deepEqual(replies.map(({id,title,body})=>({id,title,body})),
    [archiveText,medium,text,large].map(({id,title,body})=>({id,title,body})));
  for(const id of removed)assert.equal((await api('/api/quick-replies/'+id+'/attachment',undefined,cookie)).status,404);
}

async function verifyHttpWorkflowArchive(api, cookie, { workflow: expected, workflowWithRun, archivedRun, incomingMarker }) {
  const listing = await api('/api/workflows', undefined, cookie);
  assert.equal(listing.status, 200, listing.body);
  const { flows, nextAfter, archiveOnly } = JSON.parse(listing.body);
  const listed = flows.find(flow => flow.id === expected.id);
  assert.equal(archiveOnly, true);
  assert.equal(nextAfter, null);
  assert.equal(listed.id, expected.id);
  assert.equal(listed.name, expected.name);
  assert.equal(listed.trigger.type, 'webhook');
  assert.equal(listed.historicalEnabled, true);
  assert.equal(listed.enabled, false);
  assert.equal(listed.nodes, undefined);
  const path = '/api/workflows/' + listed.id;
  const detail = await api(path + '?ordinal=' + listed.ordinal, undefined, cookie);
  assert.equal(detail.status, 200, detail.body);
  assert.deepEqual(JSON.parse(detail.body).flow.nodes.map(node => node.type), ['http', 'stop']);
  assert.doesNotMatch(detail.body, /automacao\.example|Authorization|synthetic-workflow-archive-only|webhookToken/);
  const manual = flows.find(flow => flow.id === workflowWithRun.id);
  assert.equal((await api(path + '?ordinal=' + manual.ordinal, undefined, cookie)).status, 404);
  assert.equal((await api('/api/workflows?after=' + listed.ordinal, undefined, cookie)).status, 200);
  assert.equal((await api('/api/workflows?after=-1', undefined, cookie)).status, 400);
  assert.equal((await api('/api/workflows', { name: 'Rascunho sem chave' }, cookie)).status, 400);
  const historyPath = '/api/workflows/' + manual.id + '/logs?ordinal=' + manual.ordinal;
  const history = await api(historyPath, undefined, cookie);
  assert.equal(history.status, 200, history.body);
  assert.deepEqual(JSON.parse(history.body), { runs: [{ id: archivedRun.id, state: 'completed', disposition: 'closed',
    createdAt: archivedRun.createdAt, updatedAt: archivedRun.updatedAt }], nextAfter: null, archiveOnly: true });
  assert.ok(!history.body.includes(incomingMarker));
  assert.doesNotMatch(history.body, /leadId|account|context/);
  assert.equal((await api(path + '/logs?ordinal=' + manual.ordinal, undefined, cookie)).status, 404);
  assert.equal((await api(path + '/logs', undefined, cookie)).status, 400);
}

async function exerciseWorkflowDrafts(api, cookie) {
  const title = 'Rascunho PostgreSQL com revisão cifrada';
  const requestBody = JSON.stringify({text:'Dados privados do rascunho nativo'});
  const input = { name: title, trigger: { type: 'webhook' }, graph: { start: 'out', nodes: [
    { id: 'out', type: 'http', title: 'Configuração sintética', url: 'https://drafts.example.com/fixture',
      headers: { Authorization: 'synthetic-native-draft-only' }, body: requestBody, next: 'end' },
    { id: 'end', type: 'stop' }
  ] } };
  const command = (path, data, method='POST', key=randomUUID()) =>
    api(path, data, cookie, { 'Idempotency-Key': key }, method);
  const createKey = randomUUID();
  const [created, repeated] = await Promise.all([
    command('/api/workflows', input, 'POST', createKey), command('/api/workflows', input, 'POST', createKey)
  ]);
  for (const response of [created, repeated]) assert.equal(response.status, 201, response.body);
  const draft = JSON.parse(created.body).flow;
  assert.deepEqual(JSON.parse(repeated.body).flow, draft);
  assert.equal(draft.version, 1);
  assert.equal(draft.enabled, false);
  assert.equal((await command('/api/workflows', {...input, name: 'Comando diferente'}, 'POST', createKey)).status, 409);
  assert.equal((await command('/api/workflows', {...input, enabled: true})).status, 409);
  const path = '/api/workflows/'+draft.id;
  const [one, two] = await Promise.all([
    command(path+'?drafts=1', {name: title+' A', version: 1}, 'PUT'),
    command(path+'?drafts=1', {name: title+' B', version: 1}, 'PUT')
  ]);
  assert.deepEqual([one.status, two.status].sort(), [200, 409]);
  const saved = JSON.parse((one.status === 200 ? one : two).body).flow;
  assert.equal(saved.version, 2);
  assert.equal(saved.graph.nodes[0].body, requestBody);
  const originalReceipt = await command('/api/workflows', input, 'POST', createKey);
  assert.equal(originalReceipt.status, 201, originalReceipt.body);
  assert.deepEqual(JSON.parse(originalReceipt.body).flow, draft);
  assert.equal((await command(path+'/run', {leadId: 1, version: saved.version})).status, 409);
  assert.equal((await api(path+'/webhook', undefined, cookie)).status, 409);
  const retiredInput = { name: 'Rascunho retirado durante o ensaio' }, retiredCreateKey = randomUUID();
  const second = await command('/api/workflows', retiredInput, 'POST', retiredCreateKey);
  assert.equal(second.status, 201, second.body);
  const removedId = JSON.parse(second.body).flow.id;
  const removePath = '/api/workflows/'+removedId+'?drafts=1', removeKey = randomUUID();
  for (const result of [await command(removePath, { version: 1 }, 'DELETE', removeKey),
    await command(removePath, { version: 1 }, 'DELETE', removeKey)]) assert.equal(result.status, 200, result.body);
  assert.equal((await command('/api/workflows', retiredInput, 'POST', retiredCreateKey)).status, 404);
  await verifyWorkflowDrafts(api, cookie, { saved, removedId });
  return { saved, removedId };
}

async function verifyWorkflowDrafts(api, cookie, { saved, removedId }, additionallyVisible = []) {
  const listing = await api('/api/workflows?drafts=1', undefined, cookie);
  assert.equal(listing.status, 200, listing.body);
  const {flows, draftOnly} = JSON.parse(listing.body);
  assert.equal(draftOnly,true);
  assert.deepEqual(flows.map(flow=>flow.id),[saved.id, ...additionallyVisible].sort());
  const summary = flows.find(flow => flow.id === saved.id);
  assert.equal(summary.version, 2);
  assert.equal(summary.nodeCount, 2);
  assert.doesNotMatch(listing.body,/Authorization|synthetic-native-draft-only|drafts\.example/);
  const after = await api('/api/workflows?drafts=1&after='+saved.id, undefined, cookie);
  assert.equal(after.status, 200, after.body);
  assert.deepEqual(JSON.parse(after.body).flows.map(flow => flow.id), additionallyVisible.filter(id => id > saved.id).sort());
  const opened = await api('/api/workflows/'+saved.id+'?drafts=1', undefined, cookie);
  assert.equal(opened.status, 200, opened.body);
  assert.deepEqual(JSON.parse(opened.body).flow, saved);
  assert.equal((await api('/api/workflows/'+removedId+'?drafts=1', undefined, cookie)).status, 404);
  const simulationPath = '/api/workflows/'+saved.id+'/test';
  const trial = await api(simulationPath, {message:'Conversa sintética isolada',lead:{name:'Contato de teste'}}, cookie);
  assert.equal(trial.status, 200, trial.body);
  const {steps, finished} = JSON.parse(trial.body);
  assert.equal(finished, true);
  assert.deepEqual(steps.map(({type,status})=>[type,status]), [['http','skipped'],['stop','simulated']]);
  assert.doesNotMatch(trial.body, /Authorization|synthetic-native-draft-only|drafts\.example|Dados privados do rascunho/);
  assert.equal((await api(simulationPath, {lead:{id:1}}, cookie)).status, 400);
  const malformed = {start:'menu',nodes:[{id:'menu',type:'choice',body:'Responda',options:[null]}]};
  assert.equal((await api(simulationPath, {graph:malformed}, cookie)).status, 400);
  const expansion = {start:'text',nodes:[{id:'text',type:'message',body:'{{message}}'.repeat(20)}]};
  const tooLarge = await api(simulationPath, {message:'a'.repeat(4000),graph:expansion},cookie);
  assert.equal(tooLarge.status,400,tooLarge.body);
  assert.match(tooLarge.body,/limite da prévia/);
  const oversizedPage = {start:'text0',nodes:Array.from({length:18},(_,index)=>({
    id:'text'+index,type:'message',body:'{{message}}'.repeat(4),next:index<17?'text'+(index+1):null
  }))};
  const totalLimit = await api(simulationPath, {message:'a'.repeat(4000),graph:oversizedPage},cookie);
  assert.equal(totalLimit.status,400,totalLimit.body);
  assert.match(totalLimit.body,/resultado excedeu o limite da prévia/);
  assert.equal((await api('/api/workflows/'+removedId+'/test', {}, cookie)).status, 404);
  assert.equal((await api('/api/workflows/'+('-'.repeat(36))+'/test', {}, cookie)).status, 409);
  const unchanged = await api('/api/workflows/'+saved.id+'?drafts=1', undefined, cookie);
  assert.deepEqual(JSON.parse(unchanged.body).flow, saved);
}

async function exerciseLocalWorkflowRun(api, cookie, password, leadId, otherLeadId, unsupported) {
  const label = 'Etiqueta durável sintética 085';
  const created = await api('/api/workflows', { name: 'Etiquetas da demonstração', trigger: { type: 'manual' },
    graph: { start: 'tag', nodes: [{ id: 'tag', type: 'tag', label, next: 'done' }, { id: 'done', type: 'stop' }] }
  }, cookie, { 'Idempotency-Key': randomUUID() });
  assert.equal(created.status, 201, created.body);
  const { id, version } = JSON.parse(created.body).flow;
  const path = '/api/workflows/' + id + '/run';
  const input = { leadId, version };
  const commandId = randomUUID();
  const execute = (body, key = randomUUID(), endpoint = path) => api(endpoint, body, cookie, { 'Idempotency-Key': key });
  assert.equal((await api(path, input, cookie)).status, 400);
  assert.equal((await execute({ ...input, version: version + 1 })).status, 409);
  assert.equal((await execute({ ...input, leadId: Number.MAX_SAFE_INTEGER })).status, 404);
  assert.equal((await execute({ ...input, leadId: otherLeadId })).status, 409);
  assert.equal((await execute({ ...input, version: unsupported.version }, randomUUID(), '/api/workflows/' + unsupported.id + '/run')).status, 409);
  const reader = JSON.parse((await api('/api/team', undefined, cookie)).body).members.find(member => member.email === readerEmail);
  const setPermissions = permissions => api('/api/team/' + reader.id, { permissions }, cookie, {}, 'PATCH');
  try {
    for (const [permissions, expected] of [
      [['automations.manage', 'leads.view', 'leads.view_all'], 403],
      [['automations.manage', 'tags.manage', 'leads.view'], 404]
    ]) {
      assert.equal((await setPermissions(permissions)).status, 200);
      const restricted = await api('/api/auth/login', { email: readerEmail, password });
      assert.equal(restricted.status, 200, restricted.body);
      assert.equal((await api(path, input, restricted.cookie, { 'Idempotency-Key': commandId })).status, expected);
    }
  } finally { assert.equal((await setPermissions(reader.permissions)).status, 200); }
  const responses = await Promise.all([execute(input, commandId), execute(input, commandId)]);
  for (const reply of responses) assert.equal(reply.status, 200, reply.body);
  const receipt = JSON.parse(responses[0].body);
  assert.deepEqual(JSON.parse(responses[1].body), receipt);
  assert.equal(receipt.tagSteps, 1);
  assert.equal(receipt.commandId, commandId);
  assert.equal((await execute({ ...input, version: version + 1 }, commandId)).status, 409);
  const unchanged = await execute(input);
  assert.equal(unchanged.status, 200, unchanged.body);
  assert.notEqual(JSON.parse(unchanged.body).commandId, commandId);
  const retired = await api('/api/workflows/' + id + '?drafts=1', { version }, cookie,
    { 'Idempotency-Key': randomUUID() }, 'DELETE');
  assert.equal(retired.status, 200, retired.body);
  assert.equal((await execute(input)).status, 404);
  return { path, input, commandId, receipt, label };
}

async function exerciseSavedWorkflowText(api,cookie,library,archived) {
  const inbound=await api('/api/demo/inbound',{name:'Automação da biblioteca',address:'workflow-biblioteca-fixture',
    body:'Entrada sintética.'},cookie);
  assert.equal(inbound.status,201,inbound.body);
  const {id:leadId}=JSON.parse(inbound.body);
  const create=(path,data,method='POST')=>api(path,data,cookie,{'Idempotency-Key':randomUUID()},method);
  const saved=await create('/api/quick-replies',{title:'Texto para retirada após agendar',body:'Origem de texto temporária.'});
  assert.equal(saved.status,201,saved.body);
  const removable=JSON.parse(saved.body);
  const drafts=[];
  const runFor=async (reply,wait=false)=>{
    const nodes=[{id:'tag',type:'tag',label:'Texto de biblioteca',next:'text'},
      {id:'text',type:'message',quickId:reply.id}];
    if(wait)nodes.unshift({id:'wait',type:'delay',seconds:3,next:'tag'});
    const created=await create('/api/workflows',{name:'Modelo da biblioteca',trigger:{type:'manual'},
      graph:{start:nodes[0].id,nodes}});
    assert.equal(created.status,201,created.body);
    const {flow}=JSON.parse(created.body);
    drafts.push(flow);
    return {path:'/api/workflows/'+flow.id+'/run',input:{leadId,version:flow.version},commandId:randomUUID()};
  };
  const execute=({path,input,commandId})=>api(path,input,cookie,{'Idempotency-Key':commandId});
  const published=[];
  for(const reply of [archived,library.text,removable]){
    const job=await runFor(reply);
    const completed=await execute(job);
    assert.equal(completed.status,200,completed.body);
    published.push({...job,receipt:JSON.parse(completed.body),body:reply.body});
  }
  const attachment=await create('/api/quick-replies',{title:'Anexo ativo para a rejeição',
    body:'Este material inclui um anexo.',upload:{name:'material.csv',mode:'document',mime:'text/csv',
      data:Buffer.from('id;exemplo\n1;fixture').toString('base64')}});
  assert.equal(attachment.status,201,attachment.body);
  const document=JSON.parse(attachment.body);
  assert.ok(document.attachment);
  const media=await runFor(document);
  const withAttachment=await execute(media);
  assert.equal(withAttachment.status,409,withAttachment.body);
  assert.equal((await create('/api/quick-replies/'+document.id,undefined,'DELETE')).status,200);
  const delayed=await runFor(removable,true);
  const scheduled=await execute(delayed);
  assert.equal(scheduled.status,202,scheduled.body);
  const active=await runFor(library.text,true);
  assert.equal((await execute(active)).status,202);
  const retired=await create('/api/quick-replies/'+removable.id,undefined,'DELETE');
  assert.equal(retired.status,200,retired.body);
  const original=published.at(-1);
  const replay=await execute(original);
  assert.deepEqual(JSON.parse(replay.body),original.receipt);
  const requestAgain=await execute({...original,commandId:randomUUID()});
  assert.equal(requestAgain.status,409,requestAgain.body);
  let delayedReceipt;
  await until(async()=>{
    const completed=await execute(active), blocked=await execute(delayed);
    delayedReceipt=JSON.parse(completed.body);
    return completed.status===200&&delayedReceipt.messageId&&blocked.status===200&&JSON.parse(blocked.body).blocked===true;
  },9000);
  published.push({...active,receipt:delayedReceipt,body:library.text.body});
  const read=await api('/api/leads/'+leadId,undefined,cookie);
  assert.equal(read.status,200,read.body);
  const messages=JSON.parse(read.body).messages.filter(message=>message.direction==='out');
  assert.equal(messages.length,published.length);
  for(const {receipt,body} of published)assert.equal(messages.find(message=>message.id===receipt.messageId)?.body,body);
  for(const {id,version} of drafts){
    const response=await create('/api/workflows/'+id+'?drafts=1',{version},'DELETE');
    assert.equal(response.status,200,response.body);
  }
  return original;
}

async function exerciseLocalWorkflowMessage(api,cookie,password) {
  const name = 'Cliente sintético da automação';
  const label = 'Mensagem local concluída';
  const createLead = async (suffix, body) => {
    const response = await api('/api/demo/inbound', { name, address: 'mensagem-local-' + suffix, body }, cookie);
    assert.equal(response.status, 201, response.body);
    return JSON.parse(response.body).id;
  };
  const leadId = await createLead('recebida', 'Entrada sintética.');
  const optedOut = await createLead('suprimida', 'SAIR');
  const manual = await createLead('intervencao', 'Entrada sintética.');
  const handoff = await api('/api/leads/' + manual, { handoff: true }, cookie, {}, 'PATCH');
  assert.equal(handoff.status, 200, handoff.body);
  const read = async contact => {
    const response = await api('/api/leads/' + contact, undefined, cookie);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body);
  };
  const before = (await read(leadId)).lead;
  const [stageId] = before.pipelineStages.find(([id]) => id !== before.stage);
  const syntheticBody = `Olá, ${name}! Sua etapa é ${stageId}.`;
  const graph = { start: 'tag', nodes: [
    { id: 'tag', type: 'tag', label, next: 'stage' },
    { id: 'stage', type: 'stage', pipelineId: before.pipeline_id, stageId, next: 'text' },
    { id: 'text', type: 'message', body: 'Olá, {{name}}! Sua etapa é {{stage}}.', next: 'stop' },
    { id: 'stop', type: 'stop' }
  ] };
  const drafts=[];
  const createDraft = async (graph, name) => {
    const response = await api('/api/workflows', { name, trigger: { type: 'manual' }, graph }, cookie,
      { 'Idempotency-Key': randomUUID() });
    assert.equal(response.status, 201, response.body);
    const {flow}=JSON.parse(response.body);
    drafts.push(flow);
    return flow;
  };
  const flow = await createDraft(graph, 'Mensagem da conversa de demonstração');
  const path = '/api/workflows/' + flow.id + '/run';
  const input = { leadId, version: flow.version };
  const commandId = randomUUID();
  const run = (contact = leadId, key = randomUUID(), active = cookie, draft = flow) => api('/api/workflows/' + draft.id + '/run',
    { leadId: contact, version: draft.version }, active, { 'Idempotency-Key': key });
  for (const contact of [optedOut,manual]) {
    const denied = await run(contact);
    assert.equal(denied.status,409,denied.body);
    const { lead, messages } = await read(contact);
    assert.equal(lead.stage,before.stage);
    assert.equal(lead.labels.includes(label),false);
    assert.equal(messages.some(message=>message.direction==='out'),false);
  }
  const duplicate = await createDraft({ start: 'other', nodes: [
    { id: 'other', type: 'message', body: 'Primeiro texto excede o limite de blocos.', next: 'tag' }, ...graph.nodes
  ] }, 'Dois blocos de mensagem');
  assert.equal((await run(leadId,randomUUID(),cookie,duplicate)).status,409);
  const reader=JSON.parse((await api('/api/team',undefined,cookie)).body).members.find(member=>member.email===readerEmail);
  const grant=permissions=>api('/api/team/'+reader.id,{permissions},cookie,{},'PATCH');
  const operatorRights=['automations.manage','tags.manage','leads.view','leads.view_all','leads.edit','inbox.view'];
  assert.equal((await grant(operatorRights)).status,200);
  try {
    const operator=await api('/api/auth/login',{email:readerEmail,password});
    assert.equal(operator.status,200,operator.body);
    const denied=await run(leadId,commandId,operator.cookie);
    assert.equal(denied.status,403,denied.body);
    assert.equal((await read(leadId)).lead.labels.includes(label),false);
  } finally { assert.equal((await grant(reader.permissions)).status,200); }
  const replies=await Promise.all([run(leadId,commandId),run(leadId,commandId)]);
  for(const response of replies)assert.equal(response.status,200,response.body);
  const receipt=JSON.parse(replies[0].body);
  assert.ok(Number.isSafeInteger(receipt.messageId));
  assert.deepEqual(JSON.parse(replies[1].body),receipt);
  assert.equal(receipt.tagSteps,1);
  assert.equal(receipt.stageChanged,true);
  const {lead,messages}=await read(leadId);
  assert.equal(lead.stage,stageId);
  assert.ok(lead.labels.includes(label));
  const outgoing=messages.filter(message=>message.direction==='out');
  assert.equal(outgoing.length,1);
  assert.deepEqual([outgoing[0].id,outgoing[0].sender_kind,outgoing[0].body],[receipt.messageId,'automation',syntheticBody]);
  const metrics=await api('/api/leads/'+leadId+'/metrics',undefined,cookie);
  assert.equal(metrics.status,200,metrics.body);
  const {firstResponseSeconds,firstResponseSamples,responseSamples}=JSON.parse(metrics.body);
  assert.deepEqual([firstResponseSeconds,firstResponseSamples,responseSamples],[null,0,0]);
  const messageOnlyLead=await createLead('so-texto','Entrada sintética separada.');
  const messageOnly=await createDraft({start:'text',nodes:[{id:'text',type:'message',body:'Registro de texto avulso.'}]},
    'Mensagem sem etiqueta ou etapa');
  const messageOnlyReply=await run(messageOnlyLead,randomUUID(),cookie,messageOnly);
  assert.equal(messageOnlyReply.status,200,messageOnlyReply.body);
  assert.equal(JSON.parse(messageOnlyReply.body).tagSteps,0);
  assert.ok(Number.isSafeInteger(JSON.parse(messageOnlyReply.body).messageId));
  for(const draft of drafts){
    const retired=await api('/api/workflows/'+draft.id+'?drafts=1',{version:draft.version},cookie,
      {'Idempotency-Key':randomUUID()},'DELETE');
    assert.equal(retired.status,200,retired.body);
  }
  return {path,input,commandId,receipt,syntheticBody};
}

async function exerciseLocalStageRun(api,cookie,password,pool) {
  const name='Conversa sintética para automação de etapa';
  const opened=await api('/api/demo/inbound',{name,address:'etapa-workflow-fixture-090',body:'Entrada de teste.'},cookie);
  assert.equal(opened.status,201,opened.body);
  const {id:leadId}=JSON.parse(opened.body);
  const leadPath='/api/leads/'+leadId;
  const loadLead=async()=>{
    const result=await api(leadPath,undefined,cookie);
    assert.equal(result.status,200,result.body);
    return JSON.parse(result.body).lead;
  };
  const initial=await loadLead();
  const [stageId]=initial.pipelineStages.find(([id])=>id!==initial.stage);
  const label='Etiqueta sintética de etapa';
  const drafts=[];
  const createDraft=async ({tag,destination})=>{
    const nodes=[{id:'stage',type:'stage',pipelineId:initial.pipeline_id,stageId:destination,next:'stop'},{id:'stop',type:'stop'}];
    if(tag)nodes.unshift({id:'tag',type:'tag',label:tag,next:'stage'});
    const response=await api('/api/workflows',{name,trigger:{type:'manual'},graph:{start:nodes[0].id,nodes}},cookie,
      {'Idempotency-Key':randomUUID()});
    assert.equal(response.status,201,response.body);
    const {id,version}=JSON.parse(response.body).flow;
    drafts.push({id,version});
    return {path:'/api/workflows/'+id+'/run',input:{leadId,version}};
  };
  const badTag='Etiqueta que deve ser revertida';
  const invalid=await createDraft({tag:badTag,destination:'sem-etapa-fixture-090'});
  const execute=(draft,key=randomUUID(),active=cookie)=>api(draft.path,draft.input,active,{'Idempotency-Key':key});
  const invalidReply=await execute(invalid);
  assert.equal(invalidReply.status,400,invalidReply.body);
  assert.equal((await loadLead()).labels.includes(badTag),false);
  const command=await createDraft({tag:label,destination:stageId});
  const stageOnly=await createDraft({destination:stageId});
  const reader=JSON.parse((await api('/api/team',undefined,cookie)).body).members.find(member=>member.email===readerEmail);
  const grant=permissions=>api('/api/team/'+reader.id,{permissions},cookie,{},'PATCH');
  const commandId=randomUUID();
  try {
    const permissions=['automations.manage','leads.view','leads.view_all'];
    assert.equal((await grant([...permissions,'tags.manage'])).status,200);
    const tagsOnly=await api('/api/auth/login',{email:readerEmail,password});
    assert.equal((await execute(command,randomUUID(),tagsOnly.cookie)).status,403);
    assert.equal((await loadLead()).stage,initial.stage);
    const [first,replay]=await Promise.all([execute(command,commandId),execute(command,commandId)]);
    assert.equal(first.status,200,first.body);
    assert.equal(replay.status,200,replay.body);
    const receipt=JSON.parse(first.body);
    assert.deepEqual(JSON.parse(replay.body),receipt);
    assert.equal(receipt.tagSteps,1);
    assert.equal(receipt.stageChanged,true);
    assert.equal((await loadLead()).stage,stageId);
    assert.ok((await loadLead()).labels.includes(label));
    assert.equal((await grant([...permissions,'leads.edit'])).status,200);
    const stagesOnly=await api('/api/auth/login',{email:readerEmail,password});
    assert.equal((await execute(command,randomUUID(),stagesOnly.cookie)).status,403);
    const noChangeKey=randomUUID();
    const noChange=await execute(stageOnly,noChangeKey,stagesOnly.cookie);
    assert.equal(noChange.status,200,noChange.body);
    const noop=JSON.parse(noChange.body);
    assert.equal(noop.tagSteps,0);
    assert.equal(noop.stageChanged,false);
    assert.deepEqual(JSON.parse((await execute(stageOnly,noChangeKey,stagesOnly.cookie)).body),noop);
    const stageOnlyContact=await api('/api/demo/inbound',{name:'Conversa com automação só de etapa',
      address:'etapa-workflow-unica-090',body:'Entrada sintética independente.'},cookie);
    assert.equal(stageOnlyContact.status,201,stageOnlyContact.body);
    const stageOnlyId=JSON.parse(stageOnlyContact.body).id;
    const movedOnly=await execute({...stageOnly,input:{...stageOnly.input,leadId:stageOnlyId}},
      randomUUID(),stagesOnly.cookie);
    assert.equal(movedOnly.status,200,movedOnly.body);
    assert.equal(JSON.parse(movedOnly.body).stageChanged,true);
    assert.equal(JSON.parse(movedOnly.body).tagSteps,0);
    const stageOnlyPath='/api/leads/'+stageOnlyId;
    const terminal=await api(stageOnlyPath,{outcome:{status:'won',value:100}},cookie,{},'PATCH');
    assert.equal(terminal.status,200,terminal.body);
    assert.equal((await api(stageOnlyPath,{handoff:true},cookie,{},'PATCH')).status,200);
    const terminalStage=JSON.parse((await api(stageOnlyPath,undefined,cookie)).body).lead.stage;
    const terminalDraft=await createDraft({destination:terminalStage});
    const handling=()=>withWorkspaceTransaction(pool,'default',async tx=>(await tx.query(`
      SELECT sequence FROM crm.inbox_native_handling_sessions WHERE contact_id=$1 AND closed_key_id IS NULL`,[stageOnlyId])).rows);
    const before=await handling();
    assert.equal(before.length,1);
    const terminalNoop=await execute({...terminalDraft,input:{...terminalDraft.input,leadId:stageOnlyId}},randomUUID(),stagesOnly.cookie);
    assert.equal(terminalNoop.status,200,terminalNoop.body);
    assert.equal(JSON.parse(terminalNoop.body).stageChanged,false);
    assert.deepEqual(await handling(),before);
    const reopened=await api(stageOnlyPath,{outcome:{status:'open'}},cookie,{},'PATCH');
    assert.equal(reopened.status,200,reopened.body);
    assert.notEqual(JSON.parse(reopened.body).stage,terminalStage);
    const repeatedGain=await execute({...terminalDraft,input:{...terminalDraft.input,leadId:stageOnlyId}},randomUUID(),stagesOnly.cookie);
    assert.equal(repeatedGain.status,200,repeatedGain.body);
    assert.equal(JSON.parse(repeatedGain.body).stageChanged,true);
    assert.equal((await grant(permissions)).status,200);
    const revoked=await api('/api/auth/login',{email:readerEmail,password});
    assert.equal((await execute(stageOnly,noChangeKey,revoked.cookie)).status,403);
    return {...command,commandId,receipt,stageId,label};
  } finally {
    assert.equal((await grant(reader.permissions)).status,200);
    for(const {id,version} of drafts){
      const retired=await api('/api/workflows/'+id+'?drafts=1',{version},cookie,{'Idempotency-Key':randomUUID()},'DELETE');
      assert.equal(retired.status,200,retired.body);
    }
  }
}

async function exerciseConditionalWorkflow(api, cookie, password) {
  const name = 'Conversa com condição PostgreSQL';
  const opened = await api('/api/demo/inbound', { name, address: 'condicao-workflow-fixture', body: 'Entrada sintética.' }, cookie);
  assert.equal(opened.status, 201, opened.body);
  const { id: leadId } = JSON.parse(opened.body);
  const loadLead = async () => JSON.parse((await api('/api/leads/' + leadId, undefined, cookie)).body).lead;
  const initial = await loadLead();
  const [stageId] = initial.pipelineStages.find(([id]) => id !== initial.stage);
  const label = 'Etiqueta do ramo falso';
  const graph = { start: 'condition', nodes: [
    { id: 'condition', type: 'condition', field: 'stage', operator: 'equals', value: initial.stage, yes: 'stage', no: 'tag' },
    { id: 'stage', type: 'stage', stageId, next: 'stop' },
    { id: 'tag', type: 'tag', label, next: 'stop' },
    { id: 'stop', type: 'stop' },
  ] };
  const create = nodes => api('/api/workflows', { name, trigger: { type: 'manual' }, graph: { ...graph, nodes } }, cookie,
    { 'Idempotency-Key': randomUUID() });
  const draft = await create(graph.nodes);
  assert.equal(draft.status, 201, draft.body);
  const { id, version } = JSON.parse(draft.body).flow;
  const path = '/api/workflows/' + id + '/run';
  const input = { leadId, version };
  const commandId = randomUUID();
  const execute = (active, key = randomUUID(), endpoint = path, body = input) =>
    api(endpoint, body, active, { 'Idempotency-Key': key });
  const invalid = await create(graph.nodes.map(node => node.id === 'tag'
    ? { id: 'tag', type: 'delay', seconds: 1, next: 'stop' } : node));
  assert.equal(invalid.status, 201, invalid.body);
  const invalidFlow = JSON.parse(invalid.body).flow;
  assert.equal((await execute(cookie, randomUUID(), '/api/workflows/' + invalidFlow.id + '/run',
    { leadId, version: invalidFlow.version })).status, 409);
  const incomplete = await create(graph.nodes.map(node => node.id === 'tag' ? { ...node, label: '' } : node));
  assert.equal(incomplete.status, 201, incomplete.body);
  const incompleteFlow = JSON.parse(incomplete.body).flow;
  assert.equal((await execute(cookie, randomUUID(), '/api/workflows/' + incompleteFlow.id + '/run',
    { leadId, version: incompleteFlow.version })).status, 400);
  const reader = JSON.parse((await api('/api/team', undefined, cookie)).body).members.find(member => member.email === readerEmail);
  const grant = permissions => api('/api/team/' + reader.id, { permissions }, cookie, {}, 'PATCH');
  try {
    assert.equal((await grant(['automations.manage', 'leads.view', 'leads.view_all', 'tags.manage'])).status, 200);
    const tagsOnly = await api('/api/auth/login', { email: readerEmail, password });
    assert.equal((await execute(tagsOnly.cookie)).status, 403);
    assert.equal((await loadLead()).stage, initial.stage);
    const responses = await Promise.all([execute(cookie, commandId), execute(cookie, commandId)]);
    for (const response of responses) assert.equal(response.status, 200, response.body);
    const receipt = JSON.parse(responses[0].body);
    assert.deepEqual(JSON.parse(responses[1].body), receipt);
    assert.equal(receipt.tagSteps, 0);
    assert.equal(receipt.stageChanged, true);
    const moved = await loadLead();
    assert.equal(moved.stage, stageId);
    assert.equal(moved.labels.includes(label), false);
    assert.deepEqual(JSON.parse((await execute(cookie, commandId)).body), receipt);
    const otherBranch = await execute(tagsOnly.cookie);
    assert.equal(otherBranch.status, 200, otherBranch.body);
    const tagReceipt = JSON.parse(otherBranch.body);
    assert.equal(tagReceipt.tagSteps, 1);
    assert.equal(Object.hasOwn(tagReceipt, 'stageChanged'), false);
    assert.equal((await loadLead()).labels.filter(value => value === label).length, 1);
    return { path, input, commandId, receipt, label, stageId };
  } finally {
    assert.equal((await grant(reader.permissions)).status, 200);
    for (const flow of [{ id, version }, invalidFlow, incompleteFlow]) {
      const retired = await api('/api/workflows/' + flow.id + '?drafts=1', { version: flow.version }, cookie,
        { 'Idempotency-Key': randomUUID() }, 'DELETE');
      assert.equal(retired.status, 200, retired.body);
    }
  }
}

async function prepareLocalWorkflowWaits(api,cookie,password,{input:{leadId},stageId}) {
  const reader=JSON.parse((await api('/api/team',undefined,cookie)).body).members.find(member=>member.email===readerEmail);
  const grant=permissions=>api('/api/team/'+reader.id,{permissions},cookie,{},'PATCH');
  const rights=['automations.manage','leads.view','leads.view_all','tags.manage','leads.edit','inbox.view','inbox.reply'];
  assert.equal((await grant(rights)).status,200);
  const actor=await api('/api/auth/login',{email:readerEmail,password});
  assert.equal(actor.status,200,actor.body);
  const opened = await api('/api/demo/inbound', { name: 'Condição na espera PostgreSQL',
    address: 'condicao-espera-fixture', body: 'Entrada sintética.' }, cookie);
  assert.equal(opened.status, 201, opened.body);
  const { id: conditionalLeadId } = JSON.parse(opened.body);
  const conditionalLeadPath = '/api/leads/' + conditionalLeadId;
  const initial = JSON.parse((await api(conditionalLeadPath, undefined, cookie)).body).lead;
  const suppressedAddress='mensagem-suprimida-depois-da-espera';
  const suppressed=await api('/api/demo/inbound',{name:'Aguardando supressão',address:suppressedAddress,
    body:'Entrada sintética.'},cookie);
  assert.equal(suppressed.status,201,suppressed.body);
  const suppressedLeadId=JSON.parse(suppressed.body).id;
  const [conditionalStageId] = initial.pipelineStages.find(([id]) => id !== initial.stage);
  const marker = 'Marcador após agendar';
  const fallback = 'Etiqueta que exige permissão';
  const branch = value => [
    { id: 'condition', type: 'condition', field: 'tag', operator: 'exists', value, yes: 'stage', no: 'tag' },
    { id: 'stage', type: 'stage', stageId: conditionalStageId },
    { id: 'tag', type: 'tag', label: fallback }
  ];
  const messageBody='Mensagem após reiniciar o PostgreSQL.';
  const text={id:'text',type:'message',body:messageBody};
  const messageBranch=[
    {id:'condition',type:'condition',field:'tag',operator:'exists',value:marker,yes:'text',no:'tag'},
    text,{id:'tag',type:'tag',label:fallback}
  ];
  const entries={};
  const shapes=[
    ['accepted',[{id:'tag',type:'tag',label:'Etiqueta após reiniciar 091'}]],
    ['stageOnly',[{id:'stage',type:'stage',stageId}]],
    ['obsolete',[{id:'tag',type:'tag',label:'Etiqueta de revisão retirada'}]],
    ['revoked',[{id:'tag',type:'tag',label:'Etiqueta de ator revogado'}]],
    ['invalid',[{id:'tag',type:'tag',label:'Etiqueta da tentativa revertida',next:'stage'},
      {id:'stage',type:'stage',stageId:'etapa-invalida-091'}]],
    ['branchMoved', branch(marker)],
    ['branchBlocked', branch('Marcador ausente')],
    ['messageMoved', messageBranch],
    ['messageRevoked', [text]],
    ['messageSuppressed', [text]]
  ];
  for(const [key,nodes] of shapes){
    const conditional = nodes[0].type==='condition';
    const draft=await api('/api/workflows',{name:'Espera sintética '+key,trigger:{type:'manual'},
      graph:{start:'wait',nodes:[{id:'wait',type:'delay',seconds:conditional?9:6,next:nodes[0].id},...nodes]}},
    cookie,{'Idempotency-Key':randomUUID()});
    assert.equal(draft.status,201,draft.body);
    const {id,version}=JSON.parse(draft.body).flow;
    entries[key]={id,input:{leadId:key==='messageSuppressed'?suppressedLeadId:conditional?conditionalLeadId:leadId,version},
      commandId:randomUUID(),path:'/api/workflows/'+id+'/run'};
  }
  for(const [key,entry] of Object.entries(entries)){
    const active=key==='revoked'||key==='messageRevoked'||key.startsWith('branch')?actor.cookie:cookie;
    const submit=(commandId)=>api(entry.path,entry.input,active,{'Idempotency-Key':commandId});
    const accepted=await submit(entry.commandId);
    assert.equal(accepted.status,202,accepted.body);
    const wait=JSON.parse(accepted.body);
    assert.equal(wait.waiting,true);
    assert.equal(wait.commandId,entry.commandId);
    if(key==='accepted'){
      const again=await submit(entry.commandId);
      assert.equal(again.status,202,again.body);
      assert.deepEqual(JSON.parse(again.body),wait);
      assert.equal((await submit(randomUUID())).status,409);
      const statusPath=entry.path+'?'+new URLSearchParams(entry.input);
      const visible=await api(statusPath,undefined,cookie);
      assert.equal(visible.status,200,visible.body);
      assert.deepEqual(JSON.parse(visible.body),{receipt:wait});
      const other=await api(statusPath,undefined,actor.cookie);
      assert.equal(other.status,200,other.body);
      assert.deepEqual(JSON.parse(other.body),{receipt:null});
    }
  }
  const retired=await api('/api/workflows/'+entries.obsolete.id+'?drafts=1',{version:entries.obsolete.input.version},cookie,
    {'Idempotency-Key':randomUUID()},'DELETE');
  assert.equal(retired.status,200,retired.body);
  const changed = await api(conditionalLeadPath, { label: { action: 'add', value: marker } }, cookie, {}, 'PATCH');
  assert.equal(changed.status, 200, changed.body);
  const suppression = await api('/api/demo/inbound',{name:'Aguardando supressão',address:suppressedAddress,body:'SAIR'},cookie);
  assert.equal(suppression.status,201,suppression.body);
  assert.equal(JSON.parse(suppression.body).id,suppressedLeadId);
  const partialRights = rights.filter(value => !['tags.manage','inbox.reply'].includes(value));
  assert.equal((await grant(partialRights)).status, 200);
  const partialActor = await api('/api/auth/login', { email: readerEmail, password });
  assert.equal(partialActor.status, 200, partialActor.body);
  const nextSchedule = await api(entries.branchMoved.path, entries.branchMoved.input, partialActor.cookie,
    { 'Idempotency-Key': randomUUID() });
  assert.equal(nextSchedule.status, 403, nextSchedule.body);
  return {entries,reader,conditionalLeadPath,conditionalStageId,fallback,partialRights,messageBody};
}

async function verifyWorkflowWaitRestart({dataDirectory,pool,password,
  fixture:{entries,reader,conditionalLeadPath,conditionalStageId,fallback,messageBody}}) {
  const expectedStates=[entries.accepted.commandId,entries.stageOnly.commandId,entries.branchMoved.commandId,entries.messageMoved.commandId].sort();
  const read=()=>withWorkspaceTransaction(pool,'default',async tx=>(await tx.query(`
    SELECT command_id,state,due_at,attempt_count FROM crm.operation_workflow_local_waits WHERE command_id=ANY($1::uuid[])`,
  [Object.values(entries).map(value=>value.commandId)])).rows);
  const before=await read();
  assert.equal(before.length,Object.keys(entries).length);
  assert.ok(before.some(row=>row.command_id===entries.accepted.commandId&&row.state==='pending'));
  assert.ok(before.some(row=>row.command_id===entries.branchMoved.commandId&&row.state==='pending'));
  assert.ok(before.some(row=>row.command_id===entries.messageMoved.commandId&&row.state==='pending'));
  await withServer(dataDirectory,null,async api=>{
    const latestDue=Math.max(...before.map(row=>Number(row.due_at)));
    const drainTime=Math.max(0,latestDue-Date.now())+1000*before.length+5000;
    try { await until(async()=>(await read()).every(row=>row.state!=='pending'),drainTime); }
    catch (cause) {
      const incomplete=(await read()).filter(row=>row.state==='pending').map(row=>{
        const scenario=Object.entries(entries).find(([,entry])=>entry.commandId===row.command_id)?.[0];
        return `${scenario} (${row.attempt_count} tentativas de recuperação)`;
      });
      throw new Error('A fila de teste ainda contém ' + incomplete.join(', '),{cause});
    }
    const rows=await read();
    assert.deepEqual(rows.filter(row=>row.state==='applied').map(row=>row.command_id).sort(),expectedStates);
    const blocked = rows.filter(row=>row.state==='blocked').map(row=>row.command_id);
    assert.equal(blocked.length,6);
    assert.ok(blocked.includes(entries.branchBlocked.commandId));
    assert.ok(blocked.includes(entries.messageRevoked.commandId));
    assert.ok(blocked.includes(entries.messageSuppressed.commandId));
    const {cookie}=await api('/api/auth/login',{email:ownerEmail,password});
    const replay=entry=>api(entry.path,entry.input,cookie,{'Idempotency-Key':entry.commandId});
    const accepted=await replay(entries.accepted);
    assert.equal(accepted.status,200,accepted.body);
    entries.accepted.receipt=JSON.parse(accepted.body);
    assert.equal(entries.accepted.receipt.tagSteps,1);
    assert.deepEqual(JSON.parse((await replay(entries.accepted)).body),entries.accepted.receipt);
    const discovered=await api(entries.accepted.path+'?'+new URLSearchParams(entries.accepted.input),undefined,cookie);
    assert.equal(discovered.status,200,discovered.body);
    assert.deepEqual(JSON.parse(discovered.body),{receipt:entries.accepted.receipt});
    const stage=await replay(entries.stageOnly);
    assert.equal(stage.status,200,stage.body);
    assert.equal(JSON.parse(stage.body).stageChanged,false);
    for(const key of ['obsolete','invalid','messageSuppressed']){
      const blocked=await replay(entries[key]);
      assert.equal(blocked.status,200,blocked.body);
      assert.equal(JSON.parse(blocked.body).blocked,true);
    }
    const result=await api('/api/leads/'+entries.accepted.input.leadId,undefined,cookie);
    assert.equal(result.status,200,result.body);
    const {labels}=JSON.parse(result.body).lead;
    assert.equal(labels.filter(label=>label==='Etiqueta após reiniciar 091').length,1);
    assert.ok(!labels.some(label=>['Etiqueta de revisão retirada','Etiqueta de ator revogado','Etiqueta da tentativa revertida'].includes(label)));
    const actor = await api('/api/auth/login', { email: readerEmail, password });
    const moved = entries.branchMoved;
    const status = await api(moved.path + '?' + new URLSearchParams(moved.input), undefined, actor.cookie);
    assert.equal(status.status, 200, status.body);
    moved.receipt = JSON.parse(status.body).receipt;
    assert.equal(moved.receipt.stageChanged, true);
    assert.equal(moved.receipt.tagSteps, 0);
    const post = await api(moved.path, moved.input, actor.cookie, { 'Idempotency-Key': moved.commandId });
    assert.deepEqual(JSON.parse(post.body), moved.receipt);
    const conditional = JSON.parse((await api(conditionalLeadPath, undefined, cookie)).body).lead;
    assert.equal(conditional.stage, conditionalStageId);
    assert.equal(conditional.labels.includes(fallback), false);
    const recorded=await replay(entries.messageMoved);
    assert.equal(recorded.status,200,recorded.body);
    entries.messageMoved.receipt=JSON.parse(recorded.body);
    assert.deepEqual(JSON.parse((await replay(entries.messageMoved)).body),entries.messageMoved.receipt);
    const history=JSON.parse((await api(conditionalLeadPath,undefined,cookie)).body).messages;
    const outbound=history.filter(message=>message.direction==='out');
    assert.equal(outbound.length,1);
    assert.deepEqual([outbound[0].id,outbound[0].body,outbound[0].sender_kind],
      [entries.messageMoved.receipt.messageId,messageBody,'automation']);
    const restrictedHistory=JSON.parse((await api('/api/leads/'+entries.messageSuppressed.input.leadId,undefined,cookie)).body).messages;
    assert.equal(restrictedHistory.filter(message=>message.direction==='out').length,0);
    assert.equal((await api('/api/team/'+reader.id,{permissions:reader.permissions},cookie,{},'PATCH')).status,200);
    for(const [key,{id,input:{version}}] of Object.entries(entries)){
      if(key==='obsolete'||(key==='accepted'&&process.env.CRM_TEST_RUNTIME_RESTORE==='1'))continue;
      const retired=await api('/api/workflows/'+id+'?drafts=1',{version},cookie,{'Idempotency-Key':randomUUID()},'DELETE');
      assert.equal(retired.status,200,retired.body);
    }
  },{demoWriter:true});
}

async function verifyHttpCompanyArchive(api,cookie,expected,native,{documentRemoved=false}={}){
  const result=await api('/api/company-profile',undefined,cookie);
  assert.equal(result.status,200,result.body);
  const catalog=JSON.parse(result.body);
  assert.equal(catalog.archiveOnly,false);
  assert.equal(catalog.storage,'postgres');
  assert.equal(catalog.profileWritable,true);
  assert.equal(catalog.filesWritable,true);
  if(native)assert.deepEqual(catalog.profile,native);
  else{
    assert.equal(catalog.profile.name,expected.profile.name);
    assert.equal(catalog.profile.website,expected.profile.website);
    assert.equal(catalog.profile.guidelines,expected.profile.guidelines);
    assert.equal(catalog.profile.shareWithAgents,true);
    assert.equal(catalog.profile.originalShareWithAgents,true);
    assert.equal(catalog.profile.publicationPaused,true);
    assert.equal(catalog.profile.version,0);
  }
  assert.equal(catalog.profile.logoId,native?native.logoId:expected.logo.id);
  assert.doesNotMatch(result.body,/base64|updatedBy|sourceManifest|ciphertext/);
  const archivedDocuments=catalog.files.filter(file=>file.kind==='document'&&file.archived);
  assert.deepEqual(archivedDocuments.map(file=>[file.id,file.name,file.characters]),
    documentRemoved?[]:[[expected.file.id,expected.file.name,expected.file.characters]]);
  const download=await api('/api/company-files/'+expected.file.id+'/download?inline=1',undefined,cookie);
  assert.equal(download.status,documentRemoved?404:200,download.body);
  if(!documentRemoved){
    assert.equal(download.headers.get('content-type'),'application/octet-stream');
    assert.equal(download.headers.get('cache-control'),'private, no-store');
    assert.match(download.headers.get('content-disposition'),/^attachment;/);
    assert.equal(download.body,expected.text);
  }
  const image=await api('/api/company-files/'+expected.logo.id+'/download?inline=1',undefined,cookie);
  assert.equal(image.status,200,image.body);
  assert.equal(image.headers.get('content-type'),'image/png');
  assert.match(image.headers.get('content-disposition'),/^inline;/);
  assert.deepEqual(image.bytes,expected.logoBytes);
  const unknown=await api('/api/company-files/'+randomUUID()+'/download',undefined,cookie);
  assert.equal(unknown.status,404,unknown.body);
}

async function exerciseNativeCompanyMaterials(api,password,fixture,profile,peerId){
  const owner=await api('/api/auth/login',{email:ownerEmail,password});
  assert.equal(owner.status,200,owner.body);
  const upload=(payload,key=randomUUID(),cookie=owner.cookie)=>api('/api/company-files',payload,cookie,{'Idempotency-Key':key},'POST');
  const remove=(id,key=randomUUID(),cookie=owner.cookie)=>api('/api/company-files/'+id,undefined,cookie,{'Idempotency-Key':key},'DELETE');
  const filePath=id=>'/api/company-files/'+id+'/download';
  const text='Documento novo cifrado do perfil empresarial.';
  const body={name:'Material nativo de validação.txt',kind:'document',mime:'text/plain',data:Buffer.from(text).toString('base64')};
  const operation=randomUUID();
  const pair=await Promise.all([upload(body,operation),upload(body,operation)]);
  for(const response of pair)assert.equal(response.status,201,response.body);
  const stored=JSON.parse(pair[0].body);
  assert.deepEqual(JSON.parse(pair[1].body),stored);
  const deduplicated=await upload({...body,name:'Mesmo conteúdo em outro nome.txt'});
  assert.equal(deduplicated.status,201,deduplicated.body);
  assert.deepEqual(JSON.parse(deduplicated.body).file,stored.file);
  assert.equal((await upload({...body,name:'Chave repetida com outro nome.txt'},operation)).status,409);
  const sameArchive=await upload({...body,data:Buffer.from(fixture.text).toString('base64')});
  assert.equal(sameArchive.status,201,sameArchive.body);
  assert.equal(JSON.parse(sameArchive.body).file.id,fixture.file.id);
  const document=await api(filePath(stored.file.id)+'?inline=1',undefined,owner.cookie);
  assert.equal(document.status,200,document.body);
  assert.equal(document.body,text);
  assert.equal(document.headers.get('content-type'),'application/octet-stream');
  const logoBytes=Buffer.concat([fixture.logoBytes,Buffer.from('logo-sintetico-v2')]);
  const logoInput={name:'Logotipo nativo.png',kind:'logo',mime:'image/png',data:logoBytes.toString('base64'),profileVersion:profile.version};
  assert.equal((await upload({...logoInput,profileVersion:0})).status,409);
  const logoKey=randomUUID();
  const newLogo=await upload(logoInput,logoKey);
  assert.equal(newLogo.status,201,newLogo.body);
  const logo=JSON.parse(newLogo.body);
  assert.equal(logo.profile.logoId,logo.file.id);
  assert.equal(logo.profile.version,profile.version+1);
  assert.equal((await upload({...logoInput,profileVersion:profile.version+1},logoKey)).status,409);
  const opened=await api(filePath(logo.file.id)+'?inline=1',undefined,owner.cookie);
  assert.equal(opened.status,200,opened.body);
  assert.equal(opened.headers.get('content-type'),'image/png');
  assert.deepEqual(opened.bytes,logoBytes);
  const readOnly=await api('/api/auth/login',{email:readerEmail,password});
  assert.equal((await remove(stored.file.id,randomUUID(),readOnly.cookie)).status,403);
  const peer=await api('/api/auth/login',{email:ownerEmail,password,workspaceId:peerId});
  assert.equal((await api(filePath(stored.file.id),undefined,peer.cookie)).status,404);
  const removeKey=randomUUID();
  const removed=await remove(logo.file.id,removeKey);
  assert.equal(removed.status,200,removed.body);
  const result=JSON.parse(removed.body);
  assert.equal(result.profile.logoId,null);
  assert.equal(result.profile.version,logo.profile.version+1);
  assert.deepEqual(JSON.parse((await remove(logo.file.id,removeKey)).body),result);
  assert.equal((await api(filePath(logo.file.id),undefined,owner.cookie)).status,404);
  assert.equal((await remove(fixture.file.id)).status,200);
  assert.equal((await api(filePath(fixture.file.id),undefined,owner.cookie)).status,404);
  return {document:stored.file,text,profile:result.profile,removedLogoId:logo.file.id};
}

async function exerciseNativeCompanyProfile(api,pool,keyProvider,password,fixture,peerId){
  const owner=await api('/api/auth/login',{email:ownerEmail,password});
  assert.equal(owner.status,200,owner.body);
  const save=(input,key=randomUUID(),cookie=owner.cookie)=>api('/api/company-profile',input,cookie,{'Idempotency-Key':key},'PUT');
  const original={name:'Empresa com perfil PostgreSQL revisado',version:0};
  const key=randomUUID();
  const twins=await Promise.all([save(original,key),save(original,key)]);
  for(const response of twins)assert.equal(response.status,200,response.body);
  const saved=JSON.parse(twins[0].body).profile;
  assert.deepEqual(JSON.parse(twins[1].body),{profile:saved});
  assert.equal(saved.version,1);
  assert.equal(saved.logoId,fixture.logo.id);
  assert.equal(saved.guidelines,fixture.profile.guidelines);
  assert.equal(saved.shareWithAgents,true);
  assert.equal(saved.publicationPaused,true);
  assert.equal((await save({...original,name:'Chave usada novamente'},key)).status,409);
  assert.equal((await save(original)).status,409);
  assert.equal((await save({version:1,website:'http://empresa.example.test/'})).status,400);
  assert.equal((await save({version:1,logoId:fixture.file.id})).status,400);
  const edited=await save({version:1,services:['Serviço protegido no PostgreSQL','Consultoria de validação'],shareWithAgents:false});
  assert.equal(edited.status,200,edited.body);
  const current=JSON.parse(edited.body).profile;
  assert.equal(current.version,2);
  assert.equal(current.services,'Serviço protegido no PostgreSQL\nConsultoria de validação');
  assert.equal(current.shareWithAgents,false);
  assert.equal(current.publicationPaused,true);
  const replay=await save(original,key);
  assert.deepEqual(JSON.parse(replay.body),{profile:current});
  const reader=await api('/api/auth/login',{email:readerEmail,password});
  assert.equal((await save({version:2,name:'Mudança sem acesso'},randomUUID(),reader.cookie)).status,403);
  const peer=await api('/api/auth/login',{email:ownerEmail,password,workspaceId:peerId});
  assert.equal(peer.status,200,peer.body);
  const peerCatalog=await api('/api/company-profile',undefined,peer.cookie);
  assert.equal(peerCatalog.status,200,peerCatalog.body);
  assert.equal(JSON.parse(peerCatalog.body).profile.version,0);
  const evidence=await withWorkspaceTransaction(pool,'default',tx=>tx.query(`SELECT c.archive_source_manifest_sha256 IS NOT NULL AS archived,
    r.logo_source_manifest_sha256 IS NOT NULL AS logo,r.revision::int,r.actor_user_id FROM crm.operation_company_profiles c JOIN crm.operation_company_profile_revisions r
      USING (workspace_id) ORDER BY r.revision`));
  assert.deepEqual(evidence.rows,[1,2].map(revision=>({archived:true,logo:true,revision,actor_user_id:'owner'})));
  const currentKeys={...keyProvider,getKey(scope){
    return scope.purpose==='company-profile'?null:keyProvider.getKey(scope);
  }};
  const archive=createCompanyArchive({pool,keyProvider:currentKeys});
  const profile=createOperationCompanyProfile(currentKeys);
  const profileWithoutHistoricalKey=await withWorkspaceTransaction(pool,'default',tx=>archive.readCatalogInTransaction(tx,'default',{
    includeProfile:true,readPreferredProfile:logos=>profile.readInTransaction(tx,'default',id=>logos.get(id))
  }));
  assert.deepEqual(profileWithoutHistoricalKey.profile,current);
  return current;
}

const eventExportPath = event => '/api/calendar-events/'+encodeURIComponent(event.id)+'/export';

function readCalendarExport(response,filename) {
  assert.equal(response.status,200,response.body);
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal(response.headers.get('content-type'),'text/calendar; charset=utf-8');
  assert.equal(response.headers.get('content-disposition'),'attachment; filename="'+filename+'"');
  assert.equal(Number(response.headers.get('content-length')),response.bytes.length);
  assert.ok(response.body.split('\r\n').every(line=>Buffer.byteLength(line)<=75));
  assert.doesNotMatch(response.body.replaceAll('\r\n',''),/[\r\n]/);
  const {events,errors}=parseIcs(response.body);
  assert.deepEqual(errors,[]);
  return events;
}

function verifyCalendarEventExport(response,event,uid=event.id+'@followleadz-crm') {
  const events=readCalendarExport(response,'compromisso.ics');
  assert.equal(events.length,1);
  const [exported]=events;
  assert.deepEqual([exported.title,exported.description,exported.start,exported.end,exported.status],
    [event.title,event.description??'',new Date(Math.floor(Date.parse(event.start)/1000)*1000).toISOString(),
      new Date(Math.ceil(Date.parse(event.end)/1000)*1000).toISOString(),event.status]);
  assert.deepEqual(exported.attendees.map(({email,name})=>({email,name})),event.attendees.map(({email,name})=>({email,name:name||email})));
  assert.equal(exported.icsUid,uid);
  return exported.icsUid;
}

async function verifyHttpCalendarArchive(api, cookie, expected) {
  const directory = await api('/api/calendars', undefined, cookie);
  assert.equal(directory.status, 200, directory.body);
  const { archiveOnly, calendars } = JSON.parse(directory.body);
  assert.equal(archiveOnly, false);
  assert.deepEqual(calendars.filter(calendar => calendar.archived).map(calendar => [calendar.id, calendar.name, calendar.writable]),
    [[expected.id, expected.name, false]]);
  const query = new URLSearchParams({ calendarId: expected.id, from: expected.event.start, to: expected.event.end });
  const list = await api('/api/calendar-events?' + query, undefined, cookie);
  assert.equal(list.status, 200, list.body);
  const payload = JSON.parse(list.body);
  assert.deepEqual(payload.events.map(event => [event.id, event.title, event.description, event.attendees]),
    [[expected.event.id, expected.event.title, expected.event.description, expected.event.attendees]]);
  const detail = await api('/api/calendar-events/' + expected.event.id, undefined, cookie);
  assert.equal(detail.status, 200, detail.body);
  assert.deepEqual(JSON.parse(detail.body).event, payload.events[0]);
  assert.equal(Object.hasOwn(payload.events[0],'icsUid'),false);
  verifyCalendarEventExport(await api(eventExportPath(payload.events[0]),undefined,cookie),payload.events[0],expected.event.icsUid);
  const archiveExport='/api/calendars/'+expected.id+'/export?'+new URLSearchParams({from:expected.event.start,to:expected.event.end});
  const restoredEvents=readCalendarExport(await api(archiveExport,undefined,cookie),'agenda.ics');
  assert.deepEqual(restoredEvents.map(row=>[row.icsUid,row.title]),[[expected.event.icsUid,expected.event.title]]);
  const transcripts = await api('/api/transcripts?' + new URLSearchParams({ eventId: expected.event.id }), undefined, cookie);
  assert.equal(transcripts.status, 200, transcripts.body);
  const summaries = JSON.parse(transcripts.body);
  assert.equal(summaries.archiveOnly, true);
  assert.deepEqual(summaries.transcripts.map(row => [row.id,row.title,row.text]), [[expected.transcript.id, expected.transcript.title, '']]);
  const opened = await api('/api/transcripts/' + expected.transcript.id, undefined, cookie);
  assert.equal(opened.status, 200, opened.body);
  const full = JSON.parse(opened.body).transcript;
  assert.equal(full.nextAfter,127);
  assert.equal(full.incomplete,false);
  assert.deepEqual(full.chunks.map(row => row.sequence), Array.from({length:128},(_,index)=>index));
  assert.equal(full.text, expected.transcript.chunks.slice(0,128).map(chunk => chunk.text).join('\n\n'));
  const next = await api('/api/transcripts/' + expected.transcript.id + '?after=' + full.nextAfter, undefined, cookie);
  assert.equal(next.status,200,next.body);
  const last = JSON.parse(next.body).transcript;
  assert.equal(last.nextAfter,null);
  assert.deepEqual(last.chunks,expected.transcript.chunks.slice(128).map(chunk => ({ ...chunk })));
  assert.doesNotMatch(opened.body, /sessionKey|effectsPaused|receipt/);
}

async function exerciseNativeCalendarWrites(api, pool, password, archived, peerId) {
  const login = email => api('/api/auth/login', { email, password });
  const owner = await login(ownerEmail);
  assert.equal(owner.status, 200, owner.body);
  const base = { name: 'Agenda nativa cifrada do CRM', timezone: 'America/Sao_Paulo', color: '#228844', shared: true };
  const command = randomUUID();
  const send = (method, id, input, cookie = owner.cookie, key = randomUUID()) => api('/api/calendars' + (id ? '/' + id : ''),
    input, cookie, { 'Idempotency-Key': key }, method);
  const [left, right] = await Promise.all([send('POST', null, base, owner.cookie, command), send('POST', null, base, owner.cookie, command)]);
  for (const result of [left,right]) assert.equal(result.status, 201, result.body);
  const created = JSON.parse(left.body).calendar;
  assert.deepEqual(JSON.parse(right.body).calendar, created);
  assert.equal(created.version, 1);
  assert.equal(created.syncEnabled, false);
  assert.equal(created.writable, true);
  assert.equal((await send('POST', null, { ...base, name: 'Outra agenda' }, owner.cookie, command)).status, 409);
  assert.equal((await send('POST', null, { ...base, timezone: 'Fuso inválido' })).status, 400);
  assert.equal((await send('POST', null, { ...base, provider: 'connector' })).status, 409);
  assert.equal((await send('PATCH', archived.id, { version: 1, name: 'Arquivo alterado' })).status, 404);
  assert.equal((await send('DELETE', randomUUID(), { version: 1 })).status, 404);
  const peer = await api('/api/auth/login', { email: ownerEmail, password, workspaceId: peerId });
  assert.equal(peer.status, 200, peer.body);
  assert.equal((await api('/api/calendars/' + created.id, undefined, peer.cookie)).status, 404);
  assert.equal((await send('PATCH', created.id, { version: 1, shared: false }, peer.cookie)).status, 404);

  const team = JSON.parse((await api('/api/team', undefined, owner.cookie)).body).members;
  const reader = team.find(member => member.email === readerEmail);
  const permissions = [...new Set([...reader.permissions, 'calendar.view', 'calendar.manage'])];
  const updateReader = value => api('/api/team/' + reader.id, { permissions: value }, owner.cookie, {}, 'PATCH');
  assert.equal((await updateReader(permissions)).status, 200);
  try {
    const viewer = await login(readerEmail);
    const seen = await api('/api/calendars/' + created.id, undefined, viewer.cookie);
    assert.equal(seen.status, 200, seen.body);
    assert.equal(JSON.parse(seen.body).calendar.writable, false);
    assert.equal((await send('PATCH', created.id, { version: 1, name: 'Nome de visitante' }, viewer.cookie)).status, 404);
    assert.equal((await send('POST', null, { ...base, ownerUserId: 'owner' }, viewer.cookie)).status, 403);
    const revisions = await Promise.all([
      send('PATCH', created.id, { version: 1, shared: false, color: '#993377' }),
      send('PATCH', created.id, { version: 1, shared: false, timezone: 'America/New_York' })
    ]);
    assert.deepEqual(revisions.map(result => result.status).sort(), [200,409]);
    const edited = JSON.parse(revisions.find(result => result.status===200).body).calendar;
    assert.equal(edited.version, 2);
    assert.equal((await api('/api/calendars/' + created.id, undefined, viewer.cookie)).status, 404);
    const old = await send('POST', null, base, owner.cookie, command);
    assert.deepEqual(JSON.parse(old.body).calendar, edited);
    const ended = await send('DELETE', created.id, { version: 2 });
    assert.equal(ended.status, 200, ended.body);
    const inactive = JSON.parse(ended.body).calendar;
    assert.equal(inactive.version, 3);
    assert.equal(inactive.active, false);
    await withWorkspaceTransaction(pool, 'default', async tx => {
      assert.deepEqual((await tx.query(`SELECT revision::int,actor_user_id FROM crm.operation_calendar_revisions
        WHERE calendar_id=$1 ORDER BY revision`, [created.id])).rows,
      [1,2,3].map(revision => ({ revision, actor_user_id: 'owner' })));
    });
    return inactive;
  } finally { assert.equal((await updateReader(reader.permissions)).status, 200); }
}

async function exerciseNativeEventWrites(api, pool, password, peerId) {
  const owner=await api('/api/auth/login',{email:ownerEmail,password});
  assert.equal(owner.status,200,owner.body);
  const command=(path,input,method='POST',key=randomUUID(),cookie=owner.cookie)=>
    api(path,input,cookie,{'Idempotency-Key':key},method);
  const calendar=await command('/api/calendars',{name:'Agenda nativa de intervalos cifrados',shared:true});
  assert.equal(calendar.status,201,calendar.body);
  const calendarId=JSON.parse(calendar.body).calendar.id;
  const draft={calendarId,leadId:'2',title:'Hora nativa protegida do CRM',
    description:'Pauta sintética protegida do compromisso.\nDiscussão, revisão; com ' + 'acentuação '.repeat(12),
    timezone:'America/Sao_Paulo',start:'2027-03-02T15:00:00.000Z',end:'2027-03-02T16:00:00.000Z',
    attendees:[{name:'Pessoa "sintética"; edição ^',email:'agenda-nativa@example.test'}],meetingUrl:'https://meet.example.test/validacao'};
  const keys=[randomUUID(),randomUUID()];
  const create=(input,key)=>command('/api/calendar-events',input,'POST',key);
  const simultaneous=await Promise.all(keys.map(key=>create(draft,key)));
  assert.deepEqual(simultaneous.map(result=>result.status).sort(),[201,409]);
  assert.equal(JSON.parse(simultaneous.find(result=>result.status===409).body).code,'calendar_conflict');
  const winner=simultaneous.findIndex(result=>result.status===201);
  const event=JSON.parse(simultaneous[winner].body).event;
  const replay=await create(draft,keys[winner]);
  assert.deepEqual(JSON.parse(replay.body).event,event);
  assert.equal(event.version,1);
  assert.equal(event.leadId,2);
  assert.equal(event.writable,true);
  const download=eventExportPath(event);
  const exportedUid=verifyCalendarEventExport(await api(download,undefined,owner.cookie),event);
  const separate=await create({...draft,leadId:null,title:'Compromisso adjacente no PostgreSQL',
    start:'2027-03-02T16:00:00.200Z',end:'2027-03-02T16:00:00.700Z'});
  assert.equal(separate.status,201,separate.body);
  const short=JSON.parse(separate.body).event;
  verifyCalendarEventExport(await api(eventExportPath(short),undefined,owner.cookie),short);
  const period='/api/calendars/'+calendarId+'/export';
  const selection=period+'?'+new URLSearchParams({from:draft.start,to:'2027-03-02T18:00:00.000Z'});
  const verifyPeriod=async (cookie,expected,extraHeaders={})=>{
    const result=readCalendarExport(await api(selection,undefined,cookie,extraHeaders),'agenda.ics');
    assert.deepEqual(result.map(item=>[item.icsUid,item.title,item.status]),
      expected.map(item=>[item.id+'@followleadz-crm',item.title,item.status]));
  };
  assert.equal((await api(period,undefined,owner.cookie)).status,400);
  assert.equal((await api('/api/calendars/%E5%B8%82%2Farchive/export?'+new URLSearchParams({from:draft.start,to:draft.end}),undefined,owner.cookie)).status,404);
  const early=period+'?'+new URLSearchParams({from:'0005-01-01T00:00:00Z',to:'0005-01-02T00:00:00Z'});
  const emptyPeriod=await api(early,undefined,owner.cookie);
  assert.equal(emptyPeriod.status,404);
  assert.match(emptyPeriod.body,/Nenhum compromisso visível/);
  assert.equal((await api(period+'?from=2027-03-02T18:00:00Z&to=2028-04-15T00:00:00Z',undefined,owner.cookie)).status,400);
  assert.equal((await api(period+'?from=2027-03-02T18:00:00Z&to=2027-03-02T15:00:00Z',undefined,owner.cookie)).status,400);
  await verifyPeriod(owner.cookie,[event,short]);
  const eventPath='/api/calendar-events/'+event.id;
  const revised=await command(eventPath,{version:1,location:'Sala de validação PostgreSQL'},'PATCH');
  assert.equal(revised.status,200,revised.body);
  assert.equal(JSON.parse(revised.body).event.version,2);
  const stale=await command(eventPath,{version:1,title:'Revisão fora da ordem'},'PATCH');
  assert.equal(stale.status,409,stale.body);
  const listPath='/api/calendar-events?'+new URLSearchParams({calendarId,from:draft.start,to:draft.end});
  const list=await api(listPath,undefined,owner.cookie);
  assert.equal(list.status,200,list.body);
  assert.deepEqual(JSON.parse(list.body).events,[JSON.parse(revised.body).event]);
  const peer=await api('/api/auth/login',{email:ownerEmail,password,workspaceId:peerId});
  assert.equal(peer.status,200,peer.body);
  assert.equal((await api(eventPath,undefined,peer.cookie)).status,404);
  assert.equal((await api(download,undefined,peer.cookie)).status,404);
  assert.equal((await api(download,undefined,owner.cookie,{'X-Workspace-Id':peerId})).status,409);
  assert.equal((await api(selection,undefined,peer.cookie)).status,404);
  assert.equal((await api(selection,undefined,owner.cookie,{'X-Workspace-Id':peerId})).status,409);
  const team=JSON.parse((await api('/api/team',undefined,owner.cookie)).body).members;
  const reader=team.find(member=>member.email===readerEmail);
  const editPermissions=permissions=>api('/api/team/'+reader.id,{permissions},owner.cookie,{},'PATCH');
  assert.equal((await editPermissions([...new Set([...reader.permissions,'calendar.view','calendar.manage'])])).status,200);
  const availability='/api/calendars/'+calendarId+'/availability?'+new URLSearchParams({start:draft.start,end:draft.end});
  try{
    const restricted=await api('/api/auth/login',{email:readerEmail,password});
    assert.equal(restricted.status,200,restricted.body);
    assert.equal((await api(eventPath,undefined,restricted.cookie)).status,404);
    assert.equal((await api(download,undefined,restricted.cookie)).status,404);
    await verifyPeriod(restricted.cookie,[short]);
    const filtered=await api(listPath,undefined,restricted.cookie);
    assert.equal(filtered.status,200,filtered.body);
    assert.deepEqual(JSON.parse(filtered.body).events,[]);
    const busy=await api(availability,undefined,restricted.cookie);
    assert.equal(busy.status,200,busy.body);
    assert.deepEqual(JSON.parse(busy.body),{available:false,conflicts:[{start:draft.start,end:draft.end,title:'Ocupado'}]});
    assert.equal((await api(availability+'&excludeId='+event.id,undefined,restricted.cookie)).status,404);
    const personal=await command('/api/calendars',{name:'Agenda pessoal de validação'},'POST',randomUUID(),restricted.cookie);
    assert.equal(personal.status,201,personal.body);
    const delegated=await create({...draft,calendarId:JSON.parse(personal.body).calendar.id,leadId:null,title:'Compromisso inserido pelo gestor'});
    assert.equal(delegated.status,201,delegated.body);
    const delegatedPath='/api/calendar-events/'+JSON.parse(delegated.body).event.id;
    const visible=await api(delegatedPath,undefined,restricted.cookie);
    assert.equal(visible.status,200,visible.body);
    assert.equal(JSON.parse(visible.body).event.writable,false);
    assert.equal((await command(delegatedPath,{version:1},'DELETE',randomUUID(),restricted.cookie)).status,404);
    const personalId=JSON.parse(personal.body).calendar.id;
    const ownDraft={...draft,calendarId:personalId,leadId:null,title:'Compromisso de integrante da equipe',
      start:'2027-03-03T15:00:00.000Z',end:'2027-03-03T16:00:00.000Z'};
    const own=await command('/api/calendar-events',ownDraft,'POST',randomUUID(),restricted.cookie);
    assert.equal(own.status,201,own.body);
    const ownId=JSON.parse(own.body).event.id;
    assert.equal((await editPermissions([...new Set([...reader.permissions.filter(cap=>cap!=='calendar.manage'),'calendar.view'])])).status,200);
    const viewing=await api('/api/auth/login',{email:readerEmail,password});
    const ownRead=await api('/api/calendar-events/'+ownId,undefined,viewing.cookie);
    assert.equal(ownRead.status,200,ownRead.body);
    assert.equal(JSON.parse(ownRead.body).event.writable,false);
    const ownEvent=JSON.parse(ownRead.body).event;
    verifyCalendarEventExport(await api(eventExportPath(ownEvent),undefined,viewing.cookie),ownEvent);
    const ownAvailability='/api/calendars/'+personalId+'/availability?'+new URLSearchParams({start:ownDraft.start,end:ownDraft.end,excludeId:ownId});
    assert.equal((await api(ownAvailability,undefined,viewing.cookie)).status,404);
  }finally{assert.equal((await editPermissions(reader.permissions)).status,200);}
  const selfExcluded=await api(availability+'&excludeId='+event.id,undefined,owner.cookie);
  assert.deepEqual(JSON.parse(selfExcluded.body),{available:true,conflicts:[]});
  const inactivate=await command('/api/calendars/'+calendarId,{version:1,active:false},'PATCH');
  assert.equal(inactivate.status,200,inactivate.body);
  assert.equal((await create({...draft,start:'2027-03-06T15:00:00.000Z',end:'2027-03-06T16:00:00.000Z'})).status,409);
  const cancelled=await command(eventPath,{version:2},'DELETE');
  assert.equal(cancelled.status,200,cancelled.body);
  const saved=JSON.parse(cancelled.body).event;
  assert.equal(saved.status,'cancelled');
  assert.equal(saved.version,3);
  assert.equal(verifyCalendarEventExport(await api(download,undefined,owner.cookie),saved),exportedUid);
  await verifyPeriod(owner.cookie,[saved,short]);
  const free=await api(availability,undefined,owner.cookie);
  assert.deepEqual(JSON.parse(free.body),{available:true,conflicts:[]});
  await withWorkspaceTransaction(pool,'default',async tx=>{
    const {rows}=await tx.query(`SELECT revision::int FROM crm.operation_calendar_event_revisions WHERE event_id=$1 ORDER BY revision`,[event.id]);
    assert.deepEqual(rows.map(row=>row.revision),[1,2,3]);
  });
  return saved;
}

async function exerciseNativeIcsImports(api,pool,password,peerId) {
  const owner=await api('/api/auth/login',{email:ownerEmail,password});
  const command=(path,input,method='POST',cookie=owner.cookie)=>
    api(path,input,cookie,{'Idempotency-Key':randomUUID()},method);
  const create=async name=>{
    const response=await command('/api/calendars',{name,timezone:'America/Sao_Paulo'});
    assert.equal(response.status,201,response.body);
    return JSON.parse(response.body).calendar;
  };
  const calendar=await create('Agenda iCalendar nativa para restauro');
  const fresh=await create('Agenda iCalendar sem lote parcial');
  const endpoint='/api/calendars/'+calendar.id+'/import';
  const first={icsUid:'privado-uid-importado-098\\native@example.test',title:'Visita provisória iCalendar PostgreSQL',
    description:'Pauta preservada no iCalendar.',status:'tentative',start:'2027-04-05T14:00:00Z',end:'2027-04-05T14:45:00Z'};
  const second={icsUid:'segundo-uid-098@example.test',title:'Visita iCalendar posterior',
    status:'scheduled',start:'2027-04-05T15:00:00Z',end:'2027-04-05T15:45:00Z'};
  const importFile=(events,path=endpoint,cookie=owner.cookie)=>command(path,{content:eventsToIcs(events)},'POST',cookie);
  const reader=await api('/api/auth/login',{email:leadsOnlyEmail,password});
  assert.equal((await importFile([first],endpoint,reader.cookie)).status,403);
  const peer=await api('/api/auth/login',{email:ownerEmail,password,workspaceId:peerId});
  assert.equal((await importFile([first],endpoint,peer.cookie)).status,404);
  const replies=await Promise.all([importFile([first,second]),importFile([first,second])]);
  for(const reply of replies)assert.equal(reply.status,200,reply.body);
  const [initial,repeated]=replies.map(reply=>JSON.parse(reply.body)).sort((left,right)=>right.imported-left.imported);
  assert.deepEqual([initial.imported,initial.unchanged,repeated.imported,repeated.unchanged],[2,0,0,2]);
  assert.deepEqual(initial.events,repeated.events);
  assert.doesNotMatch(replies[0].body,/privado-uid-importado-098|icsSource/);
  const event=initial.events[0],detail='/api/calendar-events/'+event.id;
  const edit=await command(detail,{version:1,description:'Anotação local depois da importação.'},'PATCH');
  assert.equal(edit.status,200,edit.body);
  const retained=await importFile([first]);
  assert.equal(retained.status,200,retained.body);
  assert.deepEqual(JSON.parse(retained.body),{imported:0,unchanged:1,events:[JSON.parse(edit.body).event]});
  const adjusted=await importFile([{...first,title:'Visita iCalendar atualizada no PostgreSQL'}]);
  assert.equal(adjusted.status,200,adjusted.body);
  const revised=JSON.parse(adjusted.body).events[0];
  assert.deepEqual([revised.id,revised.version,revised.status],[event.id,3,'tentative']);
  const individual=await api(eventExportPath(revised),undefined,owner.cookie);
  verifyCalendarEventExport(individual,revised,first.icsUid);
  const period='/api/calendars/'+calendar.id+'/export?'+new URLSearchParams({from:first.start,to:second.end});
  const exported=readCalendarExport(await api(period,undefined,owner.cookie),'agenda.ics');
  assert.deepEqual(exported.map(item=>item.icsUid),[first.icsUid,second.icsUid]);
  const broken=await importFile([first,{...first,icsUid:'intervalo-em-conflito-098@example.test'}],'/api/calendars/'+fresh.id+'/import');
  assert.equal(broken.status,409,broken.body);
  const truncated=eventsToIcs([first]).replace('END:VCALENDAR','BEGIN:VEVENT');
  assert.equal((await command('/api/calendars/'+fresh.id+'/import',{content:truncated})).status,422);
  for(const invalid of [[{...first,icsUid:'x'.repeat(301)}],[first,first]]) {
    assert.equal((await importFile(invalid)).status,422);
  }
  await withWorkspaceTransaction(pool,'default',async tx=>{
    const {rows:[proof]}=await tx.query(`SELECT
      (SELECT count(*)::integer FROM crm.operation_calendar_ics_keys WHERE calendar_id=$1) AS keys,
      (SELECT count(*)::integer FROM crm.operation_calendar_event_revisions WHERE calendar_id=$1) AS revisions,
      (SELECT count(*)::integer FROM crm.operation_calendar_ics_keys WHERE calendar_id=$2) AS partial`,
    [calendar.id,fresh.id]);
    assert.deepEqual(proof,{keys:1,revisions:4,partial:0});
    assert.equal((await tx.query('SELECT 1 FROM crm.operation_calendar_event_revisions WHERE calendar_id=$1',[fresh.id])).rowCount,0);
  });
  await withWorkspaceTransaction(pool,peerId,async tx=>{
    assert.equal((await tx.query('SELECT 1 FROM crm.operation_calendar_ics_keys WHERE calendar_id=$1',[calendar.id])).rowCount,0);
  });
  const disabled=await command('/api/calendars/'+calendar.id,{version:calendar.version,active:false},'PATCH');
  assert.equal(disabled.status,200,disabled.body);
  assert.equal((await importFile([first])).status,409);
  return {event:revised,uid:first.icsUid,period,exported};
}

async function verifyHttpTaskArchive(api, cookie, expected) {
  const context = await api('/api/workspace-context', undefined, cookie);
  assert.equal(context.status, 200, context.body);
  assert.equal(JSON.parse(context.body).taskArchive, true);
  assert.equal(JSON.parse(context.body).taskAlertsArchived, true);
  assert.equal(JSON.parse(context.body).taskWrite, true);
  const list = await api('/api/tasks?' + new URLSearchParams({ status: 'open', search: expected.title }), undefined, cookie);
  assert.equal(list.status, 200, list.body);
  const payload = JSON.parse(list.body);
  assert.equal(payload.archiveOnly, false);
  assert.deepEqual(payload.tasks.map(task => [task.id, task.title, task.status]), [[expected.id, expected.title, 'open']]);
  const detail = await api('/api/tasks/' + expected.id, undefined, cookie);
  assert.equal(detail.status, 200, detail.body);
  assert.equal(JSON.parse(detail.body).task.description, expected.description);
  const filtered = await api('/api/tasks?' + new URLSearchParams({ id: expected.id, mine: '1', status: 'active' }), undefined, cookie);
  assert.equal(filtered.status, 200, filtered.body);
  assert.equal(JSON.parse(filtered.body).tasks[0].id, expected.id);
  const alerts = await api('/api/task-alerts', undefined, cookie);
  assert.equal(alerts.status, 200, alerts.body);
  const result = JSON.parse(alerts.body);
  assert.equal(result.archiveOnly, false);
  assert.deepEqual(result.alerts.filter(value => value.archived).map(({ id, taskId, message }) => [id, taskId, message]),
    [[expected.archiveAlert.id, expected.id, expected.archiveAlert.message]]);
}

async function exerciseNativeTaskWrites(api, pool, password, seed) {
  const login = email => api('/api/auth/login', { email, password });
  const owner = await login(ownerEmail);
  assert.equal(owner.status, 200);
  const create = (payload, id = randomUUID(), cookie = owner.cookie) =>
    api('/api/tasks', payload, cookie, { 'Idempotency-Key': id });
  const patch = (task, payload, cookie = owner.cookie) =>
    api('/api/tasks/' + task.id, { ...payload, version: task.version }, cookie, { 'Idempotency-Key': randomUUID() }, 'PATCH');
  const draft = { title: 'Tarefa nativa cifrada', description: 'Descrição guardada na revisão PostgreSQL.',
    dueAt: '2027-04-01T12:00:00.000Z', leadId: '2' };
  const key = randomUUID();
  assert.equal((await api('/api/tasks', draft, owner.cookie)).status, 400);
  const replies = await Promise.all([create(draft, key), create(draft, key)]);
  for (const reply of replies) assert.equal(reply.status, 201, reply.body);
  const [{ task }, { task: replayed }] = replies.map(reply => JSON.parse(reply.body));
  assert.deepEqual(replayed, task);
  assert.equal((await create({ ...draft, title: 'Outro comando' }, key)).status, 409);
  assert.equal(task.version, 1);
  const completed = await patch(task, { status: 'done' });
  assert.equal(completed.status, 200, completed.body);
  assert.equal(JSON.parse(completed.body).task.version, 2);
  assert.equal((await api('/api/tasks/' + task.id, { status: 'open' }, owner.cookie,
    { 'Idempotency-Key': randomUUID() }, 'PATCH')).status, 400);
  assert.equal((await patch(task, { status: 'open' })).status, 409);
  const reopened = await create(draft, key);
  assert.equal(reopened.status, 201, reopened.body);
  assert.equal(JSON.parse(reopened.body).task.version, 2);
  await assert.rejects(withWorkspaceTransaction(pool, 'default', tx =>
    tx.query('UPDATE crm.operation_task_records SET current_revision=1 WHERE workspace_id=$1 AND id=$2', ['default', task.id])),
  { code: '23514' });

  const original = seed.archivedSecond;
  const promoted = await patch(original, { status: 'open' });
  assert.equal(promoted.status, 200, promoted.body);
  const changed = JSON.parse(promoted.body).task;
  assert.deepEqual([changed.id, changed.status, changed.version], [original.id, 'open', Number(original.version) + 1]);
  assert.equal(changed.suggestionKey, original.suggestionKey);
  const list = await api('/api/tasks?' + new URLSearchParams({ search: original.title }), undefined, owner.cookie);
  assert.equal(list.status, 200, list.body);
  assert.deepEqual(JSON.parse(list.body).tasks.map(({ id, status }) => [id, status]), [[original.id, 'open']]);

  const listAlerts = async (cookie = owner.cookie) => {
    const response = await api('/api/task-alerts', undefined, cookie);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).alerts;
  };
  const deadline = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const overdue = await create({ ...draft, dueAt: deadline, leadId: null, title: 'Alerta cifrado de prazo nativo' });
  assert.equal(overdue.status, 201, overdue.body);
  const alertTask = JSON.parse(overdue.body).task;
  let notification;
  await until(async () => {
    notification = (await listAlerts()).find(alert => alert.taskId === alertTask.id);
    return Boolean(notification);
  }, 12000);
  assert.equal(notification.type, 'overdue');
  assert.equal(notification.readAt, null);
  const acknowledge = (cookie = owner.cookie) => api('/api/task-alerts/' + notification.id, { read: true }, cookie, {}, 'PATCH');
  for (const result of await Promise.all([acknowledge(), acknowledge()])) {
    assert.equal(result.status, 200, result.body);
    assert.deepEqual(JSON.parse(result.body), { acknowledged: true });
  }
  const savedNotification = (await listAlerts()).find(alert => alert.id === notification.id);
  assert.ok(savedNotification.readAt);
  await withWorkspaceTransaction(pool, 'default', async tx => {
    const count = await tx.query('SELECT count(*)::int AS total FROM crm.operation_task_notifications WHERE task_id=$1', [alertTask.id]);
    assert.equal(count.rows[0].total, 1);
  });

  const team = (JSON.parse((await api('/api/team', undefined, owner.cookie)).body)).members;
  const reader = team.find(member => member.email === readerEmail);
  assert.ok(reader?.id);
  const patchReader = permissions => api('/api/team/' + reader.id, { permissions }, owner.cookie, {}, 'PATCH');
  const scopedReader = [...new Set([...reader.permissions, 'tasks.view', 'tasks.create'])];
  assert.equal((await patchReader([...new Set([...scopedReader, 'leads.view_all'])])).status, 200);
  try {
    const session = await login(readerEmail);
    assert.equal((await acknowledge(session.cookie)).status, 404);
    assert.ok(!(await listAlerts(session.cookie)).some(alert => alert.id === notification.id));
    const delegated = await create({ ...draft, leadId: null, assigneeId: reader.id, title: 'Tarefa delegada no PostgreSQL' });
    assert.equal(delegated.status, 201, delegated.body);
    const assigned = JSON.parse(delegated.body).task;
    assert.equal((await patch(assigned, { title: 'Título fora da responsabilidade' }, session.cookie)).status, 403);
    assert.equal((await patch(assigned, { status: 'done' }, session.cookie)).status, 200);
    assert.equal((await create({ ...draft, leadId: null, assigneeId: 'owner' }, randomUUID(), session.cookie)).status, 403);
    const linked = await create({ ...draft, dueAt: deadline, assigneeId: reader.id, title: 'Alerta da carteira em validação' });
    assert.equal(linked.status, 201, linked.body);
    const linkedTask = JSON.parse(linked.body).task;
    let linkedNotice;
    await until(async () => {
      linkedNotice = (await listAlerts(session.cookie)).find(alert => alert.taskId === linkedTask.id);
      return Boolean(linkedNotice);
    }, 12000);
    assert.equal((await patchReader(scopedReader.filter(permission => permission !== 'leads.view_all'))).status, 200);
    const restricted = await login(readerEmail);
    assert.ok(!(await listAlerts(restricted.cookie)).some(alert => alert.id === linkedNotice.id));
    assert.equal((await api('/api/task-alerts/' + linkedNotice.id, { read: true }, restricted.cookie, {}, 'PATCH')).status, 404);
  } finally { assert.equal((await patchReader(reader.permissions)).status, 200); }
  return { tasks: [JSON.parse(completed.body).task, changed], notification: savedNotification };
}

async function verifyHttpEmailArchive(api, cookie, { id, accountId, address, subject, text, attachmentId, filename, fileText, linkedContactId }) {
  const detail = await api('/api/email/accounts/' + accountId, undefined, cookie);
  assert.equal(detail.status, 200, detail.body);
  const { account } = JSON.parse(detail.body);
  assert.equal(account.email, address);
  assert.equal(account.syncEnabled, false);
  assert.equal(account.oauthAccountId, undefined);
  const query = new URLSearchParams({ accountId, direction: 'in' });
  const list = await api('/api/email/messages?' + query, undefined, cookie);
  assert.equal(list.status, 200, list.body);
  const { messages } = JSON.parse(list.body);
  assert.deepEqual(messages.map(message => [message.id, message.subject, message.text]), [[id, subject, undefined]]);
  const result = await api('/api/email/messages/' + id + '?' + query, undefined, cookie);
  assert.equal(result.status, 200, result.body);
  const { message } = JSON.parse(result.body);
  assert.equal(message.leadId, linkedContactId ?? null);
  assert.equal(message.canLinkArchived, linkedContactId ? undefined : true);
  assert.equal(message.text.trim(), text);
  assert.equal(message.folder, undefined);
  assert.equal(message.attachmentsPending, false);
  assert.deepEqual(message.attachments.map(file => [file.id, file.name]), [[attachmentId, filename]]);
  const download = await api('/api/email/attachments/' + attachmentId, undefined, cookie);
  assert.equal(download.status, 200, download.body);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(download.bytes.toString('utf8'), fileText);
}

async function verifyOfflineWhatsAppChannels(api,cookie,{primary,archived,local}) {
  const result=await api('/api/channels',undefined,cookie);
  assert.equal(result.status,200,result.body);
  const catalog=JSON.parse(result.body);
  assert.equal(catalog.defaultChannelId,null);
  assert.equal(catalog.historicalDefaultChannelId,primary.id);
  assert.equal(catalog.archiveOnly,true);
  assert.equal(catalog.needsReview,false);
  assert.deepEqual(catalog.channels.map(channel=>channel.id).sort(),[primary.id,local.id].sort());
  for(const expected of [primary,local]){
    assert.deepEqual(catalog.channels.find(channel=>channel.id===expected.id),
      {...expected,state:'offline',archived:false,isDefault:false});
  }
  const extended=await api('/api/channels?includeArchived=1',undefined,cookie);
  assert.equal(extended.status,200,extended.body);
  assert.deepEqual(JSON.parse(extended.body).channels.find(channel=>channel.id===archived.id),
    {...archived,state:'archived',archived:true,isDefault:false});
  const detail=await api('/api/channels/'+primary.id+'?pairing=1',undefined,cookie);
  assert.equal(detail.status,200,detail.body);
  assert.doesNotMatch(detail.body,/qr|savedSession|s\.whatsapp\.net|77115533000095/);
  const offline=await api('/api/channel?channelId='+primary.id,undefined,cookie);
  assert.equal(offline.status,200,offline.body);
  assert.equal(JSON.parse(offline.body).onlineCount,0);
  assert.equal((await api('/api/channels/'+primary.id+'/connect',{},cookie)).status,409);
  assert.equal((await api('/api/channels/'+randomUUID(),undefined,cookie)).status,404);
}

async function exerciseArchivedEmailLink(api, cookie, password, { id, accountId, attachmentId, subject, text, filename, fileText }, leadId, differentLead) {
  const path = '/api/email/messages/' + id;
  const attach = (active, selected) => api(path + '/link', { leadId:selected }, active, {}, 'PATCH');
  const unmatched = '/api/email/messages?' + new URLSearchParams({ accountId, unmatched: '1' });
  const reader = JSON.parse((await api('/api/team', undefined, cookie)).body).members.find(member => member.email === readerEmail);
  const grant = permissions => api('/api/team/' + reader.id, { permissions }, cookie, {}, 'PATCH');
  let stream;
  try {
    assert.equal((await grant(['email.view', 'leads.view', 'leads.edit', 'dashboard.export'])).status, 200);
    const restricted = await api('/api/auth/login', { email:readerEmail, password });
    assert.equal(restricted.status, 200, restricted.body);
    assert.equal((await api(path, undefined, restricted.cookie)).status, 200);
    stream = await api.openEvents(restricted.cookie);
    await until(() => archiveMailTokens(stream.frames).size === 1);
    assert.equal((await attach(restricted.cookie, leadId)).status, 404);
    assert.equal((await attach(cookie, differentLead)).status, 409);
    const previous = await api(unmatched, undefined, cookie);
    assert.equal(JSON.parse(previous.body).messages.some(message => message.id === id), true);
    const requests = await Promise.all([attach(cookie, leadId), attach(cookie, leadId)]);
    for (const reply of requests) {
      assert.equal(reply.status, 200, reply.body);
      assert.deepEqual(JSON.parse(reply.body), { message: { id, leadId } });
    }
    await until(() => archiveMailTokens(stream.frames).size === 2);
    assert.ok(!stream.frames.includes(id) && !stream.frames.includes(attachmentId));
    assert.equal((await attach(cookie, differentLead)).status, 409);
    assert.equal((await api(path, undefined, restricted.cookie)).status, 404);
    assert.equal((await api('/api/email/attachments/' + attachmentId, undefined, restricted.cookie)).status, 404);
    const after = await api(unmatched, undefined, cookie);
    assert.equal(JSON.parse(after.body).messages.some(message => message.id === id), false);
    const filtered = await api('/api/email/messages?leadId=' + leadId, undefined, cookie);
    assert.equal(filtered.status, 200, filtered.body);
    assert.deepEqual(JSON.parse(filtered.body).messages.map(message => message.id), [id]);
    const contacts = '/api/contact-tools';
    const inaccessible = await api(contacts, undefined, restricted.cookie);
    assert.equal(inaccessible.status, 200, inaccessible.body);
    assert.ok(!inaccessible.body.includes(subject));
    assert.equal((await grant(['leads.view','leads.view_all','dashboard.export'])).status, 200);
    const leadReader = await api('/api/auth/login',{email:readerEmail,password});
    const onlyContacts = await api(contacts,undefined,leadReader.cookie);
    assert.equal(onlyContacts.status,200,onlyContacts.body);
    assert.equal(JSON.parse(onlyContacts.body).includesHistory,false);
    assert.ok(!onlyContacts.body.includes(subject));
    assert.equal((await grant(['leads.view','leads.view_all','dashboard.export','email.view'])).status, 200);
    const mailReader = await api('/api/auth/login',{email:readerEmail,password});
    const onlyMail = await api(contacts,undefined,mailReader.cookie);
    assert.equal(onlyMail.status,200,onlyMail.body);
    const exported=JSON.parse(onlyMail.body);
    assert.equal(exported.includesHistory,true);
    const [entry]=exported.rows.find(row=>row.lead_id===leadId).historico;
    assert.equal(entry.canal,'email');
    assert.equal(entry.conta,accountId);
    assert.equal(entry.assunto,subject);
    assert.equal(entry.texto.trim(),text);
    assert.deepEqual(entry.anexos,[{nome:filename,mime:'text/plain'}]);
    assert.ok(!onlyMail.body.includes(fileText));
  } finally { stream?.close(); assert.equal((await grant(reader.permissions)).status, 200); }
  return leadId;
}

async function exerciseArchivedEmailCreation(api,password,{creation,accountId,address}) {
  const {id,reuseId,ambiguousId,formerId,email,name,existingEmail,existingAscii}=creation;
  const path='/api/email/messages/'+id;
  const reusePath='/api/email/messages/'+reuseId;
  const {cookie}=await api('/api/auth/login',{email:ownerEmail,password});
  const reader=JSON.parse((await api('/api/team',undefined,cookie)).body).members.find(member=>member.email===readerEmail);
  const grant=permissions=>api('/api/team/'+reader.id,{permissions},cookie,{},'PATCH');
  const create=(active,payload={name,email})=>api(path+'/create-lead',payload,active);
  try {
    const capture=await api('/api/contact-tools',{rows:[{nome:'Contato prévio com domínio em Unicode',email:existingEmail}]},cookie);
    assert.equal(capture.status,200,capture.body);
    const [existingContact]=JSON.parse(capture.body).results;
    assert.equal(existingContact.status,'criado',capture.body);
    assert.equal((await grant(['email.view','leads.view'])).status,200);
    const viewOnly=await api('/api/auth/login',{email:readerEmail,password});
    assert.equal((await create(viewOnly.cookie)).status,403);
    assert.equal((await create(cookie,{name,email:address})).status,400);
    assert.equal((await create(cookie,{name,email:''})).status,400);
    assert.equal((await create(cookie,{name,email,pipelineId:'other'})).status,409);
    assert.equal(JSON.parse((await api(path,undefined,cookie)).body).message.leadId,null);
    assert.equal((await grant(['email.view','leads.create'])).status,200);
    const cannotReadOwn=await api('/api/auth/login',{email:readerEmail,password});
    assert.equal((await create(cannotReadOwn.cookie)).status,403);
    assert.equal((await grant(['email.view','leads.view','leads.create'])).status,200);
    const creator=await api('/api/auth/login',{email:readerEmail,password});
    const reuse={name,email:existingAscii};
    assert.equal((await api(reusePath+'/create-lead',reuse,creator.cookie)).status,404);
    const attempts=await Promise.all([create(creator.cookie),create(creator.cookie)]);
    assert.deepEqual(attempts.map(value=>value.status).sort(),[200,201],attempts.map(value=>value.body).join('\n'));
    const created=JSON.parse(attempts.find(value=>value.status===201).body);
    const replay=JSON.parse(attempts.find(value=>value.status===200).body);
    const leadId=created.lead.id;
    assert.equal(created.created,true);
    assert.equal(replay.created,false);
    assert.deepEqual(replay.lead,created.lead);
    assert.deepEqual(created.message,{id,leadId});
    const detail=await api('/api/leads/'+leadId,undefined,creator.cookie);
    assert.equal(detail.status,200,detail.body);
    const {lead}=JSON.parse(detail.body);
    assert.equal(lead.name,name);
    assert.equal(lead.channel,'email');
    assert.equal(lead.pipeline_source,'email');
    assert.equal(lead.pipeline_email_account_id,accountId);
    assert.equal(lead.assigned_user_id,reader.id);
    const changedProfile=await api('/api/leads/'+leadId,{profile:{email:'alterado-depois-do-vinculo@example.test'}},cookie,{},'PATCH');
    assert.equal(changedProfile.status,200,changedProfile.body);
    const laterReplay=await create(creator.cookie);
    assert.equal(laterReplay.status,200,laterReplay.body);
    assert.equal(JSON.parse(laterReplay.body).lead.id,leadId);
    const formerPath='/api/email/messages/'+formerId;
    const formerAddress=await api(formerPath+'/create-lead',{name,email},cookie);
    assert.equal(formerAddress.status,409,formerAddress.body);
    assert.equal(JSON.parse((await api(formerPath,undefined,cookie)).body).message.leadId,null);
    assert.equal((await grant(['email.view','leads.view','leads.create','leads.view_all'])).status,200);
    const ableToRead=await api('/api/auth/login',{email:readerEmail,password});
    const cannotLink=await api(reusePath+'/create-lead',reuse,ableToRead.cookie);
    assert.equal(cannotLink.status,403,cannotLink.body);
    assert.equal(JSON.parse((await api(reusePath,undefined,cookie)).body).message.leadId,null);
    const existing=await api(reusePath+'/create-lead',reuse,cookie);
    assert.equal(existing.status,200,existing.body);
    assert.equal(JSON.parse(existing.body).created,false);
    assert.equal(JSON.parse(existing.body).lead.id,existingContact.id);
    const ambiguousPath='/api/email/messages/'+ambiguousId;
    const ambiguous=await api(ambiguousPath+'/create-lead',{name,email:'cadastro-postgres@example.test'},cookie);
    assert.equal(ambiguous.status,409,ambiguous.body);
    assert.match(ambiguous.body,/mais de um lead/);
    assert.equal(JSON.parse((await api(ambiguousPath,undefined,cookie)).body).message.leadId,null);
    return {id,leadId,name,email};
  } finally {
    assert.equal((await grant(reader.permissions)).status,200);
  }
}

async function verifyRoutingArchive(api, cookie, expected) {
  const listing = await api('/api/pipeline-routing', undefined, cookie);
  assert.equal(listing.status, 200, listing.body);
  const { rules, archived, destinations } = JSON.parse(listing.body);
  assert.equal(archived, true);
  assert.deepEqual(rules, expected);
  assert.deepEqual(destinations.find(item => item.isDefault).stages, [['pgsql-test-stage', 'Etapa presente somente no PostgreSQL']]);
  const simulate = data => api('/api/pipeline-routing/preview', data, cookie);
  const cases = [
    [{ channel: 'email', traffic: { utm_campaign: 'campanha-prioritaria-fixture' } }, 'postgres-followup', 'followup-won', 'campanha-prioritaria'],
    [{ channel: 'email', traffic: { utm_campaign: 'CAMPANHA-PRIORITARIA-FIXTURE' } }, 'postgres-default', 'pgsql-test-stage', 'email-geral'],
    [{ channel: 'demo' }, 'postgres-default', 'pgsql-test-stage', null]
  ];
  for (const [input, pipelineId, stageId, ruleId] of cases) {
    const response = await simulate(input);
    assert.equal(response.status, 200, response.body);
    const { result, archived: fromArchive } = JSON.parse(response.body);
    assert.equal(fromArchive, true);
    assert.deepEqual([result.pipelineId, result.stageId, result.ruleId], [pipelineId, stageId, ruleId]);
  }
  assert.equal((await simulate({ channel: 'demo', traffic: { unexpected: 'indisponível' } })).status, 400);
}

async function exerciseRoutingDraft(api, cookie, password, archive, peer) {
  const path = '/api/pipeline-routing/draft';
  const loaded = await api(path, undefined, cookie);
  assert.equal(loaded.status, 200, loaded.body);
  assert.deepEqual(JSON.parse(loaded.body).draft, { rules: archive, version: 0, updatedAt: null });
  const simulate = data => api(path + '/preview', data, cookie);
  assert.equal((await simulate({ channel: 'demo' })).status, 409);
  const rule = { id: 'distribuicao-nativa-fixture', name: 'Regra de rascunho protegida', enabled: true,
    pipelineId: 'postgres-followup', stageId: 'followup-start',
    conditions: [{ field: 'channel', operator: 'equals', value: 'demo' }] };
  const emailRule = { ...rule, id: 'roteamento-email-nativo', name: 'Destino de e-mail avulso',
    conditions: [{ field: 'channel', operator: 'equals', value: 'email' }] };
  const campaigns = [
    { ...rule, id: 'campanha-corporativa', name: 'Captação corporativa',
      conditions: [{ field: 'utm_campaign', operator: 'equals', value: 'corporativo' }] },
    { ...rule, id: 'campanha-autonomos', name: 'Captação de autônomos', pipelineId: 'postgres-default', stageId: 'pgsql-test-stage',
      conditions: [{ field: 'utm_campaign', operator: 'equals', value: 'autonomos' }] }
  ];
  const input = { version: 0, rules: [rule] }, commandId = randomUUID();
  const save = (data, key = randomUUID(), active = cookie) =>
    api(path, data, active, { 'Idempotency-Key': key }, 'PUT');
  const reader = await api('/api/auth/login', { email: leadsOnlyEmail, password });
  assert.equal((await api(path, undefined, reader.cookie)).status, 403);
  assert.equal((await save(input, randomUUID(), reader.cookie)).status, 403);
  assert.equal((await save({ ...input, rules: [{ ...rule, id: '' }] })).status, 400);
  assert.equal((await save({ ...input, rules: [{ ...rule, stageId: 'etapa-inexistente' }] })).status, 400);
  const same = await Promise.all([save(input, commandId), save(input, commandId)]);
  for (const reply of same) assert.equal(reply.status, 200, reply.body);
  const original = JSON.parse(same[0].body);
  assert.deepEqual(JSON.parse(same[1].body), original);
  assert.equal(original.draft.version, 1);
  const race = await Promise.all(['Proposta A', 'Proposta B'].map(name =>
    save({ version: 1, rules: [{ ...rule, name }, emailRule, ...campaigns] })));
  assert.deepEqual(race.map(response => response.status).sort(), [200, 409]);
  const current = JSON.parse(race.find(response => response.status === 200).body);
  assert.equal(current.draft.version, 2);
  assert.deepEqual(JSON.parse((await save(input, commandId)).body), original);
  assert.equal((await save({ ...input, rules: [] }, commandId)).status, 409);
  const result = await simulate({ channel: 'demo' });
  assert.equal(result.status, 200, result.body);
  const prediction = JSON.parse(result.body);
  assert.equal(prediction.version, 2);
  assert.deepEqual([prediction.result.pipelineId, prediction.result.stageId], [rule.pipelineId, rule.stageId]);
  assert.deepEqual(prediction.destination, { pipeline: 'Acompanhamento comercial', stage: 'Em acompanhamento' });
  const inbound = await api('/api/demo/inbound', { name: 'Conversa com distribuição ainda pausada',
    address: 'entrada-com-rascunho-de-roteamento', body: 'Entrada sintética.' }, cookie);
  assert.equal(inbound.status, 201, inbound.body);
  assert.equal(JSON.parse(inbound.body).pipeline_id, 'postgres-default');
  const other = await api('/api/auth/login', { email: ownerEmail, password });
  const switched = await api('/api/accounts/switch', { workspaceId: peer }, other.cookie);
  assert.equal(switched.status, 200, switched.body);
  assert.deepEqual(JSON.parse((await api(path, undefined, switched.cookie)).body).draft, { version: 0, rules: [], updatedAt: null });
  await verifyRoutingArchive(api, cookie, archive);
  return { path, input, commandId, original, current };
}

async function exerciseRoutingActivation(api, cookie, password, draft, peer, archive, foreignReplyId) {
  const path = '/api/pipeline-routing/activation';
  const importPath = '/api/contact-tools';
  const commandId = randomUUID();
  const read = active => api(path, undefined, active);
  const change = (input, key = randomUUID(), active = cookie) =>
    api(path, input, active, { 'Idempotency-Key': key }, 'PUT');
  const incoming = async (suffix, active = cookie) => {
    const contact = await api('/api/demo/inbound', { name: 'Entrada sintética de distribuição',
      address: 'roteamento-ativacao-' + suffix, body: 'Entrada sintética.' }, active);
    assert.equal(contact.status, 201, contact.body);
    return JSON.parse(contact.body);
  };
  const state = await read(cookie);
  assert.equal(state.status, 200, state.body);
  assert.deepEqual(JSON.parse(state.body), { activation: { version: 0, draftVersion: null, updatedAt: null } });
  const started = { version: 0, draftVersion: 2 };
  const reader = await api('/api/auth/login', { email: leadsOnlyEmail, password });
  assert.equal((await change(started, randomUUID(), reader.cookie)).status, 403);
  assert.equal((await change({ ...started, draftVersion: 1 })).status, 409);
  const same = await Promise.all([change(started, commandId), change(started, commandId)]);
  for (const reply of same) assert.equal(reply.status, 200, reply.body);
  const receipt = JSON.parse(same[0].body);
  assert.deepEqual(JSON.parse(same[1].body), receipt);
  assert.deepEqual([receipt.activation.version, receipt.activation.draftVersion], [1, 2]);
  const expectedRule = draft.current.draft.rules[0];
  const routed = await incoming('principal');
  assert.deepEqual([routed.pipeline_id, routed.stage, routed.routed_rule_id, routed.pipeline_routing_state],
    [expectedRule.pipelineId, expectedRule.stageId, expectedRule.id, 'attributed']);
  const fixed = await api('/api/email/messages/' + archive.fixedPipelineId + '/create-lead', {
    name: 'Contato de e-mail com funil explícito', email: archive.fixedPipelineEmail, pipelineId: 'postgres-default'
  }, cookie);
  assert.equal(fixed.status, 201, fixed.body);
  assert.equal(JSON.parse(fixed.body).lead.pipeline_id, 'postgres-default');
  const capture = await api(importPath, { rows: [{ nome: 'Entrada sem regra ativa', telefone: '551155540093' }] }, cookie);
  assert.equal(capture.status, 200, capture.body);
  const { id: fallbackId } = JSON.parse(capture.body).results[0];
  const fallback = await api('/api/leads/' + fallbackId, undefined, cookie);
  assert.equal(fallback.status, 200, fallback.body);
  const { lead: unmatched } = JSON.parse(fallback.body);
  assert.deepEqual([unmatched.pipeline_id, unmatched.routed_rule_id, unmatched.pipeline_routing_state], ['postgres-default', null, 'attributed']);
  const campaignContacts = await exerciseCaptureRouting(api, cookie, password, reader.cookie);

  const other = await api('/api/auth/login', { email: ownerEmail, password });
  const switched = await api('/api/accounts/switch', { workspaceId: peer }, other.cookie);
  assert.equal(switched.status, 200, switched.body);
  assert.equal(JSON.parse((await read(switched.cookie)).body).activation.version, 0);
  const initialPeer = await api(draft.path, undefined, switched.cookie);
  assert.equal(initialPeer.status, 200, initialPeer.body);
  const peerTarget = JSON.parse(initialPeer.body).destinations.find(item => item.active && item.isDefault);
  assert.ok(peerTarget, 'a segunda empresa precisa de um destino operacional próprio');
  const peerRule = { ...expectedRule, name: 'Destino da segunda empresa',
    pipelineId: peerTarget.id, stageId: peerTarget.stages.at(-1)[0] };
  const peerDraft = await api(draft.path, { version: 0, rules: [peerRule] }, switched.cookie,
    { 'Idempotency-Key': draft.commandId }, 'PUT');
  assert.equal(peerDraft.status, 200, peerDraft.body);
  const peerActive = await change({ version: 0, draftVersion: 1 }, commandId, switched.cookie);
  assert.equal(peerActive.status, 200, peerActive.body);
  const peerLead = await incoming('secundaria', switched.cookie);
  assert.deepEqual([peerLead.pipeline_id, peerLead.stage, peerLead.routed_rule_id],
    [peerRule.pipelineId, peerRule.stageId, peerRule.id]);
  const foreignDraft=await api('/api/workflows',{name:'Modelo de outra empresa',trigger:{type:'manual'},
    graph:{start:'text',nodes:[{id:'text',type:'message',quickId:foreignReplyId}]}},switched.cookie,
    {'Idempotency-Key':randomUUID()});
  assert.equal(foreignDraft.status,201,foreignDraft.body);
  const {flow:foreign}=JSON.parse(foreignDraft.body);
  const foreignRun=await api('/api/workflows/'+foreign.id+'/run',{leadId:peerLead.id,version:foreign.version},switched.cookie,
    {'Idempotency-Key':randomUUID()});
  assert.equal(foreignRun.status,409,foreignRun.body);
  const released=await api('/api/workflows/'+foreign.id+'?drafts=1',{version:foreign.version},switched.cookie,
    {'Idempotency-Key':randomUUID()},'DELETE');
  assert.equal(released.status,200,released.body);

  const newer = await api(draft.path, { version: 2, rules: [{ ...expectedRule, name: 'Proposta posterior à ativação',
    pipelineId: 'postgres-default', stageId: 'pgsql-test-stage',
    conditions: [{ field: 'emailAccountId', operator: 'equals', value: 'caixa-sintetica' }]
  }] }, cookie, { 'Idempotency-Key': randomUUID() }, 'PUT');
  assert.equal(newer.status, 200, newer.body);
  const next = await incoming('depois-da-edicao');
  assert.deepEqual([next.pipeline_id, next.stage], [expectedRule.pipelineId, expectedRule.stageId]);
  assert.equal((await change({ version: 1, draftVersion: 2 })).status, 409);
  assert.equal((await change({ version: 1, draftVersion: 3 })).status, 400);
  const [during, paused] = await Promise.all([incoming('em-transicao'), change({ version: 1, draftVersion: null })]);
  assert.equal(paused.status, 200, paused.body);
  assert.deepEqual([during.pipeline_id, during.routed_rule_id, during.pipeline_routing_state],
    during.pipeline_routing_state === 'attributed'
      ? [expectedRule.pipelineId, expectedRule.id, 'attributed'] : ['postgres-default', null, 'pending']);
  const after = await incoming('depois-da-pausa');
  assert.deepEqual([after.pipeline_id, after.routed_rule_id, after.pipeline_routing_state], ['postgres-default', null, 'pending']);
  assert.deepEqual(JSON.parse((await change(started, commandId)).body), receipt);
  const prior = JSON.parse((await api('/api/leads/' + routed.id, undefined, cookie)).body).lead;
  assert.equal(prior.routed_rule_id, expectedRule.id);
  assert.equal(JSON.parse((await read(switched.cookie)).body).activation.draftVersion, 1);
  // The earlier receipt stays readable, and the restored GET must open the newer draft.
  draft.current = JSON.parse(newer.body);
  return { path, commandId, started, receipt, paused: JSON.parse(paused.body), leadId: routed.id,
    ruleId: expectedRule.id, pipelineId: expectedRule.pipelineId, stageId: expectedRule.stageId, campaignContacts };
}

async function exerciseCaptureRouting(api, cookie, password, restrictedCookie) {
  const capture = async (rows, active = cookie) => {
    const response = await api('/api/contact-tools', { rows }, active);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).results;
  };
  const lead = async (id, active = cookie) => {
    const response = await api('/api/leads/' + id, undefined, active);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).lead;
  };
  const corporate = { nome: 'Interesse corporativo', telefone: '551155540094',
    landing_url: 'https://captacao.example.test/empresas?utm_campaign=corporativo&gclid=clique-sintetico-rota' };
  const independent = { nome: 'Interesse independente', telefone: '551155540095',
    landingUrl: 'https://captacao.example.test/autonomos?utm_campaign=autonomos' };
  const invalid = { nome: 'Origem inválida', telefone: '551155540096', landing_url: 'file:///app/arquivo' };
  const [first, second, invalidRow] = await capture([corporate, independent, invalid]);
  assert.deepEqual([first.status, second.status], ['criado', 'criado']);
  assert.equal(invalidRow.linha, 3);
  assert.match(invalidRow.erro, /HTTP ou HTTPS/);
  const initial = await lead(first.id);
  const alternative = await lead(second.id);
  assert.deepEqual([initial.pipeline_id, initial.stage, initial.routed_rule_id],
    ['postgres-followup', 'followup-start', 'campanha-corporativa']);
  assert.deepEqual([alternative.pipeline_id, alternative.stage, alternative.routed_rule_id],
    ['postgres-default', 'pgsql-test-stage', 'campanha-autonomos']);
  assert.equal(initial.attribution.firstTouch.utm_campaign, 'corporativo');
  assert.equal(initial.attribution.firstTouch.gclid, 'clique-sintetico-rota');
  assert.deepEqual(initial.attribution.firstTouch, initial.attribution.lastTouch);
  assert.equal(alternative.attribution.firstTouch.utm_campaign, 'autonomos');

  const [existing] = await capture([{ ...corporate, landing_url: undefined, utm_campaign: 'autonomos' }]);
  assert.deepEqual(existing, { id: first.id, status: 'existente' });
  assert.deepEqual((await lead(first.id)).attribution, initial.attribution);
  const late = await api('/api/leads/' + first.id, { traffic: { utm_campaign: 'autonomos' } }, cookie,
    { 'Idempotency-Key': randomUUID() }, 'PATCH');
  assert.equal(late.status, 200, late.body);
  const retained = await lead(first.id);
  assert.deepEqual([retained.pipeline_id, retained.stage, retained.routed_rule_id],
    [initial.pipeline_id, initial.stage, initial.routed_rule_id]);
  assert.deepEqual(retained.attribution.firstTouch, initial.attribution.firstTouch);
  assert.equal(retained.attribution.lastTouch.utm_campaign, 'autonomos');

  const escaped = '\0'.repeat(500);
  const oversized = { nome: 'Origem excessiva', telefone: '551155540097', utm_source: escaped, utm_medium: escaped,
    utm_campaign: escaped, utm_content: escaped, utm_term: escaped, utm_id: escaped, gclid: escaped, gbraid: escaped,
    wbraid: escaped, fbclid: escaped, fbc: escaped, fbp: escaped, wa_ad_id: escaped, wa_ad_title: escaped, ctwa_clid: escaped,
    referrer: escaped.repeat(4), landing_url: 'https://captacao.example.test/' + escaped.repeat(4) };
  const [rolledBack] = await capture([oversized]);
  assert.match(rolledBack.erro, /excedem o limite/);
  const [afterFailure] = await capture([{ nome: oversized.nome, telefone: oversized.telefone }]);
  assert.equal(afterFailure.status, 'criado');

  const me = await api('/api/auth/me', undefined, restrictedCookie);
  assert.equal(me.status, 200, me.body);
  const { user } = JSON.parse(me.body);
  const grant = permissions => api('/api/team/' + user.id, { permissions }, cookie, {}, 'PATCH');
  assert.equal((await grant([...user.permissions, 'leads.create'])).status, 200);
  try {
    const operator = await api('/api/auth/login', { email: leadsOnlyEmail, password });
    assert.equal(operator.status, 200, operator.body);
    const hidden = await lead(first.id, operator.cookie);
    assert.equal(hidden.pipeline_id, initial.pipeline_id);
    assert.equal(Object.hasOwn(hidden, 'attribution'), false);
    assert.equal(Object.hasOwn(hidden, 'routed_rule_id'), false);
    const [denied] = await capture([{ ...independent, telefone: invalid.telefone }], operator.cookie);
    assert.match(denied.erro, /não permite registrar a origem/);
    const [permitted] = await capture([{ nome: 'Entrada sem origem', telefone: invalid.telefone }], operator.cookie);
    assert.equal(permitted.status, 'criado');
  } finally { assert.equal((await grant(user.permissions)).status, 200); }
  return { id: first.id, rule: retained.routed_rule_id, attribution: retained.attribution };
}

async function exerciseNativeFirstSales(api, pool, password, keyProvider, peer) {
  const owner = await api('/api/auth/login', { email:ownerEmail, password });
  const reader = await api('/api/auth/login', { email:leadsOnlyEmail, password });
  const created = await api('/api/demo/inbound', { name:'Primeiro ganho sintético', address:'primeiro-ganho-cifrado-097',
    body:'Entrada sintética da conversão.' }, owner.cookie);
  assert.equal(created.status, 201, created.body);
  const { id, pipeline_id:pipelineId } = JSON.parse(created.body);
  const path = '/api/leads/' + id;
  const patch = (input, cookie = owner.cookie) => api(path, input, cookie, { 'Idempotency-Key':randomUUID() }, 'PATCH');
  const change = async input => {
    const result = await patch(input);
    assert.equal(result.status, 200, result.body);
    return JSON.parse(result.body);
  };
  const first = { utm_campaign:'primeira-origem-venda-097', fbclid:'primeiro-clique-venda-097' };
  const last = { utm_campaign:'ultima-origem-venda-097', gclid:'ultimo-clique-venda-097' };
  const later = { utm_campaign:'origem-depois-da-venda-097', gclid:'clique-depois-da-venda-097' };
  await change({ traffic:first });
  await change({ traffic:last });
  const sale = { outcome:{ status:'won', value:176.52 } };
  assert.equal((await patch(sale, reader.cookie)).status, 403);
  for (const result of await Promise.all([change(sale), change(sale)])) assert.equal(result.value, 176.52);
  await change({ traffic:later });
  await change({ outcome:{ status:'open' } });
  await change({ outcome:{ status:'won', value:340 } });
  await change({ pipeline:{ id:'postgres-followup', stageId:'followup-won' } });
  await change({ pipeline:{ id:pipelineId, stageId:'pgsql-test-stage' } });
  const encryption = createRecordEncryption(keyProvider);
  await withWorkspaceTransaction(pool, 'default', async tx => {
    const { rows } = await tx.query(`SELECT sale_id,pipeline_ordinal,stage_revision,envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.inbox_contact_first_sales WHERE contact_id=$1 ORDER BY stage_revision`, [id]);
    assert.equal(rows.length, 2);
    const snapshots = [];
    for (const row of rows) {
      assert.ok(!row.ciphertext.includes(first.utm_campaign) && !row.ciphertext.includes(last.gclid));
      const scope = firstSaleScope('default', id, row.pipeline_ordinal, row.stage_revision, row.sale_id);
      snapshots.push(await encryption.open(scope, row));
      await assert.rejects(encryption.open({ ...scope, workspaceId:peer }, row), { code:'RECORD_ENVELOPE_INVALID' });
    }
    const [original, followup] = snapshots;
    assert.deepEqual([original.pipelineId, original.stageId, original.value], [pipelineId, 'pgsql-test-stage', 176.52]);
    assert.deepEqual([original.firstTouch.utm_campaign, original.firstTouch.fbclid], [first.utm_campaign, first.fbclid]);
    assert.deepEqual([original.lastTouch.utm_campaign, original.lastTouch.gclid], [last.utm_campaign, last.gclid]);
    assert.deepEqual([followup.pipelineId, followup.stageId, followup.value], ['postgres-followup','followup-won',340]);
    assert.equal(followup.lastTouch.gclid, later.gclid);
    assert.ok(Date.parse(original.occurredAt) >= Date.parse(original.lastTouch.occurred_at));
  });
  await withWorkspaceTransaction(pool, peer, async tx => {
    const inaccessible = await tx.query("SELECT 1 FROM crm.inbox_contact_first_sales WHERE workspace_id='default'");
    assert.equal(inaccessible.rowCount, 0);
  });
  const deliveries = '/api/ads-conversions/deliveries?leadId=' + id;
  const use = cookie => api(deliveries, undefined, cookie);
  assert.equal((await use(reader.cookie)).status, 403);
  const view = await use(owner.cookie);
  assert.equal(view.status, 200, view.body);
  const proof = JSON.parse(view.body);
  assert.equal(proof.archiveOnly, true);
  assert.equal(proof.dispatchPaused, true);
  assert.deepEqual(proof.sales.map(row => [row.pipelineId, row.stageId, row.value, row.hasAttribution]),
    [[pipelineId, 'pgsql-test-stage', 176.52, true], ['postgres-followup','followup-won',340,true]]);
  for (const value of [first.fbclid, last.gclid, later.gclid, first.utm_campaign]) assert.ok(!view.body.includes(value));
  const patchMember = (user, permissions) => api('/api/team/'+user.id, { permissions }, owner.cookie, {}, 'PATCH');
  for (const [email, scoped, expected] of [[leadsOnlyEmail,reader,200],
    [readerEmail,await api('/api/auth/login',{ email:readerEmail,password }),404]]) {
    const me = await api('/api/auth/me', undefined, scoped.cookie);
    const { user } = JSON.parse(me.body);
    const granted = await patchMember(user, [...new Set([...user.permissions,'ads.view'])]);
    assert.equal(granted.status, 200, granted.body);
    try {
      const operator = await api('/api/auth/login', { email, password });
      const allowed = await use(operator.cookie);
      assert.equal(allowed.status, expected, allowed.body);
      if (expected===200) {
        const redacted = JSON.parse(allowed.body).sales;
        assert.deepEqual(redacted.map(row => row.value), [176.52,340]);
        assert.ok(redacted.every(row => !Object.hasOwn(row,'hasAttribution')));
      }
    } finally { assert.equal((await patchMember(user,user.permissions)).status,200); }
  }
  return { path:deliveries, proof };
}

async function exerciseNativeCampaigns(api, pool, password, peer) {
  const owner = await api('/api/auth/login', { email: ownerEmail, password });
  const initialReader = await api('/api/auth/login', { email: readerEmail, password });
  const { user: reader } = JSON.parse(initialReader.body);
  const updated = await api('/api/team/' + reader.id, { permissions: [...reader.permissions, 'campaigns.view', 'campaigns.manage', 'leads.create'] },
    owner.cookie, {}, 'PATCH');
  assert.equal(updated.status, 200, updated.body);
  const limited = await api('/api/auth/login', { email: readerEmail, password });
  const unrelated = await api('/api/auth/login', { email: leadsOnlyEmail, password });
  const otherCompany = await api('/api/auth/login', { email: ownerEmail, password, workspaceId: peer });
  const contact = async (index, body) => {
    const opened = await api('/api/demo/inbound', { name: 'Público sintético ' + index, address: 'campanha-native-103-' + index, body }, owner.cookie);
    assert.equal(opened.status, 201, opened.body);
    return JSON.parse(opened.body).id;
  };
  const one = await contact(1, 'Entrada de campanha.'), two = await contact(2, 'Entrada de campanha.');
  const suppressed = await contact(3, 'Entrada que será suprimida.');
  const stopped = await api('/api/demo/inbound', { name: 'Público sintético 3', address: 'campanha-native-103-3', body: 'SAIR' }, owner.cookie);
  assert.equal(stopped.status, 201, stopped.body);
  assert.equal(JSON.parse((await api('/api/leads/' + suppressed, undefined, owner.cookie)).body).lead.optedOut, true);
  const resource = '/api/campaigns';
  const archived = response => JSON.parse(response.body).campaigns.filter(item => item.status === 'archived');
  assert.deepEqual(archived(await api(resource, undefined, owner.cookie)).map(item => [item.title, item.total, item.remaining]),
    [['Campanha histórica protegida 105 0', 2, 2]]);
  assert.deepEqual(archived(await api(resource, undefined, otherCompany.cookie)).map(item => item.title), ['Campanha histórica protegida 105 1']);
  const title = 'Rascunho sintético protegido 103', body = 'Mensagem privada de campanha 103.';
  const input = { title, body, leads: [two, one], interval: 60, duration: 3600, consent: true, acceptRisk: true };
  const command = randomUUID();
  const create = (change, cookie = owner.cookie, key = randomUUID()) => api(resource, { ...input, ...change }, cookie, { 'Idempotency-Key': key });
  assert.equal((await api(resource, undefined, unrelated.cookie)).status, 403);
  const deniedMember = JSON.parse(unrelated.body).user;
  const grantedCampaigns = await api('/api/team/' + deniedMember.id, { permissions: ['leads.view', 'campaigns.view'] },
    owner.cookie, {}, 'PATCH');
  assert.equal(grantedCampaigns.status, 200, grantedCampaigns.body);
  try {
    const restrictedCampaigns = await api('/api/auth/login', { email: leadsOnlyEmail, password });
    assert.equal((await api('/api/leads/2', undefined, restrictedCampaigns.cookie)).status, 404);
    assert.deepEqual(archived(await api(resource, undefined, restrictedCampaigns.cookie)), []);
  } finally {
    const restored = await api('/api/team/' + deniedMember.id, { permissions: deniedMember.permissions }, owner.cookie, {}, 'PATCH');
    assert.equal(restored.status, 200, restored.body);
  }
  assert.equal((await create({}, limited.cookie)).status, 403);
  assert.equal((await create({ leads: [one, suppressed] })).status, 403);
  assert.equal((await create({ leads: [one, Number.MAX_SAFE_INTEGER] })).status, 403);
  assert.equal((await create({ leads: [one, one] })).status, 400);
  assert.equal((await create({ body: 'x'.repeat(4001) })).status, 400);
  assert.equal((await create({ consent: false })).status, 400);
  assert.equal((await create({ duration: 60 })).status, 400);
  assert.equal((await api(resource, input, owner.cookie)).status, 400);
  const count = () => withWorkspaceTransaction(pool, 'default', async tx => (await tx.query('SELECT count(*) FROM crm.send_intents')).rows[0].count);
  const effectsBefore = await count();
  const successes = await Promise.all([create({}, owner.cookie, command), create({ leads: [one, two] }, owner.cookie, command)]);
  assert.deepEqual(successes.map(result => result.status), [201, 201]);
  assert.deepEqual(JSON.parse(successes[0].body), JSON.parse(successes[1].body));
  const campaignId = JSON.parse(successes[0].body).campaign.id;
  assert.notEqual(campaignId, command);
  assert.equal((await create({ title: 'Outra ação' }, owner.cookie, command)).status, 409);
  const listed = await api(resource, undefined, owner.cookie);
  const campaign = JSON.parse(listed.body).campaigns.find(item => item.id === campaignId);
  assert.equal(listed.headers.get('cache-control'), 'no-store');
  assert.equal(campaign.status, 'draft');
  assert.equal(campaign.total, 2);
  assert.equal(campaign.remaining, 0);
  assert.ok(!listed.body.includes(body));
  const item = resource + '/' + campaignId;
  const detail = await api(item, undefined, owner.cookie);
  const result = JSON.parse(detail.body).campaign;
  assert.equal(result.body, body);
  assert.deepEqual(result.contacts.map(lead => lead.id), [one, two]);
  assert.deepEqual(result.contacts.map(lead => lead.name), ['Público sintético 1', 'Público sintético 2']);
  assert.equal((await api(item, undefined, limited.cookie)).status, 404);
  assert.equal((await api(item, undefined, otherCompany.cookie)).status, 404);
  assert.deepEqual(JSON.parse((await api(resource, undefined, otherCompany.cookie)).body).campaigns.filter(item => item.status !== 'archived'), []);
  assert.equal((await api(item, undefined, limited.cookie, {}, 'DELETE')).status, 404);
  const ownContact = await api('/api/demo/inbound', { name: 'Contato da carteira limitada',
    address: 'campanha-carteira-limitada-103', body: 'Entrada da carteira.' }, limited.cookie);
  assert.equal(ownContact.status, 201, ownContact.body);
  const independentCommand = await create({ leads: [JSON.parse(ownContact.body).id] }, limited.cookie, command);
  assert.equal(independentCommand.status, 201, independentCommand.body);
  assert.notEqual(JSON.parse(independentCommand.body).campaign.id, campaignId);
  const cancelled = await api(item, undefined, owner.cookie, {}, 'DELETE');
  assert.equal(cancelled.status, 200);
  assert.equal(JSON.parse(cancelled.body).campaign.status, 'cancelled');
  const repeatedCancel = await api(item, undefined, owner.cookie, {}, 'DELETE');
  assert.deepEqual(JSON.parse(repeatedCancel.body), JSON.parse(cancelled.body));
  assert.equal(await count(), effectsBefore);
  await withWorkspaceTransaction(pool, 'default', async tx => {
    const { rows } = await tx.query('SELECT ciphertext FROM crm.operation_campaign_drafts WHERE id=$1', [campaignId]);
    assert.equal(rows.length, 1);
    assert.ok(!rows[0].ciphertext.includes(title) && !rows[0].ciphertext.includes(body));
  });
  return { path: item, detail: { ...result, status: 'cancelled', cancelledAt: JSON.parse(cancelled.body).campaign.cancelledAt } };
}

async function exerciseCampaignDispatch(api, pool, password, peer, dataDirectory) {
  const owner = await api('/api/auth/login', { email: ownerEmail, password });
  const unrelated = await api('/api/auth/login', { email: leadsOnlyEmail, password });
  const otherCompany = await api('/api/auth/login', { email: ownerEmail, password, workspaceId: peer });
  const inbound = (index, body) => api('/api/demo/inbound', {
    name: 'Destinatário de campanha ' + index, address: 'campanha-native-104-' + index, body
  }, owner.cookie);
  const recipient = async index => {
    const response = await inbound(index, 'Entrada de campanha.');
    assert.equal(response.status, 201, response.body);
    return JSON.parse(response.body).id;
  };
  const [first, stopped, last, preserved, pending] = [await recipient(1), await recipient(2), await recipient(3),
    await recipient(4), await recipient(5)];
  const text = 'Mensagem sintética enfileirada 104.';
  const draft = async (leads, interval, duration) => {
    const response = await api('/api/campaigns', { title: 'Campanha 104', body: text, leads, interval, duration, consent: true, acceptRisk: true },
      owner.cookie, { 'Idempotency-Key': randomUUID() });
    assert.equal(response.status, 201, response.body);
    return '/api/campaigns/' + JSON.parse(response.body).campaign.id;
  };
  const activate = (path, key, cookie = owner.cookie, input = { confirmed: true }) =>
    api(path + '/activate', input, cookie, { 'Idempotency-Key': key });
  const detail = async path => {
    const response = await api(path, undefined, owner.cookie);
    assert.equal(response.status, 200, response.body);
    return JSON.parse(response.body).campaign;
  };
  const rows = path => withWorkspaceTransaction(pool, 'default', async tx => (await tx.query(`
    SELECT job.state, job.blocked_reason, attempt.started_at, item.message_id, item.contact_id
    FROM crm.operation_campaign_intents item JOIN crm.send_intents job ON job.workspace_id=item.workspace_id AND job.id=item.intent_id
    LEFT JOIN crm.send_attempts attempt ON attempt.workspace_id=job.workspace_id AND attempt.intent_id=job.id
    WHERE item.campaign_id=$1 ORDER BY item.ordinal`, [path.split('/').at(-1)])).rows);
  async function expectCampaign(path, condition) {
    let campaign;
    for (let index = 0; index < 120; index += 1) {
      campaign = await detail(path);
      if (condition(campaign)) return campaign;
      await sleep(250);
    }
    assert.fail('A campanha permaneceu em ' + campaign.status + ' com ' + campaign.sent + ' envios confirmados.');
  }

  const path = await draft([last, stopped, first], 10, 120);
  const key = randomUUID();
  assert.equal((await activate(path, key, unrelated.cookie)).status, 403);
  assert.equal((await activate(path, key, otherCompany.cookie)).status, 404);
  assert.equal((await activate(path, key, owner.cookie, { confirmed: false })).status, 400);
  assert.equal((await api(path + '/activate', { confirmed: true }, owner.cookie)).status, 400);
  const submissions = await Promise.all([activate(path, key), activate(path, key)]);
  for (const response of submissions) assert.equal(response.status, 202, response.body);
  assert.equal((await activate(path, randomUUID())).status, 409);
  await expectCampaign(path, campaign => campaign.sent === 1);
  const suppression = await inbound(2, 'SAIR');
  assert.equal(suppression.status, 201, suppression.body);
  assert.equal((await activate(path, key)).status, 202);
  const competing = await draft([preserved, pending], 900, 1800);
  assert.equal((await activate(competing, randomUUID())).status, 409);
  const finished = await expectCampaign(path, campaign => campaign.status === 'finished');
  assert.deepEqual([finished.total, finished.sent, finished.blocked, finished.remaining], [3, 2, 1, 0]);
  const effects = await rows(path);
  assert.deepEqual(effects.map(row => row.state), ['confirmed', 'blocked', 'confirmed']);
  assert.deepEqual(effects.map(row => Number(row.contact_id)), [first, stopped, last]);
  assert.equal(effects[1].blocked_reason, 'suppressed');
  assert.equal(effects[1].started_at, null);
  assert.equal(effects[1].message_id, null);
  assert.ok(effects[2].started_at - effects[0].started_at >= 10_000);
  const conversation = JSON.parse((await api('/api/leads/' + last, undefined, owner.cookie)).body);
  assert.deepEqual(conversation.messages.filter(message => message.body === text).map(message => message.sender_kind), ['automation']);
  const cancelledPath = await draft([preserved, pending], 120, 600);
  assert.equal((await activate(cancelledPath, key)).status, 409);
  const started = await activate(cancelledPath, randomUUID());
  assert.equal(started.status, 202, started.body);
  await expectCampaign(cancelledPath, campaign => campaign.sent === 1);
  const cancelled = await api(cancelledPath, undefined, owner.cookie, {}, 'DELETE');
  assert.equal(cancelled.status, 200, cancelled.body);
  assert.deepEqual((await rows(cancelledPath)).map(row => row.state), ['confirmed', 'cancelled']);
  const uncertainPath = await draft([first, last], 10, 120);
  writeFileSync(join(dataDirectory, 'fail-campaign-confirmation'), '1', { flag: 'wx' });
  const uncertainRun = await activate(uncertainPath, randomUUID());
  assert.equal(uncertainRun.status, 202, uncertainRun.body);
  const uncertain = await expectCampaign(uncertainPath, campaign => campaign.status === 'uncertain');
  assert.deepEqual([uncertain.sent, uncertain.uncertain, uncertain.remaining], [0, 1, 1]);
  const unresolved = await rows(uncertainPath);
  assert.deepEqual(unresolved.map(row => row.state), ['uncertain', 'pending']);
  assert.ok(unresolved[0].started_at && !unresolved[0].message_id && !unresolved[1].started_at);
  assert.equal((await activate(competing, randomUUID())).status, 409);
  assert.equal((await api(uncertainPath, undefined, owner.cookie, {}, 'DELETE')).status, 200);
  assert.deepEqual((await rows(uncertainPath)).map(row => row.state), ['uncertain', 'cancelled']);
  const newRun = await activate(competing, randomUUID());
  assert.equal(newRun.status, 202, newRun.body);
  const active = await expectCampaign(competing, campaign => campaign.sent === 1);
  assert.equal(active.remaining, 1);
  return { path: competing, active };
}

async function exerciseRuntimeRestore({ dataDirectory, writerConfiguration, pool, closePool, workspaces, password, origin,
  device, sourceCookie, mediaId, mediaBytes, pastScheduleId, draft, provisioned, inboundProof, captureProof, emailArchive, taskWrites, calendarWrites,
  eventWrites, materialWrites, workflowDraftWrites, savedReplyWrites, routing, routingDraft, firstSaleLead, icsWrites, invitationProof,
  campaignProof, campaignDispatchProof, campaignArchiveProofFile, firstProof, publicationProof, heldJobId, heldBody, heldWait, waitStatusPath, keyProvider }) {
  const database = 'crm_http_recovered_fixture';
  const recovered = fixturePool(5432, database);
  const directory = join(dataDirectory, 'restored-writer');
  mkdirSync(directory, { mode: 0o700 });
  const { objectDirectory: sourceObjects, ...configuration } = JSON.parse(writerConfiguration);
  const objectDirectory = join(directory, 'objects');
  cpSync(sourceObjects, objectDirectory, { recursive: true, force: false, errorOnExist: true });
  chmodSync(objectDirectory, 0o700);
  chmodSync(join(objectDirectory, 'outgoing'), 0o700);
  writeFileSync(join(directory, 'postgres-demo-writer.json'), JSON.stringify({ ...configuration, database, objectDirectory }),
    { mode: 0o600, flag: 'wx' });
  const summarize = db => Promise.all([...workspaces, provisioned].map(({ id }) => withWorkspaceTransaction(db, id, async tx => {
    const jobs = (await tx.query('SELECT state,count(*)::integer AS total FROM crm.send_intents GROUP BY state ORDER BY state')).rows;
    const assignments = (await tx.query('SELECT contact_id,revision,ciphertext FROM crm.inbox_contact_assignments ORDER BY contact_id,revision')).rows;
    const handoffs = (await tx.query(`SELECT r.contact_id,r.revision,r.ciphertext,s.current_revision
      FROM crm.inbox_contact_handoff_revisions r JOIN crm.inbox_contact_handoff_state s USING (workspace_id,contact_id)
      ORDER BY r.contact_id,r.revision`)).rows;
    const touches = (await tx.query(`SELECT e.contact_id,e.revision,e.ciphertext,s.current_revision
      FROM crm.inbox_contact_attribution_entries e JOIN crm.inbox_contact_attribution_state s USING (workspace_id,contact_id)
      ORDER BY e.contact_id,e.revision`)).rows;
    const stageMoves = (await tx.query(`SELECT contact_id,revision,workflow_run_command_id,first_sale_id,ciphertext
      FROM crm.inbox_contact_stage_moves ORDER BY contact_id,revision`)).rows;
    const firstSales = (await tx.query(`SELECT contact_id,pipeline_ordinal,stage_revision,sale_id,key_id,nonce,tag,ciphertext
      FROM crm.inbox_contact_first_sales ORDER BY contact_id,pipeline_ordinal`)).rows;
    const addresses = (await tx.query('SELECT contact_id,address_digest,ciphertext FROM crm.inbox_contact_addresses ORDER BY contact_id')).rows;
    const inbound = (await tx.query('SELECT contact_id,message_id,ciphertext FROM crm.inbox_postgres_inbound ORDER BY message_id')).rows;
    const localRuns = (await tx.query(`SELECT command_id,workflow_id,workflow_revision,contact_id,label_revision,stage_step,stage_revision,message_id,ciphertext
      FROM crm.operation_workflow_local_runs ORDER BY command_id`)).rows;
    const localWaits=(await tx.query(`SELECT command_id,workflow_id,workflow_revision,state,due_at,closed_at,ciphertext
      FROM crm.operation_workflow_local_waits ORDER BY command_id`)).rows;
    const emailLinks = (await tx.query(`SELECT message_batch_id,link_id,contact_id,ciphertext
      FROM crm.email_archived_lead_links ORDER BY message_batch_id`)).rows;
    const sessions = (await tx.query(`SELECT contact_id,sequence,opened_ciphertext,closed_ciphertext
      FROM crm.inbox_native_handling_sessions ORDER BY contact_id,sequence`)).rows;
    return { jobs, assignments, handoffs, touches, stageMoves, firstSales, addresses, inbound, localRuns,localWaits, emailLinks, sessions };
  })));
  const expected = await summarize(pool);
  const indexContents=db=>Promise.all([...workspaces, provisioned].map(({id})=>withWorkspaceTransaction(db,id,async tx=>
    (await tx.query(`SELECT contact_id,profile_revision,key_id,effective_digest,origin_digest
      FROM crm.inbox_canonical_contact_emails ORDER BY contact_id`)).rows)));
  const expectedIndex=await indexContents(pool);
  const expectedExtraIndex=expectedIndex.at(-1).length;
  assert.ok(expectedExtraIndex>100);
  const headers = { Host: new URL(origin).host, 'X-Forwarded-Proto': 'https', Origin: origin };
  try {
    await closePool();
    const listener = await recovered.connect();
    try {
      await listener.query('LISTEN crm_test_writer_restore_complete');
      const notification = once(listener, 'notification', { signal: AbortSignal.timeout(60_000) });
      console.log('PostgreSQL: escritor pronto para cópia lógica integral.');
      await notification;
    } finally { listener.release(); }
    const sourceProbe = fixturePool(5432, 'crm_http_fixture');
    try {
      await assert.rejects(sourceProbe.query('SELECT 1'), { code: '55000' });
    } finally { await sourceProbe.end(); }
    assert.equal(await withWorkspaceTransaction(recovered, 'default', async tx =>
      (await tx.query('SELECT 1 FROM crm.inbox_confirmed_drafts')).rowCount), 1);
    assert.deepEqual(await summarize(recovered), expected);
    const staleIndex=await indexContents(recovered);
    assert.equal(staleIndex.flat().filter(row=>row.key_id==='fixture-stale-key').length,2);
    assert.equal(staleIndex.at(-1).length,0);
    assert.equal(expectedIndex.flat().length-staleIndex.flat().length,expectedExtraIndex);
    const prepared = await runConfiguredRollback(directory, '--prepare-restored-auth', origin);
    assert.equal(prepared.code, 0, prepared.stderr);
    const again = await runConfiguredRollback(directory, '--prepare-restored-auth', origin);
    assert.equal(again.code, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout), JSON.parse(prepared.stdout));
    await withWorkspaceTransaction(recovered, 'default', async tx => {
      const { rows: [lock] } = await tx.query(
        "SELECT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer',0)) AS acquired");
      assert.equal(lock.acquired, true);
      const waits = createOperationWorkflowLocalWaits(keyProvider);
      const wait = await waits.read(tx, 'default', heldWait.commandId);
      assert.equal(wait.generation, '1');
      await waits.confirmResume(tx, 'default', wait, '1');
    });
    const pausedAgain = await runConfiguredRollback(directory, '--prepare-restored-auth', origin);
    assert.equal(pausedAgain.code, 0, pausedAgain.stderr);
    const pausedReplayed = await runConfiguredRollback(directory, '--prepare-restored-auth', origin);
    assert.equal(pausedReplayed.code, 0, pausedReplayed.stderr);
    const wrongEvidence = join(directory, 'empty-campaign-proof.json');
    writeFileSync(wrongEvidence, JSON.stringify({ proof: [] }), { mode: 0o600, flag: 'wx' });
    const missingEvidence = await runConfiguredRollback(directory,
      ['--verify-demo-campaign-archive', '--campaign-archive-proof=' + wrongEvidence], origin);
    assert.equal(missingEvidence.code, 1);
    assert.match(missingEvidence.stderr, /CAMPAIGN_ARCHIVE_EVIDENCE_MISMATCH/);
    const campaignArchive = await runConfiguredRollback(directory,
      ['--verify-demo-campaign-archive', '--campaign-archive-proof=' + campaignArchiveProofFile, '--materialize-campaign-audiences'], origin);
    assert.equal(campaignArchive.code, 0, campaignArchive.stderr);
    const { proof, ...counts } = JSON.parse(campaignArchive.stdout);
    assert.deepEqual(counts, { workspaces: workspaces.length + 1, verified: 6 });
    assert.deepEqual(proof.map(item => item.manifest).sort(), firstProof.map(item => item.manifest).sort());
    await withServer(directory, null, async api => {
      assert.equal((await api('/health/postgres')).status, 204);
      assert.deepEqual(await indexContents(recovered),expectedIndex);
      assert.equal((await api('/api/auth/me', undefined, sourceCookie, headers)).status, 401);
      const pending = await api('/api/auth/login', { email: ownerEmail, password }, undefined, headers);
      assert.equal(pending.status, 202, pending.body);
      const { mfa } = JSON.parse(pending.body);
      assert.equal(mfa.type, 'authenticate');
      const signed = await api('/api/auth/mfa/finish', { id: mfa.id, credential: device(mfa, { counter: 2 }) }, pending.cookie, headers);
      assert.equal(signed.status, 200, signed.body);
      const postCutoverProof = async (entry, cookie) => {
        const response = await api('/api/leads/' + entry.id, undefined, cookie, headers);
        assert.equal(response.status, 200, response.body);
        const { lead, messages, schedules } = JSON.parse(response.body);
        assert.equal(lead.address, entry.address);
        assert.equal(messages.filter(message => message.body === entry.body).length, 1);
        return schedules;
      };
      const restoredSchedules = await postCutoverProof(publicationProof[0], signed.cookie);
      assert.equal(restoredSchedules.find(schedule => schedule.id === heldJobId)?.status, 'paused');
      assert.equal(restoredSchedules.find(schedule => schedule.id === heldJobId)?.body, heldBody);
      const restoredSends = createSendIntentRepository({ pool: recovered, keyProvider });
      assert.equal(await restoredSends.reserveNext('default', { jobId: heldJobId, scheduledOnly: true }), null);
      assert.deepEqual(await restoredSends.result('default', heldJobId), { state: 'paused' });
      assert.equal(await withWorkspaceTransaction(recovered, 'default', async tx =>
        (await tx.query('SELECT 1 FROM crm.send_attempts WHERE intent_id=$1', [heldJobId])).rowCount), 0);
      const waitResponse = await api(waitStatusPath, undefined, signed.cookie, headers);
      assert.equal(waitResponse.status, 200, waitResponse.body);
      const { receipt } = JSON.parse(waitResponse.body);
      assert.equal(receipt.commandId, heldWait.commandId);
      assert.equal(receipt.paused, true);
      assert.equal(receipt.restoreGeneration, '2');
      assert.equal(await withWorkspaceTransaction(recovered, 'default', async tx =>
        (await tx.query('SELECT 1 FROM crm.operation_workflow_local_runs WHERE command_id=$1', [heldWait.commandId])).rowCount), 0);
      const restoredInvitations = await api('/api/team/invitations', undefined, signed.cookie, headers);
      assert.equal(restoredInvitations.status, 200);
      assert.deepEqual(JSON.parse(restoredInvitations.body).invitations, invitationProof.list);
      const restoredCampaignDraft = await api(campaignProof.path, undefined, signed.cookie, headers);
      assert.equal(restoredCampaignDraft.status, 200);
      assert.deepEqual(JSON.parse(restoredCampaignDraft.body).campaign, campaignProof.detail);
      const archivedCampaigns = await api('/api/campaigns', undefined, signed.cookie, headers);
      assert.equal(archivedCampaigns.status, 200);
      assert.deepEqual(JSON.parse(archivedCampaigns.body).campaigns.filter(item => item.status === 'archived').map(item => item.title),
        ['Campanha histórica protegida 105 0']);
      const restoredDispatch = await api(campaignDispatchProof.path, undefined, signed.cookie, headers);
      assert.equal(restoredDispatch.status, 200);
      assert.deepEqual(JSON.parse(restoredDispatch.body).campaign, { ...campaignDispatchProof.active, status: 'paused' });
      assert.equal((await api('/api/invitations/inspect', { workspaceId: 'default', token: invitationProof.consumed }, undefined, headers)).status, 410);
      const firstSales = await api(firstSaleLead.path, undefined, signed.cookie, headers);
      assert.equal(firstSales.status, 200, firstSales.body);
      assert.deepEqual(JSON.parse(firstSales.body), firstSaleLead.proof);
      await verifyHttpEmailArchive((path, body, cookie) => api(path, body, cookie, headers), signed.cookie, emailArchive);
      await verifyOfflineWhatsAppChannels((path,body,cookie)=>api(path,body,cookie,headers),signed.cookie,emailArchive.whatsapp);
      await verifyRoutingArchive((path, body, cookie) => api(path, body, cookie, headers), signed.cookie, routing);
      const savedRouting = await api(routingDraft.path, undefined, signed.cookie, headers);
      assert.equal(savedRouting.status, 200, savedRouting.body);
      assert.deepEqual(JSON.parse(savedRouting.body).draft, routingDraft.current.draft);
      const replayedRouting = await api(routingDraft.path, routingDraft.input, signed.cookie,
        { ...headers, 'Idempotency-Key': routingDraft.commandId }, 'PUT');
      assert.equal(replayedRouting.status, 200, replayedRouting.body);
      assert.deepEqual(JSON.parse(replayedRouting.body), routingDraft.original);
      const routingActivation = routingDraft.activation;
      const activeState = await api(routingActivation.path, undefined, signed.cookie, headers);
      assert.equal(activeState.status, 200, activeState.body);
      assert.deepEqual(JSON.parse(activeState.body), routingActivation.paused);
      const activeReplay = await api(routingActivation.path, routingActivation.started, signed.cookie,
        { ...headers, 'Idempotency-Key': routingActivation.commandId }, 'PUT');
      assert.equal(activeReplay.status, 200, activeReplay.body);
      assert.deepEqual(JSON.parse(activeReplay.body), routingActivation.receipt);
      const routedContact = await api('/api/leads/' + routingActivation.leadId, undefined, signed.cookie, headers);
      assert.equal(routedContact.status, 200, routedContact.body);
      const { lead: routed } = JSON.parse(routedContact.body);
      assert.deepEqual([routed.pipeline_id, routed.stage, routed.routed_rule_id],
        [routingActivation.pipelineId, routingActivation.stageId, routingActivation.ruleId]);
      const retainedCampaign = await api('/api/leads/' + routingActivation.campaignContacts.id, undefined, signed.cookie, headers);
      assert.equal(retainedCampaign.status, 200, retainedCampaign.body);
      const { lead: restoredCampaign } = JSON.parse(retainedCampaign.body);
      assert.equal(restoredCampaign.routed_rule_id, routingActivation.campaignContacts.rule);
      assert.deepEqual(restoredCampaign.attribution, routingActivation.campaignContacts.attribution);
      const {id,leadId,name,email}=emailArchive.createdContact;
      const createdMail=await api('/api/email/messages/'+id,undefined,signed.cookie,headers);
      assert.equal(createdMail.status,200,createdMail.body);
      assert.equal(JSON.parse(createdMail.body).message.leadId,leadId);
      const emailCreationReplay=await api('/api/email/messages/'+id+'/create-lead',{name,email},signed.cookie,headers);
      assert.equal(emailCreationReplay.status,200,emailCreationReplay.body);
      assert.equal(JSON.parse(emailCreationReplay.body).created,false);
      assert.equal(JSON.parse(emailCreationReplay.body).lead.id,leadId);
      await verifyHttpTaskArchive((path, body, cookie) => api(path, body, cookie, headers), signed.cookie, emailArchive.task);
      await verifyHttpCalendarArchive((path, body, cookie) => api(path, body, cookie, headers), signed.cookie, emailArchive.calendar);
      await verifyHttpCompanyArchive((path, body, cookie) => api(path, body, cookie, headers), signed.cookie,
        emailArchive.company,materialWrites.profile,{documentRemoved:true});
      await verifyHttpWorkflowArchive((path, body, cookie) => api(path, body, cookie, headers), signed.cookie, emailArchive);
      await verifyWorkflowDrafts((path, body, cookie) => api(path, body, cookie, headers), signed.cookie, workflowDraftWrites, [heldWait.id]);
      const { localRun } = workflowDraftWrites;
      const replay = await api(localRun.path, localRun.input, signed.cookie, { ...headers, 'Idempotency-Key': localRun.commandId });
      assert.equal(replay.status, 200, replay.body);
      assert.deepEqual(JSON.parse(replay.body), localRun.receipt);
      const labeled = await api('/api/leads/' + localRun.input.leadId, undefined, signed.cookie, headers);
      assert.equal(labeled.status, 200, labeled.body);
      assert.equal(JSON.parse(labeled.body).lead.labels.filter(label => label === localRun.label).length, 1);
      const {stageRun}=workflowDraftWrites;
      const stageReplay=await api(stageRun.path,stageRun.input,signed.cookie,{...headers,'Idempotency-Key':stageRun.commandId});
      assert.equal(stageReplay.status,200,stageReplay.body);
      assert.deepEqual(JSON.parse(stageReplay.body),stageRun.receipt);
      const moved=JSON.parse((await api('/api/leads/'+stageRun.input.leadId,undefined,signed.cookie,headers)).body).lead;
      assert.equal(moved.stage,stageRun.stageId);
      assert.equal(moved.labels.filter(label=>label===stageRun.label).length,1);
      const { conditionalRun } = workflowDraftWrites;
      const conditionalReplay = await api(conditionalRun.path, conditionalRun.input, signed.cookie,
        { ...headers, 'Idempotency-Key': conditionalRun.commandId });
      assert.equal(conditionalReplay.status, 200, conditionalReplay.body);
      assert.deepEqual(JSON.parse(conditionalReplay.body), conditionalRun.receipt);
      const conditionalLead = JSON.parse((await api('/api/leads/' + conditionalRun.input.leadId,
        undefined, signed.cookie, headers)).body).lead;
      assert.equal(conditionalLead.stage, conditionalRun.stageId);
      assert.equal(conditionalLead.labels.filter(label => label === conditionalRun.label).length, 1);
      const { messageRun } = workflowDraftWrites;
      const messageReplay = await api(messageRun.path,messageRun.input,signed.cookie,
        {...headers,'Idempotency-Key':messageRun.commandId});
      assert.equal(messageReplay.status,200,messageReplay.body);
      assert.deepEqual(JSON.parse(messageReplay.body),messageRun.receipt);
      const messageHistory=await api('/api/leads/'+messageRun.input.leadId,undefined,signed.cookie,headers);
      assert.equal(messageHistory.status,200,messageHistory.body);
      const localMessages=JSON.parse(messageHistory.body).messages.filter(message=>message.direction==='out');
      assert.equal(localMessages.length,1);
      assert.deepEqual([localMessages[0].id,localMessages[0].sender_kind,localMessages[0].body],
        [messageRun.receipt.messageId,'automation',messageRun.syntheticBody]);
      const {libraryRun}=workflowDraftWrites;
      const libraryReplay=await api(libraryRun.path,libraryRun.input,signed.cookie,
        {...headers,'Idempotency-Key':libraryRun.commandId});
      assert.equal(libraryReplay.status,200,libraryReplay.body);
      assert.deepEqual(JSON.parse(libraryReplay.body),libraryRun.receipt);
      const libraryHistory=await api('/api/leads/'+libraryRun.input.leadId,undefined,signed.cookie,headers);
      assert.equal(libraryHistory.status,200,libraryHistory.body);
      assert.equal(JSON.parse(libraryHistory.body).messages.find(message=>message.id===libraryRun.receipt.messageId)?.body,libraryRun.body);
      const waited=workflowDraftWrites.waits.entries.accepted;
      const waitReplay=await api(waited.path,waited.input,signed.cookie,{...headers,'Idempotency-Key':waited.commandId});
      assert.equal(waitReplay.status,200,waitReplay.body);
      assert.deepEqual(JSON.parse(waitReplay.body),waited.receipt);
      const textWait=workflowDraftWrites.waits.entries.messageMoved;
      const textReplay=await api(textWait.path,textWait.input,signed.cookie,{...headers,'Idempotency-Key':textWait.commandId});
      assert.equal(textReplay.status,200,textReplay.body);
      assert.deepEqual(JSON.parse(textReplay.body),textWait.receipt);
      const restoredHistory=await api('/api/leads/'+textWait.input.leadId,undefined,signed.cookie,headers);
      assert.equal(restoredHistory.status,200,restoredHistory.body);
      const [recordedText,...duplicates]=JSON.parse(restoredHistory.body).messages.filter(message=>message.direction==='out');
      assert.equal(duplicates.length,0);
      assert.deepEqual([recordedText?.id,recordedText?.body],[textWait.receipt.messageId,workflowDraftWrites.waits.messageBody]);
      const { reader: waitActor, partialRights, entries: waitEntries } = workflowDraftWrites.waits;
      const branch = waitEntries.branchMoved;
      const workflowRepository = createOperationWorkflowDrafts(fixtureKeys(configuration.secret, directory));
      const rejectEffect = () => assert.fail('A leitura do recibo restaurado tentou aplicar um efeito.');
      const finalReceipt = await withWorkspaceTransaction(recovered, 'default', tx =>
        workflowRepository.runLocalInTransaction(tx, 'default', { id: waitActor.id, permissions: partialRights },
          { id: branch.id, ...branch.input, commandId: branch.commandId },
          { editLabels: rejectEffect, moveStage: rejectEffect }, { replayOnly: true }));
      assert.deepEqual(finalReceipt, branch.receipt);
      await verifyNativeSavedReplies((path,body,cookie)=>api(path,body,cookie,headers),signed.cookie,savedReplyWrites);
      await verifySavedReplySimulation((path,body,cookie)=>api(path,body,cookie,headers),
        signed.cookie,workflowDraftWrites.saved.id,emailArchive.savedReplies.text);
      const material=await api('/api/company-files/'+materialWrites.document.id+'/download',undefined,signed.cookie,headers);
      assert.equal(material.status,200,material.body);
      assert.equal(material.body,materialWrites.text);
      assert.equal((await api('/api/company-files/'+materialWrites.removedLogoId+'/download',undefined,signed.cookie,headers)).status,404);
      const calendar = await api('/api/calendars/' + calendarWrites.id, undefined, signed.cookie, headers);
      assert.equal(calendar.status,200,calendar.body);
      assert.deepEqual(JSON.parse(calendar.body).calendar,calendarWrites);
      const event = await api('/api/calendar-events/' + eventWrites.id, undefined, signed.cookie, headers);
      assert.equal(event.status,200,event.body);
      assert.deepEqual(JSON.parse(event.body).event,eventWrites);
      verifyCalendarEventExport(await api(eventExportPath(eventWrites),undefined,signed.cookie,headers),eventWrites);
      verifyCalendarEventExport(await api(eventExportPath(icsWrites.event),undefined,signed.cookie,headers),icsWrites.event,icsWrites.uid);
      assert.deepEqual(readCalendarExport(await api(icsWrites.period,undefined,signed.cookie,headers),'agenda.ics'),icsWrites.exported);
      for (const expected of taskWrites.tasks) {
        const opened = await api('/api/tasks/' + expected.id, undefined, signed.cookie, headers);
        assert.equal(opened.status, 200, opened.body);
        assert.deepEqual(JSON.parse(opened.body).task, expected);
      }
      const alerts = await api('/api/task-alerts', undefined, signed.cookie, headers);
      assert.equal(alerts.status, 200, alerts.body);
      const restoredAlerts = JSON.parse(alerts.body).alerts.filter(alert => alert.taskId === taskWrites.notification.taskId);
      assert.deepEqual(restoredAlerts, [taskWrites.notification]);
      const accounts = JSON.parse((await api('/api/accounts', undefined, signed.cookie, headers)).body).workspaces;
      assert.ok(accounts.some(workspace => workspace.id === provisioned.id && workspace.name === provisioned.name));
      const lead = await api('/api/leads/2', undefined, signed.cookie, headers);
      assert.equal(lead.status, 200, lead.body);
      const { lead: contact, schedules, messages } = JSON.parse(lead.body);
      assert.equal(contact.name, 'Contato renomeado no PostgreSQL');
      assert.equal(contact.email, null);
      assert.deepEqual(contact.labels, ['Cliente A', 'Cliente B']);
      assert.equal(contact.draft, null);
      assert.equal(contact.assigned_user_id, 'owner');
      assert.equal(contact.stage, 'pgsql-test-stage');
      assert.equal(contact.outcome, 'won');
      const discarded = JSON.parse((await api('/api/leads/3', undefined, signed.cookie, headers)).body).lead;
      assert.equal(discarded.handoff, true);
      assert.equal(discarded.draft, null);
      assert.equal(messages.filter(message => message.body === draft).length, 1);
      assert.ok(schedules.some(row => row.id === pastScheduleId && row.historical && row.status === 'sent'));
      assert.deepEqual(contact.pipelineStages.map(([, name]) => name), ['Espera', 'Qualificação revisada no PostgreSQL']);
      const media = await api('/api/media/' + mediaId, undefined, signed.cookie, headers);
      assert.equal(media.status, 200, media.body);
      assert.deepEqual(media.bytes, mediaBytes);
      const contactRestored = await api('/api/leads/' + inboundProof.id, undefined, signed.cookie, headers);
      assert.equal(contactRestored.status, 200, contactRestored.body);
      const { lead: created, messages: newHistory } = JSON.parse(contactRestored.body);
      assert.equal(created.name, inboundProof.name);
      assert.equal(created.optedOut, true);
      assert.equal(created.outcome, 'won');
      assert.equal(created.handoff, true);
      assert.equal(created.attribution.firstTouch.utm_source, 'origem-sintetica-inicial');
      assert.equal(created.attribution.lastTouch.utm_source, 'origem-sintetica-final');
      assert.ok(newHistory.some(item => item.body === inboundProof.stopText));
      const restoredCapture = await api('/api/leads/' + captureProof.id, undefined, signed.cookie, headers);
      assert.equal(restoredCapture.status, 200, restoredCapture.body);
      assert.equal(JSON.parse(restoredCapture.body).lead.address, captureProof.address);
      const archivedWhatsApp = JSON.parse((await api('/api/leads/4', undefined, signed.cookie, headers)).body);
      const whatsappMedia = archivedWhatsApp.messages.find(message => message.attachment?.kind === 'document');
      assert.ok(whatsappMedia);
      assert.equal((await api('/api/media/' + whatsappMedia.audio_id, undefined, signed.cookie, headers)).body, '%PDF-whatsapp-Empresa 1');
      const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, signed.cookie, headers);
      assert.equal(switched.status, 200, switched.body);
      await postCutoverProof(publicationProof[1], switched.cookie);
      const peer = await api('/api/leads/2', undefined, switched.cookie, headers);
      assert.equal(peer.status, 200, peer.body);
      assert.notEqual(JSON.parse(peer.body).lead.name, contact.name);
      assert.deepEqual(await summarize(recovered), expected);
      const returned = await api('/api/accounts/switch', { workspaceId: 'default' }, switched.cookie, headers);
      assert.equal(returned.status, 200, returned.body);
      assert.equal(JSON.parse(returned.body).user.workspaceId, 'default');
      const currentWait = await api(waitStatusPath, undefined, returned.cookie, headers);
      assert.equal(currentWait.status, 200, currentWait.body);
      assert.deepEqual(JSON.parse(currentWait.body).receipt, receipt);
      const resumePath = waitStatusPath.split('?')[0];
      const resumeInput = { leadId: Number(heldWait.leadId), version: heldWait.revision,
        commandId: heldWait.commandId, restoreGeneration: receipt.restoreGeneration };
      const stale = await api(resumePath, { ...resumeInput, restoreGeneration: '1' }, returned.cookie, headers, 'PATCH');
      assert.equal(stale.status, 409, stale.body);
      assert.equal((await api(resumePath, { ...resumeInput, commandId: randomUUID() }, returned.cookie, headers, 'PATCH')).status, 404);
      const resumed = await Promise.all([resumeInput, resumeInput].map(input => api(resumePath, input, returned.cookie, headers, 'PATCH')));
      assert.deepEqual(resumed.map(result => result.status), [200, 200], resumed.map(result => result.body));
      assert.deepEqual(resumed.map(result => JSON.parse(result.body).replayed).sort(), [false, true]);
      let completed;
      for (let step = 0; step < 40; step += 1) {
        const response = await api(waitStatusPath, undefined, returned.cookie, headers);
        assert.equal(response.status, 200, response.body);
        completed = JSON.parse(response.body).receipt;
        if (completed.completedAt) break;
        await new Promise(resolve => setTimeout(resolve, 125));
      }
      assert.equal(completed?.commandId, heldWait.commandId);
      assert.equal(completed?.tagSteps, 1);
      const generations = await withWorkspaceTransaction(recovered, 'default', async tx =>
        (await tx.query('SELECT generation FROM crm.workflow_wait_restore_resumes WHERE command_id=$1 ORDER BY generation', [heldWait.commandId])).rows
          .map(row => row.generation));
      assert.deepEqual(generations, ['1','2']);
      assert.equal(await withWorkspaceTransaction(recovered, 'default', async tx =>
        (await tx.query('SELECT 1 FROM crm.operation_workflow_local_runs WHERE command_id=$1', [heldWait.commandId])).rowCount), 1);
    }, { demoWriter: true, mfaOrigin: origin, captureInvitations: true, showStartupError: true });
  } finally { await recovered.end(); }
}

async function exerciseDraftConfirmation({ dataDirectory, password, pool, draft }) {
  const endpoint = '/api/leads/2';
  const login = api => api('/api/auth/login', { email: ownerEmail, password });
  const uncertainId = randomUUID();
  const send = (api, cookie, id, body, usedDraft) => api(endpoint, { body, usedDraft }, cookie, { 'Idempotency-Key': id });
  await withServer(dataDirectory, null, async api => {
    const owner = await login(api);
    assert.equal(owner.status, 200, owner.body);
    assert.equal((await send(api, owner.cookie, uncertainId, draft, true)).status, 502);
    assert.equal(JSON.parse((await api(endpoint, undefined, owner.cookie)).body).lead.draft, draft);
    await withWorkspaceTransaction(pool, 'default', async tx => {
      assert.equal((await tx.query('SELECT 1 FROM crm.inbox_confirmed_drafts WHERE contact_id=2')).rowCount, 0);
      const { rows: [row] } = await tx.query('SELECT state FROM crm.send_intents WHERE command_id=$1', [uncertainId]);
      assert.equal(row.state, 'uncertain');
    });
  }, { demoWriter: true, failDraftConfirmation: true });
  await withServer(dataDirectory, null, async api => {
    const owner = await login(api);
    assert.equal(owner.status, 200, owner.body);
    assert.equal((await send(api, owner.cookie, uncertainId, draft, true)).status, 502);
    const mismatchId = randomUUID();
    assert.equal((await send(api, owner.cookie, mismatchId, 'Mensagem com conteúdo diferente', true)).status, 201);
    assert.equal(JSON.parse((await api(endpoint, undefined, owner.cookie)).body).lead.draft, draft);
    const confirmedId = randomUUID();
    const confirmed = await send(api, owner.cookie, confirmedId, draft, true);
    assert.equal(confirmed.status, 201, confirmed.body);
    assert.deepEqual(JSON.parse((await send(api, owner.cookie, confirmedId, draft, true)).body), JSON.parse(confirmed.body));
    assert.equal((await send(api, owner.cookie, confirmedId, draft, false)).status, 409);
    const lead = JSON.parse((await api(endpoint, undefined, owner.cookie)).body);
    assert.equal(lead.lead.draft, null);
    assert.equal(lead.messages.filter(message => message.body === draft).length, 1);
    await withWorkspaceTransaction(pool, 'default', async tx => {
      const { rows } = await tx.query(`SELECT job.state,job.command_id FROM crm.inbox_confirmed_drafts draft
        JOIN crm.send_intents job ON job.workspace_id=draft.workspace_id AND job.id=draft.job_id WHERE draft.contact_id=2`);
      assert.deepEqual(rows, [{ state: 'confirmed', command_id: confirmedId }]);
    });
  }, { demoWriter: true });
}

async function exercisePipelineStageHistory({ dataDirectory, pool, password, leadsOnlyEmail, workspaceId,
  catalog, catalogPlanSha256, syntheticCatalog, routing }) {
  const endpoint = '/api/pipelines/postgres-default';
  const updatedName = 'Qualificação revisada no PostgreSQL';
  const next = [{ id: 'pgsql-test-stage', name: updatedName, outcome: 'won' }, { name: 'Aguardando decisão' }];
  const firstAccess = api => api('/api/auth/login', { email: ownerEmail, password });
  const options = { demoWriter: true };
  const readFrozenLink = () => withWorkspaceTransaction(pool, 'default', tx =>
    tx.query('SELECT * FROM crm.lead_pipeline_links WHERE contact_id=2').then(result => result.rows));
  const originalLink = await readFrozenLink();
  assert.equal(originalLink.length, 1);
  let createdId;
  await withServer(dataDirectory, null, async api => {
    const owner = await firstAccess(api);
    assert.equal(owner.status, 200, owner.body);
    const reader = await api('/api/auth/login', { email: leadsOnlyEmail, password });
    assert.equal((await api(endpoint + '/stages', { stages: next }, reader.cookie, {}, 'PUT')).status, 403);
    const listing = await api('/api/pipelines', undefined, owner.cookie);
    assert.equal(listing.status, 200, listing.body);
    assert.equal(JSON.parse(listing.body).defaultPipelineId, 'postgres-default');
    assert.equal((await api(endpoint + '/stages', { stages: [next[1]] }, owner.cookie, {}, 'PUT')).status, 409);
    const saved = await api(endpoint + '/stages', { stages: next }, owner.cookie, {}, 'PUT');
    assert.equal(saved.status, 200, saved.body);
    const { pipeline, stages } = JSON.parse(saved.body);
    createdId = stages[1]?.[0];
    assert.match(createdId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(stages, [['pgsql-test-stage', updatedName], [createdId, 'Aguardando decisão']]);
    assert.deepEqual(pipeline.stageDetails.map(row => row.outcome), ['won', null]);
    const board = await api('/api/board', undefined, owner.cookie);
    assert.equal(board.status, 200, board.body);
    assert.deepEqual(JSON.parse(board.body).stages, stages);
    assert.equal(JSON.parse(board.body).leads.find(lead => lead.id === 2).stage, 'pgsql-test-stage');
    const concurrentNames = ['Revisão Alfa', 'Revisão Beta'];
    const concurrent = await Promise.all(concurrentNames.map(name => api(endpoint + '/stages',
      { stages: [{ ...next[0], name }, { id: createdId, name: 'Espera' }] }, owner.cookie, {}, 'PUT')));
    for (const [index, response] of concurrent.entries()) {
      assert.equal(response.status, 200, response.body);
      assert.equal(JSON.parse(response.body).pipeline.stageDetails[0].name, concurrentNames[index]);
    }
    const reordered = await api('/api/pipeline', { stages: [{ id: createdId, name: 'Espera' }, next[0]] }, owner.cookie, {}, 'PUT');
    assert.equal(reordered.status, 200, reordered.body);
    assert.deepEqual(JSON.parse(reordered.body), [[createdId, 'Espera'], ['pgsql-test-stage', updatedName]]);
    await verifyRoutingArchive(api, owner.cookie, routing);
    assert.equal((await api('/api/pipeline-routing', undefined, reader.cookie)).status, 403);
    assert.equal((await api('/api/pipeline-routing/preview', { channel: 'email' }, reader.cookie)).status, 403);
    const otherSession = await firstAccess(api);
    const other = await api('/api/accounts/switch', { workspaceId }, otherSession.cookie);
    assert.equal(other.status, 200, other.body);
    const noArchive = await api('/api/pipeline-routing', undefined, other.cookie);
    assert.equal(noArchive.status, 200, noArchive.body);
    assert.deepEqual(JSON.parse(noArchive.body), { rules: [], archived: false, destinations: [] });
    assert.equal((await api('/api/pipeline-routing/preview', { channel: 'email' }, other.cookie)).status, 409);
    const move = (cookie, stage) => api('/api/leads/2', { stage }, cookie, {}, 'PATCH');
    assert.equal((await move(reader.cookie, createdId)).status, 403);
    assert.equal((await move(owner.cookie, 'archived-stage')).status, 400);
    const moved = await Promise.all([move(owner.cookie, createdId), move(owner.cookie, createdId)]);
    for (const response of moved) {
      assert.equal(response.status, 200, response.body);
      assert.equal(JSON.parse(response.body).stage, createdId);
      assert.equal(JSON.parse(response.body).outcome, 'open');
    }
    const won = await move(owner.cookie, 'pgsql-test-stage');
    assert.equal(won.status, 200, won.body);
    assert.equal(JSON.parse(won.body).outcome, 'won');
    assert.equal(JSON.parse((await move(owner.cookie, createdId)).body).outcome, 'open');
    assert.equal(JSON.parse((await move(owner.cookie, 'pgsql-test-stage')).body).outcome, 'won');
    const setOutcome = (cookie, outcome) => api('/api/leads/2', { outcome }, cookie, {}, 'PATCH');
    const value = 1045.25;
    const reason = 'Concorrente sintético escolhido';
    const newSale = { status:'won', value };
    assert.equal((await setOutcome(reader.cookie, newSale)).status, 403);
    assert.equal((await setOutcome(owner.cookie, { status:'open', value:-1 })).status, 400);
    const sales = await Promise.all([setOutcome(owner.cookie, newSale), setOutcome(owner.cookie, newSale)]);
    for (const sale of sales) {
      assert.equal(sale.status, 200, sale.body);
      assert.equal(JSON.parse(sale.body).value, value);
    }
    const lost = JSON.parse((await setOutcome(owner.cookie, { status:'lost', reason })).body);
    assert.equal(lost.outcome, 'lost');
    assert.equal(lost.stage, 'pgsql-test-stage');
    assert.equal(lost.lost_reason, reason);
    assert.equal(lost.value, value);
    const cleared = JSON.parse((await setOutcome(owner.cookie, { status:'open', value:null })).body);
    assert.equal(cleared.stage, createdId);
    assert.equal(cleared.lost_reason, null);
    assert.equal(cleared.value, null);
    assert.equal(JSON.parse((await setOutcome(owner.cookie, { status:'open', value:0 })).body).value, 0);
    assert.equal((await setOutcome(owner.cookie, { status:'open', value:'-0' })).status, 200);
    assert.equal(JSON.parse((await api('/api/leads/2', undefined, owner.cookie)).body).lead.value, 0);
    const completed = JSON.parse((await setOutcome(owner.cookie, newSale)).body);
    assert.equal(completed.stage, 'pgsql-test-stage');
    assert.equal(completed.outcome, 'won');
    const transfer = (cookie, pipeline) => api('/api/leads/2', { pipeline }, cookie, {}, 'PATCH');
    assert.equal((await transfer(reader.cookie, { id:'postgres-followup' })).status, 403);
    assert.equal((await transfer(owner.cookie, { id:'default' })).status, 400);
    assert.equal((await transfer(owner.cookie, { id:'postgres-followup', stageId:'pgsql-test-stage' })).status, 400);
    const followup = { id:'postgres-followup' };
    for (const result of await Promise.all([transfer(owner.cookie, followup), transfer(owner.cookie, followup)])) {
      assert.equal(result.status, 200, result.body);
      const lead = JSON.parse(result.body);
      assert.deepEqual([lead.pipeline_id, lead.stage, lead.outcome, lead.value, lead.pipeline_pinned, lead.routed_rule_id],
        ['postgres-followup','followup-start','open',value,true,null]);
      assert.equal(lead.pipeline_routing_state, 'manual');
    }
    assert.equal((await move(owner.cookie, 'pgsql-test-stage')).status, 400);
    assert.equal(JSON.parse((await move(owner.cookie, 'followup-won')).body).outcome, 'won');
    const returned = await transfer(owner.cookie, { pipelineId:'postgres-default', stageId:'pgsql-test-stage' });
    assert.equal(returned.status, 200, returned.body);
    assert.equal(JSON.parse(returned.body).outcome, 'won');
    assert.equal(JSON.parse(returned.body).value, value);
    const peer = await api('/api/accounts/switch', { workspaceId }, owner.cookie);
    assert.equal(peer.status, 200, peer.body);
    assert.equal((await api(endpoint, undefined, peer.cookie)).status, 404);
    assert.equal((await api(endpoint + '/stages', { stages: next }, peer.cookie, {}, 'PUT')).status, 404);
    assert.equal((await move(peer.cookie, createdId)).status, 400);
  }, options);
  await withServer(dataDirectory, null, async api => {
    const owner = await firstAccess(api);
    const lead = await api('/api/leads/2', undefined, owner.cookie);
    assert.equal(lead.status, 200, lead.body);
    assert.deepEqual(JSON.parse(lead.body).lead.pipelineStages, [[createdId, 'Espera'], ['pgsql-test-stage', updatedName]]);
    assert.equal(JSON.parse(lead.body).lead.outcome, 'won');
    const board = JSON.parse((await api('/api/board', undefined, owner.cookie)).body);
    assert.equal(board.leads.find(contact => contact.id === 2).outcome, 'won');
    assert.equal(JSON.parse(lead.body).lead.value, 1045.25);
    assert.equal(JSON.parse(lead.body).lead.pipeline_pinned, true);
    assert.equal(board.leads.find(contact => contact.id === 2).value, 1045.25);
    assert.equal(existsSync(join(dataDirectory, 'auth.sqlite')), false);
    assert.equal(existsSync(join(dataDirectory, 'inbox.sqlite')), false);
  }, options);
  assert.deepEqual((await catalog.verifyCatalog('default', catalogPlanSha256, syntheticCatalog)).catalog,
    (await catalog.readOperationalCatalog('default')).catalog);
  assert.deepEqual(await readFrozenLink(), originalLink);
  await withWorkspaceTransaction(pool, workspaceId, async tx => {
    assert.equal((await tx.query('SELECT * FROM crm.pipeline_stage_history')).rowCount, 0);
    assert.equal((await tx.query('SELECT 1 FROM crm.inbox_contact_stage_moves')).rowCount, 0);
  });
  await withWorkspaceTransaction(pool, 'default', async tx => {
    const history = await tx.query('SELECT revision,ciphertext FROM crm.pipeline_stage_history ORDER BY revision');
    assert.deepEqual(history.rows.map(row => row.revision), ['1', '2', '3', '4']);
    assert.ok(history.rows.every(row => !row.ciphertext.includes(updatedName)));
    const moves = await tx.query('SELECT revision,ciphertext FROM crm.inbox_contact_stage_moves ORDER BY revision');
    assert.deepEqual(moves.rows.map(row => row.revision), Array.from({ length:12 }, (_,index) => String(index+1)));
    assert.ok(moves.rows.every(row => !row.ciphertext.includes(createdId) && !row.ciphertext.includes('Concorrente sintético escolhido')));
  });
}

function syntheticWebAuthnDevice(origin, { rsa = false } = {}) {
  const { publicKey, privateKey } = rsa ? generateKeyPairSync('rsa', { modulusLength: 2048 })
    : generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = randomBytes(32);
  const cose = isoCBOR.encode(new Map(rsa
    ? [[1, 3], [3, -257], [-1, Buffer.from(jwk.n, 'base64url')], [-2, Buffer.from(jwk.e, 'base64url')]]
    : [[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
  return (challenge, { counter = 0, verified = true } = {}) => {
    const registering = challenge.type === 'register';
    const clientData = Buffer.from(JSON.stringify({ type: registering ? 'webauthn.create' : 'webauthn.get',
      challenge: challenge.publicKey.challenge, origin, crossOrigin: false }));
    const header = Buffer.alloc(37);
    createHash('sha256').update(new URL(origin).hostname).digest().copy(header);
    header[32] = 0x01 | (verified ? 0x04 : 0) | (registering ? 0x40 : 0);
    header.writeUInt32BE(counter, 33);
    const common = { id: id.toString('base64url'), rawId: id.toString('base64url'), type: 'public-key', clientExtensionResults: {} };
    if (registering) {
      const aaguidAndLength = Buffer.alloc(18);
      aaguidAndLength.writeUInt16BE(id.length, 16);
      const authData = Buffer.concat([header, aaguidAndLength, id, cose]);
      const attestationObject = Buffer.from(isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])));
      return { ...common, response: { clientDataJSON: clientData.toString('base64url'), attestationObject: attestationObject.toString('base64url') } };
    }
    const signature = sign('sha256', Buffer.concat([header, createHash('sha256').update(clientData).digest()]), privateKey);
    return { ...common, response: { clientDataJSON: clientData.toString('base64url'), authenticatorData: header.toString('base64url'),
      signature: signature.toString('base64url'), userHandle: Buffer.from('owner').toString('base64url') } };
  };
}

async function exercisePostgresWebAuthn({ dataDirectory, pool, password, origin, passwordOnlyCookie, peer }) {
  const device = syntheticWebAuthnDevice(origin);
  const headers = { Host: new URL(origin).host, 'X-Forwarded-Proto': 'https', Origin: origin };
  const login = api => api('/api/auth/login', { email: ownerEmail, password }, undefined, headers);
  const finish = (api, challenge, cookies, options) => api('/api/auth/mfa/finish',
    { id: challenge.id, credential: device(challenge, options) }, cookies, headers);
  function scopedChallenge(cookie, operation) {
    const challengeHash = hashAuthToken(readAuthCookie({ headers: { cookie } }, 'follow_leadz_mfa'));
    return withPostgresTransaction(pool, async tx => {
      await tx.query("SELECT pg_catalog.set_config('crm.webauthn_cookie', $1, true)", [challengeHash]);
      return operation(tx, challengeHash);
    });
  }
  async function saveChallenge(cookie) {
    const { rows: [row] } = await scopedChallenge(cookie, tx => tx.query('SELECT * FROM crm.auth_webauthn_challenges'));
    assert.ok(row);
    return () => scopedChallenge(cookie, (tx, hash) => tx.query(`INSERT INTO crm.auth_webauthn_challenges
      (cookie_hash,id,expires_at,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [hash, row.id, row.expires_at, row.envelope_version, row.key_id, row.nonce, row.tag, row.ciphertext]));
  }
  const options = { demoWriter: true, mfaOrigin: origin, captureInvitations: true };
  let provenCookie, sourceCookie;
  await withServer(dataDirectory, null, async api => {
    assert.equal((await api('/api/auth/login', { email: ownerEmail, password })).status, 403);
    const passwordOnly = await api('/api/auth/me', undefined, passwordOnlyCookie, headers);
    assert.equal(passwordOnly.status, 401, passwordOnly.body);
    const unrelated = await api('/api/auth/login', { email: readerEmail, password, workspaceId: peer }, undefined, headers);
    assert.equal(unrelated.status, 403, unrelated.body);
    assert.equal(JSON.parse(unrelated.body).code, 'workspace_unavailable');
    const pending = await login(api);
    assert.equal(pending.status, 202, pending.body);
    assert.match(pending.headers.get('set-cookie'), /HttpOnly.*SameSite=Strict.*Secure/);
    assert.equal(readAuthCookie({ headers: { cookie: pending.cookie } }), null);
    const challenge = JSON.parse(pending.body).mfa;
    assert.equal(challenge.type, 'register');
    assert.equal((await finish(api, challenge)).status, 400);
    assert.equal((await api('/api/auth/me', undefined, pending.cookie, headers)).status, 401);
    const wrongOrigin = await api('/api/auth/mfa/finish', { id: challenge.id, credential: device(challenge) }, pending.cookie,
      { ...headers, Origin: 'https://other.example.test' });
    assert.equal(wrongOrigin.status, 403);
    const missingOrigin = await api('/api/auth/mfa/finish', { id: challenge.id, credential: device(challenge) }, pending.cookie,
      { Host: headers.Host, 'X-Forwarded-Proto': 'https' });
    assert.equal(missingOrigin.status, 403);
    const completions = await Promise.all([finish(api, challenge, pending.cookie), finish(api, challenge, pending.cookie)]);
    assert.deepEqual(completions.map(row => row.status).sort(), [200, 400], JSON.stringify(completions.map(row => row.body)));
    provenCookie = completions.find(row => row.status === 200).cookie;
    assert.equal((await api('/api/auth/me', undefined, provenCookie, headers)).status, 200);
  }, options);
  await withServer(dataDirectory, null, async api => {
    assert.equal((await api('/api/auth/me', undefined, provenCookie, headers)).status, 200);
    const switched = await api('/api/accounts/switch', { workspaceId: peer }, provenCookie, headers);
    assert.equal(switched.status, 200, switched.body);
    assert.equal(JSON.parse(switched.body).user.workspaceId, peer);
    assert.equal((await api('/api/auth/me', undefined, provenCookie, headers)).status, 401);
    const unverified = await login(api);
    const failed = JSON.parse(unverified.body).mfa;
    assert.equal(failed.type, 'authenticate');
    assert.equal((await finish(api, failed, unverified.cookie, { counter: 1, verified: false })).status, 400);
    assert.equal((await finish(api, failed, unverified.cookie, { counter: 1 })).status, 400);
    const cancelled = await login(api);
    const restoreCancelled = await saveChallenge(cancelled.cookie);
    const logout = await api('/api/auth/logout', {}, cancelled.cookie, headers);
    assert.equal(logout.status, 200, logout.body);
    await restoreCancelled();
    assert.equal((await finish(api, JSON.parse(cancelled.body).mfa, cancelled.cookie)).status, 400);
    const pending = await login(api);
    const challenge = JSON.parse(pending.body).mfa;
    const restoreCompleted = await saveChallenge(pending.cookie);
    const signedIn = await finish(api, challenge, pending.cookie);
    assert.equal(signedIn.status, 200, signedIn.body);
    await restoreCompleted();
    assert.equal((await finish(api, challenge, pending.cookie)).status, 400);
    const next = await login(api);
    const counted = await finish(api, JSON.parse(next.body).mfa, next.cookie, { counter: 1 });
    assert.equal(counted.status, 200, counted.body);
    sourceCookie = counted.cookie;
    const stale = await login(api);
    assert.equal((await finish(api, JSON.parse(stale.body).mfa, stale.cookie, { counter: 1 })).status, 400);
    await assert.rejects(withPostgresTransaction(pool, async tx => {
      await tx.query("SELECT pg_catalog.set_config('crm.auth_actor', 'owner', true)");
      await tx.query('UPDATE crm.auth_webauthn_credentials SET sign_count=0');
    }), { code: '23514' });
    for (let attempt = 1; attempt < 10; attempt += 1) assert.equal((await login(api)).status, 202);
    assert.equal((await login(api)).status, 429);
    assert.equal(existsSync(join(dataDirectory, 'auth.sqlite')), false);
  }, options);
  const invitationProof = await withServer(dataDirectory, null, api =>
    exercisePostgresInvitations(api, { dataDirectory, sourceCookie, headers, peer, password, origin, pool }), options);
  return { device, sourceCookie, invitationProof };
}

async function exercisePostgresInvitations(api, { dataDirectory, sourceCookie, headers, peer, password, origin, pool }) {
  const read = (path, cookies = sourceCookie, extra = {}) => api(path, undefined, cookies, { ...headers, ...extra });
  const post = (path, input, cookies, extra = {}) => api(path, input, cookies, { ...headers, ...extra });
  const manager = { name: 'Gestor sintético convidado', email: 'convite-099-gestor@example.test', jobRole: 'gerente',
    permissions: ['team.view', 'team.manage', 'leads.view'] };
  const forPayload = (id, workspaceId = 'default') => {
    const filename = join(dataDirectory, 'synthetic-invitations', id + '.txt');
    assert.equal(statSync(filename).mode & 0o777, 0o600);
    const url = new URL(readFileSync(filename, 'utf8').trim(), origin);
    assert.equal(url.pathname, '/invite/' + workspaceId);
    return { workspaceId, token: new URLSearchParams(url.hash.slice(1)).get('token') };
  };
  const path = '/api/team/invitations';
  const inspect = (payload, extra = {}) => post('/api/invitations/inspect', payload, undefined, extra);
  const accept = (payload, password, cookies) => post('/api/invitations/accept', { ...payload, password }, cookies);
  assert.equal((await read(path)).status, 200);
  assert.equal((await read(path, null)).status, 401);
  assert.equal((await post(path, { ...manager, email: 'nao-sintetico@example.com' }, sourceCookie)).status, 400);
  const simultaneous = await Promise.all([post(path, manager, sourceCookie), post(path, manager, sourceCookie)]);
  assert.deepEqual(simultaneous.map(row => row.status).sort(), [201, 409]);
  const issued = simultaneous.find(row => row.status === 201);
  assert.equal(issued.headers.get('cache-control'), 'no-store');
  const { invitation } = JSON.parse(issued.body);
  const original = forPayload(invitation.id);
  assert.ok(!issued.body.includes(original.token) && !issued.body.includes(hashAuthToken(original.token)));
  assert.equal((await inspect({ ...original, workspaceId: peer })).status, 410);
  assert.equal((await inspect(original, { Origin: 'https://outro.example.test' })).status, 403);
  const reissued = await post(path + '/' + invitation.id + '/resend', {}, sourceCookie);
  assert.equal(reissued.status, 200);
  const issuedPayload = forPayload(invitation.id);
  assert.ok(original.token !== issuedPayload.token);
  assert.equal((await inspect(original)).status, 410);
  const inspection = await inspect(issuedPayload);
  assert.equal(inspection.status, 200);
  assert.ok(!inspection.body.includes(issuedPayload.token));
  assert.equal(JSON.parse(inspection.body).existingUser, false);
  assert.equal((await accept(issuedPayload, 'curta')).status, 400);
  const redeemed = await Promise.all([accept(issuedPayload, password), accept(issuedPayload, password)]);
  assert.deepEqual(redeemed.map(row => row.status).sort(), [202, 410]);
  const proof = redeemed.find(row => row.status === 202);
  assert.equal((await read('/api/auth/me', proof.cookie)).status, 401);
  assert.ok(!existsSync(join(dataDirectory, 'synthetic-invitations', invitation.id + '.txt')));
  const { mfa } = JSON.parse(proof.body);
  assert.equal(mfa.type, 'register');
  const device = syntheticWebAuthnDevice(origin);
  const signed = await post('/api/auth/mfa/finish', { id: mfa.id, credential: device(mfa) }, proof.cookie);
  assert.equal(signed.status, 200);
  const signedUser = JSON.parse(signed.body).user;
  assert.equal(signedUser.workspaceId, 'default');
  assert.deepEqual([...signedUser.permissions].sort(), [...manager.permissions].sort());
  assert.equal((await post(path, { ...manager, email: 'convite-099-excesso@example.test', permissions: ['team.manage', 'settings.manage'] }, signed.cookie)).status, 403);

  const child = { name: 'Pessoa convidada pelo gestor', email: 'convite-099-filho@example.test', jobRole: 'sdr', permissions: ['leads.view'] };
  const childResponse = await post(path, child, signed.cookie);
  assert.equal(childResponse.status, 201);
  const childId = JSON.parse(childResponse.body).invitation.id;
  const childPayload = forPayload(childId);
  const reduced = await api('/api/team/' + signedUser.id, { permissions: ['team.view', 'team.manage'] }, sourceCookie, headers, 'PATCH');
  assert.equal(reduced.status, 200);
  assert.equal((await inspect(childPayload)).status, 410);
  assert.equal((await accept(childPayload, password)).status, 410);
  const revoked = await api(path + '/' + childId, undefined, sourceCookie, headers, 'DELETE');
  assert.equal(revoked.status, 200);
  assert.equal(JSON.parse(revoked.body).invitation.status, 'revoked');

  const otherOwner = await post('/api/accounts/switch', { workspaceId: peer }, sourceCookie);
  assert.equal(otherOwner.status, 200);
  assert.equal((await read(path, otherOwner.cookie, { 'X-Workspace-Id': 'default' })).status, 409);
  const inOther = await read(path, otherOwner.cookie);
  assert.deepEqual(JSON.parse(inOther.body).invitations, []);
  const added = await post(path, { ...child, email: readerEmail }, otherOwner.cookie);
  assert.equal(added.status, 201);
  const existing = forPayload(JSON.parse(added.body).invitation.id, peer);
  assert.equal(JSON.parse((await inspect(existing)).body).existingUser, true);
  assert.equal((await accept(existing, 'senha incorreta')).status, 401);
  const registered = await accept(existing, password);
  assert.equal(registered.status, 200);
  assert.equal(JSON.parse(registered.body).user.workspaceId, peer);
  const root = await post('/api/accounts/switch', { workspaceId: 'default' }, otherOwner.cookie);
  assert.equal(root.status, 200);
  const list = JSON.parse((await read(path, root.cookie)).body).invitations;
  assert.deepEqual(list.map(item => item.status).sort(), ['accepted', 'revoked']);
  await withWorkspaceTransaction(pool, 'default', async tx => {
    assert.equal((await tx.query('SELECT id FROM crm.auth_invitations')).rowCount, 0);
    assert.equal((await tx.query('UPDATE crm.auth_invitations SET status=$1', ['revoked'])).rowCount, 0);
  });
  return { list, consumed: issuedPayload.token };
}

function demoEnvironment() {
  return { CRM_DEMO_POSTGRES: '1', CRM_OWNER_EMAIL: ownerEmail };
}

function mfaEnvironment(origin) {
  return origin ? { CRM_PUBLIC_ORIGIN: origin, CRM_REQUIRE_PRIVILEGED_MFA: '1' } : {};
}

async function runConfiguredRollback(directory, operation = '--revert-demo-postgres', origin, script = serverModule) {
  const child = spawn(process.execPath, [fileURLToPath(script), ...(Array.isArray(operation) ? operation : [operation])], {
    env: { PATH: process.env.PATH, DATA_DIR: directory, WHATSAPP_ENABLED: '0', ...demoEnvironment(), ...mfaEnvironment(origin) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

async function exerciseDurableCutover({ dataDirectory, configuration, pool, repository, password, workspaces }) {
  const directory = configuration.directory;
  const calls = () => readFileSync(join(directory, 'demo-transport.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const commandId = randomUUID(), failFlag = join(directory, 'fail-confirmation');
  const key = { 'Idempotency-Key': commandId };
  const first = { body: 'Nova resposta da primeira empresa' }, second = { body: 'Nova resposta da segunda empresa' };
  await withServer(dataDirectory, { ...configuration, durable: true }, async api => {
    const restricted = await api('/api/auth/login', { email: readerEmail, password });
    assert.ok([403, 404].includes((await api('/api/leads/2', first, restricted.cookie, key)).status));
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    assert.equal((await api('/api/leads/2', first, owner.cookie)).status, 400);
    const sameCommand = await Promise.all([1, 2].map(() => api('/api/leads/2', first, owner.cookie, key)));
    const response = sameCommand.find(item => item.status === 201) ?? sameCommand[0];
    const diagnostic = join(directory, 'confirmation-error');
    assert.equal(response.status, 201, existsSync(diagnostic) ? readFileSync(diagnostic, 'utf8') : response.body);
    for (const repeated of sameCommand) assert.ok(repeated.status === 409 || repeated.body === response.body);
    assert.equal((await api('/api/leads/2', first, owner.cookie, key)).body, response.body);
    assert.equal((await api('/api/leads/2', second, owner.cookie, key)).status, 409);
    const offline = join(directory, 'destination-offline');
    writeFileSync(offline, '');
    try {
      assert.equal((await api('/api/leads/2', first, owner.cookie, key)).body, response.body);
      assert.equal((await api('/api/leads/2', first, owner.cookie, { 'Idempotency-Key': randomUUID() })).status, 409);
    } finally { rmSync(offline); }
    assert.equal(calls().length, 1);
    assert.ok(JSON.parse((await api('/api/leads/2', undefined, owner.cookie)).body).messages.some(row => row.body === first.body));

    const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, owner.cookie);
    assert.equal(switched.status, 200);
    writeFileSync(failFlag, '');
    assert.equal((await api('/api/leads/2', second, switched.cookie, key)).status, 502);
    assert.equal((await api('/api/leads/2', second, switched.cookie, key)).status, 502);
  });
  rmSync(failFlag);
  // Reopen the actual server after the failure to verify the persisted attempt cannot re-send.
  await withServer(dataDirectory, { ...configuration, durable: true }, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, owner.cookie);
    assert.equal((await api('/api/leads/2', second, switched.cookie, key)).status, 502);
  });
  const sent = calls();
  assert.deepEqual(sent.map(row => row.workspaceId), workspaces.map(({ id }) => id));
  assert.equal(await repository.countMessages(workspaces[1].id, 2), 1);
  const [late] = sent.slice(1);
  const { rows: [attempt] } = await withWorkspaceTransaction(pool, late.workspaceId, tx => tx.query(
    'SELECT id AS "attemptId",lease_id AS "leaseId" FROM crm.send_attempts WHERE workspace_id=$1 AND intent_id=$2',
    [late.workspaceId, late.jobId]));
  const intents = createSendIntentRepository({ pool, keyProvider: fixtureKeys(configuration.secret, directory),
    recordConfirmation: recordDemoReply(repository, directory) });
  assert.equal(await intents.confirmReceipt(late.workspaceId, { ...attempt, jobId: late.jobId }, late.receipt), true);
  for (const [index, workspace] of workspaces.entries()) {
    const { messages } = await repository.page(workspace.id, 2);
    const outbound = messages.filter(message => message.direction === 'out');
    assert.equal(outbound.length, 1);
    assert.equal(outbound[0].body, [first, second][index].body);
    const legacy = openCrm(join(workspace.directory, 'inbox.sqlite'), { externalAutomations: true });
    try {
      assert.equal(legacy.messages(2).length, 1);
      const [message] = outbound;
      const { channelId, account, senderUserId, senderKind } = message.metadata;
      // The PostgreSQL writer is stopped before merging the exact confirmed receipt into the fallback copy.
      for (let retry = 0; retry < 2; retry += 1) legacy.recordOutbound(2, message.externalId, message.body, false, null, account,
        { channelId, userId: senderUserId, senderKind, createdAt: message.createdAt });
      const local = legacy.messages(2).filter(row => row.direction === 'out');
      assert.deepEqual(local.map(row => [row.body, row.raw_external_id, row.sender_user_id]),
        [[message.body, message.externalId, senderUserId]]);
    }
    finally { legacy.close(); }
  }
  await withServer(dataDirectory, null, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    assert.ok(JSON.parse((await api('/api/leads/2', undefined, owner.cookie)).body).messages.some(row => row.body === first.body));
    const switched = await api('/api/accounts/switch', { workspaceId: workspaces[1].id }, owner.cookie);
    assert.ok(JSON.parse((await api('/api/leads/2', undefined, switched.cookie)).body).messages.some(row => row.body === second.body));
  });
  assert.equal(calls().length, 2);
}

async function exerciseArchivedChannelAccess(api, { pool, owner, reader, leadsOnly }) {
  const email = await api('/api/leads/1', undefined, owner.cookie);
  assert.equal(email.status, 200, email.body);
  const emailLead = JSON.parse(email.body);
  assert.equal(emailLead.lead.channel, 'email');
  assert.equal(emailLead.lead.last_message, undefined);
  assert.equal(emailLead.lead.draft, null);
  assert.deepEqual(emailLead.messages, []);
  const { rows: [emailAttachment] } = await withWorkspaceTransaction(pool, 'default', tx => tx.query(`SELECT reference.media_id::text AS id
    FROM crm.inbox_media_refs reference JOIN crm.message_attachments attachment
      ON attachment.workspace_id=reference.workspace_id AND attachment.id=reference.attachment_id
    JOIN crm.messages message ON message.workspace_id=attachment.workspace_id AND message.id=attachment.message_id
    WHERE message.contact_id=1 LIMIT 1`));
  assert.ok(emailAttachment);
  assert.equal((await api('/api/media/' + emailAttachment.id, undefined, owner.cookie)).status, 404);
  const conversation = await api('/api/leads/4', undefined, owner.cookie);
  assert.equal(conversation.status, 200, conversation.body);
  const whatsApp = JSON.parse(conversation.body);
  assert.equal(whatsApp.lead.channel, 'whatsapp');
  assert.equal(whatsApp.hasMore, true);
  const older = await api('/api/leads/4?before=' + whatsApp.messages[0].id, undefined, owner.cookie);
  assert.equal(older.status, 200, older.body);
  assert.ok(JSON.parse(older.body).messages.some(message => message.body === 'Entrada WhatsApp arquivada Empresa 1'));
  const reference = whatsApp.messages.find(message => message.attachment?.kind === 'document');
  assert.ok(reference);
  const bytes = await api('/api/media/' + reference.audio_id, undefined, owner.cookie);
  assert.equal(bytes.status, 200, bytes.body);
  assert.equal(bytes.body, '%PDF-whatsapp-Empresa 1');
  assert.equal((await api('/api/leads/4', undefined, reader.cookie)).status, 404);
  assert.equal((await api('/api/media/' + reference.audio_id, undefined, reader.cookie)).status, 404);
  assert.deepEqual(JSON.parse((await api('/api/leads/4', undefined, leadsOnly.cookie)).body).messages, []);
  const channels = await api('/api/channels', undefined, owner.cookie);
  assert.equal(channels.status, 200, channels.body);
  assert.deepEqual(JSON.parse(channels.body), { channels: [], defaultChannelId: null,
    historicalDefaultChannelId:null,archiveOnly:true,needsReview:false,canConfigure:true });
  const channelStatus = await api('/api/channel', undefined, owner.cookie);
  assert.deepEqual(JSON.parse(channelStatus.body), { state: 'offline', channelId: null, onlineCount: 0, totalChannels: 0,archiveOnly:true });
  assert.equal((await api('/api/channel?channelId=numero-arquivado&pairing=1', undefined, owner.cookie)).status, 404);
  const mailboxes = await api('/api/email/accounts', undefined, owner.cookie);
  assert.equal(mailboxes.status, 200, mailboxes.body);
  assert.deepEqual(JSON.parse(mailboxes.body), { accounts: [], canManage: false, archiveOnly: true });
  assert.equal((await api('/api/email/accounts', undefined, reader.cookie)).status, 403);
  assert.equal((await api('/api/email/accounts/' + randomUUID(), undefined, owner.cookie)).status, 404);
  const emailHistory = await api('/api/email/messages', undefined, owner.cookie);
  assert.equal(emailHistory.status, 200, emailHistory.body);
  assert.deepEqual(JSON.parse(emailHistory.body), { messages: [], total: 0, hasMore: false, page: 1, limit: 40, archiveOnly: true });
  assert.equal((await api('/api/email/messages', undefined, reader.cookie)).status, 403);
  assert.equal((await api('/api/email/messages/' + randomUUID(), undefined, owner.cookie)).status, 404);
}

function archivedWhatsAppBody(index) {
  return index === 2 ? 'Ação em São Luís.\n\nPróximo passo: revisão. 👋' : 'Mensagem arquivada ' + index;
}

async function exercisePostgresContactExport(api, { owner, reader, leadsOnly, password }) {
  const endpoint = '/api/contact-tools';
  const exported = await api(endpoint, undefined, owner.cookie);
  assert.equal(exported.status, 200, exported.body);
  const { rows, includesHistory } = JSON.parse(exported.body);
  assert.equal(includesHistory, true);
  assert.deepEqual(rows.map(row => row.lead_id).sort(), [1, 4]);
  const whatsapp = rows.find(row => row.lead_id === 4);
  const email = rows.find(row => row.lead_id === 1);
  assert.deepEqual(email.historico, []);
  assert.equal(whatsapp.telefone, '551155550200');
  assert.deepEqual(whatsapp.historico.map(message => message.texto), [
    'Entrada WhatsApp arquivada Empresa 1',
    ...Array.from({ length: 82 }, (_, index) => archivedWhatsAppBody(index + 1)),
    'Documento WhatsApp arquivado'
  ]);
  assert.equal(new Set(whatsapp.historico.map(message => message.id)).size, whatsapp.historico.length);
  const single = await api(endpoint + '?leadId=4', undefined, owner.cookie);
  assert.equal(single.status, 200, single.body);
  const individual = JSON.parse(single.body);
  assert.equal(individual.includesHistory, true);
  assert.equal(individual.rows.length, 1);
  const { lead_id, nome, telefone, email: address, historico } = individual.rows[0];
  assert.deepEqual({ lead_id, nome, telefone, email: address, historico }, whatsapp);
  assert.equal((await api(endpoint + '?leadId=4', undefined, reader.cookie)).status, 403);
  assert.equal(whatsapp.historico[1].autor, 'Dono sintético');
  assert.deepEqual(whatsapp.historico.at(-1).anexos, [{ nome: 'WhatsApp.pdf', tipo: 'document', mime: 'application/pdf' }]);
  assert.equal((await api(endpoint, undefined, leadsOnly.cookie)).status, 403);
  const exportRights = ['dashboard.view', 'dashboard.export'];
  async function exportWith(original, address, permissions, expected) {
    const { user } = JSON.parse((await api('/api/auth/me', undefined, original.cookie)).body);
    const change = values => api('/api/team/' + user.id, { permissions: values }, owner.cookie, {}, 'PATCH');
    assert.equal((await change([...permissions, ...exportRights])).status, 200);
    try {
      const session = await api('/api/auth/login', { email: address, password });
      const reply = await api(endpoint, undefined, session.cookie);
      assert.equal(reply.status, 200, reply.body);
      await expected(JSON.parse(reply.body), session.cookie);
    } finally {
      assert.equal((await change(permissions)).status, 200);
    }
  }
  await exportWith(leadsOnly, leadsOnlyEmail, ['leads.view', 'leads.view_all'], result => {
    assert.equal(result.includesHistory, false);
    assert.deepEqual(result.rows.map(row => row.lead_id).sort(), [1, 4]);
    assert.ok(result.rows.every(row => !Object.hasOwn(row, 'historico')));
  });
  await exportWith(reader, readerEmail, ['inbox.view', 'leads.view'], async (result, cookie) => {
    assert.deepEqual(result.rows, []);
    assert.equal((await api(endpoint + '?leadId=4', undefined, cookie)).status, 404);
  });
  console.log('PostgreSQL: exportação individual e geral preservaram as 84 mensagens e o escopo da carteira.');
}

async function exerciseLargeContactExport({ dataDirectory, pool, password, repository, keyProvider, workspaceId }) {
  const id = '9007199254741001';
  const messageId = '9007199254741002';
  const authority = createInboxContactAuthority({ pool, keyProvider });
  const display = createInboxContactDisplay({ pool, keyProvider });
  await withWorkspaceTransaction(pool, workspaceId, async tx => {
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('follow-leadz-demo-writer', 0))");
    await repository.createContactInTransaction(tx, workspaceId, { id, channel: 'whatsapp',
      address: '551155550300@s.whatsapp.net', name: 'Contato arquivado com ID de 64 bits' });
    await authority.registerInTransaction(tx, workspaceId, id, { assignedUserId: 'owner', assignedUserName: 'Proprietário', suppressed: false });
    await display.importInTransaction(tx, workspaceId, id, { handoff: false, draft: null, created_at: timestamp,
      created_source: 'import', labels: [] });
    await repository.addMessageInTransaction(tx, workspaceId, id, { id: messageId, body: 'Histórico com ID de 64 bits',
      createdAt: timestamp, direction: 'in', externalId: 'entrada-64-bits' });
  });
  await withServer(dataDirectory, null, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    const peer = await api('/api/accounts/switch', { workspaceId }, owner.cookie);
    const exported = await api('/api/contact-tools', undefined, peer.cookie);
    assert.equal(exported.status, 200, exported.body);
    const row = JSON.parse(exported.body).rows.find(contact => contact.lead_id === id);
    assert.ok(row);
    assert.equal(row.historico[0].id, messageId);
  }, { demoWriter: true });
}

function cookieHeader(values) {
  return values.map(value => value.split(';', 1)[0]).join('; ');
}

const archiveMailFrame = /^event: archived-email\ndata: ([0-9a-f-]{36})\n\n/gm;
const archiveMailTokens = frames => new Set([...frames.matchAll(archiveMailFrame)].map(frame => frame[1]));
const inboxFrames = stream => stream.frames.replace(archiveMailFrame, '');

async function exercisePostgresInboxEvents(api, { owner, reader, password, peer, editLabel, intents }) {
  assert.equal((await api('/api/events')).status, 401);
  const homeLogin = await api('/api/auth/login', { email: ownerEmail, password });
  const otherLogin = await api('/api/auth/login', { email: ownerEmail, password });
  const otherCompany = await api('/api/accounts/switch', { workspaceId: peer }, otherLogin.cookie);
  assert.equal(otherCompany.status, 200, otherCompany.body);
  const home = await api.openEvents(homeLogin.cookie);
  try {
    const other = await api.openEvents(otherCompany.cookie);
    try {
      assert.equal(home.status, 200);
      assert.equal(other.status, 200);
      const ready = 'event: inbox\ndata: ready\n\n';
      const updated = 'event: inbox\ndata: updated\n\n';
      await until(() => home.frames.includes(ready) && other.frames.includes(ready));
      assert.equal((await editLabel('add', 'Marcador efêmero de atualização')).status, 200);
      await until(() => home.frames.includes(updated));
      assert.equal(inboxFrames(home), ready + updated);
      assert.equal(inboxFrames(other), ready);
      assert.equal(archiveMailTokens(home.frames).size, 1);
      assert.equal((await editLabel('remove', 'Marcador efêmero de atualização')).status, 200);
      await until(() => inboxFrames(home) === ready + updated + updated);
      assert.equal((await api('/api/accounts/switch', { workspaceId: 'default' }, otherCompany.cookie)).status, 200);
      await until(() => other.closed);
      assert.equal(inboxFrames(other), ready);
      assert.equal(home.closed, false);
      await exerciseExpiredScheduleEvent(api, home, owner.cookie, intents, ready + updated.repeat(3));
      const readerStream = await api.openEvents(reader.cookie);
      try {
        await until(() => readerStream.frames.includes(ready));
        const { user } = JSON.parse((await api('/api/auth/me', undefined, reader.cookie)).body);
        const membership = active => api('/api/team/' + user.id, { active }, owner.cookie, {}, 'PATCH');
        assert.equal((await membership(false)).status, 200);
        await until(() => readerStream.closed);
        assert.equal(home.closed, false);
        assert.equal((await membership(true)).status, 200);
      } finally {
        readerStream.close();
      }
      assert.equal((await api('/api/auth/logout', {}, homeLogin.cookie)).status, 200);
      await until(() => home.closed);
    } finally {
      other.close();
    }
  } finally {
    home.close();
  }
}

async function exerciseExpiredScheduleEvent(api, stream, cookie, intents, expectedFrames) {
  const workspace = 'default';
  const body = 'Agendamento interrompido no transporte de teste';
  const { jobId } = await intents.enqueue(workspace, { kind: 'manual-message', commandId: randomUUID(),
    availableAt: '2000-01-01T00:00:00.000Z', actorId: 'owner', leadId: '2', channelId: 'demo',
    accountId: 'demo', body, scheduled: true }, async (tx, id) => {
    await intents.linkScheduleInTransaction(tx, workspace, '2', id);
    // Restore a synthetic worker state atomically before the online poller can claim it.
    const leaseId = randomUUID();
    await tx.query(`UPDATE crm.send_intents SET state='started', lease_id=$3,
      lease_expires_at=statement_timestamp() - INTERVAL '1 second' WHERE workspace_id=$1 AND id=$2`,
    [workspace, id, leaseId]);
    await tx.query('INSERT INTO crm.send_attempts(workspace_id,id,intent_id,lease_id) VALUES($1,$2,$3,$4)',
      [workspace, randomUUID(), id, leaseId]);
  });
  await until(() => inboxFrames(stream) === expectedFrames);
  const { schedules } = JSON.parse((await api('/api/leads/2', undefined, cookie)).body);
  assert.equal(schedules.find(item => item.id === jobId)?.status, 'uncertain');
}

async function exerciseContactAssignments(api, { pool, owner, reader, password, peer }) {
  const read = async cookie => api('/api/leads/2', undefined, cookie);
  const assign = (cookie, userId) => api('/api/leads/2', { assignment: { userId } }, cookie, {}, 'PATCH');
  const patchMember = (id, permissions) => api('/api/team/' + id, { permissions }, owner.cookie, {}, 'PATCH');
  const { user: operator } = JSON.parse((await api('/api/auth/me', undefined, reader.cookie)).body);
  assert.equal((await api('/api/team/directory', undefined, reader.cookie)).status, 403);
  assert.equal((await assign(reader.cookie, operator.id)).status, 403);
  assert.equal((await assign(owner.cookie, randomUUID())).status, 400);
  const disabled = JSON.parse((await api('/api/team', undefined, owner.cookie)).body).members
    .find(member => member.email === disabledMemberEmail);
  assert.ok(disabled);
  assert.equal((await assign(owner.cookie, disabled.id)).status, 400);
  const reply = ['inbox.view', 'inbox.reply', 'leads.view', 'leads.view_unassigned'];
  const assignee = async permissions => {
    assert.equal((await patchMember(operator.id, permissions)).status, 200);
    return (await api('/api/auth/login', { email: leadsOnlyEmail, password })).cookie;
  };
  const replyCookie = await assignee(reply);
  const directory = await api('/api/team/directory', undefined, replyCookie);
  assert.equal(directory.status, 200, directory.body);
  const { members } = JSON.parse(directory.body);
  assert.ok(members.some(member => member.id === operator.id));
  assert.ok(!members.some(member => member.id === disabled.id));
  assert.ok(members.every(member => Object.keys(member).sort().join(',') === 'id,name'));
  assert.equal((await read(replyCookie)).status, 404);
  assert.equal((await assign(owner.cookie, null)).status, 200);
  assert.equal((await assign(replyCookie, 'owner')).status, 403);
  const claimed = await assign(replyCookie, operator.id);
  assert.equal(claimed.status, 200, claimed.body);
  assert.equal(JSON.parse(claimed.body).assigned_user_id, operator.id);
  assert.equal((await assign(replyCookie, operator.id)).status, 200);
  const delegated = await assignee([...reply, 'inbox.assign']);
  const scheduled = await api('/api/leads/2/scheduled', { body: 'Envio que deve perder a autorização',
    dueAt: new Date(Date.now() + 4000).toISOString() }, delegated, { 'Idempotency-Key': randomUUID() });
  assert.equal(scheduled.status, 201, scheduled.body);
  const jobId = JSON.parse(scheduled.body).id;
  const transferred = await assign(delegated, 'owner');
  assert.equal(transferred.status, 200, transferred.body);
  assert.deepEqual(JSON.parse(transferred.body), { id: 2 });
  assert.equal((await read(delegated)).status, 404);
  assert.equal((await api('/api/leads/2/scheduled/' + jobId, undefined, delegated, {}, 'DELETE')).status, 404);
  await until(async () => {
    const { schedules } = JSON.parse((await read(owner.cookie)).body);
    return schedules.some(row => row.id === jobId && row.status === 'blocked' && row.blocked_reason === 'lead_out_of_scope');
  }, 15000);
  assert.equal((await patchMember(operator.id, ['leads.view', 'leads.view_all'])).status, 200);
  const changes = await withWorkspaceTransaction(pool, 'default', tx => tx.query(
    'SELECT revision,ciphertext FROM crm.inbox_contact_assignments ORDER BY revision'));
  assert.deepEqual(changes.rows.map(row => row.revision), ['1', '2', '3']);
  assert.ok(changes.rows.every(row => !row.ciphertext.includes(operator.id) && !row.ciphertext.includes(operator.name)));
  assert.equal(await withWorkspaceTransaction(pool, peer, async tx =>
    (await tx.query('SELECT 1 FROM crm.inbox_contact_assignments')).rowCount), 0);
}

async function exerciseNativeDemoInbox({ dataDirectory, pool, password, peer }) {
  const address = 'prospecto-sintetico-pg';
  const name = 'Contato criado na caixa PostgreSQL';
  const firstBody = 'Primeira mensagem nativa cifrada';
  const stopText = 'ＳＴＯＰ';
  return withServer(dataDirectory, null, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    const reader = await api('/api/auth/login', { email: readerEmail, password });
    const archivedLead = '/api/leads/3';
    const archived = (await api(archivedLead, undefined, owner.cookie));
    assert.equal(archived.status, 200, archived.body);
    assert.equal(JSON.parse(archived.body).lead.handoff, true);
    assert.equal(JSON.parse(archived.body).lead.draft, 'Rascunho sintético retirado pela intervenção');
    for (let repeat = 0; repeat < 2; repeat++) {
      const dismissal = await api(archivedLead, { handoff:true }, owner.cookie, {}, 'PATCH');
      assert.equal(dismissal.status, 200, dismissal.body);
      assert.equal(JSON.parse(dismissal.body).draft, null);
    }
    const ingest = (cookie, input = {}) => api('/api/demo/inbound', { address, name, body: firstBody, ...input }, cookie);
    assert.equal((await ingest(reader.cookie)).status, 403);
    assert.equal((await ingest(owner.cookie, { channelId: 'external' })).status, 400);
    const { user: scopedUser } = JSON.parse((await api('/api/auth/me', undefined, reader.cookie)).body);
    const grantCreator = permissions => api('/api/team/' + scopedUser.id, { permissions }, owner.cookie, {}, 'PATCH');
    assert.equal((await grantCreator(['inbox.view', 'leads.view', 'leads.create'])).status, 200);
    const creator = await api('/api/auth/login', { email: readerEmail, password });
    assert.equal((await ingest(creator.cookie, { address: 'DURABLE-DEMO' })).status, 404);
    assert.equal((await grantCreator(['inbox.view', 'leads.view'])).status, 200);
    const existing = await ingest(owner.cookie, { address: 'DURABLE-DEMO', name: 'Nome que não substitui a origem',
      body: 'Recebimento no contato importado' });
    assert.equal(existing.status, 201, existing.body);
    assert.equal(JSON.parse(existing.body).id, 2);
    const entries = await Promise.all([ingest(owner.cookie), ingest(owner.cookie, { address: address.toUpperCase() })]);
    for (const response of entries) assert.equal(response.status, 201, response.body);
    const id = JSON.parse(entries[0].body).id;
    const endpoint = '/api/leads/' + id;
    assert.equal(JSON.parse(entries[1].body).id, id);
    assert.equal(JSON.parse(entries[0].body).assigned_user_id, 'owner');
    const initial = JSON.parse((await api(endpoint, undefined, owner.cookie)).body);
    assert.equal(initial.lead.pipeline_id, 'postgres-default');
    assert.equal(initial.lead.stage, initial.lead.pipelineStages[0][0]);
    assert.equal(initial.lead.handoff, false);
    assert.deepEqual(initial.messages.map(message => message.body), [firstBody, firstBody]);
    const switchHandoff = (cookie, handoff) => api(endpoint, { handoff }, cookie, {}, 'PATCH');
    assert.equal(await grantCreator(['inbox.view','leads.view','leads.view_all']).then(response => response.status), 200);
    const readOnly = await api('/api/auth/login', { email:readerEmail,password });
    assert.equal((await switchHandoff(readOnly.cookie, true)).status, 403);
    assert.equal((await grantCreator(['inbox.view','leads.view'])).status, 200);
    for (const response of await Promise.all([switchHandoff(owner.cookie, true), switchHandoff(owner.cookie, true)])) {
      assert.equal(response.status, 200, response.body);
      assert.equal(JSON.parse(response.body).handoff, true);
    }
    assert.equal(JSON.parse((await switchHandoff(owner.cookie, false)).body).handoff, false);
    assert.equal(JSON.parse((await switchHandoff(owner.cookie, true)).body).handoff, true);
    const switchedBoard = await api('/api/board', undefined, owner.cookie);
    assert.equal(JSON.parse(switchedBoard.body).leads.find(item => item.id === id).handoff, true);
    const answer = 'Resposta humana sintética para medir o tempo';
    const outbound = await api(endpoint, { body:answer }, owner.cookie, { 'Idempotency-Key':randomUUID() });
    assert.equal(outbound.status, 201, outbound.body);
    const leadHistory = JSON.parse((await api(endpoint, undefined, owner.cookie)).body).messages;
    const responseAt = leadHistory.find(message => message.body === answer).created_at;
    const responseSeconds = (Date.parse(responseAt) - Date.parse(leadHistory[0].created_at)) / 1000;
    const timing = endpoint + '/metrics';
    const responseTiming = await api(timing, undefined, owner.cookie);
    assert.equal(responseTiming.status, 200, responseTiming.body);
    const metrics = JSON.parse(responseTiming.body);
    const responsesOnly = ({ handlingSeconds, handlingSamples, ...rest }) => rest;
    assert.deepEqual(responsesOnly(metrics), { leadId:id, coverage:'native_demo_chat', firstResponseSeconds:responseSeconds,
      averageResponseSeconds:Math.round(responseSeconds*100)/100, firstResponseSamples:1, responseSamples:1 });
    assert.equal(metrics.handlingSamples, 2);
    assert.ok(Number.isSafeInteger(metrics.handlingSeconds) && metrics.handlingSeconds >= 0);
    assert.equal(responseTiming.body.includes(answer), false);
    assert.deepEqual(responsesOnly(JSON.parse((await api(timing+'?channelId=demo', undefined, owner.cookie)).body)), responsesOnly(metrics));
    assert.equal((await api(timing+'?channelId=primary', undefined, owner.cookie)).status, 404);
    const outsideRange = new URLSearchParams({ to:responseAt });
    assert.equal(JSON.parse((await api(timing+'?'+outsideRange, undefined, owner.cookie)).body).firstResponseSeconds, null);
    const narrow = new URLSearchParams({ from:responseAt, to:new Date(Date.parse(responseAt)+1).toISOString() });
    const narrowMetrics = JSON.parse((await api(timing+'?'+narrow, undefined, owner.cookie)).body);
    assert.deepEqual(responsesOnly(narrowMetrics), responsesOnly(metrics));
    assert.equal(narrowMetrics.handlingSeconds, 0);
    assert.equal(narrowMetrics.handlingSamples, 1);
    assert.equal((await api(timing+'?timezone=Unknown%2FZone', undefined, owner.cookie)).status, 400);
    assert.equal((await api('/api/leads/2/metrics', undefined, owner.cookie)).status, 409);
    assert.equal((await grantCreator(['leads.view_all','leads.view','dashboard.view'])).status, 200);
    const metricsWithoutInbox = await api('/api/auth/login', { email:readerEmail,password });
    assert.equal((await api(timing, undefined, metricsWithoutInbox.cookie)).status, 403);
    assert.equal((await grantCreator(['inbox.view','leads.view_all','leads.view','dashboard.view'])).status, 200);
    const viewer = await api('/api/auth/login', { email:readerEmail,password });
    const personal = await api(timing+'?userId=owner', undefined, viewer.cookie);
    assert.equal(personal.status, 200, personal.body);
    assert.equal(JSON.parse(personal.body).firstResponseSamples, 0);
    assert.equal(JSON.parse(personal.body).handlingSeconds, null);
    const firstOrigin = { landing_url:'https://origem.example.test/?utm_source=origem-sintetica-inicial&gclid=clique-sintetico-cifrado' };
    const commandId = randomUUID();
    const touch = (cookie, traffic, key = randomUUID()) => api(endpoint,{traffic},cookie,{'Idempotency-Key':key},'PATCH');
    assert.equal((await touch(viewer.cookie,firstOrigin)).status,403);
    assert.equal((await touch(owner.cookie,{landing_url:'https://usuario:segredo@origem.example.test/'})).status,400);
    const controls = '\u0001'.repeat(500);
    const oversize = Object.fromEntries(['utm_source','utm_medium','utm_campaign','utm_content','utm_term','utm_id',
      'gclid','gbraid','wbraid','fbclid','fbc','fbp','wa_ad_id','wa_ad_title','ctwa_clid'].map(field => [field,controls]));
    oversize.referrer = '\u0001'.repeat(2000);
    oversize.landing_url = 'https://origem.example.test/' + '\u0001'.repeat(1971) + 'x';
    assert.equal((await touch(owner.cookie,oversize)).status,413);
    for (const result of await Promise.all([touch(owner.cookie,firstOrigin,commandId),touch(owner.cookie,firstOrigin,commandId)])) {
      assert.equal(result.status,200,result.body);
      assert.equal(JSON.parse(result.body).attribution.firstTouch.utm_source,'origem-sintetica-inicial');
    }
    assert.equal((await touch(owner.cookie,{utm_source:'comando-alterado'},commandId)).status,409);
    assert.equal((await grantCreator(['leads.view','leads.view_all','tracking.manage'])).status,200);
    const editor = await api('/api/auth/login',{email:readerEmail,password});
    const lastOrigin = await touch(editor.cookie,{utm_source:'origem-sintetica-final'});
    assert.equal(lastOrigin.status,200,lastOrigin.body);
    assert.equal(JSON.parse(lastOrigin.body).attribution,undefined);
    const ownerLead = JSON.parse((await api(endpoint,undefined,owner.cookie)).body).lead;
    assert.equal(ownerLead.attribution.firstTouch.gclid,'clique-sintetico-cifrado');
    assert.equal(ownerLead.attribution.lastTouch.utm_source,'origem-sintetica-final');
    const unshared = JSON.parse((await api(endpoint,undefined,editor.cookie)).body).lead;
    assert.equal(unshared.attribution,undefined);
    const query = '?pipelineId=all&channelId=demo';
    const dashboard = await api('/api/dashboard'+query, undefined, owner.cookie);
    assert.equal(dashboard.status, 200, dashboard.body);
    const board = JSON.parse(dashboard.body);
    assert.equal(board.quality.coverage, 'native_postgres_demo');
    assert.equal(board.summary.handlingSamples, 2);
    assert.ok(Number.isSafeInteger(board.summary.handleSeconds));
    assert.equal(board.summary.firstResponseSamples, 1);
    assert.equal(board.leads.find(row => row.id === id).firstResponseSeconds, responseSeconds);
    assert.equal(board.leads.find(row => row.id === id).attribution.firstTouch.utm_source, 'origem-sintetica-inicial');
    assert.doesNotMatch(dashboard.body, /clique-sintetico-cifrado|Primeira mensagem nativa cifrada/);
    assert.equal((await api('/api/dashboard?channelId=external', undefined, owner.cookie)).status, 422);
    const csv = await api('/api/dashboard/export'+query, undefined, owner.cookie);
    assert.equal(csv.status, 200, csv.body);
    assert.match(csv.body, /"Amostras da primeira resposta","1"/);
    assert.match(csv.body, /origem-sintetica-inicial/);
    assert.doesNotMatch(csv.body, /clique-sintetico-cifrado|Primeira mensagem nativa cifrada/);
    const pdf = await api('/api/dashboard/export.pdf'+query, undefined, owner.cookie);
    assert.equal(pdf.status, 200);
    assert.equal(pdf.bytes.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.equal((await grantCreator(['leads.view', 'leads.view_all', 'dashboard.view', 'dashboard.export'])).status, 200);
    const dashboardReader = await api('/api/auth/login', { email: readerEmail, password });
    const personalReport = await api('/api/dashboard'+query+'&userId=owner', undefined, dashboardReader.cookie);
    assert.equal(personalReport.status, 200, personalReport.body);
    const scoped = JSON.parse(personalReport.body);
    assert.equal(scoped.accessScope, 'personal');
    assert.equal(scoped.summary.firstResponseSamples, 0);
    assert.deepEqual(scoped.sources, []);
    assert.doesNotMatch(personalReport.body, /Primeira mensagem nativa cifrada|origem-sintetica-inicial/);
    assert.equal((await grantCreator(['inbox.view','leads.view'])).status, 200);
    const stageMoved = await api(endpoint, { stage: 'pgsql-test-stage' }, owner.cookie, {}, 'PATCH');
    assert.equal(stageMoved.status, 200, stageMoved.body);
    assert.equal(JSON.parse(stageMoved.body).outcome, 'won');
    const nativeTransfer = await api(endpoint, { pipeline:{ id:'postgres-followup' } }, owner.cookie, {}, 'PATCH');
    assert.equal(nativeTransfer.status, 200, nativeTransfer.body);
    const combined = await api('/api/dashboard'+query, undefined, owner.cookie);
    assert.equal(combined.status, 200, combined.body);
    assert.equal(JSON.parse(combined.body).leads.find(row => row.id === id).pipelineId, 'postgres-followup');
    const isolated = await api('/api/dashboard?pipelineId=postgres-followup&channelId=demo', undefined, owner.cookie);
    assert.equal(isolated.status, 200, isolated.body);
    assert.ok(JSON.parse(isolated.body).quality.notes.some(note => note.includes('Contatos transferidos')));
    assert.ok(!JSON.parse(isolated.body).leads.some(row => row.id === id));
    assert.equal((await api(timing+'?pipelineId=postgres-followup', undefined, owner.cookie)).status, 409);
    assert.deepEqual(responsesOnly(JSON.parse((await api(timing+'?pipelineId=all', undefined, owner.cookie)).body)), responsesOnly(metrics));
    const returnTransfer = await api(endpoint, { pipeline:{ id:'postgres-default',stageId:'pgsql-test-stage' } }, owner.cookie, {}, 'PATCH');
    assert.equal(returnTransfer.status, 200, returnTransfer.body);
    assert.equal((await api(timing+'?pipelineId=postgres-default', undefined, owner.cookie)).status, 409);
    const job = await api(endpoint + '/scheduled', { body: 'Agendamento revogado pelo destinatário',
      dueAt: new Date(Date.now() + 4000).toISOString() }, owner.cookie, { 'Idempotency-Key': randomUUID() });
    assert.equal(job.status, 201, job.body);
    assert.equal((await ingest(owner.cookie, { body: stopText })).status, 201);
    const followup = await ingest(owner.cookie, { body: 'Mensagem posterior mantém a supressão' });
    assert.equal(followup.status, 201, followup.body);
    assert.equal(JSON.parse(followup.body).optedOut, true);
    assert.equal((await api(endpoint, { body: 'Resposta bloqueada' }, owner.cookie, { 'Idempotency-Key': randomUUID() })).status, 403);
    await until(async () => {
      const value = JSON.parse((await api(endpoint, undefined, owner.cookie)).body);
      return value.schedules?.some(row => row.id === JSON.parse(job.body).id && row.blocked_reason === 'suppressed');
    }, 15000);
    const secondLogin = await api('/api/auth/login', { email: ownerEmail, password });
    const workspace = await api('/api/accounts/switch', { workspaceId: peer }, secondLogin.cookie);
    assert.equal(workspace.status, 200, workspace.body);
    const other = await ingest(workspace.cookie, { body: 'Histórico da outra empresa' });
    assert.equal(other.status, 201, other.body);
    const otherLead = JSON.parse(other.body);
    assert.equal(otherLead.optedOut, false);
    assert.equal(otherLead.handoff, false);
    assert.deepEqual(JSON.parse((await api('/api/leads/'+otherLead.id,undefined,workspace.cookie)).body).lead.attribution,
      {firstTouch:null,lastTouch:null});
    assert.deepEqual(JSON.parse((await api('/api/leads/' + otherLead.id, undefined, workspace.cookie)).body)
      .messages.map(message => message.body), ['Histórico da outra empresa']);
    await withWorkspaceTransaction(pool, 'default', async tx => {
      const handoffs = await tx.query(`SELECT revision,previous_revision,ciphertext FROM crm.inbox_contact_handoff_revisions
        WHERE contact_id=$1 ORDER BY revision`, [id]);
      assert.deepEqual(handoffs.rows.map(row => [row.revision,row.previous_revision]), [['1',null],['2','1'],['3','2']]);
      assert.ok(handoffs.rows.every(row => !row.ciphertext.includes('actorId') && !row.ciphertext.includes('active')));
      const dismissed = (await tx.query(`SELECT revision FROM crm.inbox_contact_handoff_revisions
        WHERE contact_id=3 ORDER BY revision`)).rows;
      assert.deepEqual(dismissed.map(row => row.revision), ['1']);
      const origins = (await tx.query(`SELECT revision,ciphertext FROM crm.inbox_contact_attribution_entries
        WHERE contact_id=$1 ORDER BY revision`,[id])).rows;
      assert.deepEqual(origins.map(row => row.revision), ['1','2']);
      assert.ok(origins.every(row => !row.ciphertext.includes('clique-sintetico-cifrado') && !row.ciphertext.includes('origem-sintetica-final')));
      const index = await tx.query(`SELECT address_digest,ciphertext FROM crm.inbox_contact_addresses
        WHERE contact_id=$1 AND originated_in_postgres`, [id]);
      assert.equal(index.rowCount, 1);
      assert.equal(index.rows[0].address_digest.length, 32);
      assert.ok(!index.rows[0].ciphertext.includes(address) && !index.rows[0].ciphertext.includes(name));
      const inbound = await tx.query(`SELECT m.ciphertext FROM crm.inbox_postgres_inbound inbound JOIN crm.messages m
        ON m.workspace_id=inbound.workspace_id AND m.inbox_inbound_id=inbound.message_id AND m.contact_id=inbound.contact_id
        WHERE inbound.contact_id=$1 ORDER BY inbound.message_id`, [id]);
      assert.equal(inbound.rowCount, 4);
      assert.ok(inbound.rows.every(row => !row.ciphertext.includes(firstBody) && !row.ciphertext.includes(stopText)));
      const sessions = await tx.query(`SELECT sequence, opened_ciphertext, closed_ciphertext
        FROM crm.inbox_native_handling_sessions WHERE contact_id=$1 ORDER BY sequence`, [id]);
      assert.deepEqual(sessions.rows.map(row => [row.sequence, Boolean(row.closed_ciphertext)]), [['1',true],['2',true]]);
      assert.ok(sessions.rows.every(row => !row.opened_ciphertext.includes('pipelineId') && !row.closed_ciphertext.includes('endedAt')));
    });
    const second = await ingest(owner.cookie, { address:'sessao-nativa-transferida', name:'Transferência de atendimento' });
    assert.equal(second.status, 201, second.body);
    const secondId = JSON.parse(second.body).id, secondEndpoint = '/api/leads/' + secondId;
    const change = input => api(secondEndpoint,input,owner.cookie,{},'PATCH');
    assert.equal((await change({handoff:true})).status, 200);
    assert.equal((await change({assignment:{userId:scopedUser.id}})).status, 200);
    assert.equal((await change({pipeline:{id:'postgres-followup'}})).status, 200);
    assert.equal((await change({outcome:{status:'lost',reason:'Fim da validação'}})).status, 200);
    const teamTiming = await api(secondEndpoint+'/metrics?pipelineId=all', undefined, owner.cookie);
    assert.equal(teamTiming.status, 200, teamTiming.body);
    assert.equal(JSON.parse(teamTiming.body).handlingSamples, 3);
    try {
      assert.equal((await grantCreator(['inbox.view','leads.view','dashboard.view'])).status, 200);
      const assigned = await api('/api/auth/login',{email:readerEmail,password});
      const own = await api(secondEndpoint+'/metrics?pipelineId=all&userId=owner',undefined,assigned.cookie);
      assert.equal(own.status, 200, own.body);
      assert.equal(JSON.parse(own.body).handlingSamples, 2);
    } finally { assert.equal((await grantCreator(['inbox.view','leads.view'])).status, 200); }
    const direct = await ingest(owner.cookie, { address:'sessao-resposta-direta' });
    assert.equal(direct.status, 201, direct.body);
    const directId = JSON.parse(direct.body).id, directEndpoint = '/api/leads/' + directId;
    assert.equal((await api(directEndpoint,{body:'Resposta de atendimento sem transferência'},owner.cookie,
      {'Idempotency-Key':randomUUID()})).status, 201);
    assert.equal((await api(directEndpoint,{handoff:false},owner.cookie,{},'PATCH')).status, 200);
    await withWorkspaceTransaction(pool,'default',async tx => {
      const { rows } = await tx.query(`SELECT sequence,closed_key_id IS NOT NULL AS closed
        FROM crm.inbox_native_handling_sessions WHERE contact_id=$1 ORDER BY sequence`,[directId]);
      assert.deepEqual(rows,[{sequence:'1',closed:true}]);
    });
    return { id, name, stopText };
  }, { demoWriter: true });
}

async function exercisePostgresContactCapture({ dataDirectory, pool, password, peer }) {
  const email = 'cadastro-postgres@example.test';
  const name = 'Cadastro manual PostgreSQL';
  const entry = { nome: name, email };
  return withServer(dataDirectory, null, async api => {
    const owner = await api('/api/auth/login', { email: ownerEmail, password });
    const reader = await api('/api/auth/login', { email: readerEmail, password });
    const capture = (cookie, rows) => api('/api/contact-tools', { rows }, cookie);
    assert.equal((await capture(reader.cookie, [entry])).status, 403);
    const submitted = await Promise.all([capture(owner.cookie, [entry]), capture(owner.cookie, [{ ...entry, email: email.toUpperCase() }])]);
    const results = submitted.map(response => {
      assert.equal(response.status, 200, response.body);
      return JSON.parse(response.body).results[0];
    });
    const id = results[0].id;
    assert.ok(id);
    assert.equal(results[1].id, id);
    assert.deepEqual(results.map(row => row.status).sort(), ['criado', 'existente']);
    const mixed = await capture(owner.cookie, [
      { nome: 'Telefone sintético', telefone: '+55 (11) 5555-0100', email },
      { nome: 'Telefone repetido', telefone: '551155550100' },
      { email: 'import-http@example.test' },
      { nome: 'Sem endereço' },
      { email: 'repetido@local@dominio.example.test' },
      { email: 'controle\u0000@dominio.example.test' }
    ]);
    assert.equal(mixed.status, 200, mixed.body);
    const [phone, duplicate, frozen, invalid, invalidEmail, controlEmail] = JSON.parse(mixed.body).results;
    assert.equal(phone.status, 'criado');
    assert.deepEqual(duplicate, { id: phone.id, status: 'existente' });
    assert.deepEqual(frozen, { id: 1, status: 'existente' });
    assert.deepEqual(invalid, { linha: 4, erro: 'Informe telefone ou e-mail.' });
    assert.deepEqual(invalidEmail, { linha: 5, erro: 'Informe um e-mail válido.' });
    assert.deepEqual(controlEmail, { linha: 6, erro: 'Informe um e-mail válido.' });
    const snapshot = JSON.parse((await api('/api/board', undefined, owner.cookie)).body);
    const manual = snapshot.leads.find(lead => lead.id === id);
    const imported = snapshot.leads.find(lead => lead.id === phone.id);
    assert.equal(manual.name, name);
    assert.equal(manual.channel, 'email');
    assert.equal(manual.created_source, 'postgres:manual');
    assert.equal(imported.channel, 'whatsapp');
    assert.equal(imported.created_source, 'postgres:import');
    assert.equal(imported.assigned_user_id, 'owner');
    assert.equal((await api('/api/leads/' + phone.id, { body: 'Envio não provisionado' }, owner.cookie,
      { 'Idempotency-Key': randomUUID() })).status, 409);
    const { user } = JSON.parse((await api('/api/auth/me', undefined, reader.cookie)).body);
    const permissions = values => api('/api/team/' + user.id, { permissions: values }, owner.cookie, {}, 'PATCH');
    assert.equal((await permissions(['inbox.view', 'leads.view', 'leads.create'])).status, 200);
    const creator = await api('/api/auth/login', { email: readerEmail, password });
    assert.deepEqual(JSON.parse((await capture(creator.cookie, [entry])).body).results, [{ linha: 1, erro: 'Contato indisponível.' }]);
    assert.equal((await permissions(['inbox.view', 'leads.view'])).status, 200);
    const second = await api('/api/auth/login', { email: ownerEmail, password });
    const workspace = await api('/api/accounts/switch', { workspaceId: peer }, second.cookie);
    const peerResult = JSON.parse((await capture(workspace.cookie, [{ ...entry, nome: 'Cadastro em outra empresa' }])).body).results[0];
    assert.equal(peerResult.status, 'criado');
    const peerLead = JSON.parse((await api('/api/leads/' + peerResult.id, undefined, workspace.cookie)).body).lead;
    assert.equal(peerLead.name, 'Cadastro em outra empresa');
    const contacts = Array.from({ length: 110 }, (_, index) => ({ nome: 'Ficha sintética para reconstruir o índice',
      email: `reconstrucao-indice-${index}@example.test` }));
    const seeded = await capture(workspace.cookie, contacts);
    assert.equal(seeded.status, 200, seeded.body);
    const { results: seededResults } = JSON.parse(seeded.body);
    assert.equal(seededResults.length, contacts.length);
    assert.deepEqual(seededResults.filter(row => row.status !== 'criado').slice(0, 3), []);
    await withWorkspaceTransaction(pool, 'default', async tx => {
      const { rows } = await tx.query('SELECT ciphertext FROM crm.inbox_contact_addresses WHERE contact_id IN ($1,$2)', [id, phone.id]);
      assert.equal(rows.length, 2);
      assert.ok(rows.every(row => !row.ciphertext.includes(email) && !row.ciphertext.includes(name)));
    });
    return { id, address: email };
  }, { demoWriter: true });
}

async function withServer(directory, encrypted, run, { demoWriter = false, ffmpegPath, mfaOrigin,
  failDraftConfirmation = false, showStartupError = false, workspaceSeedFixture, captureInvitations, campaignFailure } = {}) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const args = encrypted || demoWriter
    ? ['--import', fileURLToPath(import.meta.url), fileURLToPath(serverModule)] : [fileURLToPath(serverModule)];
  const child = spawn(process.execPath, args, {
    env: { PATH: process.env.PATH, DATA_DIR: directory, PORT: String(port), WHATSAPP_ENABLED: '0',
      ...(demoWriter && { ...demoEnvironment(), CRM_TEST_REJECT_SQLITE: '1' }),
      ...(!demoWriter && { CRM_LEGACY_SQLITE_CHARACTERIZATION: '1' }),
      ...(captureInvitations && { CRM_DEMO_INVITATION_CAPTURE: '1' }),
      ...(failDraftConfirmation && { CRM_TEST_FAIL_DRAFT_CONFIRMATION: '1' }),
      ...(campaignFailure && { CRM_TEST_CAMPAIGN_FAILURE: '1' }),
      ...(workspaceSeedFixture && { CRM_TEST_WORKSPACE_SEED: workspaceSeedFixture }),
      ...mfaEnvironment(mfaOrigin),
      ...(ffmpegPath && { FFMPEG_PATH: ffmpegPath }),
      CRM_TEST_PG_PASSWORD: pgPassword, ...(encrypted && { CRM_TEST_HTTP_HISTORY_FIXTURE: JSON.stringify(encrypted) }) },
    stdio: ['ignore', 'ignore', showStartupError ? 'inherit' : 'ignore']
  });
  const done = once(child, 'exit');
  async function api(path, input, cookies, headers = {}, method = input === undefined ? 'GET' : 'POST') {
    const url = `http://127.0.0.1:${port}${path}`;
    const requestOptions = {
      method,
      headers: { ...headers, ...(cookies && { Cookie: cookies }), ...(input !== undefined && { 'Content-Type': 'application/json' }) },
      body: input === undefined ? undefined : JSON.stringify(input), signal: AbortSignal.timeout(8000)
    };
    const response = headers.Host ? await requestLocalProxy(url, requestOptions) : await fetch(url, requestOptions);
    const cookie = response.headers.getSetCookie();
    const session = cookie.map(value => value.split(';', 1)[0]);
    const previous = (cookies ?? '').split('; ').filter(value => value && !session.some(next => next.split('=')[0] === value.split('=')[0]));
    const bytes = Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: bytes.toString('utf8'), bytes, cookie: [...session, ...previous].join('; '), headers: response.headers };
  }
  api.openEvents = cookie => new Promise((resolve, reject) => {
    const request = httpRequest(`http://127.0.0.1:${port}/api/events`, { headers: { Cookie: cookie } }, response => {
      request.setTimeout(0);
      const stream = { status: response.statusCode, frames: '', closed: false, close: () => request.destroy() };
      response.setEncoding('utf8').on('data', chunk => { stream.frames += chunk; });
      response.on('error', reject);
      response.on('close', () => { stream.closed = true; });
      resolve(stream);
    });
    request.setTimeout(5000, () => request.destroy(new Error('O CRM não abriu o stream da caixa de entrada.')));
    request.on('error', reject);
    request.end();
  });
  try {
    await until(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('O CRM encerrou durante a inicialização da prova HTTP.');
      return (await api('/api/auth/status').catch(() => null))?.status === 200;
    }, 12000);
    return await run(api);
  } finally {
    child.kill();
    await done;
  }
}

// Preserve the proxy Host header, which Fetch treats as a transport-managed header.
function requestLocalProxy(url, { body, ...options }) {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, options, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const headers = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
        resolve({ status: response.statusCode, headers, arrayBuffer: () => Buffer.concat(chunks) });
      });
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function collect(api, password, workspaces) {
  const login = await api('/api/auth/login', { email: ownerEmail, password });
  assert.equal(login.status, 200);
  const results = [];
  let cookies = login.cookie;
  for (const [index, workspace] of workspaces.entries()) {
    if (index) {
      const switched = await api('/api/accounts/switch', { workspaceId: workspace.id }, cookies);
      assert.equal(switched.status, 200);
      cookies = switched.cookie;
    }
    const recent = await api('/api/leads/1', undefined, cookies);
    assert.equal(recent.status, 200);
    const first = JSON.parse(recent.body);
    assert.equal(first.hasMore, true);
    assert.equal(first.messages.length, 80);
    assert.equal(first.messages[0].body.startsWith(`Empresa ${index + 1}`), true);
    const older = await api(`/api/leads/1?before=${first.messages[0].id}`, undefined, cookies);
    assert.equal(older.status, 200);
    assert.equal(JSON.parse(older.body).messages.length, 5);
    const exported = await api('/api/contact-tools?format=json&history=1', undefined, cookies);
    assert.equal(exported.status, 200);
    assert.equal(JSON.parse(exported.body).rows.find(row => row.lead_id === 1).historico.length, 85);
    const document = await api('/api/media/1', undefined, cookies);
    assert.equal(document.status, 200);
    const audio = await api('/api/audio/2', undefined, cookies, { Range: 'bytes=0-3' });
    assert.equal(audio.status, 206);
    assert.equal(audio.body, 'OggS');
    results.push({ recent: first.messages, older: JSON.parse(older.body).messages, exported: JSON.parse(exported.body),
      document: document.bytes, disposition: document.headers.get('Content-Disposition'),
      audio: audio.bytes, range: audio.headers.get('Content-Range') });
  }
  return results;
}
